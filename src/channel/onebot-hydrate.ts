/**
 * Irmia Agent — OneBot 入站上下文补全纯模块（Phase 1B Workpack C1）
 *
 * 职责：
 *   1. 引用消息补全（`get_msg` + 64 项 LRU 缓存）：将 `[引用 #id]` 补全为
 *      `[引用 #id · 发送者: 摘要]`，并提取引用图片追加至 `attachments`；
 *      内部所有 `]` 转义为 `］` 以 100% 兼容 `injection.ts` 的 `RELAY_BLOCK`。
 *   2. 合并转发展开（`get_forward_msg` + 32 项 LRU 缓存，6s 超时）：
 *      按 `MAX_DEPTH=2` / `MAX_NODES=12` / 单条 ≤120 字 / 整块 ≤1600 字展开，
 *      抽取前 3 张可抓取图片去重追加至 `attachments`；失败/超时绝不阻塞投递。
 *   3. 戳一戳定向唤醒纯判别与 30s 防刷冷却门（供 Wave 2 `main.ts` 直接接线）。
 */

import { isFetchableAttachmentUrl, type WakeChannel } from '../log/types.ts';
import {
  isOneBotStickerSegment,
  stripCqCodes,
  toSegments,
  type OneBotLogger,
  type OneBotSegment,
} from './onebot.ts';
import {
  noticeLineText,
  type ChannelNoticeData,
  type NoticeNamer,
  type SelfIdentity,
} from './self-identity.ts';

export const QUOTED_CACHE_LIMIT = 64;
export const QUOTED_SENDER_MAX_CHARS = 24;
export const QUOTED_TEXT_MAX_CHARS = 120;

export const FORWARD_CACHE_LIMIT = 32;
export const FORWARD_TIMEOUT_MS = 6_000;
export const FORWARD_MAX_DEPTH = 2;
export const FORWARD_MAX_NODES = 12;
export const FORWARD_ITEM_MAX_CHARS = 120;
export const FORWARD_BLOCK_MAX_CHARS = 1600;
export const FORWARD_MAX_IMAGES = 3;

export const POKE_WAKE_COOLDOWN_MS = 30_000;

export type OneBotHydrateCallResult =
  | { ok: true; data: Record<string, unknown> | null }
  | { ok: false; reason: string };

export type OneBotHydrateCaller = (
  action: string,
  params: Record<string, unknown>,
) => Promise<OneBotHydrateCallResult>;

export interface HydratedImage {
  url: string;
  isSticker: boolean;
}

interface QuotedCacheEntry {
  senderLabel: string;
  textExcerpt: string;
  images: HydratedImage[];
}

interface ForwardCacheEntry {
  rendered: string;
  images: HydratedImage[];
}

export interface OneBotHydratorOptions {
  callAction: OneBotHydrateCaller;
  log?: OneBotLogger;
  quotedTimeoutMs?: number;
  forwardTimeoutMs?: number;
}

const SILENT_LOG: OneBotLogger = { info: () => {}, warn: () => {} };

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readString(source: Record<string, unknown> | null, key: string): string {
  const value = source?.[key];
  return typeof value === 'string' ? value : '';
}

function readScalar(source: Record<string, unknown> | null, key: string): string {
  const value = source?.[key];
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function clipChars(text: string, maxChars: number): string {
  const chars = [...text];
  return chars.length <= maxChars ? text : `${chars.slice(0, maxChars).join('')}…`;
}

/** 压平空白并将半角 `]` 转义为全角 `］`，防止破坏 `injection.ts` 的 `RELAY_BLOCK` 匹配 */
function sanitizeQuotedPart(raw: string, maxChars: number): string {
  const flat = raw.replace(/\s+/gu, ' ').trim();
  if (flat === '') return '';
  return clipChars(flat.replace(/\]/gu, '］'), maxChars);
}

function resolveStoreEmojiUrl(data: Record<string, string>): string {
  for (const key of ['url', 'cdnurl', 'cdn_url', 'raw_url', 'origin_url', 'original_url', 'thumb', 'thumb_url']) {
    const val = (data[key] ?? '').trim();
    if (isFetchableAttachmentUrl(val)) return val;
  }
  return '';
}

function extractImagesFromSegments(
  segments: readonly OneBotSegment[],
  requireFetchableUrl: boolean,
): HydratedImage[] {
  const out: HydratedImage[] = [];
  for (const segment of segments) {
    const segType = segment.type.toLowerCase();
    if (segType === 'mface' || segType === 'marketface') {
      const storeUrl = resolveStoreEmojiUrl(segment.data);
      if (storeUrl !== '') out.push({ url: storeUrl, isSticker: true });
      continue;
    }
    if (segType !== 'image') continue;
    const rawUrl = (segment.data['url'] ?? '').trim();
    const file = (segment.data['file'] ?? '').trim();
    const url = rawUrl !== '' ? rawUrl : (isFetchableAttachmentUrl(file) ? file : '');
    if (url === '') continue;
    if (requireFetchableUrl && !isFetchableAttachmentUrl(url)) continue;
    out.push({ url, isSticker: isOneBotStickerSegment(segment) });
  }
  return out;
}

function summarizeSegments(segments: readonly OneBotSegment[]): string {
  const parts: string[] = [];
  for (const segment of segments) {
    const segType = segment.type.toLowerCase();
    if (segType === 'text') {
      const t = segment.data['text'] ?? '';
      if (t !== '') parts.push(t);
    } else if (segType === 'at') {
      const qq = (segment.data['qq'] ?? '').trim();
      if (qq !== '') parts.push(`@${qq}`);
    } else if (segType === 'image') {
      parts.push('［图］');
    } else if (segType === 'mface' || segType === 'marketface') {
      parts.push('［表情］');
    } else if (segType === 'forward') {
      parts.push('［合并转发］');
    } else if (segType === 'video') {
      parts.push('［视频］');
    } else if (segType === 'record') {
      parts.push('［语音］');
    } else if (segType === 'file') {
      parts.push('［文件］');
    }
  }
  return parts.join('').replace(/\s+/gu, ' ').trim();
}

function lruGet<K, V>(cache: Map<K, V>, key: K): V | undefined {
  const hit = cache.get(key);
  if (hit === undefined) return undefined;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function lruSet<K, V>(cache: Map<K, V>, key: K, value: V, limit: number): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > limit) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  if (timeoutMs <= 0) return await promise;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => { resolve(fallback); }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function appendUniqueImages(data: WakeChannel['data'], images: readonly HydratedImage[]): void {
  if (images.length === 0) return;
  const existing = data.attachments ?? [];
  const known = new Set(existing.map((attachment) => attachment.url ?? ''));
  const extra: Array<{ type: string; url: string; isSticker?: boolean }> = [];
  for (const img of images) {
    if (img.url === '' || known.has(img.url)) continue;
    known.add(img.url);
    extra.push({
      type: 'image',
      url: img.url,
      ...(img.isSticker ? { isSticker: true } : {}),
    });
  }
  if (extra.length > 0) {
    data.attachments = [...existing, ...extra];
  }
}

/** 从合并转发原始节点列表渲染摘要文本与前 3 张可抓取图（纯函数，便于单测） */
export function renderForwardNodes(
  forwardId: string,
  rawNodes: readonly unknown[],
): ForwardCacheEntry {
  const lines: string[] = [];
  const images: HydratedImage[] = [];
  const seenUrls = new Set<string>();
  let totalNodes = 0;
  let truncated = false;

  const pushImage = (img: HydratedImage): void => {
    if (images.length >= FORWARD_MAX_IMAGES) return;
    if (seenUrls.has(img.url)) return;
    seenUrls.add(img.url);
    images.push(img);
  };

  const walk = (nodes: readonly unknown[], depth: number): void => {
    for (const raw of nodes) {
      const node = asRecord(raw);
      if (node === null) continue;
      totalNodes += 1;

      const nodeData = node['type'] === 'node' ? asRecord(node['data']) : node;
      if (nodeData === null) continue;

      const senderObj = asRecord(nodeData['sender']);
      const rawSender =
        readScalar(senderObj, 'card')
        || readScalar(senderObj, 'nickname')
        || readScalar(nodeData, 'nickname')
        || readScalar(nodeData, 'name')
        || readScalar(senderObj, 'user_id')
        || readScalar(nodeData, 'user_id')
        || readScalar(nodeData, 'uin')
        || '未知';
      const senderLabel = clipChars(rawSender.replace(/\s+/gu, ' ').trim() || '未知', QUOTED_SENDER_MAX_CHARS);

      const content = nodeData['content'] ?? nodeData['message'];
      const nestedNodes = extractNestedNodeArray(content);
      if (nestedNodes !== null) {
        if (depth + 1 < FORWARD_MAX_DEPTH) {
          walk(nestedNodes, depth + 1);
        } else {
          truncated = true;
          if (lines.length < FORWARD_MAX_NODES) {
            lines.push(`${'  '.repeat(depth)}- ${senderLabel}: [嵌套合并转发]`);
          }
        }
        continue;
      }

      if (lines.length >= FORWARD_MAX_NODES) {
        truncated = true;
        continue;
      }

      const segments = toSegments(content);
      for (const img of extractImagesFromSegments(segments, true)) {
        pushImage(img);
      }
      let summary = summarizeSegments(segments);
      if (summary === '') {
        const rawMsg = readString(nodeData, 'raw_message');
        if (rawMsg !== '') summary = stripCqCodes(rawMsg).replace(/\s+/gu, ' ').trim();
      }
      const excerpt = summary === '' ? '（空消息）' : clipChars(summary, FORWARD_ITEM_MAX_CHARS);
      lines.push(`${'  '.repeat(depth)}- ${senderLabel}: ${excerpt}`);
    }
  };

  walk(rawNodes, 0);

  const header = `[合并转发 #${forwardId}（共${totalNodes}条）]`;
  let body = lines.length === 0 ? header : `${header}\n${lines.join('\n')}`;
  if ([...body].length > FORWARD_BLOCK_MAX_CHARS) {
    body = `${[...body].slice(0, FORWARD_BLOCK_MAX_CHARS).join('')}…`;
    truncated = true;
  }
  if (truncated) {
    body += '\n…（已截断，完整内容可调 linre-onebot query_action get_forward_msg 查看）';
  }
  return { rendered: body, images };
}

function extractNestedNodeArray(content: unknown): readonly unknown[] | null {
  if (!Array.isArray(content) || content.length === 0) return null;
  const first = asRecord(content[0]);
  if (first !== null && first['type'] === 'node') return content;
  return null;
}

/**
 * OneBot 入站上下文补全器：持有引用 LRU（64）与合并转发 LRU（32）。
 * 在 `OneBotChannel` 的串行 `wakeChain` 中调用；任何超时/失败都不抛出，绝不阻塞消息投递。
 */
export class OneBotHydrator {
  private readonly callAction: OneBotHydrateCaller;
  private readonly log: OneBotLogger;
  private readonly quotedTimeoutMs: number;
  private readonly forwardTimeoutMs: number;
  private readonly quotedCache = new Map<string, QuotedCacheEntry>();
  private readonly forwardCache = new Map<string, ForwardCacheEntry>();

  constructor(options: OneBotHydratorOptions) {
    this.callAction = options.callAction;
    this.log = options.log ?? SILENT_LOG;
    this.quotedTimeoutMs = options.quotedTimeoutMs ?? FORWARD_TIMEOUT_MS;
    this.forwardTimeoutMs = options.forwardTimeoutMs ?? FORWARD_TIMEOUT_MS;
  }

  async hydrate(data: WakeChannel['data']): Promise<void> {
    await this.hydrateQuoted(data);
    await this.hydrateForwards(data);
  }

  private async hydrateQuoted(data: WakeChannel['data']): Promise<void> {
    const text = data.text ?? '';
    const matched = /^\[引用 #([^\]\s]+)\]/u.exec(text);
    const id = matched?.[1] ?? '';
    if (id === '') return;

    let entry = lruGet(this.quotedCache, id);
    if (entry === undefined) {
      const fetched = await this.fetchQuoted(id);
      if (fetched === null) return;
      entry = fetched;
      lruSet(this.quotedCache, id, entry, QUOTED_CACHE_LIMIT);
    }

    if (entry.senderLabel !== '') {
      const detail = entry.textExcerpt !== ''
        ? `${entry.senderLabel}: ${entry.textExcerpt}`
        : entry.senderLabel;
      data.text = `[引用 #${id} · ${detail}]${text.slice(matched![0].length)}`;
    }
    appendUniqueImages(data, entry.images);
  }

  private async fetchQuoted(id: string): Promise<QuotedCacheEntry | null> {
    const numeric = Number(id);
    const result = await withTimeout<OneBotHydrateCallResult>(
      this.callAction('get_msg', {
        message_id: Number.isFinite(numeric) ? numeric : id,
      }),
      this.quotedTimeoutMs,
      { ok: false, reason: `get_msg 超时（${this.quotedTimeoutMs}ms）` },
    );
    if (!result.ok) {
      this.log.info(`[OneBot] 引用的那条取不回来（message_id=${id}）：${result.reason}`);
      return null;
    }
    const payload = result.data;
    const sender = asRecord(payload?.['sender']);
    const rawSender =
      readScalar(sender, 'card')
      || readScalar(sender, 'nickname')
      || readScalar(sender, 'user_id')
      || readScalar(payload, 'user_id');
    const senderLabel = sanitizeQuotedPart(rawSender, QUOTED_SENDER_MAX_CHARS);

    const segments = toSegments(payload?.['message']);
    let rawExcerpt = summarizeSegments(segments);
    if (rawExcerpt === '') {
      const rawMessage = readString(payload, 'raw_message');
      if (rawMessage !== '') rawExcerpt = stripCqCodes(rawMessage);
    }
    const textExcerpt = sanitizeQuotedPart(rawExcerpt, QUOTED_TEXT_MAX_CHARS);
    const images = extractImagesFromSegments(segments, false);
    return { senderLabel, textExcerpt, images };
  }

  private async hydrateForwards(data: WakeChannel['data']): Promise<void> {
    const text = data.text ?? '';
    if (!text.includes('[合并转发 #')) return;
    const pattern = /\[合并转发 #([^\]\s]+)\]/gu;
    const ids: string[] = [];
    for (const match of text.matchAll(pattern)) {
      const id = match[1] ?? '';
      if (id !== '' && !ids.includes(id)) ids.push(id);
    }
    if (ids.length === 0) return;

    let updated = text;
    for (const id of ids) {
      let entry = lruGet(this.forwardCache, id);
      if (entry === undefined) {
        const fetched = await this.fetchForward(id);
        if (fetched === null) continue;
        entry = fetched;
        lruSet(this.forwardCache, id, entry, FORWARD_CACHE_LIMIT);
      }
      updated = updated.replace(`[合并转发 #${id}]`, () => entry!.rendered);
      appendUniqueImages(data, entry.images);
    }
    data.text = updated;
  }

  private async fetchForward(id: string): Promise<ForwardCacheEntry | null> {
    const result = await withTimeout<OneBotHydrateCallResult>(
      this.callAction('get_forward_msg', { id }),
      this.forwardTimeoutMs,
      { ok: false, reason: `get_forward_msg 超时（${this.forwardTimeoutMs}ms）` },
    );
    if (!result.ok) {
      this.log.info(`[OneBot] 合并转发取不回来（id=${id}）：${result.reason}`);
      return null;
    }
    const rawNodes = result.data?.['messages'] ?? result.data?.['message'];
    if (!Array.isArray(rawNodes)) return null;
    return renderForwardNodes(id, rawNodes);
  }
}

// ──────────────────────────────── 戳一戳定向唤醒判别（供 Wave 2 main.ts 复用） ────────────────────────────────

/** 判断一条 notice 是否为「他人戳了自己」（戳他人或自己戳自己返回 false） */
export function isPokeToSelf(
  notice: ChannelNoticeData,
  selfIdentity: Pick<SelfIdentity, 'has'>,
): boolean {
  if (notice.noticeType !== 'notify' || notice.subType !== 'poke') return false;
  const targetId = (notice.targetId ?? '').trim();
  const actorId = (notice.actorId ?? '').trim();
  if (targetId === '' || actorId === '') return false;
  return selfIdentity.has(targetId) && !selfIdentity.has(actorId);
}

/**
 * 戳一戳定向唤醒防刷门（按 `channel + chatType + chatId + actorId` 30s 冷却）。
 * 供 Wave 2 `src/main.ts` `onChannelNotice` 直接调用。
 */
export class PokeWakeGate {
  private readonly cooldownMs: number;
  private readonly lastWakeAt = new Map<string, number>();
  private static readonly MAX_ENTRIES = 256;

  constructor(cooldownMs: number = POKE_WAKE_COOLDOWN_MS) {
    this.cooldownMs = cooldownMs;
  }

  tryBuildWake(
    notice: ChannelNoticeData,
    options: {
      selfIdentity: Pick<SelfIdentity, 'has'>;
      namer?: NoticeNamer;
      nowMs?: number;
    },
  ): WakeChannel['data'] | null {
    if (!isPokeToSelf(notice, options.selfIdentity)) return null;
    const actorId = (notice.actorId ?? '').trim();
    const targetId = (notice.targetId ?? '').trim();
    const nowMs = options.nowMs ?? Date.now();
    const key = `${notice.channel}:${notice.chatType}:${notice.chatId}:${actorId}`;
    const prev = this.lastWakeAt.get(key);
    if (prev !== undefined && nowMs - prev < this.cooldownMs) return null;

    this.lastWakeAt.delete(key);
    this.lastWakeAt.set(key, nowMs);
    while (this.lastWakeAt.size > PokeWakeGate.MAX_ENTRIES) {
      const oldest = this.lastWakeAt.keys().next().value;
      if (oldest === undefined) break;
      this.lastWakeAt.delete(oldest);
    }

    const bucket = Math.floor(nowMs / this.cooldownMs);
    const selfIds = new Set<string>([targetId]);
    if (notice.selfId !== undefined && notice.selfId.trim() !== '') {
      selfIds.add(notice.selfId.trim());
    }
    const text = noticeLineText(notice, options.namer ?? (() => ''), selfIds) ?? `[某人 戳了戳 我]`;
    const messageId = `poke:${notice.chatId}:${actorId}:${bucket}`;
    return {
      channel: notice.channel,
      chatType: notice.chatType === 'group' ? 'group-at' : 'c2c',
      person: actorId,
      chatId: notice.chatId,
      text,
      messageId,
      msgSeq: 0,
      mentionsMe: true,
      dedupeKey: `${notice.channel}:${messageId}`,
    };
  }
}
