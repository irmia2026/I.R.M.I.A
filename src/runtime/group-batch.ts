/**
 * Irmia Agent — 入站防抖与群消息攒批门（design §4.24）
 *
 * 两层语义：
 *   1. `holdsInboundDebounce`（主门）：当 `channels.debounce.enabled === true` 时生效，
 *      对群聊/私聊（以及可选 GUI）执行短滑窗防抖合批：
 *        quietTarget = min(maxQuietMs, baseMs + (n - 1) * extendMs)
 *        releaseAt   = min(latestMs + quietTarget, earliestMs + maxWaitMs)
 *      非消息唤醒（定时器/心跳/后台任务/意图/webhook/系统通报 via）、命中 `excludeSids`
 *      或 `guiBaseMs <= 0` 的桌面直聊立即放行；单聊与群聊混在一起时按较短的单聊窗口走。
 *   2. `holdsGroupBatch`（遗留固定窗）：当 `channels.debounce.enabled === false` 时作为兜底，
 *      沿用 `channels.qqOfficial.groupBatchMinutes` 的固定群消息攒批语义。
 *
 * 全部做成纯函数（不读时钟、不碰投影），边界情形可逐条单测钉死。
 */

import type { ChannelDebounceConfig } from '../config/config.js';
import type { AppEvent, PendingInput } from '../log/types.js';
import { normalizeSid, parseSid, sidOf } from '../channel/sessions.ts';
import { isOneBotFamilyChannel } from '../channel/onebot.ts';

export interface GroupBatchInput {
  pending: readonly PendingInput[];
  /** 按 seq 取回事件（日志句柄注入，纯函数自己不读盘） */
  getEvent: (seq: number) => AppEvent | null;
  /** 当前时刻（调用方给，本模块不读时钟） */
  nowMs: number;
  /** 攒批窗口（毫秒）；<= 0 表示不攒 */
  windowMs: number;
}

export interface InboundDebounceInput {
  pending: readonly PendingInput[];
  /** 按 seq 取回事件（日志句柄注入，纯函数自己不读盘） */
  getEvent: (seq: number) => AppEvent | null;
  /** 当前时刻（调用方给，本模块不读时钟） */
  nowMs: number;
  /** 入站滑窗防抖配置（`config.channels.debounce`） */
  debounce: ChannelDebounceConfig;
  /** 当 `debounce.enabled === false` 时回退使用的旧群攒批窗口（毫秒） */
  legacyGroupWindowMs: number;
  /** 单批最多认领条数（默认 8） */
  maxBatchSize?: number;
}

export type InboundBatchPlan =
  | { action: 'empty' }
  | { action: 'hold'; nextReleaseAtMs: number; heldBuckets: number }
  | {
      action: 'release';
      /** 作用域键：`'immediate'` | `'gui'` | `'channel:<normalizedSid>'` */
      scopeKey: string;
      /** 通道桶为规范化 `sid`，其余为 `null` */
      sessionSid: string | null;
      /** 已就绪且同源的待认领子集（长度 `<= maxBatchSize`，默认 8） */
      items: PendingInput[];
      /** 其余仍在防抖中的桶里最早到期时刻；无则为 `null` */
      nextReleaseAtMs: number | null;
      /** 其余仍在防抖中的桶数量 */
      heldBuckets: number;
    };

/** 单聊以外都算群聊：`group-at`（群里 @）与 `group`（全量/关键词提及）都走群聊口径 */
function isDirectChat(chatType: string): boolean {
  return chatType === 'c2c';
}

export function holdsGroupBatch(input: GroupBatchInput): boolean {
  if (!(input.windowMs > 0)) return false;
  if (input.pending.length === 0) return false;

  let oldestMs = Number.POSITIVE_INFINITY;
  for (const item of input.pending) {
    if (item.source !== 'channel') return false;
    const event = input.getEvent(item.wakeSeq);
    if (event === null || event.type !== 'wake/channel') return false;
    if (isDirectChat(event.data.chatType)) return false;
    const at = Date.parse(event.ts);
    if (Number.isFinite(at) && at < oldestMs) oldestMs = at;
  }
  // 一条都解析不出时刻（时间戳全坏）时不当攒：宁可多起一个 turn，也不要把消息压在窗口里
  if (!Number.isFinite(oldestMs)) return false;
  return input.nowMs - oldestMs < input.windowMs;
}

interface DebounceWindow {
  baseMs: number;
  extendMs: number;
  maxQuietMs: number;
  maxWaitMs: number;
}

function minWindow(a: DebounceWindow, b: DebounceWindow): DebounceWindow {
  return {
    baseMs: Math.min(a.baseMs, b.baseMs),
    extendMs: Math.min(a.extendMs, b.extendMs),
    maxQuietMs: Math.min(a.maxQuietMs, b.maxQuietMs),
    maxWaitMs: Math.min(a.maxWaitMs, b.maxWaitMs),
  };
}

/** 统一规范化 excludeSids 条目（含 group-at → group 与 onebot-* 家族 → onebot） */
export function canonicalExcludeSid(raw: string): string {
  const normalized = normalizeSid(raw.trim());
  const parsed = parseSid(normalized);
  if (parsed !== null && isOneBotFamilyChannel(parsed.namespace)) {
    return normalizeSid(sidOf('onebot', parsed.chatType, parsed.chatId));
  }
  return normalized;
}

/**
 * 入站短滑窗防抖门：返回 `true` 表示仍在等待连发聚合、本拍暂不起 turn；`false` 表示立即放行。
 */
export function holdsInboundDebounce(input: InboundDebounceInput): boolean {
  if (input.pending.length === 0) return false;
  const { debounce } = input;
  if (!debounce.enabled) {
    return holdsGroupBatch({
      pending: input.pending,
      getEvent: input.getEvent,
      nowMs: input.nowMs,
      windowMs: input.legacyGroupWindowMs,
    });
  }

  const excluded = new Set(debounce.excludeSids.map(canonicalExcludeSid));
  let hasGui = false;
  let hasDirect = false;
  let hasGroup = false;
  let earliestMs = Number.POSITIVE_INFINITY;
  let latestMs = Number.NEGATIVE_INFINITY;
  let validCount = 0;

  for (const item of input.pending) {
    if (item.source !== 'channel' && item.source !== 'manual') return false;
    const event = input.getEvent(item.wakeSeq);
    if (event === null) return false;

    if (event.type === 'wake/manual') {
      // 框架内部通报（compact / restart / dream / mcp / self-organize 等）不防抖，立放
      if (event.data.via !== undefined) return false;
      if (!(debounce.guiBaseMs > 0)) return false;
      hasGui = true;
    } else if (event.type === 'wake/channel') {
      const sid = normalizeSid(sidOf(event.data.channel, event.data.chatType, event.data.chatId));
      if (excluded.has(sid)) return false;
      if (isDirectChat(event.data.chatType)) hasDirect = true;
      else hasGroup = true;
    } else {
      return false;
    }

    const at = Date.parse(event.ts);
    if (Number.isFinite(at)) {
      if (at < earliestMs) earliestMs = at;
      if (at > latestMs) latestMs = at;
      validCount += 1;
    }
  }

  // 时间戳全坏或时钟明显倒拨：fail-open 立即放行，绝不把消息卡死在队列里
  if (validCount === 0 || !Number.isFinite(earliestMs) || !Number.isFinite(latestMs)) return false;
  if (input.nowMs < earliestMs) return false;

  const directWin: DebounceWindow = {
    baseMs: debounce.baseMs,
    extendMs: debounce.extendMs,
    maxQuietMs: debounce.maxQuietMs,
    maxWaitMs: debounce.maxWaitMs,
  };
  const groupWin: DebounceWindow = {
    baseMs: debounce.groupBaseMs ?? debounce.baseMs,
    extendMs: debounce.groupExtendMs ?? debounce.extendMs,
    maxQuietMs: debounce.groupMaxQuietMs ?? debounce.maxQuietMs,
    maxWaitMs: debounce.groupMaxWaitMs ?? debounce.maxWaitMs,
  };
  const guiWin: DebounceWindow = {
    baseMs: debounce.guiBaseMs,
    extendMs: debounce.extendMs,
    maxQuietMs: Math.max(debounce.guiBaseMs, debounce.maxQuietMs),
    maxWaitMs: Math.max(debounce.guiBaseMs, debounce.maxWaitMs),
  };

  let chosen: DebounceWindow | null = null;
  if (hasGui) chosen = chosen === null ? guiWin : minWindow(chosen, guiWin);
  if (hasDirect) chosen = chosen === null ? directWin : minWindow(chosen, directWin);
  if (hasGroup) chosen = chosen === null ? groupWin : minWindow(chosen, groupWin);
  if (chosen === null) return false;

  if (!(chosen.baseMs > 0) || !(chosen.maxWaitMs > 0)) return false;

  const rawQuiet = chosen.baseMs + Math.max(0, validCount - 1) * chosen.extendMs;
  const quietTarget = chosen.maxQuietMs > 0 ? Math.min(chosen.maxQuietMs, rawQuiet) : chosen.baseMs;
  const effectiveLatest = Math.min(latestMs, input.nowMs);
  const quietDeadline = effectiveLatest + quietTarget;
  const hardDeadline = earliestMs + chosen.maxWaitMs;
  const releaseAt = Math.min(quietDeadline, hardDeadline);

  return input.nowMs < releaseAt;
}

interface SessionBucket {
  scopeKey: string;
  sessionSid: string | null;
  chatType: string | null;
  items: PendingInput[];
  events: (AppEvent | null)[];
  minWakeSeq: number;
}

function slidingWindowReleaseAt(
  events: readonly (AppEvent | null)[],
  nowMs: number,
  win: DebounceWindow,
): number | null {
  if (!(win.baseMs > 0) || !(win.maxWaitMs > 0)) return null;

  let earliestMs = Number.POSITIVE_INFINITY;
  let latestMs = Number.NEGATIVE_INFINITY;
  let validCount = 0;

  for (const event of events) {
    if (event === null) continue;
    const at = Date.parse(event.ts);
    if (Number.isFinite(at)) {
      if (at < earliestMs) earliestMs = at;
      if (at > latestMs) latestMs = at;
      validCount += 1;
    }
  }

  // 时间戳全坏或时钟明显倒拨：fail-open 立即放行，绝不把消息卡死在队列里
  if (validCount === 0 || !Number.isFinite(earliestMs) || !Number.isFinite(latestMs)) return null;
  if (nowMs < earliestMs) return null;

  const rawQuiet = win.baseMs + Math.max(0, validCount - 1) * win.extendMs;
  const quietTarget = win.maxQuietMs > 0 ? Math.min(win.maxQuietMs, rawQuiet) : win.baseMs;
  const effectiveLatest = Math.min(latestMs, nowMs);
  const quietDeadline = effectiveLatest + quietTarget;
  const hardDeadline = earliestMs + win.maxWaitMs;
  return Math.min(quietDeadline, hardDeadline);
}

function legacyGroupReleaseAt(
  events: readonly (AppEvent | null)[],
  nowMs: number,
  windowMs: number,
): number | null {
  if (!(windowMs > 0)) return null;
  let oldestMs = Number.POSITIVE_INFINITY;
  for (const event of events) {
    if (event === null) continue;
    const at = Date.parse(event.ts);
    if (Number.isFinite(at) && at < oldestMs) oldestMs = at;
  }
  if (!Number.isFinite(oldestMs) || nowMs < oldestMs) return null;
  return oldestMs + windowMs;
}

function isMechanismMaintainEvent(event: AppEvent | null): boolean {
  if (event === null) return false;
  if (event.type === 'wake/manual') {
    return (event.data as { via?: unknown }).via === 'memory-maintain';
  }
  if (event.type === 'wake/timer') {
    const payload = event.data.payload;
    return typeof payload === 'object' && payload !== null
      && (payload as Record<string, unknown>)['kind'] === 'memory-maintain';
  }
  return false;
}

/**
 * 分会话滑窗防抖与分批规划器：
 *   - 按 `'immediate'`、`gui`、`channel:<normalizedSid>` 独立分桶计时；
 *   - 绝不跨群/跨私聊混批，也不让单群连发拖延其他群或私聊；
 *   - 在所有已就绪桶中优先 `'immediate'`，若非纯机制维护唤醒且 `'gui'` 也已就绪则合批为 `'immediate+gui'`，
 *     其余按桶内最小 `wakeSeq` 公平出队。
 */
export function planInboundBatch(input: InboundDebounceInput): InboundBatchPlan {
  if (input.pending.length === 0) return { action: 'empty' };

  const maxBatchSize = Math.max(1, Math.floor(input.maxBatchSize ?? 8));
  const { debounce, nowMs } = input;
  const excluded = debounce.enabled
    ? new Set(debounce.excludeSids.map(canonicalExcludeSid))
    : new Set<string>();

  const buckets = new Map<string, SessionBucket>();
  const pushToBucket = (
    scopeKey: string,
    sessionSid: string | null,
    chatType: string | null,
    item: PendingInput,
    event: AppEvent | null,
  ): void => {
    let bucket = buckets.get(scopeKey);
    if (bucket === undefined) {
      bucket = {
        scopeKey,
        sessionSid,
        chatType,
        items: [],
        events: [],
        minWakeSeq: item.wakeSeq,
      };
      buckets.set(scopeKey, bucket);
    }
    bucket.items.push(item);
    bucket.events.push(event);
    if (item.wakeSeq < bucket.minWakeSeq) bucket.minWakeSeq = item.wakeSeq;
  };

  for (const item of input.pending) {
    if (item.source !== 'channel' && item.source !== 'manual') {
      pushToBucket('immediate', null, null, item, input.getEvent(item.wakeSeq));
      continue;
    }
    const event = input.getEvent(item.wakeSeq);
    if (event === null) {
      pushToBucket('immediate', null, null, item, null);
      continue;
    }
    if (event.type === 'wake/manual') {
      if (event.data.via !== undefined) {
        pushToBucket('immediate', null, null, item, event);
      } else {
        pushToBucket('gui', null, null, item, event);
      }
      continue;
    }
    if (event.type === 'wake/channel') {
      const sid = normalizeSid(sidOf(event.data.channel, event.data.chatType, event.data.chatId));
      pushToBucket(`channel:${sid}`, sid, event.data.chatType, item, event);
      continue;
    }
    pushToBucket('immediate', null, null, item, event);
  }

  const directWin: DebounceWindow = {
    baseMs: debounce.baseMs,
    extendMs: debounce.extendMs,
    maxQuietMs: debounce.maxQuietMs,
    maxWaitMs: debounce.maxWaitMs,
  };
  const groupWin: DebounceWindow = {
    baseMs: debounce.groupBaseMs ?? debounce.baseMs,
    extendMs: debounce.extendMs,
    maxQuietMs: debounce.groupMaxQuietMs ?? debounce.maxQuietMs,
    maxWaitMs: debounce.groupMaxWaitMs ?? debounce.maxWaitMs,
  };
  const guiWin: DebounceWindow = {
    baseMs: debounce.guiBaseMs,
    extendMs: debounce.extendMs,
    maxQuietMs: Math.max(debounce.guiBaseMs, debounce.maxQuietMs),
    maxWaitMs: Math.max(debounce.guiBaseMs, debounce.maxWaitMs),
  };

  const readyBuckets: SessionBucket[] = [];
  let heldBuckets = 0;
  let earliestHeldAtMs: number | null = null;

  for (const bucket of buckets.values()) {
    let releaseAt: number | null = null;

    if (bucket.scopeKey === 'immediate') {
      releaseAt = null;
    } else if (bucket.scopeKey === 'gui') {
      if (debounce.enabled && debounce.guiBaseMs > 0) {
        releaseAt = slidingWindowReleaseAt(bucket.events, nowMs, guiWin);
      }
    } else if (bucket.sessionSid !== null) {
      if (!debounce.enabled) {
        if (!isDirectChat(bucket.chatType ?? '')) {
          releaseAt = legacyGroupReleaseAt(bucket.events, nowMs, input.legacyGroupWindowMs);
        }
      } else if (!excluded.has(bucket.sessionSid)) {
        const win = isDirectChat(bucket.chatType ?? '') ? directWin : groupWin;
        releaseAt = slidingWindowReleaseAt(bucket.events, nowMs, win);
      }
    }

    if (releaseAt !== null && nowMs < releaseAt) {
      heldBuckets += 1;
      if (earliestHeldAtMs === null || releaseAt < earliestHeldAtMs) {
        earliestHeldAtMs = releaseAt;
      }
    } else {
      readyBuckets.push(bucket);
    }
  }

  if (readyBuckets.length === 0) {
    return {
      action: 'hold',
      nextReleaseAtMs: earliestHeldAtMs ?? nowMs,
      heldBuckets,
    };
  }

  readyBuckets.sort((a, b) => {
    const aImm = a.scopeKey === 'immediate' ? 0 : 1;
    const bImm = b.scopeKey === 'immediate' ? 0 : 1;
    if (aImm !== bImm) return aImm - bImm;
    return a.minWakeSeq - b.minWakeSeq;
  });

  const chosen = readyBuckets[0]!;
  if (chosen.scopeKey === 'immediate' && !chosen.events.some(isMechanismMaintainEvent)) {
    const readyGui = readyBuckets.find((bucket) => bucket.scopeKey === 'gui');
    if (readyGui !== undefined) {
      const mergedItems = [...chosen.items, ...readyGui.items]
        .sort((a, b) => a.wakeSeq - b.wakeSeq)
        .slice(0, maxBatchSize);
      return {
        action: 'release',
        scopeKey: 'immediate+gui',
        sessionSid: null,
        items: mergedItems,
        nextReleaseAtMs: earliestHeldAtMs,
        heldBuckets,
      };
    }
  }
  return {
    action: 'release',
    scopeKey: chosen.scopeKey,
    sessionSid: chosen.sessionSid,
    items: chosen.items.slice(0, maxBatchSize),
    nextReleaseAtMs: earliestHeldAtMs,
    heldBuckets,
  };
}
