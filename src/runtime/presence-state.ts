/**
 * Irmia Agent — 宿主级 Presence 频道进出状态机
 *
 * ──────────────────────────── 核心定位 ────────────────────────────
 *
 * 1. **单一真相源**：统一收口林芮主动涉频道动作（`enter_channel`、`leave_channel`、
 *    `wait_messages`、`read_channel(sid)`、`speak(to)`、`report(to)`、`send_media(to)`、
 *    `linre-onebot` 群/私聊动作）与离场边界（显式离场、跨频道切换、桌面直聊 `wake/manual`、
 *    TTL 超时、连续沉默自动离场 `idle_silent`），同步落盘 `data/presence/session.json`（v2）。
 *    被动 `wake/channel`（被 @ / 关键词提及 / 回复 / 私聊弹窗）绝不自动进窗或切窗。
 * 2. **双轨输出 + 热配置**：
 *    - `inlineNotice`：追加到 `tool/result.content` 末尾的变更提示（与 `PresenceHook` 配合）；
 *    - `events`：待落盘的正式模型事件（`presence/entered` / `presence/left`，`visibility: 'model'`），
 *      工具触发时暂存批次队列，整批工具提交后再由 `drainPendingEvents()` 统一落盘；
 *    - 热读取 `<dataDir>/plugin-data/linre-presence/settings.json`（兼容回退 `<dataDir>/presence/settings.json`）。
 * 3. **重启恢复**：从 EventLog 末条 `presence/*` 事件恢复在场态并回写 `session.json`（v2）。
 */

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type {
  AppEvent,
  PresenceEntered,
  PresenceLeft,
  ToolResultStatus,
  WakeChannel,
  WakeManual,
} from '../log/types.js';
import { normalizeSid, parseSid, sidOf } from '../channel/sessions.ts';
import { channelOfServer, extractOneBotActionTarget } from '../channel/self-action.ts';

/** 默认在场 TTL（分钟）：10 分钟无本人频道动作则自动离场 */
export const DEFAULT_PRESENCE_TTL_MINUTES = 10;
export const MIN_PRESENCE_TTL_MINUTES = 1;
export const MAX_PRESENCE_TTL_MINUTES = 120;

/** 默认在场 TTL（毫秒） */
export const DEFAULT_PRESENCE_TTL_MS = DEFAULT_PRESENCE_TTL_MINUTES * 60 * 1000;

/** Hook 频道内增量默认与范围（单次工具回执末尾最多附带多少条当前频道新消息） */
export const DEFAULT_IN_CHANNEL_MAX_ITEMS = 15;
export const MIN_IN_CHANNEL_MAX_ITEMS = 1;
export const MAX_IN_CHANNEL_MAX_ITEMS = 50;

/** Hook 频道外提及增量默认与范围（单次工具回执末尾最多附带多少条其他会话 @/提及/私聊） */
export const DEFAULT_OUT_CHANNEL_MENTION_MAX_ITEMS = 5;
export const MIN_OUT_CHANNEL_MENTION_MAX_ITEMS = 0;
export const MAX_OUT_CHANNEL_MENTION_MAX_ITEMS = 20;

/** 连续沉默自动离场阈值默认与范围（0 = 关闭） */
export const DEFAULT_MAX_SILENT_TURNS = 3;
export const MIN_MAX_SILENT_TURNS = 0;
export const MAX_MAX_SILENT_TURNS = 20;

/** `data/presence/session.json` 协议版本号 */
export const PRESENCE_SESSION_VERSION = 2 as const;

/** 允许作为进场触发源的子集（与 `PresenceEntered['data']['trigger']` 对齐） */
export type PresenceEnterTrigger = PresenceEntered['data']['trigger'];

export type PresenceEnteredData = PresenceEntered['data'];
export type PresenceLeftData = PresenceLeft['data'];

/** 插件设置页持久化的可调参数（宿主热读取，即改即生效） */
export interface PresenceSettings {
  inChannelMaxItems: number;
  outChannelMentionMaxItems: number;
  ttlMinutes: number;
  maxSilentTurns: number;
}

/** 待写入 EventLog 的正式模型事件 */
export type PendingPresenceEvent =
  | { type: 'presence/entered'; data: PresenceEnteredData; visibility: 'model' }
  | { type: 'presence/left'; data: PresenceLeftData; visibility: 'model' };

/** 拆解后的频道匹配坐标（供 `linre-presence` 长轮询直接比对 `channel/message`） */
export interface PresenceSidMatch {
  channel: string;
  chatType: string;
  chatId: string;
}

/** 持久化文件 `data/presence/session.json` v2 形状 */
export interface PresenceSessionFile {
  version: typeof PRESENCE_SESSION_VERSION;
  sid: string | null;
  label?: string;
  match?: PresenceSidMatch;
  enteredAtMs: number;
  lastActivityAtMs: number;
  enteredBy?: PresenceEnterTrigger;
  cursorSeq: number;
  mentionCursorSeq?: number;
  silentStreak?: number;
}

/** 对外只读快照 */
export interface PresenceSnapshot {
  sid: string | null;
  label?: string;
  match?: PresenceSidMatch;
  enteredAtMs: number;
  lastActivityAtMs: number;
  enteredBy?: PresenceEnterTrigger;
  cursorSeq: number;
  mentionCursorSeq: number;
  silentStreak: number;
}

/** 状态迁移单次返回（双轨输出：内联提示 + 待落盘模型事件） */
export interface PresenceTransitionResult {
  changed: boolean;
  events: PendingPresenceEvent[];
  /** 工具回执末尾内联单行提示；无变更或 `enter_channel`/`leave_channel` 去重时为 `null` */
  inlineNotice: string | null;
  state: PresenceSnapshot;
}

/** 名称解析函数（可选注入，用于将 `sid` 渲染为人可读的群名/人名） */
export type PresenceLabelResolver = (sid: string) => string | null | undefined;

/** 构造参数 */
export interface PresenceStateMachineOptions {
  /** 持久化文件路径（默认不写盘；传入 `dataDir` 时自动落到 `<dataDir>/presence/session.json`） */
  sessionPath?: string;
  /** 显式设置文件路径（测试用；未传时按 `<dataDir>/plugin-data/linre-presence/settings.json` → `<dataDir>/presence/settings.json` 顺序热读） */
  settingsPath?: string;
  /** 数据根目录（当未显式指定 `sessionPath` 时使用 `<dataDir>/presence/session.json`） */
  dataDir?: string;
  /** 超时离场阈值（毫秒），默认 10 分钟（600_000）；若设置文件显式指定 `ttlMinutes` 则优先设置文件 */
  ttlMs?: number;
  /** 连续沉默自动离场轮数阈值，默认 3（0 = 关闭）；若设置文件显式指定则优先设置文件 */
  maxSilentTurns?: number;
  /** 时钟注入（便于单测确定性推进时间） */
  now?: () => number;
  /** 会话名称解析器（可选） */
  resolveLabel?: PresenceLabelResolver;
}

/** 工具回执输入（供 `agent-loop.ts` / `turn-engine.ts` / `presence-hook.ts` 共用） */
export interface PresenceToolInput {
  toolName: string;
  /** 工具参数（对象或 JSON 字符串） */
  args: unknown;
  /** 执行器状态：仅 `'ok'` 生效 */
  status: ToolResultStatus | string;
  /** 工具层错误标记：`true` 时忽略不变更 */
  isError?: boolean;
  /** 工具回执正文（用于识别 `speak` 全失败或 OneBot 业务失败） */
  content?: string;
  /** 本轮外部回投目标（如 `replyTargetOf(ctx)?.url`），供 `speak`/`report`/`send_media` 未显式传 `to` 时使用 */
  fallbackReplyTarget?: string | null;
  /** 显式告知本次外部投递全失败（可选；未传时也会从 `content` 识别） */
  imFailed?: boolean;
  turn?: number;
  callId?: string;
  /** 本次工具调用发起时的事件序号（首次进场/切窗时用于锚定游标，避免泛洪远古历史同时不漏执行期间新消息） */
  callSeq?: number;
  /** 当前日志最新事件序号（`read_channel` / `enter_channel` 完成后推进游标，防止紧接着的 Hook 复读刚看过的历史） */
  latestSeq?: number;
  nowMs?: number;
  /** 是否将产出的模型事件暂存到批次队列，默认 `true` */
  enqueue?: boolean;
}

export interface PresenceWakeChannelInput {
  channel: string;
  chatType: WakeChannel['data']['chatType'] | string;
  chatId: string;
  wakeReason?: WakeChannel['data']['wakeReason'];
  wakeSeq?: number;
  turn?: number;
  nowMs?: number;
  enqueue?: boolean;
}

export interface PresenceWakeManualInput {
  via?: WakeManual['data']['via'];
  wakeSeq?: number;
  turn?: number;
  nowMs?: number;
  enqueue?: boolean;
}

export interface PresenceTurnEndInput {
  turn?: number;
  nowMs?: number;
  enqueue?: boolean;
  /** 本轮是否对外开口或主动在频道发言（`true` 清零沉默计数） */
  spoke?: boolean;
  /** 本轮是否纯由在场普通消息（`wakeReason === 'presence'`）唤醒 */
  wasPurePresenceWake?: boolean;
  /** 本轮在场普通消息所属会话 `sid` */
  wakeSid?: string | null;
}

interface TransitionMeta {
  callId?: string;
  wakeSeq?: number;
  turn?: number;
  nowMs?: number;
  enqueue?: boolean;
  suppressInlineNotice?: boolean;
  /** 进场/切窗后要把 `cursorSeq` 推进到的基线序号（如 `read_channel` 的 `latestSeq` 或 `speak` 的 `callSeq`） */
  advanceCursorTo?: number;
  /** 仅当 `read_channel` / `enter_channel` 同频道已读完最新历史时推进游标，避免同频道 `speak` 吞掉执行期新消息 */
  advanceCursorEvenIfSameSid?: boolean;
}

/** 规范化并校验设置对象（范围钳制 + 默认值补齐） */
export function normalizePresenceSettings(
  raw: unknown,
  fallback: Partial<PresenceSettings> = {},
): PresenceSettings {
  const rec = typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
  return {
    inChannelMaxItems: clampIntSetting(
      rec['inChannelMaxItems'],
      fallback.inChannelMaxItems ?? DEFAULT_IN_CHANNEL_MAX_ITEMS,
      MIN_IN_CHANNEL_MAX_ITEMS,
      MAX_IN_CHANNEL_MAX_ITEMS,
    ),
    outChannelMentionMaxItems: clampIntSetting(
      rec['outChannelMentionMaxItems'],
      fallback.outChannelMentionMaxItems ?? DEFAULT_OUT_CHANNEL_MENTION_MAX_ITEMS,
      MIN_OUT_CHANNEL_MENTION_MAX_ITEMS,
      MAX_OUT_CHANNEL_MENTION_MAX_ITEMS,
    ),
    ttlMinutes: clampIntSetting(
      rec['ttlMinutes'],
      fallback.ttlMinutes ?? DEFAULT_PRESENCE_TTL_MINUTES,
      MIN_PRESENCE_TTL_MINUTES,
      MAX_PRESENCE_TTL_MINUTES,
    ),
    maxSilentTurns: clampIntSetting(
      rec['maxSilentTurns'],
      fallback.maxSilentTurns ?? DEFAULT_MAX_SILENT_TURNS,
      MIN_MAX_SILENT_TURNS,
      MAX_MAX_SILENT_TURNS,
    ),
  };
}

/** 把工具回执正文与单行变更提示拼在一起（无提示时原样返回） */
export function appendPresenceInlineNotice(content: string, notice: string | null): string {
  if (notice === null || notice === '') return content;
  const trimmed = content.trimEnd();
  return trimmed === '' ? notice : `${trimmed}\n\n${notice}`;
}

/** 将 `sid` 规范化并校验为合法外部会话标识；非法或空串返回 `null` */
export function normalizeValidSid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const normalized = normalizeSid(trimmed);
  return parseSid(normalized) === null ? null : normalized;
}

/** 从规范化 `sid` 派生 `linre-presence` 可直接比对的 `{ channel, chatType, chatId }` */
export function matchOfSid(sid: string): PresenceSidMatch | null {
  const parsed = parseSid(normalizeSid(sid));
  if (parsed === null) return null;
  const channel = parsed.namespace === 'qq' ? 'qq-official' : parsed.namespace;
  return {
    channel,
    chatType: parsed.chatType,
    chatId: parsed.chatId,
  };
}

/**
 * 宿主级 Presence 状态机（单真相源）。
 */
export class PresenceStateMachine {
  private readonly sessionPath: string | null;
  private readonly settingsPaths: string[];
  private readonly defaultTtlMs: number;
  private readonly defaultMaxSilentTurns: number;
  private readonly clock: () => number;
  private readonly resolveLabel: PresenceLabelResolver | null;

  private sid: string | null = null;
  private label: string | undefined = undefined;
  private match: PresenceSidMatch | undefined = undefined;
  private enteredAtMs = 0;
  private lastActivityAtMs = 0;
  private enteredBy: PresenceEnterTrigger | undefined = undefined;
  private cursorSeq = 0;
  private mentionCursorSeq = 0;
  private silentStreak = 0;

  private cachedSettingsPath: string | null = null;
  private cachedSettingsMtimeMs = -1;
  private cachedSettings: PresenceSettings | null = null;
  private cachedSettingsHasTtlOverride = false;
  private cachedSettingsHasSilentOverride = false;
  private lastSessionMtimeMs = -1;
  private lastSessionSize = -1;

  private readonly pendingBatchEvents: PendingPresenceEvent[] = [];

  constructor(options: PresenceStateMachineOptions = {}) {
    if (options.sessionPath !== undefined && options.sessionPath !== '') {
      this.sessionPath = options.sessionPath;
    } else if (options.dataDir !== undefined && options.dataDir !== '') {
      this.sessionPath = join(options.dataDir, 'presence', 'session.json');
    } else {
      this.sessionPath = null;
    }
    this.settingsPaths = [];
    if (options.settingsPath !== undefined && options.settingsPath !== '') {
      this.settingsPaths.push(options.settingsPath);
    } else if (options.dataDir !== undefined && options.dataDir !== '') {
      this.settingsPaths.push(
        join(options.dataDir, 'plugin-data', 'linre-presence', 'settings.json'),
        join(options.dataDir, 'presence', 'settings.json'),
      );
    }
    this.defaultTtlMs = typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs > 0
      ? options.ttlMs
      : DEFAULT_PRESENCE_TTL_MS;
    this.defaultMaxSilentTurns = clampIntSetting(
      options.maxSilentTurns,
      DEFAULT_MAX_SILENT_TURNS,
      MIN_MAX_SILENT_TURNS,
      MAX_MAX_SILENT_TURNS,
    );
    this.clock = options.now ?? (() => Date.now());
    this.resolveLabel = options.resolveLabel ?? null;
  }

  /** 当前只读快照 */
  snapshot(): PresenceSnapshot {
    return {
      sid: this.sid,
      ...(this.label === undefined ? {} : { label: this.label }),
      ...(this.match === undefined ? {} : { match: { ...this.match } }),
      enteredAtMs: this.enteredAtMs,
      lastActivityAtMs: this.lastActivityAtMs,
      ...(this.enteredBy === undefined ? {} : { enteredBy: this.enteredBy }),
      cursorSeq: this.cursorSeq,
      mentionCursorSeq: this.mentionCursorSeq,
      silentStreak: this.silentStreak,
    };
  }

  /**
   * 热读取插件设置（mtime 缓存，即改即生效）。
   * 优先 `<dataDir>/plugin-data/linre-presence/settings.json`，回退 `<dataDir>/presence/settings.json`。
   */
  loadSettings(): PresenceSettings {
    const fallback: PresenceSettings = {
      inChannelMaxItems: DEFAULT_IN_CHANNEL_MAX_ITEMS,
      outChannelMentionMaxItems: DEFAULT_OUT_CHANNEL_MENTION_MAX_ITEMS,
      ttlMinutes: clampIntSetting(
        Math.round(this.defaultTtlMs / 60_000),
        DEFAULT_PRESENCE_TTL_MINUTES,
        MIN_PRESENCE_TTL_MINUTES,
        MAX_PRESENCE_TTL_MINUTES,
      ),
      maxSilentTurns: this.defaultMaxSilentTurns,
    };
    if (this.settingsPaths.length === 0) return fallback;

    let hitPath: string | null = null;
    let hitMtime = -1;
    for (const candidate of this.settingsPaths) {
      try {
        const st = statSync(candidate);
        hitPath = candidate;
        hitMtime = st.mtimeMs;
        break;
      } catch {
        // 文件不存在则看下一候选路径
      }
    }

    if (hitPath === null) {
      this.cachedSettingsPath = null;
      this.cachedSettingsMtimeMs = -1;
      this.cachedSettings = null;
      this.cachedSettingsHasTtlOverride = false;
      this.cachedSettingsHasSilentOverride = false;
      return fallback;
    }

    if (
      this.cachedSettings !== null
      && this.cachedSettingsPath === hitPath
      && this.cachedSettingsMtimeMs === hitMtime
    ) {
      return { ...this.cachedSettings };
    }

    try {
      const parsed: unknown = JSON.parse(readFileSync(hitPath, 'utf8'));
      const rec = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : {};
      const normalized = normalizePresenceSettings(rec, fallback);
      this.cachedSettingsPath = hitPath;
      this.cachedSettingsMtimeMs = hitMtime;
      this.cachedSettings = normalized;
      this.cachedSettingsHasTtlOverride = typeof rec['ttlMinutes'] === 'number' && Number.isFinite(rec['ttlMinutes']);
      this.cachedSettingsHasSilentOverride = typeof rec['maxSilentTurns'] === 'number' && Number.isFinite(rec['maxSilentTurns']);
      return { ...normalized };
    } catch {
      return fallback;
    }
  }

  /** 当前在场状态是否已超过有效 TTL */
  isExpired(nowMs?: number): boolean {
    return this.isExpiredAt(nowMs ?? this.clock());
  }

  /**
   * 同步磁盘 `session.json` 外部改动（如插件设置页「一键离场」或 `wait_messages` 推进 `cursorSeq`）。
   * 仅当文件 mtime 或 size 变化时读盘；若外部已清空在场态则返回 `true`。
   */
  syncFromDisk(): boolean {
    if (this.sessionPath === null) return false;
    let mtimeMs = -1;
    let size = -1;
    try {
      const st = statSync(this.sessionPath);
      mtimeMs = st.mtimeMs;
      size = st.size;
    } catch {
      return false;
    }
    if (mtimeMs === this.lastSessionMtimeMs && size === this.lastSessionSize) return false;
    this.lastSessionMtimeMs = mtimeMs;
    this.lastSessionSize = size;
    const disk = this.readSessionFile();
    if (disk === null) return false;
    if (disk.sid === null) {
      if (typeof disk.mentionCursorSeq === 'number' && disk.mentionCursorSeq > this.mentionCursorSeq) {
        this.mentionCursorSeq = disk.mentionCursorSeq;
      }
      if (this.sid !== null) {
        this.clearInMemory(Math.max(this.cursorSeq, disk.cursorSeq));
        return true;
      }
      if (disk.cursorSeq > this.cursorSeq) {
        this.cursorSeq = disk.cursorSeq;
      }
      return false;
    }
    if (disk.sid === this.sid) {
      if (disk.cursorSeq > this.cursorSeq) this.cursorSeq = disk.cursorSeq;
      if (typeof disk.mentionCursorSeq === 'number' && disk.mentionCursorSeq > this.mentionCursorSeq) {
        this.mentionCursorSeq = disk.mentionCursorSeq;
      }
      return false;
    }
    // 外部进程（如 linre-presence MCP）已切换至新频道：同步内存状态，避免下次 persist() 将磁盘覆盖回旧值
    this.sid = disk.sid;
    this.label = disk.label ?? this.lookupLabel(disk.sid);
    this.match = disk.match ?? matchOfSid(disk.sid) ?? undefined;
    this.enteredAtMs = disk.enteredAtMs;
    this.lastActivityAtMs = disk.lastActivityAtMs;
    this.enteredBy = disk.enteredBy;
    this.cursorSeq = disk.cursorSeq > 0 ? disk.cursorSeq : this.cursorSeq;
    if (typeof disk.mentionCursorSeq === 'number' && disk.mentionCursorSeq > this.mentionCursorSeq) {
      this.mentionCursorSeq = disk.mentionCursorSeq;
    }
    this.silentStreak = disk.silentStreak ?? 0;
    return true;
  }

  /** 仅同步磁盘上更高的游标（供 enter_channel / leave_channel 自身回执使用，避免 MCP 先写盘吞掉宿主侧迁移事件） */
  private syncCursorsFromDisk(): void {
    if (this.sessionPath === null) return;
    const disk = this.readSessionFile();
    if (disk === null) return;
    if (disk.cursorSeq > this.cursorSeq) this.cursorSeq = disk.cursorSeq;
    if (typeof disk.mentionCursorSeq === 'number' && disk.mentionCursorSeq > this.mentionCursorSeq) {
      this.mentionCursorSeq = disk.mentionCursorSeq;
    }
  }

  /** 查看当前批次队列里尚未落盘的正式模型事件 */
  peekPendingEvents(): readonly PendingPresenceEvent[] {
    return this.pendingBatchEvents.slice();
  }

  /** 取出并清空批次队列中待落盘的正式模型事件（在整批工具提交完成后调用） */
  drainPendingEvents(): PendingPresenceEvent[] {
    if (this.pendingBatchEvents.length === 0) return [];
    return this.pendingBatchEvents.splice(0, this.pendingBatchEvents.length);
  }

  /** 更新频道内事件游标并同步落盘 */
  setCursorSeq(seq: number): void {
    if (!Number.isFinite(seq) || seq < 0) return;
    const truncated = Math.trunc(seq);
    this.syncFromDisk();
    if (truncated > this.cursorSeq) {
      this.cursorSeq = truncated;
      this.persist();
    }
  }

  /** 更新频道外提及扫描游标并同步落盘 */
  setMentionCursorSeq(seq: number): void {
    if (!Number.isFinite(seq) || seq < 0) return;
    const truncated = Math.trunc(seq);
    this.syncFromDisk();
    if (truncated > this.mentionCursorSeq) {
      this.mentionCursorSeq = truncated;
      this.persist();
    }
  }

  /**
   * 进程重启恢复：优先从 EventLog 末条 `presence/*` 事件重建在场态，并同步回写 `session.json`（v2）。
   * 若磁盘上已有同 `sid` 的 `session.json`，保留其更大的 `lastActivityAtMs` 与 `cursorSeq`。
   */
  restoreFromEvents(events: readonly AppEvent[], nowMs?: number): PresenceSnapshot {
    const fallbackNow = nowMs ?? this.clock();
    const disk = this.readSessionFile();
    const latestSeq = events.length > 0 ? (events[events.length - 1]?.seq ?? 0) : 0;

    let lastIndex = -1;
    let lastPresence: PresenceEntered | PresenceLeft | null = null;
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      if (ev === undefined) continue;
      if (ev.type === 'presence/entered' || ev.type === 'presence/left') {
        lastIndex = i;
        lastPresence = ev;
        break;
      }
    }

    if (lastPresence === null || lastPresence.type === 'presence/left') {
      this.mentionCursorSeq = Math.max(latestSeq, disk?.mentionCursorSeq ?? 0);
      this.clearInMemory(Math.max(latestSeq, disk?.cursorSeq ?? 0));
      this.persist();
      return this.snapshot();
    }

    const restoredSid = normalizeValidSid(lastPresence.data.sid);
    if (restoredSid === null) {
      this.mentionCursorSeq = Math.max(latestSeq, disk?.mentionCursorSeq ?? 0);
      this.clearInMemory(Math.max(latestSeq, disk?.cursorSeq ?? 0));
      this.persist();
      return this.snapshot();
    }

    const parsedEnteredAt = Date.parse(lastPresence.ts);
    const enteredAtMs = Number.isFinite(parsedEnteredAt) ? parsedEnteredAt : fallbackNow;
    let lastActivityAtMs = enteredAtMs;

    // 扫描末条 presence/entered 之后可能续活的同频道本人动作（只增不减；被动 wake/channel 不续活）
    for (let i = lastIndex + 1; i < events.length; i += 1) {
      const ev = events[i];
      if (ev === undefined) continue;
      const evTs = Date.parse(ev.ts);
      if (!Number.isFinite(evTs) || evTs <= lastActivityAtMs) continue;
      if (ev.type === 'speak/sent' && ev.data.sid !== undefined) {
        if (normalizeValidSid(ev.data.sid) === restoredSid) lastActivityAtMs = evTs;
      } else if (ev.type === 'channel/read') {
        if (normalizeValidSid(ev.data.sid) === restoredSid) lastActivityAtMs = evTs;
      }
    }

    if (disk !== null && disk.sid === restoredSid) {
      if (Number.isFinite(disk.lastActivityAtMs) && disk.lastActivityAtMs > lastActivityAtMs) {
        lastActivityAtMs = disk.lastActivityAtMs;
      }
    }

    const resolvedLabel = this.lookupLabel(restoredSid) ?? nonEmptyString(lastPresence.data.label);
    const match = matchOfSid(restoredSid) ?? undefined;
    const cursorSeq = Math.max(
      latestSeq,
      lastPresence.seq,
      disk !== null && disk.sid === restoredSid ? disk.cursorSeq : 0,
    );
    const mentionCursorSeq = Math.max(latestSeq, disk?.mentionCursorSeq ?? 0);

    this.sid = restoredSid;
    this.label = resolvedLabel;
    this.match = match;
    this.enteredAtMs = enteredAtMs;
    this.lastActivityAtMs = lastActivityAtMs;
    this.enteredBy = lastPresence.data.trigger;
    this.cursorSeq = cursorSeq;
    this.mentionCursorSeq = mentionCursorSeq;
    this.silentStreak = 0;
    this.persist();
    return this.snapshot();
  }

  /**
   * 处理一次工具调用回执（Native `agent-loop.ts`、AGY `turn-engine.ts` 与 `presence-hook.ts` 共用）。
   * 默认仅 `status === 'ok' && !isError` 生效；唯一例外是显式 `leave_channel` 失败时宿主侧执行兜底离场，
   * 避免外部 `linre-presence` MCP 崩溃或超时导致宿主死扛不退场、引发无限 presence 唤醒循环。
   */
  afterToolResult(input: PresenceToolInput): PresenceTransitionResult {
    const args = parseArgsRecord(input.args);
    // 1. 先识别 Presence 插件工具：若是即将直接结算的 enter_channel / leave_channel 自身回执，
    //    MCP 子进程通常已提前写盘 session.json，此处只同步游标而不提前覆盖内存 sid，
    //    避免宿主误判“状态未变”而吞掉 presence/entered 或 presence/left 正式事件。
    const presenceTool = extractPresencePluginTool(input.toolName, args);
    const isSelfManagedTransition = presenceTool?.action === 'leave_channel'
      || (presenceTool?.action === 'enter_channel' && input.status === 'ok' && input.isError !== true);
    if (isSelfManagedTransition) {
      this.syncCursorsFromDisk();
    } else {
      this.syncFromDisk();
    }

    const nowMs = input.nowMs ?? this.clock();
    const enqueue = input.enqueue ?? true;

    const baselineSeq = typeof input.callSeq === 'number' && Number.isFinite(input.callSeq) && input.callSeq > 0
      ? Math.trunc(input.callSeq)
      : (typeof input.latestSeq === 'number' && Number.isFinite(input.latestSeq) && input.latestSeq > 0
        ? Math.trunc(input.latestSeq)
        : undefined);
    const latestSeq = typeof input.latestSeq === 'number' && Number.isFinite(input.latestSeq) && input.latestSeq > 0
      ? Math.trunc(input.latestSeq)
      : undefined;

    const meta: TransitionMeta = {
      nowMs,
      enqueue,
      ...(input.callId === undefined ? {} : { callId: input.callId }),
      ...(input.turn === undefined ? {} : { turn: input.turn }),
      ...(baselineSeq === undefined ? {} : { advanceCursorTo: baselineSeq }),
    };

    if (input.status !== 'ok' || input.isError === true) {
      // 显式离场意图即使 MCP 进程异常失败，宿主作为单一真相源仍必须执行兜底退场
      if (presenceTool?.action === 'leave_channel') {
        const res = this.leaveChannel('explicit', 'leave_channel', {
          ...meta,
          suppressInlineNotice: false,
        });
        if (res.changed && res.inlineNotice !== null) {
          return {
            ...res,
            inlineNotice: `${res.inlineNotice}（外部 presence 工具调用失败，宿主已兜底离场）`,
          };
        }
        return res;
      }
      return this.noChange();
    }

    if (presenceTool !== null) {
      if (presenceTool.action === 'enter_channel') {
        const targetSid = normalizeValidSid(presenceTool.params['sid']);
        if (targetSid === null) return this.noChange();
        return this.enterChannel(targetSid, 'enter_channel', {
          ...meta,
          suppressInlineNotice: true,
          ...(latestSeq === undefined ? {} : { advanceCursorTo: latestSeq }),
          advanceCursorEvenIfSameSid: true,
        });
      }
      if (presenceTool.action === 'leave_channel') {
        return this.leaveChannel('explicit', 'leave_channel', {
          ...meta,
          suppressInlineNotice: true,
        });
      }
      if (presenceTool.action === 'wait_messages') {
        return this.touchWaitMessages(meta);
      }
    }

    // 2. read_channel(sid)：仅当 args.sid 合法非空时进场/切换；无 sid 列会话簿不触发
    if (input.toolName === 'read_channel') {
      const targetSid = normalizeValidSid(args['sid']);
      if (targetSid === null) return this.noChange();
      return this.enterChannel(targetSid, 'read_channel', {
        ...meta,
        ...(latestSeq === undefined ? {} : { advanceCursorTo: latestSeq }),
        advanceCursorEvenIfSameSid: true,
      });
    }

    // 3. speak / report / send_media：优先 args.to，否则回落本轮外部回投目标；纯本机或全失败不触发
    if (input.toolName === 'speak' || input.toolName === 'report' || input.toolName === 'send_media') {
      if (input.imFailed === true) return this.noChange();
      if ((input.toolName === 'speak' || input.toolName === 'report') && isExternalDeliveryAllFailed(input.content)) {
        return this.noChange();
      }
      const targetSid = normalizeValidSid(args['to']) ?? normalizeValidSid(input.fallbackReplyTarget);
      if (targetSid === null) return this.noChange();
      return this.enterChannel(targetSid, input.toolName, meta);
    }

    // 4. linre-onebot / onebot MCP 涉群/私聊动作（复用 self-action.ts 的解包器）
    const onebotCall = extractOneBotMcpCall(input.toolName, args);
    if (onebotCall !== null) {
      if (isOneBotBusinessFailed(input.content)) return this.noChange();
      const extracted = extractOneBotActionTarget(onebotCall.tool, onebotCall.params);
      if (extracted === null || extracted.sid === null) return this.noChange();
      const targetSid = normalizeValidSid(extracted.sid);
      if (targetSid === null) return this.noChange();
      return this.enterChannel(targetSid, 'linre-onebot', meta);
    }

    return this.noChange();
  }

  /**
   * 处理 `wake/channel` 外部通道唤醒：
   * **提及不切频道**——任何被动 `wake/channel`（被 @ / 关键词提及 / 回复 / 私聊弹窗 / 在场围观）
   * 均不进入也不切换当前停留窗口；仅当当前已在同一频道且收到非围观的真实点名时清零 `silentStreak`。
   */
  onWakeChannel(input: PresenceWakeChannelInput): PresenceTransitionResult {
    this.syncFromDisk();
    const nowMs = input.nowMs ?? this.clock();
    if (this.sid === null || this.isExpiredAt(nowMs)) return this.noChange();
    const targetSid = normalizeValidSid(sidOf(input.channel, input.chatType, input.chatId));
    if (targetSid === this.sid && input.wakeReason !== 'presence' && this.silentStreak !== 0) {
      this.silentStreak = 0;
      this.persist();
    }
    return this.noChange();
  }

  /**
   * 处理 `wake/manual` 唤醒：
   * 仅当 `via === undefined`（用户桌面直聊）触发离场；
   * `via` 为 `'compact' | 'restart' | 'dream' | 'mcp' | 'compact-soon' | 'self-organize' | 'system'`
   * 等系统通报绝不踢出外部频道。
   */
  onWakeManual(input: PresenceWakeManualInput): PresenceTransitionResult {
    this.syncFromDisk();
    if (input.via !== undefined) {
      return this.noChange();
    }
    const nowMs = input.nowMs ?? this.clock();
    const enqueue = input.enqueue ?? false;
    if (this.sid === null) return this.noChange();

    // 任意新动作判定前先惰性检查 TTL：若早已超时，如实落 ttl_expired 而非 manual_wake
    if (this.isExpiredAt(nowMs)) {
      return this.expireCurrent(nowMs, {
        enqueue,
        ...(input.wakeSeq === undefined ? {} : { wakeSeq: input.wakeSeq }),
        ...(input.turn === undefined ? {} : { turn: input.turn }),
      });
    }

    return this.leaveChannel('manual_wake', 'wake/manual', {
      nowMs,
      enqueue,
      ...(input.wakeSeq === undefined ? {} : { wakeSeq: input.wakeSeq }),
      ...(input.turn === undefined ? {} : { turn: input.turn }),
    });
  }

  /**
   * 回合结束结算：
   * - 普通回合（或无参调用）：保持在场不退出，且不刷新 `lastActivityAtMs`；
   * - 本轮开口（`spoke === true`）：清零 `silentStreak`；
   * - 纯在场普通消息唤醒且未开口（`wasPurePresenceWake === true && spoke === false`）：
   *   递增 `silentStreak`，达到 `maxSilentTurns`（默认 3，0 = 关闭）时自动离场（`reason: 'idle_silent'`）。
   */
  onTurnEnd(input?: PresenceTurnEndInput): PresenceTransitionResult {
    this.syncFromDisk();
    if (this.sid === null || input === undefined) {
      return this.noChange();
    }
    const nowMs = input.nowMs ?? this.clock();
    const enqueue = input.enqueue ?? false;

    if (input.spoke === true) {
      if (this.silentStreak !== 0) {
        this.silentStreak = 0;
        this.persist();
      }
      return this.noChange();
    }

    if (input.wasPurePresenceWake !== true || input.spoke !== false) {
      return this.noChange();
    }

    if (input.wakeSid !== undefined && input.wakeSid !== null) {
      const normalizedWakeSid = normalizeValidSid(input.wakeSid);
      if (normalizedWakeSid !== null && normalizedWakeSid !== this.sid) {
        return this.noChange();
      }
    }

    if (this.isExpiredAt(nowMs)) {
      return this.expireCurrent(nowMs, {
        enqueue,
        ...(input.turn === undefined ? {} : { turn: input.turn }),
      });
    }

    const maxSilentTurns = this.effectiveMaxSilentTurns();
    if (maxSilentTurns <= 0) {
      return this.noChange();
    }

    this.silentStreak += 1;
    if (this.silentStreak < maxSilentTurns) {
      this.persist();
      return this.noChange();
    }

    const prevSid = this.sid;
    const prevLabel = this.label;
    const streak = this.silentStreak;
    const leftEvent: PendingPresenceEvent = {
      type: 'presence/left',
      visibility: 'model',
      data: {
        sid: prevSid,
        ...(prevLabel === undefined ? {} : { label: prevLabel }),
        reason: 'idle_silent',
        trigger: 'idle_silent',
        silentStreak: streak,
        ...(input.turn === undefined ? {} : { turn: input.turn }),
      },
    };

    this.clearInMemory(this.cursorSeq);
    this.persist();

    const events: PendingPresenceEvent[] = [leftEvent];
    if (enqueue) this.pendingBatchEvents.push(...events);
    return {
      changed: true,
      events,
      inlineNotice: null,
      state: this.snapshot(),
    };
  }

  /**
   * TTL 超时巡检（空闲拍或任意新动作判定前调用）。
   */
  checkTtl(
    nowMs?: number,
    options?: { turn?: number; enqueue?: boolean },
  ): PresenceTransitionResult {
    this.syncFromDisk();
    const at = nowMs ?? this.clock();
    if (this.sid === null || !this.isExpiredAt(at)) {
      return this.noChange();
    }
    return this.expireCurrent(at, {
      enqueue: options?.enqueue ?? false,
      ...(options?.turn === undefined ? {} : { turn: options.turn }),
    });
  }

  // ──────────────────────────── 核心状态迁移 ────────────────────────────

  private enterChannel(
    nextSid: string,
    trigger: PresenceEnterTrigger,
    meta: TransitionMeta,
  ): PresenceTransitionResult {
    const nowMs = meta.nowMs ?? this.clock();
    const enqueue = meta.enqueue ?? true;
    const nextLabel = this.lookupLabel(nextSid);
    const nextMatch = matchOfSid(nextSid) ?? undefined;

    // 情况 A：当前已在场但已超过 TTL → 先落 ttl_expired 离场，再重新进场
    if (this.sid !== null && this.isExpiredAt(nowMs)) {
      const prevSid = this.sid;
      const prevLabel = this.label;
      const idleMs = Math.max(0, nowMs - this.lastActivityAtMs);

      const leftEvent: PendingPresenceEvent = {
        type: 'presence/left',
        visibility: 'model',
        data: {
          sid: prevSid,
          ...(prevLabel === undefined ? {} : { label: prevLabel }),
          reason: 'ttl_expired',
          trigger: 'ttl_expired',
          idleMs,
          ...(meta.callId === undefined ? {} : { callId: meta.callId }),
          ...(meta.wakeSeq === undefined ? {} : { wakeSeq: meta.wakeSeq }),
          ...(meta.turn === undefined ? {} : { turn: meta.turn }),
        },
      };

      const enteredEvent: PendingPresenceEvent = {
        type: 'presence/entered',
        visibility: 'model',
        data: {
          sid: nextSid,
          ...(nextLabel === undefined ? {} : { label: nextLabel }),
          trigger,
          ...(meta.callId === undefined ? {} : { callId: meta.callId }),
          ...(meta.wakeSeq === undefined ? {} : { wakeSeq: meta.wakeSeq }),
          ...(meta.turn === undefined ? {} : { turn: meta.turn }),
        },
      };

      this.setInMemory(nextSid, nextLabel, nextMatch, nowMs, trigger, prevSid === nextSid, meta.advanceCursorTo);
      this.persist();

      const events: PendingPresenceEvent[] = [leftEvent, enteredEvent];
      if (enqueue) this.pendingBatchEvents.push(...events);
      const inlineNotice = meta.suppressInlineNotice === true
        ? null
        : `[频道状态] 已进入 ${displayOf(nextSid, nextLabel)}`;
      return { changed: true, events, inlineNotice, state: this.snapshot() };
    }

    // 情况 B：当前已在同一频道且未超 TTL → 严格幂等（刷新 lastActivityAtMs、清零沉默计数）
    if (this.sid === nextSid) {
      this.lastActivityAtMs = nowMs;
      if (this.enteredAtMs > nowMs) this.enteredAtMs = nowMs;
      this.silentStreak = 0;
      if (nextLabel !== undefined) this.label = nextLabel;
      if (nextMatch !== undefined) this.match = nextMatch;
      if (
        meta.advanceCursorEvenIfSameSid === true
        && meta.advanceCursorTo !== undefined
        && meta.advanceCursorTo > this.cursorSeq
      ) {
        this.cursorSeq = meta.advanceCursorTo;
      }
      this.persist();
      return this.noChange();
    }

    // 情况 C：跨频道切换 → 原子产出 [presence/left(switched, toSid), presence/entered(fromSid)]
    if (this.sid !== null) {
      const prevSid = this.sid;
      const prevLabel = this.label;

      const leftEvent: PendingPresenceEvent = {
        type: 'presence/left',
        visibility: 'model',
        data: {
          sid: prevSid,
          ...(prevLabel === undefined ? {} : { label: prevLabel }),
          reason: 'switched',
          trigger,
          toSid: nextSid,
          ...(meta.callId === undefined ? {} : { callId: meta.callId }),
          ...(meta.wakeSeq === undefined ? {} : { wakeSeq: meta.wakeSeq }),
          ...(meta.turn === undefined ? {} : { turn: meta.turn }),
        },
      };

      const enteredEvent: PendingPresenceEvent = {
        type: 'presence/entered',
        visibility: 'model',
        data: {
          sid: nextSid,
          ...(nextLabel === undefined ? {} : { label: nextLabel }),
          trigger,
          fromSid: prevSid,
          ...(meta.callId === undefined ? {} : { callId: meta.callId }),
          ...(meta.wakeSeq === undefined ? {} : { wakeSeq: meta.wakeSeq }),
          ...(meta.turn === undefined ? {} : { turn: meta.turn }),
        },
      };

      this.setInMemory(nextSid, nextLabel, nextMatch, nowMs, trigger, false, meta.advanceCursorTo);
      this.persist();

      const events: PendingPresenceEvent[] = [leftEvent, enteredEvent];
      if (enqueue) this.pendingBatchEvents.push(...events);
      const inlineNotice = meta.suppressInlineNotice === true
        ? null
        : `[频道状态] 已离开 ${displayOf(prevSid, prevLabel)}，切换进入 ${displayOf(nextSid, nextLabel)}`;
      return { changed: true, events, inlineNotice, state: this.snapshot() };
    }

    // 情况 D：原本空闲 → 首次进场
    const enteredEvent: PendingPresenceEvent = {
      type: 'presence/entered',
      visibility: 'model',
      data: {
        sid: nextSid,
        ...(nextLabel === undefined ? {} : { label: nextLabel }),
        trigger,
        ...(meta.callId === undefined ? {} : { callId: meta.callId }),
        ...(meta.wakeSeq === undefined ? {} : { wakeSeq: meta.wakeSeq }),
        ...(meta.turn === undefined ? {} : { turn: meta.turn }),
      },
    };

    this.setInMemory(nextSid, nextLabel, nextMatch, nowMs, trigger, false, meta.advanceCursorTo);
    this.persist();

    const events: PendingPresenceEvent[] = [enteredEvent];
    if (enqueue) this.pendingBatchEvents.push(...events);
    const inlineNotice = meta.suppressInlineNotice === true
      ? null
      : `[频道状态] 已进入 ${displayOf(nextSid, nextLabel)}`;
    return { changed: true, events, inlineNotice, state: this.snapshot() };
  }

  private leaveChannel(
    reason: 'explicit' | 'manual_wake',
    trigger: 'leave_channel' | 'wake/manual',
    meta: TransitionMeta,
  ): PresenceTransitionResult {
    if (this.sid === null) return this.noChange();
    const prevSid = this.sid;
    const prevLabel = this.label;
    const enqueue = meta.enqueue ?? true;

    const leftEvent: PendingPresenceEvent = {
      type: 'presence/left',
      visibility: 'model',
      data: {
        sid: prevSid,
        ...(prevLabel === undefined ? {} : { label: prevLabel }),
        reason,
        trigger,
        ...(meta.callId === undefined ? {} : { callId: meta.callId }),
        ...(meta.wakeSeq === undefined ? {} : { wakeSeq: meta.wakeSeq }),
        ...(meta.turn === undefined ? {} : { turn: meta.turn }),
      },
    };

    this.clearInMemory(this.cursorSeq);
    this.persist();

    const events: PendingPresenceEvent[] = [leftEvent];
    if (enqueue) this.pendingBatchEvents.push(...events);
    const inlineNotice = meta.suppressInlineNotice === true
      ? null
      : `[频道状态] 已离开 ${displayOf(prevSid, prevLabel)}`;
    return { changed: true, events, inlineNotice, state: this.snapshot() };
  }

  private touchWaitMessages(meta: TransitionMeta): PresenceTransitionResult {
    const nowMs = meta.nowMs ?? this.clock();
    if (this.sid === null) return this.noChange();
    if (this.isExpiredAt(nowMs)) {
      return this.expireCurrent(nowMs, meta);
    }
    this.lastActivityAtMs = nowMs;
    if (this.enteredAtMs > nowMs) this.enteredAtMs = nowMs;
    this.silentStreak = 0;
    this.persist();
    return this.noChange();
  }

  private expireCurrent(nowMs: number, meta: TransitionMeta): PresenceTransitionResult {
    if (this.sid === null) return this.noChange();
    const prevSid = this.sid;
    const prevLabel = this.label;
    const idleMs = Math.max(0, nowMs - this.lastActivityAtMs);
    const enqueue = meta.enqueue ?? false;

    const leftEvent: PendingPresenceEvent = {
      type: 'presence/left',
      visibility: 'model',
      data: {
        sid: prevSid,
        ...(prevLabel === undefined ? {} : { label: prevLabel }),
        reason: 'ttl_expired',
        trigger: 'ttl_expired',
        idleMs,
        ...(meta.callId === undefined ? {} : { callId: meta.callId }),
        ...(meta.wakeSeq === undefined ? {} : { wakeSeq: meta.wakeSeq }),
        ...(meta.turn === undefined ? {} : { turn: meta.turn }),
      },
    };

    this.clearInMemory(this.cursorSeq);
    this.persist();

    const events: PendingPresenceEvent[] = [leftEvent];
    if (enqueue) this.pendingBatchEvents.push(...events);
    const inlineNotice = meta.suppressInlineNotice === true
      ? null
      : `[频道状态] 已离开 ${displayOf(prevSid, prevLabel)}（超时自动离场）`;
    return { changed: true, events, inlineNotice, state: this.snapshot() };
  }

  private effectiveTtlMs(): number {
    const settings = this.loadSettings();
    return this.cachedSettingsHasTtlOverride
      ? settings.ttlMinutes * 60_000
      : this.defaultTtlMs;
  }

  private effectiveMaxSilentTurns(): number {
    const settings = this.loadSettings();
    return this.cachedSettingsHasSilentOverride
      ? settings.maxSilentTurns
      : this.defaultMaxSilentTurns;
  }

  private isExpiredAt(nowMs: number): boolean {
    return this.sid !== null && nowMs - this.lastActivityAtMs > this.effectiveTtlMs();
  }

  private setInMemory(
    sid: string,
    label: string | undefined,
    match: PresenceSidMatch | undefined,
    nowMs: number,
    trigger: PresenceEnterTrigger,
    keepCursor: boolean,
    advanceCursorTo?: number,
  ): void {
    this.sid = sid;
    this.label = label;
    this.match = match;
    this.enteredAtMs = nowMs;
    this.lastActivityAtMs = nowMs;
    this.enteredBy = trigger;
    this.silentStreak = 0;
    if (!keepCursor) {
      const disk = this.readSessionFile();
      const baseCursor = disk !== null && disk.sid === sid ? disk.cursorSeq : 0;
      this.cursorSeq = advanceCursorTo !== undefined ? Math.max(baseCursor, advanceCursorTo) : baseCursor;
    } else if (advanceCursorTo !== undefined && advanceCursorTo > this.cursorSeq) {
      this.cursorSeq = advanceCursorTo;
    }
    if (this.mentionCursorSeq === 0 && advanceCursorTo !== undefined && advanceCursorTo > 0) {
      this.mentionCursorSeq = advanceCursorTo;
    }
  }

  private clearInMemory(cursorSeq: number): void {
    this.sid = null;
    this.label = undefined;
    this.match = undefined;
    this.enteredAtMs = 0;
    this.lastActivityAtMs = 0;
    this.enteredBy = undefined;
    this.cursorSeq = cursorSeq;
    this.silentStreak = 0;
  }

  private noChange(): PresenceTransitionResult {
    return {
      changed: false,
      events: [],
      inlineNotice: null,
      state: this.snapshot(),
    };
  }

  private lookupLabel(sid: string): string | undefined {
    if (this.resolveLabel === null) return undefined;
    try {
      const raw = this.resolveLabel(sid);
      return nonEmptyString(raw);
    } catch {
      return undefined;
    }
  }

  // ──────────────────────────── session.json (v2) 持久化 ────────────────────────────

  private readSessionFile(): PresenceSessionFile | null {
    if (this.sessionPath === null) return null;
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.sessionPath, 'utf8'));
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
      const rec = parsed as Record<string, unknown>;
      const sid = typeof rec['sid'] === 'string' && rec['sid'] !== '' ? rec['sid'] : null;
      const enteredAtMs = typeof rec['enteredAtMs'] === 'number' && Number.isFinite(rec['enteredAtMs'])
        ? rec['enteredAtMs']
        : 0;
      const lastActivityAtMs = typeof rec['lastActivityAtMs'] === 'number' && Number.isFinite(rec['lastActivityAtMs'])
        ? rec['lastActivityAtMs']
        : enteredAtMs;
      const cursorSeq = typeof rec['cursorSeq'] === 'number' && Number.isFinite(rec['cursorSeq'])
        ? rec['cursorSeq']
        : 0;
      const mentionCursorSeq = typeof rec['mentionCursorSeq'] === 'number' && Number.isFinite(rec['mentionCursorSeq'])
        ? rec['mentionCursorSeq']
        : 0;
      const silentStreak = typeof rec['silentStreak'] === 'number' && Number.isFinite(rec['silentStreak']) && rec['silentStreak'] >= 0
        ? Math.trunc(rec['silentStreak'])
        : 0;
      return {
        version: PRESENCE_SESSION_VERSION,
        sid,
        enteredAtMs,
        lastActivityAtMs,
        cursorSeq,
        mentionCursorSeq,
        silentStreak,
      };
    } catch {
      return null;
    }
  }

  private persist(): void {
    if (this.sessionPath === null) return;
    const sessionPath = this.sessionPath;
    try {
      withSessionFileLockSync(sessionPath, () => {
        // 持锁期间读取最新磁盘，若同一频道的 cursorSeq 已被 linre-presence 的 wait_messages 推进，保留较大值避免回退
        const disk = this.readSessionFile();
        if (disk !== null && this.sid !== null && disk.sid === this.sid && disk.cursorSeq > this.cursorSeq) {
          this.cursorSeq = disk.cursorSeq;
        }
        if (disk !== null && typeof disk.mentionCursorSeq === 'number' && disk.mentionCursorSeq > this.mentionCursorSeq) {
          this.mentionCursorSeq = disk.mentionCursorSeq;
        }

        const payload: PresenceSessionFile = {
          version: PRESENCE_SESSION_VERSION,
          sid: this.sid,
          ...(this.label === undefined ? {} : { label: this.label }),
          ...(this.match === undefined ? {} : { match: this.match }),
          enteredAtMs: this.enteredAtMs,
          lastActivityAtMs: this.lastActivityAtMs,
          ...(this.enteredBy === undefined ? {} : { enteredBy: this.enteredBy }),
          cursorSeq: this.cursorSeq,
          mentionCursorSeq: this.mentionCursorSeq,
          silentStreak: this.silentStreak,
        };

        atomicWriteFileSync(sessionPath, JSON.stringify(payload));
        try {
          const st = statSync(sessionPath);
          this.lastSessionMtimeMs = st.mtimeMs;
          this.lastSessionSize = st.size;
        } catch {
          // 忽略 mtime / size 记录失败
        }
      });
    } catch {
      // 持久化失败不阻塞状态机主路径
    }
  }
}

// ──────────────────────────── 纯辅助函数 ────────────────────────────

function clampIntSetting(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(raw)));
}

function displayOf(sid: string, label: string | undefined): string {
  return label !== undefined && label !== '' ? `${label}（${sid}）` : sid;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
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

const PRESENCE_PLUGIN_PREFIX = 'plugin__linre-presence__';
const PRESENCE_ACTIONS = new Set(['enter_channel', 'leave_channel', 'wait_messages']);

function extractPresencePluginTool(
  toolName: string,
  args: Record<string, unknown>,
): { action: 'enter_channel' | 'leave_channel' | 'wait_messages'; params: Record<string, unknown> } | null {
  if (toolName.startsWith(PRESENCE_PLUGIN_PREFIX)) {
    const action = toolName.slice(PRESENCE_PLUGIN_PREFIX.length);
    if (PRESENCE_ACTIONS.has(action)) {
      return { action: action as 'enter_channel' | 'leave_channel' | 'wait_messages', params: args };
    }
  }
  if (PRESENCE_ACTIONS.has(toolName)) {
    return { action: toolName as 'enter_channel' | 'leave_channel' | 'wait_messages', params: args };
  }
  if (toolName === 'mcp') {
    const server = typeof args['server'] === 'string' ? args['server'].trim() : '';
    const tool = typeof args['tool'] === 'string' ? args['tool'].trim() : '';
    if (
      (server === 'linre-presence__presence' || server === 'linre-presence')
      && PRESENCE_ACTIONS.has(tool)
    ) {
      return {
        action: tool as 'enter_channel' | 'leave_channel' | 'wait_messages',
        params: parseArgsRecord(args['args']),
      };
    }
  }
  return null;
}

const ONEBOT_PLUGIN_PREFIX = 'plugin__linre-onebot__';

function extractOneBotMcpCall(
  toolName: string,
  args: Record<string, unknown>,
): { tool: string; params: Record<string, unknown> } | null {
  if (toolName === 'mcp') {
    const server = typeof args['server'] === 'string' ? args['server'].trim() : '';
    const tool = typeof args['tool'] === 'string' ? args['tool'].trim() : '';
    if (server !== '' && tool !== '' && channelOfServer(server) === 'onebot') {
      return { tool, params: parseArgsRecord(args['args']) };
    }
    return null;
  }
  if (toolName.startsWith(ONEBOT_PLUGIN_PREFIX)) {
    const tool = toolName.slice(ONEBOT_PLUGIN_PREFIX.length).trim();
    if (tool !== '') return { tool, params: args };
  }
  return null;
}

/**
 * 识别 `speak` / `report` 外部投递全失败（单一真源：`PresenceStateMachine`、`PresenceHook`、`AgyTurnEngine` 共用）：
 * - 整段以 `表情包未发送：` 开头 → `true`
 * - 逐行 `trim()` 并剥离可选列表前缀 `- `（`admin.ts` 固定输出 `- 失败，...` 且 `status === 'ok'`）：
 *   任意行以 `失败，` 开头且不含 `已发出 `（或含 `已发出 0 条`）→ `true`
 */
export function isExternalDeliveryAllFailed(content: string | undefined): boolean {
  if (typeof content !== 'string' || content.trim() === '') return false;
  const trimmed = content.trim();
  if (trimmed.startsWith('表情包未发送：')) return true;
  for (const rawLine of trimmed.split(/\r?\n/u)) {
    const line = rawLine.trim().replace(/^-\s*/u, '');
    if (line.startsWith('失败，') && (!line.includes('已发出 ') || line.includes('已发出 0 条'))) {
      return true;
    }
  }
  return false;
}

/** 识别 OneBot MCP 协议通了但业务层返回 `ok: false` / `status: 'failed'` 的失败回执 */
export function isOneBotBusinessFailed(content: string | undefined): boolean {
  if (typeof content !== 'string' || content.trim() === '') return false;
  try {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
    const rec = parsed as Record<string, unknown>;
    if (rec['ok'] === false) return true;
    if (rec['status'] === 'failed') return true;
    return false;
  } catch {
    return false;
  }
}

// ──────────────────── 跨进程文件锁与原子写入（与 linre-presence/server.mjs 同协议） ────────────────────

const SESSION_LOCK_RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const SESSION_SYNC_SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  const wait = Math.max(0, Math.trunc(ms));
  if (wait <= 0) return;
  Atomics.wait(SESSION_SYNC_SLEEP_ARRAY, 0, 0, wait);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function parseSessionLockMeta(raw: string): { pid: number; token: string; createdAt: number; host: string } | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null) {
      const rec = parsed as Record<string, unknown>;
      return {
        pid: typeof rec['pid'] === 'number' && Number.isInteger(rec['pid']) ? rec['pid'] : -1,
        token: typeof rec['token'] === 'string' ? rec['token'] : '',
        createdAt: typeof rec['createdAt'] === 'number' && Number.isFinite(rec['createdAt']) ? rec['createdAt'] : 0,
        host: typeof rec['host'] === 'string' ? rec['host'] : '',
      };
    }
  } catch {
    // 另一进程可能刚 open('wx') 尚未写完
  }
  return null;
}

function isLockPathSymlinkSync(lockPath: string): boolean {
  try {
    return lstatSync(lockPath).isSymbolicLink();
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    return true;
  }
}

function tryEvictStaleSessionLockSync(lockPath: string): boolean {
  if (isLockPathSymlinkSync(lockPath)) return false;
  const graveyard = `${lockPath}.stale-${process.pid}-${randomUUID().slice(0, 8)}`;
  try {
    renameSync(lockPath, graveyard);
    try { unlinkSync(graveyard); } catch { /* 清理失败无害 */ }
    return true;
  } catch {
    return false;
  }
}

/**
 * 与 `linre-presence` 插件共享 `<dataDir>/presence/session.json.lock` 互斥锁协议：
 * `openSync('wx')` + `{ pid, token, createdAt, host }` + 15s mtime / 400ms dead-PID 破锁 + token 校验释放。
 */
function withSessionFileLockSync<T>(targetPath: string, fn: () => T): T {
  const absTarget = resolve(targetPath);
  const lockPath = `${absTarget}.lock`;
  const timeoutMs = 4_000;
  const staleMs = 15_000;
  const deadPidGraceMs = 400;
  const initialDelayMs = 15;
  const maxDelayMs = 150;

  mkdirSync(dirname(lockPath), { recursive: true });
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;

  while (true) {
    if (isLockPathSymlinkSync(lockPath)) {
      throw new Error(`拒绝操作符号链接锁路径：${lockPath}`);
    }
    let fd = -1;
    try {
      fd = openSync(lockPath, 'wx', 0o600);
      const buf = Buffer.from(JSON.stringify({
        pid: process.pid,
        token,
        createdAt: Date.now(),
        host: hostname(),
      }), 'utf8');
      writeSync(fd, buf, 0, buf.length);
      closeSync(fd);
      fd = -1;

      try {
        return fn();
      } finally {
        try {
          if (!isLockPathSymlinkSync(lockPath)) {
            const current = parseSessionLockMeta(readFileSync(lockPath, 'utf8'));
            if (current !== null && current.token === token) {
              unlinkSync(lockPath);
            }
          }
        } catch {
          // 锁已被移除或过期接管
        }
      }
    } catch (err) {
      if (fd >= 0) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
      const code = (err as NodeJS.ErrnoException)?.code ?? '';
      if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EACCES') {
        throw err;
      }

      try {
        const st = lstatSync(lockPath);
        if (st.isSymbolicLink()) {
          throw new Error(`拒绝操作符号链接锁路径：${lockPath}`);
        }
        let meta: { pid: number; token: string; createdAt: number; host: string } | null = null;
        try {
          meta = parseSessionLockMeta(readFileSync(lockPath, 'utf8'));
        } catch {
          meta = null;
        }
        const nowMs = Date.now();
        const ageByMtime = Math.max(0, nowMs - st.mtimeMs);
        const sameHost = meta === null || meta.host === '' || meta.host === hostname();
        const ageByCreated = meta !== null && meta.createdAt > 0 ? Math.max(0, nowMs - meta.createdAt) : ageByMtime;
        const stale = ageByMtime >= staleMs
          || (meta !== null && meta.pid > 0 && sameHost && ageByCreated >= deadPidGraceMs && !isProcessAlive(meta.pid))
          || (meta === null && ageByMtime >= Math.max(deadPidGraceMs * 2, 1_500));
        if (stale && tryEvictStaleSessionLockSync(lockPath)) {
          continue;
        }
      } catch (statErr) {
        if (statErr instanceof Error && statErr.message.includes('符号链接')) throw statErr;
        // 间隙中锁已释放，立即重试
        continue;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`获取 session.json 文件锁超时（>${timeoutMs}ms）：${lockPath}`);
      }
      const exp = Math.min(maxDelayMs, initialDelayMs * (1.6 ** attempt));
      const jitter = 0.75 + Math.random() * 0.5;
      const delay = Math.min(remaining, Math.max(5, Math.round(exp * jitter)));
      attempt += 1;
      sleepSync(delay);
    }
  }
}

/** 唯一临时文件 + fsync + Windows EPERM/EACCES/EBUSY 退避重试 rename，绝不降级裸直写 */
function atomicWriteFileSync(targetPath: string, content: string): void {
  const absTarget = resolve(targetPath);
  const dir = dirname(absTarget);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`);
  const buf = Buffer.from(content, 'utf8');
  let fd = -1;
  try {
    fd = openSync(tmpPath, 'wx', 0o600);
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    try {
      fsyncSync(fd);
    } catch {
      // 部分虚拟文件系统不支持 fsync，忽略降级
    }
    closeSync(fd);
    fd = -1;

    const maxRetries = 6;
    const baseDelayMs = 15;
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      try {
        renameSync(tmpPath, absTarget);
        return;
      } catch (err) {
        lastErr = err;
        const code = (err as NodeJS.ErrnoException)?.code ?? '';
        if (!SESSION_LOCK_RETRYABLE_RENAME_CODES.has(code) || attempt === maxRetries - 1) {
          throw err;
        }
        sleepSync(Math.min(300, baseDelayMs * (2 ** attempt)));
      }
    }
    throw lastErr;
  } catch (err) {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      /* ignore */
    }
    throw err;
  }
}
