/**
 * 紧急通知（2026-12-16）：把少数“必须有人知道”的告警直接送到外部会话。
 *
 * 与 `alert/notifier.ts` 的分工：
 *   - notifier 继续负责告警文件、webhook、`alarm/sent` 与 30 分钟指纹限流；
 *   - 本模块只负责 **少数紧急类别** 的外部会话投递：
 *       · 主人：模型余额不足（budget-exhausted / model-balance）、模型连续失败（model-failure）；
 *       · 被拉黑的会话本身：拉黑时通知一次；之后对方每发来一条消息，框架自动反射同一条
 *         拉黑提示（只发给该会话，绕过拉黑/主动消息门；不唤醒、不进她的上下文）。
 *   - 只有“模型余额不足”类会写一条 model-visible 的 `notice/visible`，让 IRMIA 下一轮看见；
 *     拉黑通知只写 internal 的 `notice/sent`，不进她的上下文。
 *
 * 为什么挂在 notifier 的 `onDelivered` 上：notifier 的指纹窗口已经保证“同一类告警在
 * rateLimitMin 内只推一次”，外部通知只在真正放行一条告警时跟着发，不再自己造一套限流；
 * 拉黑通知由命令/策略入口在 blocked:false → true 时调用一次；之后每条被拉黑会话的
 * 入站由 main 的通道入口再次调用，作为自动反射。
 */

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { AlertInput } from './notifier.ts';
import { channelForNamespace, parseSid } from '../channel/sessions.ts';
import { externalKey } from '../channel/external-conversations.ts';
import type { RelationshipBookStore } from '../persona/relationship-book.ts';
import { replyUrlForWake, type ReplyPoster, type ReplyTarget } from '../tools/admin.ts';
import { herNameFromIdentity } from '../runtime/instance-registry.ts';

export type UrgentOwnerCategory = 'budget-exhausted' | 'model-balance' | 'model-failure';
export type UrgentBlockActor = 'owner' | 'agent';
export type UrgentEmit = (type: string, data: unknown, visibility?: 'internal' | 'model') => void;

/** 哪些告警类别要发主人；只有 balance 两类让 IRMIA 下一轮看得见。 */
const OWNER_CATEGORIES = new Set<string>(['budget-exhausted', 'model-balance', 'model-failure']);
const AGENT_VISIBLE_CATEGORIES = new Set<string>(['budget-exhausted', 'model-balance']);

/** 任何 agent 的紧急通知都用固定的产品前缀；具体名字只出现在拉黑消息的 actor 里。 */
const NOTICE_PREFIX = '[I.R.M.I.A]：';
const SEND_TIMEOUT_MS = 15_000;
const OWNER_TEXT_MAX_CHARS = 1200;

export interface UrgentNoticeOptions {
  dataDir: string;
  relationshipBooks: RelationshipBookStore;
  /** 原始文本投递口（main.ts 的 baseReplyPoster；不经过拦截已拉黑/主动消息的那层包装）。 */
  replyPoster: ReplyPoster | null;
  /**
   * 拉黑通知专用的原始投递口：只有“该会话已被拉黑”这一条需要绕过 blocked/proactive 门。
   * 主人告警走上面的 replyPoster（正常包装：尊重 proactive、插件装饰与投递账）。
   */
  blockedReplyPoster?: ReplyPoster | null;
  emit: UrgentEmit;
  now?: () => number;
}

export interface UrgentSendResult {
  ok: boolean;
  sent: number;
  total: number;
  error?: string;
}

export interface UrgentNotice {
  /** notifier 的 onDelivered 入口：只对三类主人通知动作，其余类别忽略。 */
  onAlertDelivered(input: AlertInput, fingerprint: string): Promise<void>;
  /** 拉黑通知：只发给被拉黑的会话本身（首次通知与后续每条入站的自动反射共用）。 */
  notifyBlocked(input: {
    sid: string; actor: UrgentBlockActor;
    /** 会话的真实通道/类型/ID；sid 的 namespace 会把非 OneBot 通道压成 qq，拉黑通知必须用真实通道。 */
    channel?: string; chatType?: string; chatId?: string;
  }): Promise<UrgentSendResult>;
}

function readAgentName(dataDir: string): string {
  try {
    const identity = readFileSync(join(dataDir, 'persona', 'IDENTITY.md'), 'utf8');
    return herNameFromIdentity(identity) ?? 'IRMIA';
  } catch {
    return 'IRMIA';
  }
}

function replyTargetOf(
  sid: string,
  idempotencyKey: string,
  actual?: { channel?: string; chatType?: string; chatId?: string },
): { sid: string; target: ReplyTarget; key: string } | null {
  const parsed = parseSid(sid);
  if (parsed === null) return null;
  const channel = actual?.channel?.trim() || channelForNamespace(parsed.namespace);
  const chatType = actual?.chatType?.trim() || parsed.chatType;
  const chatId = actual?.chatId?.trim() || parsed.chatId;
  return {
    sid,
    key: externalKey(channel, chatType, chatId),
    target: {
      url: replyUrlForWake({
        channel,
        chatType: chatType as 'c2c' | 'group' | 'group-at' | 'guild' | 'dm',
        chatId,
      }),
      idempotencyKey,
    },
  };
}

/** 告警正文压成适合外部会话的一条消息：标题 + 正文（截断到 1200 字符）。 */
function formatOwnerAlert(input: AlertInput): string {
  const title = input.title.trim() === '' ? input.category : input.title.trim();
  const body = input.body.trim();
  let text = body === '' ? title : `${title}\n${body}`;
  if (text.length > OWNER_TEXT_MAX_CHARS) text = `${text.slice(0, OWNER_TEXT_MAX_CHARS)}…`;
  return text;
}

export function createUrgentNotice(options: UrgentNoticeOptions): UrgentNotice {
  const now = options.now ?? (() => Date.now());

  const ownerTargets = (): Array<{ sid: string; target: ReplyTarget; official: boolean }> => {
    options.relationshipBooks.refresh();
    const ownerBook = options.relationshipBooks.books().find(
      (book) => book.meta.kind === 'person' && book.meta.identities.includes('local-owner'),
    );
    if (ownerBook === undefined) return [];
    const parsed = ownerBook.meta.sessions.flatMap((sid) => {
      const p = parseSid(sid);
      if (p === null || p.chatType !== 'c2c' || (p.namespace !== 'qq' && p.namespace !== 'onebot')) return [];
      return [{ sid, namespace: p.namespace }];
    });
    // 主人关系本里通常有官 bot 与 OneBot 两条；优先官 bot，OneBot 留作官 bot 全失败时的备选。
    const official = parsed.filter((p) => p.namespace === 'qq');
    const chosen = [...official, ...parsed.filter((p) => p.namespace === 'onebot')];
    const seen = new Set<string>();
    return chosen.flatMap(({ sid }) => {
      if (seen.has(sid)) return [];
      seen.add(sid);
      const target = replyTargetOf(sid, `notice:owner:${now()}:${randomUUID()}`);
      return target === null ? [] : [{ ...target, official: official.some((p) => p.sid === sid) }];
    });
  };

  const sendOne = async (
    poster: ReplyPoster | null,
    target: ReplyTarget,
    text: string,
  ): Promise<{ ok: boolean; error?: string }> => {
    if (poster === null) return { ok: false, error: '没有可用的外部文本通道' };
    let timer: NodeJS.Timeout | undefined;
    try {
      const outcome = await Promise.race([
        poster.post(target, text),
        new Promise<{ ok: false; reason: string }>((resolve) => {
          timer = setTimeout(() => resolve({ ok: false, reason: `发送超过 ${SEND_TIMEOUT_MS}ms 未返回` }), SEND_TIMEOUT_MS);
        }),
      ]);
      return outcome.ok ? { ok: true } : { ok: false, error: outcome.reason };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  const emitNotice = (
    data: {
      kind: 'owner-alert' | 'blocked-session'; category: string; targetSid: string; targetKey?: string; text: string;
      ok: boolean; error?: string; actor?: string; actorKind?: UrgentBlockActor;
    },
  ): void => {
    try { options.emit('notice/sent', data, 'internal'); } catch { /* 审计失败不阻断投递 */ }
  };

  return {
    async onAlertDelivered(input: AlertInput, fingerprint: string): Promise<void> {
      if (!OWNER_CATEGORIES.has(input.category)) return;
      const text = `${NOTICE_PREFIX}${formatOwnerAlert(input)}`;
      const targets = ownerTargets();
      const preferred = targets.filter((item) => item.official);
      const fallback = targets.filter((item) => !item.official);
      const title = input.title.trim() === '' ? input.category : input.title.trim();
      const emitVisible = (text: string, ok: boolean): void => {
        if (!AGENT_VISIBLE_CATEGORIES.has(input.category)) return;
        try {
          options.emit('notice/visible', {
            category: input.category, text, ok,
            targetSids: targets.map((item) => item.sid), fingerprint,
          }, 'model');
        } catch { /* 通知已尝试；回显失败不阻断 */ }
      };
      // 余额不足的回显在外部发送之前写：下一轮不会等 QQ 网络请求（也不怕发送超时把回显拖没）。
      if (targets.length === 0) {
        emitVisible(`模型余额不足；未找到主人关系本里的外部 c2c 会话，通知没有发出：${title}`, false);
      } else {
        emitVisible(`模型余额不足，正在通知主人：${title}`, true);
      }
      // 官 bot 都失败（或没有官 bot）时，再尝试 OneBot c2c；官 bot 成功不重复发 OneBot。
      const primary = preferred.length > 0 ? preferred : fallback;
      let attempted = 0;
      let okCount = 0;
      let lastError: string | undefined;
      if (primary.length === 0) {
        lastError = '主人关系本里没有可用的外部 c2c 会话';
        emitNotice({
          kind: 'owner-alert', category: input.category, targetSid: '', text,
          ok: false, error: lastError,
        });
      } else {
        for (const { sid, target } of primary) {
          attempted += 1;
          const result = await sendOne(options.replyPoster, target, text);
          if (result.ok) okCount += 1;
          else lastError = result.error ?? '发送失败';
          emitNotice({
            kind: 'owner-alert', category: input.category, targetSid: sid, text,
            ok: result.ok, ...(result.error === undefined ? {} : { error: result.error }),
          });
        }
        if (okCount === 0 && preferred.length > 0 && fallback.length > 0) {
          for (const { sid, target } of fallback) {
            attempted += 1;
            const result = await sendOne(options.replyPoster, target, text);
            if (result.ok) okCount += 1;
            else lastError = result.error ?? '发送失败';
            emitNotice({
              kind: 'owner-alert', category: input.category, targetSid: sid, text,
              ok: result.ok, ...(result.error === undefined ? {} : { error: result.error }),
            });
          }
        }
      }
      // 回显已在发送前写入；实际送达/失败由 internal `notice/sent` 审计账逐条记录。
      void attempted;
      void okCount;
      void lastError;
    },

    async notifyBlocked(input: {
      sid: string; actor: UrgentBlockActor;
      channel?: string; chatType?: string; chatId?: string;
    }): Promise<UrgentSendResult> {
      const agentName = readAgentName(options.dataDir);
      const actorLabel = input.actor === 'owner' ? '主人' : agentName;
      const text = `${NOTICE_PREFIX}该会话已被${actorLabel}拉黑，不再接收消息。`;
      const target = replyTargetOf(input.sid, `notice:blocked:${input.sid}:${now()}:${randomUUID()}`, {
        ...(input.channel === undefined ? {} : { channel: input.channel }),
        ...(input.chatType === undefined ? {} : { chatType: input.chatType }),
        ...(input.chatId === undefined ? {} : { chatId: input.chatId }),
      });
      if (target === null) {
        const error = '拉黑通知的会话 sid 无法解析';
        emitNotice({
          kind: 'blocked-session', category: 'conversation-blocked', targetSid: input.sid, text,
          ok: false, error, actor: actorLabel, actorKind: input.actor,
        });
        return { ok: false, sent: 0, total: 0, error };
      }
      const result = await sendOne(options.blockedReplyPoster ?? options.replyPoster, target.target, text);
      emitNotice({
        kind: 'blocked-session', category: 'conversation-blocked', targetSid: input.sid, targetKey: target.key, text,
        ok: result.ok, ...(result.error === undefined ? {} : { error: result.error }),
        actor: actorLabel, actorKind: input.actor,
      });
      return {
        ok: result.ok, sent: result.ok ? 1 : 0, total: 1,
        ...(result.error === undefined ? {} : { error: result.error }),
      };
    },
  };
}
