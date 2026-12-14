/**
 * Irmia Agent — 进程内声明式 Presence Hook（双引擎共用，零 fork 开销）
 *
 * 职责：
 * 1. 入站提升（`shouldElevateForPresence`）：在 `main.ts:onChannelMessage` 分流末尾，
 *    将当前停留群窗口的普通群消息提升为 `wake/channel { wakeReason: 'presence' }`，
 *    自然汇入现有入站滑窗防抖；
 * 2. `PostToolUse` 实时增量附带 + 智能销账（`afterToolResult`）：
 *    - 包装 `PresenceStateMachine.afterToolResult` 迁移在场窗口；
 *    - 成功对外发送（`speak`/`report`/`send_media`）后，自动将本轮已预告的同目标提及销账；
 *    - 扫描当前在场频道增量消息（上限 `inChannelMaxItems`），立即销账已随 Hook 推入的
 *      `wakeReason: 'presence'` 唤醒，将真实 `@`/私聊记入待销账表，并推进 `cursorSeq`；
 *    - 扫描其他会话新增 `@`/提及/私聊（上限 `outChannelMentionMaxItems`，0 时关闭），
 *      标明「未切窗」并记入待销账表（绝不提前销账），推进 `mentionCursorSeq`；
 * 3. 此刻状态行渲染（`formatPresenceNowLayerLine` / `formatNowLayerLine`），供 Native 与 AGY 共用。
 */

import type { EventLog } from '../log/event-log.js';
import type { AppEvent, Projection, WakeChannel } from '../log/types.js';
import { sidOf } from '../channel/sessions.ts';
import type { PresenceToolInput, PresenceTransitionResult } from './presence-state.js';
import { PresenceStateMachine, isExternalDeliveryAllFailed, normalizeValidSid } from './presence-state.ts';

export const MAX_HOOK_SCAN_SPAN = 400;
export { isExternalDeliveryAllFailed };

/**
 * 格式化此刻层在场窗口行（单一真源：`PresenceHook.formatNowLayerLine` 与 `AgyTurnEngine.buildPrompt` 降级分支共用）。
 */
export function formatPresenceNowLayerLine(
  presence: PresenceStateMachine,
  nowMs?: number,
  resolveLabel?: (sid: string) => string | null | undefined,
): string {
  presence.syncFromDisk();
  const snap = presence.snapshot();
  const atMs = nowMs ?? Date.now();
  if (snap.sid !== null && !presence.isExpired(atMs)) {
    const stayMin = Math.max(0, Math.floor((atMs - snap.enteredAtMs) / 60_000));
    const target = displayOf(snap.sid, snap.label ?? resolveLabel?.(snap.sid));
    return `在场窗口：当前停留在 ${target}（已停留 ${stayMin} 分钟；普通群消息实时推入，其他会话 @/提及/私聊仅弹窗不切窗）`;
  }
  return '在场窗口：当前未停留在任何 QQ 窗口（QQ 在后台，仅 @/提及/私聊弹窗）';
}

export interface PresenceHookOptions {
  presence: PresenceStateMachine;
  log: Pick<EventLog, 'latestSeq' | 'get'>;
  projection?: Pick<Projection, 'pending' | 'claimedByTurn'>;
  resolveLabel?: (sid: string) => string | null | undefined;
  resolvePersonName?: (person: string) => string | null | undefined;
  timezone?: string;
  now?: () => number;
}

export interface PresenceHookToolInput extends PresenceToolInput {
  claimSeqs?: (wakeSeqs: readonly number[]) => void;
}

export interface PresenceHookToolResult {
  transition: PresenceTransitionResult;
  inlineNotice: string | null;
  claimedSeqs: number[];
}

export class PresenceHook {
  readonly stateMachine: PresenceStateMachine;

  private readonly presence: PresenceStateMachine;
  private readonly log: Pick<EventLog, 'latestSeq' | 'get'>;
  private readonly projection: Pick<Projection, 'pending' | 'claimedByTurn'> | undefined;
  private readonly resolveLabel: ((sid: string) => string | null | undefined) | undefined;
  private readonly resolvePersonName: ((person: string) => string | null | undefined) | undefined;
  private readonly timezone: string;
  private readonly clock: () => number;

  private currentTurn = 0;
  private readonly announcedMentionsBySid = new Map<string, Set<number>>();

  constructor(options: PresenceHookOptions) {
    this.presence = options.presence;
    this.stateMachine = options.presence;
    this.log = options.log;
    this.projection = options.projection;
    this.resolveLabel = options.resolveLabel;
    this.resolvePersonName = options.resolvePersonName;
    this.timezone = options.timezone ?? 'Asia/Shanghai';
    this.clock = options.now ?? (() => Date.now());
  }

  onTurnStart(turn?: number): void {
    this.currentTurn = typeof turn === 'number' && Number.isFinite(turn) && turn > 0
      ? Math.trunc(turn)
      : 0;
    this.announcedMentionsBySid.clear();
  }

  onTurnEnd(): void {
    this.currentTurn = 0;
    this.announcedMentionsBySid.clear();
  }

  shouldElevateForPresence(data: WakeChannel['data'], nowMs?: number): boolean {
    this.presence.syncFromDisk();
    const snap = this.presence.snapshot();
    const atMs = nowMs ?? this.clock();
    if (snap.sid === null) return false;
    if (this.presence.isExpired(atMs)) return false;
    if (data.chatType === 'c2c') return false;
    const targetSid = normalizeValidSid(sidOf(data.channel, data.chatType, data.chatId));
    return targetSid !== null && targetSid === snap.sid;
  }

  afterToolResult(input: PresenceHookToolInput): PresenceHookToolResult {
    // Step 1: 解析 latestSeq 与 nowMs
    const latestSeq = normalizePositiveInt(input.latestSeq) ?? this.log.latestSeq();
    const nowMs = input.nowMs ?? this.clock();

    // Step 2: 驱动状态机迁移（含 leave_channel 失败时的宿主兜底离场）
    const { claimSeqs, ...toolInput } = input;
    const transition = this.presence.afterToolResult({
      ...toolInput,
      latestSeq,
      nowMs,
    });

    // 工具本身执行失败时跳过在场增量销账与游标推进，避免报错瞬间误吞刚到达的 presence 新群消息
    if (input.status !== 'ok' || input.isError === true) {
      return {
        transition,
        inlineNotice: transition.inlineNotice,
        claimedSeqs: [],
      };
    }

    const claimedSeqSet = new Set<number>();
    const emitClaim = (seqs: readonly number[]): void => {
      const fresh: number[] = [];
      for (const seq of seqs) {
        if (!Number.isInteger(seq) || seq <= 0 || claimedSeqSet.has(seq)) continue;
        claimedSeqSet.add(seq);
        fresh.push(seq);
      }
      if (fresh.length > 0) {
        claimSeqs?.(fresh);
      }
    };

    // Step 3: 对外回复成功后智能销账本轮被 Hook 预告过的同目标提及
    if (
      input.imFailed !== true
      && (input.toolName === 'speak' || input.toolName === 'report' || input.toolName === 'send_media')
    ) {
      const deliveryOk = input.toolName === 'send_media' || !isExternalDeliveryAllFailed(input.content);
      if (deliveryOk) {
        const args = parseArgsRecord(input.args);
        const repliedSid = normalizeValidSid(args['to']) ?? normalizeValidSid(input.fallbackReplyTarget);
        if (repliedSid !== null) {
          const announced = this.announcedMentionsBySid.get(repliedSid);
          if (announced !== undefined && announced.size > 0) {
            const pendingSet = this.projection !== undefined
              ? new Set(this.projection.pending.map((item) => item.wakeSeq))
              : null;
            const toClaim = [...announced].filter((seq) => pendingSet === null || pendingSet.has(seq));
            if (toClaim.length > 0) {
              emitClaim(toClaim);
            }
            this.announcedMentionsBySid.delete(repliedSid);
          }
        }
      }
    }

    // Step 4 & Step 5: 读取配置、快照与本轮已认领输入集
    const settings = this.presence.loadSettings();
    const snap = this.presence.snapshot();
    const activeTurn = normalizePositiveInt(input.turn) ?? this.currentTurn;
    const claimedInTurn = new Set<number>(
      activeTurn > 0 ? (this.projection?.claimedByTurn[activeTurn] ?? []) : [],
    );

    const pendingNowSet = (): Set<number> | null => (
      this.projection !== undefined
        ? new Set(this.projection.pending.map((item) => item.wakeSeq))
        : null
    );

    // Step 6: 当前在场频道增量消息扫描
    let inChannelBlock: string | null = null;
    const inChannelActive = snap.sid !== null && !this.presence.isExpired(nowMs);
    if (inChannelActive && snap.sid !== null && latestSeq > snap.cursorSeq) {
      const fromSeq = Math.max(snap.cursorSeq + 1, latestSeq - MAX_HOOK_SCAN_SPAN + 1);
      const hits: Array<AppEvent & { type: 'channel/message' | 'wake/channel' }> = [];
      const presenceClaims: number[] = [];
      const pendingSet = pendingNowSet();

      for (let seq = fromSeq; seq <= latestSeq; seq += 1) {
        const ev = this.log.get(seq);
        if (ev === null || (ev.type !== 'channel/message' && ev.type !== 'wake/channel')) continue;
        const evSid = normalizeValidSid(sidOf(ev.data.channel, ev.data.chatType, ev.data.chatId));
        if (evSid !== snap.sid) continue;
        if (claimedInTurn.has(ev.seq)) continue;

        hits.push(ev);
        if (ev.type === 'wake/channel') {
          if (ev.data.wakeReason === 'presence') {
            if (pendingSet === null || pendingSet.has(ev.seq)) {
              presenceClaims.push(ev.seq);
            }
          } else if (
            ev.data.chatType === 'c2c'
            || ev.data.chatType === 'group-at'
            || ev.data.mentionsMe === true
          ) {
            this.recordAnnouncedMention(snap.sid, ev.seq);
          }
        }
      }

      if (presenceClaims.length > 0) {
        emitClaim(presenceClaims);
      }

      if (hits.length > 0) {
        const kept = hits.slice(-settings.inChannelMaxItems);
        const omitted = hits.length - kept.length;
        const label = snap.label ?? this.resolveLabel?.(snap.sid) ?? undefined;
        const header = `[频道动态 · ${displayOf(snap.sid, label)} 新增 ${hits.length} 条${
          omitted > 0 ? `（已省略更早 ${omitted} 条，保留最新 ${kept.length} 条）` : ''
        }]`;
        const lines = kept.map(
          (ev) => `· ${clockOf(ev.ts, this.timezone)} ${this.whoOf(ev.data)}：${summaryTextOf(ev.data)}`,
        );
        inChannelBlock = [header, ...lines].join('\n');
      }

      this.presence.setCursorSeq(latestSeq);
    }

    // Step 7: 其他会话新增 @/提及/私聊扫描（未切窗弹窗，绝不提前销账）
    let outChannelBlock: string | null = null;
    if (settings.outChannelMentionMaxItems > 0) {
      const mentionCursor = this.presence.snapshot().mentionCursorSeq;
      if (mentionCursor === 0) {
        const anchor = normalizePositiveInt(input.callSeq) ?? latestSeq;
        if (anchor > 0) {
          this.presence.setMentionCursorSeq(anchor);
        }
      } else if (latestSeq > mentionCursor) {
        const fromSeq = Math.max(mentionCursor + 1, latestSeq - MAX_HOOK_SCAN_SPAN + 1);
        const activeSid = inChannelActive ? snap.sid : null;
        const outHits: Array<{ ev: AppEvent & { type: 'wake/channel' }; sid: string }> = [];

        for (let seq = fromSeq; seq <= latestSeq; seq += 1) {
          const ev = this.log.get(seq);
          if (ev === null || ev.type !== 'wake/channel') continue;
          const evSid = normalizeValidSid(sidOf(ev.data.channel, ev.data.chatType, ev.data.chatId));
          if (evSid === null || evSid === activeSid) continue;
          if (
            ev.data.chatType !== 'c2c'
            && ev.data.chatType !== 'group-at'
            && ev.data.mentionsMe !== true
          ) {
            continue;
          }
          if (claimedInTurn.has(ev.seq)) continue;

          outHits.push({ ev, sid: evSid });
          this.recordAnnouncedMention(evSid, ev.seq);
        }

        if (outHits.length > 0) {
          const kept = outHits.slice(-settings.outChannelMentionMaxItems);
          const omitted = outHits.length - kept.length;
          const header = `[其他会话提及（未切窗）· 新增 ${outHits.length} 条${
            omitted > 0 ? `（已省略更早 ${omitted} 条，保留最新 ${kept.length} 条）` : ''
          }]`;
          const lines = kept.map(({ ev, sid }) => {
            const rawLabel = this.resolveLabel?.(sid);
            const sidLabel = typeof rawLabel === 'string' && rawLabel.trim() !== ''
              ? rawLabel.trim()
              : (ev.data.chatType === 'c2c' ? '单聊' : '群聊');
            return `· ${clockOf(ev.ts, this.timezone)} [${sidLabel} · sid=${sid}] ${this.whoOf(ev.data)}：${summaryTextOf(ev.data)}`;
          });
          outChannelBlock = [header, ...lines].join('\n');
        }

        this.presence.setMentionCursorSeq(latestSeq);
      }
    }

    // Step 8: 合并内联提示与增量消息块
    const parts = [transition.inlineNotice, inChannelBlock, outChannelBlock].filter(
      (part): part is string => typeof part === 'string' && part !== '',
    );
    const inlineNotice = parts.length > 0 ? parts.join('\n\n') : null;

    return {
      transition,
      inlineNotice,
      claimedSeqs: [...claimedSeqSet],
    };
  }

  formatNowLayerLine(nowMs?: number): string {
    return formatPresenceNowLayerLine(
      this.presence,
      nowMs ?? this.clock(),
      this.resolveLabel,
    );
  }

  private recordAnnouncedMention(sid: string, seq: number): void {
    let set = this.announcedMentionsBySid.get(sid);
    if (set === undefined) {
      set = new Set<number>();
      this.announcedMentionsBySid.set(sid, set);
    }
    set.add(seq);
  }

  private whoOf(data: { person: string; nickname?: string }): string {
    const resolved = this.resolvePersonName?.(data.person);
    if (typeof resolved === 'string' && resolved.trim() !== '') {
      return flat(resolved, 24);
    }
    if (typeof data.nickname === 'string' && data.nickname.trim() !== '') {
      return flat(data.nickname, 24);
    }
    if (typeof data.person === 'string' && data.person.trim() !== '') {
      return flat(data.person, 24);
    }
    return '?';
  }
}

// ──────────────────────────── 纯辅助函数 ────────────────────────────

function normalizePositiveInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const truncated = Math.trunc(value);
  return truncated > 0 ? truncated : null;
}

function displayOf(sid: string, label: string | undefined | null): string {
  return label !== undefined && label !== null && label.trim() !== ''
    ? `${label.trim()}（${sid}）`
    : sid;
}

function flat(value: string, max: number): string {
  const collapsed = value.replace(/\s+/gu, ' ').trim();
  const chars = [...collapsed];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : collapsed;
}

function summaryTextOf(data: {
  text?: string;
  attachments?: ReadonlyArray<{ type: string; isSticker?: boolean }>;
}): string {
  const flatText = flat(data.text ?? '', 400);
  if (flatText !== '') return flatText;
  const attachments = Array.isArray(data.attachments) ? data.attachments : [];
  if (attachments.some((item) => item.type === 'image' || item.isSticker === true)) {
    return '［图］';
  }
  if (attachments.length > 0) {
    return `［附件 ×${attachments.length}］`;
  }
  return '（空消息）';
}

function clockOf(ts: string, timezone: string): string {
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return '--:--';
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(ms));
    const hour = parts.find((part) => part.type === 'hour')?.value ?? '';
    const minute = parts.find((part) => part.type === 'minute')?.value ?? '';
    if (hour !== '' && minute !== '') return `${hour}:${minute}`;
  } catch {
    // 非法时区时回退到本地时分
  }
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function parseArgsRecord(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}
