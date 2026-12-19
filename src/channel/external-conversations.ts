import { randomUUID } from 'node:crypto';
import type { EventLog } from '../log/event-log.ts';
import type { AppEvent, ExternalChange, ExternalRelationshipContext, StickerSent, ToolCall } from '../log/types.ts';
import { defaultVisibility, isImageAttachment } from '../log/types.ts';
import { deliveredToSid, parseReplyUrlAny } from '../tools/admin.ts';
import { readLegacySentImage, readSentImage, type AttachmentPreview } from './attachment-store.ts';
import { normalizeSid, sidKindOf } from './sessions.ts';

export function externalKey(channel: string, chatType: string, chatId: string): string {
  return JSON.stringify([channel, sidKindOf(chatType), chatId]);
}

export function externalAddress(key: string): [string, string, string] | null {
  try {
    const value: unknown = JSON.parse(key);
    if (!Array.isArray(value) || value.length !== 3
      || value.some(part => typeof part !== 'string' || part.length === 0 || part.length > 350)) return null;
    const [channel, kind, chatId] = value as [string, string, string];
    return externalKey(channel, kind, chatId) === key ? [channel, kind, chatId] : null;
  } catch { return null; }
}

export function externalKeyFromReply(url: string): string | null {
  const parsed = parseReplyUrlAny(url);
  return parsed.ok ? externalKey(parsed.channel, parsed.chatType, parsed.chatId) : null;
}

export function externalKeyOf(data: { channel: string; chatType: string; chatId: string }): string {
  return externalKey(data.channel, data.chatType, data.chatId);
}

type PolicyPatch = Extract<ExternalChange, { kind: 'policy' }>['values'];
type Binding = Extract<ExternalChange, { kind: 'identity' }> & { seq: number };
type Notebook = Extract<ExternalChange, { kind: 'relationship' }> & { seq: number };
export const RELATIONSHIP_AGREEMENTS_MAX = 800;
export const RELATIONSHIP_OBSERVATIONS_MAX = 4000;
const STATE_EVENTS = new Set(['external/updated', 'external/relationship-context', 'compaction/summary']);
const TIMELINE_EVENTS = new Set(['wake/channel', 'channel/message', 'speak/sent', 'sticker/sent', 'external/speak-bubble', 'external/delivery-failed', 'notice/sent']);
const LEGACY_SPEAK_EVENTS = new Set(['tool/call', 'message/assistant', 'speak/sent']);
const LEGACY_ACTIVE_STICKER_EVENTS = new Set(['tool/call', 'tool/result']);
const LEGACY_PASSIVE_STICKER_EVENTS = new Set(['turn/start', 'turn/end', 'input/claimed']);
const TOOL_CALL_EVENTS = new Set(['tool/call']);
const DEFAULT_POLICY = { blocked: false, blockedBy: null as 'owner' | 'agent' | null,
  reply: 'legacy' as 'legacy' | 'normal' | 'mention' | 'record', proactive: true, relationship: true };
/** 关系本 scope 的「人」那一档（`person:<personId>`）；其余 scope 就是会话 key（JSON 字符串）。 */
const PERSON_SCOPE_PREFIX = 'person:';

/** 关系本里的约定行数：**非空行**才算一条（空行与纯空白行只是排版）。 */
function agreementLineCount(agreements: string): number {
  return agreements.split(/\r?\n/u).map(line => line.trim()).filter(Boolean).length;
}

export interface ExternalMessage {
  seq: number;
  at: string;
  direction: 'incoming' | 'outgoing' | 'notice';
  text: string;
  person?: string;
  name?: string;
  messageId?: string;
  status?: 'sent' | 'failed';
  attachments?: Array<{ type: string; name?: string; fileId?: string; previewIndex?: number; stickerId?: string }>;
  parts?: number;
  bubbles?: Array<{ text: string; at: string }>;
}

interface ConversationEntry {
  key: string;
  channel: string;
  kind: string;
  chatId: string;
  lastSeq: number;
  lastIncomingSeq: number;
  lastAt: string;
  preview: string;
  name?: string;
}

type ExternalTimelineRow = { key: string; message: ExternalMessage };

function stickerRow(event: StickerSent, key: string): ExternalTimelineRow {
  return { key, message: {
    seq: event.seq, at: event.ts, direction: 'outgoing', text: '', status: 'sent',
    attachments: [{ type: 'sticker', stickerId: event.data.stickerId }],
    ...(event.data.messageId ? { messageId: event.data.messageId } : {}),
  } };
}

function isSentImage(receipt: Extract<AppEvent, { type: 'speak/sent' }>): boolean {
  const { media, text, chars, callId } = receipt.data;
  return media?.type === 'image' || (media === undefined && chars === 0 && text === '［图］' && callId !== undefined);
}

export function externalMessageOf(event: AppEvent): ExternalTimelineRow | null {
  const base = { seq: event.seq, at: event.ts };
  if (event.type === 'wake/channel' || event.type === 'channel/message') {
    const d = event.data;
    const attachments = d.attachments?.map(({ type, name, fileId, url }, index) => ({
      type, ...(name === undefined ? {} : { name }), ...(fileId === undefined ? {} : { fileId }),
      ...(url && isImageAttachment({ type }) ? { previewIndex: index } : {}),
    }));
    return { key: externalKeyOf(d), message: {
      ...base, direction: 'incoming', text: d.text, person: d.person, messageId: d.messageId,
      ...(d.nickname === undefined ? {} : { name: d.nickname }),
      ...(attachments === undefined ? {} : { attachments }),
    } };
  }
  if (event.type === 'speak/sent') {
    if (event.data.recordedBubbles === true) return null;
    const sid = deliveredToSid(event.data);
    const key = sid === null ? null : externalKeyFromReply(sid);
    const image = isSentImage(event);
    return key === null ? null : { key, message: {
      ...base, direction: 'outgoing', text: image ? '' : event.data.text!, status: 'sent',
      ...(event.data.messageId === undefined ? {} : { messageId: event.data.messageId }),
      ...(event.data.spokenParts === undefined ? {} : { parts: event.data.spokenParts }),
      ...(image ? { attachments: [{ type: 'image', previewIndex: 0,
        ...(event.data.media?.name === undefined ? {} : { name: event.data.media.name }) }] }
        : event.data.media === undefined ? {} : { attachments: [{ type: event.data.media.type,
          ...(event.data.media.name === undefined ? {} : { name: event.data.media.name }) }] }),
    } };
  }
  if (event.type === 'external/speak-bubble') {
    const key = externalKeyFromReply(event.data.sid);
    return key === null ? null : { key, message: {
      ...base, direction: 'outgoing', text: event.data.text, status: 'sent',
      ...(event.data.messageId === undefined ? {} : { messageId: event.data.messageId }),
    } };
  }
  if (event.type === 'sticker/sent' && event.data.sid) {
    const key = externalKeyFromReply(event.data.sid);
    return key === null ? null : stickerRow(event, key);
  }
  if (event.type === 'external/delivery-failed') return { key: event.data.key, message: {
    ...base, direction: 'outgoing', text: event.data.text || `［${event.data.kind}］`, status: 'failed',
  } };
  if (event.type === 'notice/sent') {
    if (event.data.kind !== 'blocked-session' || event.data.targetKey === undefined) return null;
    return { key: event.data.targetKey, message: {
      ...base, direction: 'outgoing', text: event.data.text, status: event.data.ok ? 'sent' : 'failed',
    } };
  }
  return null;
}

/** The event log owns content, revisions and audit. Only the small current projection is retained. */
export class ExternalConversations {
  private readonly policies = new Map<string, PolicyPatch>();
  private readonly blockedKeys = new Set<string>();
  private readonly bindings = new Map<string, Binding>();
  private readonly notes = new Map<string, Notebook>();
  /**
   * 删除墓碑：会话 key → 删除事件 seq。**只影响"看得见的投影"**——日志照旧保留全部原始事件。
   * 目录扫描与时间线都跳过 `seq <= 墓碑 seq` 的行；之后的新入站（seq 必然更大）会重新建目录。
   * 公开（readonly）是给测试与诊断看的：它是"这个会话被删到第几条"的唯一读数。
   */
  readonly deletedThrough = new Map<string, number>();
  private readonly reads = new Map<string, number>();
  private readonly reviews = new Map<string, number>();
  private readonly injected = new Map<string, ExternalRelationshipContext['data']>();
  private readonly entries = new Map<string, ConversationEntry>();
  /**
   * 每个会话可见时间线的 seq（升序）。目录扫描在扫历史时顺手维护它，
   * 时间线查询就只按下标取最近 N 条，不用为了一个很久没说话的会话把整段日志倒扫一遍。
   */
  private readonly messageSeqs = new Map<string, number[]>();
  private readonly legacyStickerKeys = new Map<number, string | null>();
  private directorySeq = 0;
  private directoryScan: Promise<void> | null = null;
  private cycle = 0;
  private readonly log: EventLog;
  private readonly now: () => Date;

  constructor(log: EventLog, now: () => Date) {
    this.log = log;
    this.now = now;
  }

  async start(): Promise<void> {
    const tail = this.log.latestSeq();
    const queued: AppEvent[] = [];
    const unsubscribe = this.log.onAppend(event => { if (STATE_EVENTS.has(event.type)) queued.push(event); });
    try {
      for await (const event of this.log.readRange(1, { types: STATE_EVENTS, throughSeq: tail })) this.apply(event);
      for (const event of queued) if (event.seq > tail) this.apply(event);
    } finally { unsubscribe(); }
    this.log.onAppend(event => this.apply(event));
  }

  private apply(event: AppEvent): void {
    if (event.type === 'compaction/summary') {
      this.cycle = event.seq;
      this.injected.clear();
      return;
    }
    if (event.type === 'external/relationship-context') {
      if (event.data.cycle === this.cycle) this.injected.set(event.data.scope, event.data);
      return;
    }
    if (event.type !== 'external/updated') return;
    const change = event.data;
    switch (change.kind) {
      case 'policy':
        this.policies.set(change.key, { ...this.policies.get(change.key), ...change.values });
        if (change.values.blocked === true) this.blockedKeys.add(change.key);
        else if (Object.hasOwn(change.values, 'blocked')) this.blockedKeys.delete(change.key);
        break;
      case 'identity': this.bindings.set(change.key, { ...change, seq: event.seq }); break;
      case 'relationship':
        this.notes.set(change.key, { ...change, seq: event.seq });
        if (change.reviewed !== undefined) this.reviews.set(change.reviewed.key,
          Math.max(this.reviewPosition(change.reviewed.key), change.reviewed.throughSeq));
        break;
      case 'read': this.reads.set(change.key, Math.max(this.reads.get(change.key) ?? 0, change.throughSeq)); break;
      case 'review': this.reviews.set(change.key, Math.max(this.reviews.get(change.key) ?? 0, change.throughSeq)); break;
      case 'deleted':
        // 墓碑只推进不回退（重复删除/乱序重放都以"删到过的最远一次"为准）。
        this.deletedThrough.set(change.key, Math.max(this.deletedThrough.get(change.key) ?? 0, event.seq));
        this.entries.delete(change.key);
        break;
    }
  }

  private append<T extends 'external/updated' | 'external/relationship-context' | 'external/delivery-failed'>(
    type: T, data: Extract<AppEvent, { type: T }>['data'],
  ): number {
    const seq = this.log.nextSeq();
    this.log.append({ type, data, seq, ts: this.now().toISOString(), visibility: defaultVisibility(type) } as Extract<AppEvent, { type: T }>, { sync: true });
    return seq;
  }

  change(change: ExternalChange): number { return this.append('external/updated', change); }

  policy(key: string) {
    const channel = externalAddress(key)?.[0];
    const adapter = channel === undefined ? undefined : this.policies.get(`adapter:${channel}`);
    const session = this.policies.get(key);
    function resolve<K extends keyof typeof DEFAULT_POLICY>(key: K): (typeof DEFAULT_POLICY)[K] {
      return (session?.[key] ?? adapter?.[key] ?? DEFAULT_POLICY[key]) as (typeof DEFAULT_POLICY)[K];
    }
    return { blocked: resolve('blocked'), blockedBy: resolve('blockedBy'), proactive: resolve('proactive'),
      reply: resolve('reply'), relationship: resolve('relationship'), overrides: session ?? {}, adapter: adapter ?? {} };
  }

  binding(key: string): Binding | null { return this.bindings.get(key) ?? null; }
  identities(): Binding[] { return [...this.bindings.values()].filter(binding => binding.personId !== null); }
  newPersonId(): string { return randomUUID(); }
  scope(key: string): string {
    const binding = this.binding(key);
    return externalAddress(key)?.[1] === 'c2c' && binding?.personId ? `person:${binding.personId}` : key;
  }
  notebook(scope: string): Notebook | null { return this.notes.get(scope) ?? null; }
  notebookForConversation(key: string): Notebook | null { return this.notebook(this.scope(key)) ?? this.notebook(key); }

  /**
   * 全部关系本（统一管理页的"关系本总表"数据源）。
   *
   * `notes` 的键是 **scope**：私聊且已认人时是 `person:<personId>`（同一人的多个会话共用一个
   * 关系本），否则就是会话 key（JSON 字符串）。总表要能点回一个具体会话，所以这里给每个
   * 关系本找一个 **representative key**：
   *   · person scope → 任一个绑定到该 personId 的会话 key（取最近绑定的一次），没有则 null；
   *   · 会话 scope  → scope 本身就是会话 key（`externalAddress` 可解析）。
   * 行里的 `agreements` / `observations` 是**计数**（约定是非空行数、观察是字符数），
   * 与 `/api/external-conversations` 的 `notebook` 字段同一口径。
   * 排序按 `seq` 倒序（最近改过的关系本在前）。
   */
  notebooks(): Array<{ scope: string; key: string | null; seq: number; agreements: number; observations: number; sourceSeqs: number[] }> {
    const bindings = [...this.bindings.values()];
    return [...this.notes.entries()].map(([scope, notebook]) => {
      let key: string | null;
      if (scope.startsWith(PERSON_SCOPE_PREFIX)) {
        const personId = scope.slice(PERSON_SCOPE_PREFIX.length);
        // 同一个人的多个 c2c 会话可能各有一条 identity：取最近的那条当代表（"点进去看哪个"不重要，
        // 重要的是**有一个能打开的会话**；人再看会话名就知道是哪一个）。
        key = bindings.filter(binding => binding.personId === personId)
          .sort((a, b) => b.seq - a.seq)[0]?.key ?? null;
      } else {
        key = externalAddress(scope) === null ? null : scope;
      }
      return {
        scope, key, seq: notebook.seq,
        agreements: agreementLineCount(notebook.agreements),
        observations: notebook.observations.length,
        sourceSeqs: [...notebook.sourceSeqs],
      };
    }).sort((a, b) => b.seq - a.seq);
  }

  readPosition(key: string): number { return this.reads.get(key) ?? 0; }
  reviewPosition(key: string): number { return this.reviews.get(key) ?? 0; }
  hasBlockedConversations(): boolean { return this.blockedKeys.size !== 0; }

  async directory(): Promise<ConversationEntry[]> {
    const tail = this.log.latestSeq();
    while (this.directorySeq < tail) {
      this.directoryScan ??= this.advanceDirectory(tail).finally(() => { this.directoryScan = null; });
      await this.directoryScan;
    }
    return [...this.entries.values()].sort((a, b) => b.lastSeq - a.lastSeq);
  }

  private async advanceDirectory(throughSeq: number): Promise<void> {
    if (throughSeq <= this.directorySeq) return;
    for await (const event of this.log.readRange(this.directorySeq + 1, { throughSeq, types: TIMELINE_EVENTS })) {
      let row = externalMessageOf(event);
      if (row === null) {
        // 老贴纸没有 sid，要回看上下文才能认出投递目标；目录照旧不把它当"最后一条"，
        // 但索引必须收下，否则时间线会漏掉它们。
        if (event.type === 'sticker/sent') {
          const legacy = await this.timelineRow(event);
          if (legacy !== null) this.indexMessageSeq(legacy.key, event.seq);
        }
        continue;
      }
      this.indexMessageSeq(row.key, event.seq);
      // 墓碑之前的行不再进目录：删除事件本身不在 TIMELINE_EVENTS 里，判据用的是 key 上记下的删除水位。
      if (event.seq <= (this.deletedThrough.get(row.key) ?? 0)) continue;
      const address = externalAddress(row.key);
      if (address === null) continue;
      const [channel, kind, chatId] = address;
      const { message, key } = row;
      const previous = this.entries.get(key);
      const name = kind === 'c2c' ? message.name ?? previous?.name : undefined;
      const attachment = message.attachments?.[0];
      const preview = message.text || (event.type === 'sticker/sent' ? '［表情］'
        : attachment === undefined ? '' : attachment.name ?? '［附件］');
      this.entries.set(key, {
        key, channel, kind, chatId, lastSeq: message.seq, lastAt: message.at,
        preview: preview.slice(0, 160),
        lastIncomingSeq: message.direction === 'incoming' ? message.seq : previous?.lastIncomingSeq ?? 0,
        ...(name === undefined ? {} : { name }),
      });
    }
    this.directorySeq = throughSeq;
  }

  private indexMessageSeq(key: string, seq: number): void {
    const seqs = this.messageSeqs.get(key);
    if (seqs === undefined) {
      this.messageSeqs.set(key, [seq]);
    } else if (seqs[seqs.length - 1] !== seq) {
      seqs.push(seq);
    }
  }

  /** 时间线查询前把目录索引推进到日志末尾（目录本身也是这样惰性推进的）。 */
  private async ensureDirectoryIndexed(): Promise<void> {
    const tail = this.log.latestSeq();
    while (this.directorySeq < tail) {
      this.directoryScan ??= this.advanceDirectory(tail).finally(() => {
        this.directoryScan = null;
      });
      await this.directoryScan;
    }
  }

  recordRelationship(scope: string, revision: number, wakeSeq: number, text: string, source?: 'file' | 'legacy'): void {
    if (text.trim() === '' || this.injected.has(scope)) return;
    this.append('external/relationship-context', {
      scope, cycle: this.cycle, revision, wakeSeq, text,
      ...(source === undefined ? {} : { source }),
    });
  }
  displayedRelationship(scope: string): ExternalRelationshipContext['data'] | null { return this.injected.get(scope) ?? null; }

  recordFailure(data: Extract<AppEvent, { type: 'external/delivery-failed' }>['data']): void {
    this.append('external/delivery-failed', data);
  }

  async sentImagePreview(dataDir: string, key: string, event: AppEvent): Promise<AttachmentPreview | null> {
    if (event.type !== 'speak/sent' || !isSentImage(event) || externalMessageOf(event)?.key !== key) return null;
    const previewRef = event.data.media?.previewRef;
    if (previewRef !== undefined) {
      const archived = await readSentImage(dataDir, previewRef);
      if (archived !== null) return archived;
    }
    if (event.data.callId === undefined) return null;
    const start = Math.max(1, event.seq - 256);
    for await (const candidate of this.log.readRange(start, { throughSeq: event.seq - 1, types: TOOL_CALL_EVENTS })) {
      if (candidate.type !== 'tool/call' || candidate.data.name !== 'send_media'
        || candidate.parentCallId !== event.parentCallId || candidate.data.callId !== event.data.callId
        || (event.data.turn !== undefined && candidate.data.turn !== event.data.turn)) continue;
      try {
        const args = JSON.parse(candidate.data.arguments) as Record<string, unknown> | null;
        const path = args?.['path'];
        return (args?.['kind'] === undefined || args['kind'] === 'image') && typeof path === 'string' && path.trim() !== ''
          ? await readLegacySentImage(dataDir, path, event.ts) : null;
      } catch { return null; }
    }
    return null;
  }

  private async timelineRow(event: AppEvent): Promise<ExternalTimelineRow | null> {
    if (event.type !== 'sticker/sent' || event.data.sid !== undefined) return externalMessageOf(event);
    let key = this.legacyStickerKeys.get(event.seq);
    if (key === undefined) {
      key = await this.legacyStickerKey(event);
      if (this.legacyStickerKeys.size >= 512) this.legacyStickerKeys.delete(this.legacyStickerKeys.keys().next().value!);
      this.legacyStickerKeys.set(event.seq, key);
    }
    return key === null ? null : stickerRow(event, key);
  }

  /** Bind historical stickers only when their original tool or wake proves the destination. */
  private async legacyStickerKey(sticker: StickerSent): Promise<string | null> {
    const from = Math.max(1, sticker.seq - 256);
    const throughSeq = sticker.seq - 1;
    if (sticker.data.source === 'active') {
      const open = new Map<string, ToolCall>();
      for await (const event of this.log.readRange(from, { throughSeq, types: LEGACY_ACTIVE_STICKER_EVENTS })) {
        if (event.parentCallId !== sticker.parentCallId) continue;
        if (event.type === 'tool/call' && event.data.name === 'speak') open.set(event.data.callId, event);
        if (event.type === 'tool/result') open.delete(event.data.callId);
      }
      if (open.size !== 1) return null;
      const call = open.values().next().value!;
      try {
        const args = JSON.parse(call.data.arguments) as Record<string, unknown> | null;
        return args?.['sticker'] === sticker.data.tag && typeof args['to'] === 'string'
          ? externalKeyFromReply(args['to'].trim()) : null;
      } catch { return null; }
    }
    let turn: { id: number; ended: boolean; initialClaim: number[] | null } | undefined;
    for await (const event of this.log.readRange(from, { throughSeq, types: LEGACY_PASSIVE_STICKER_EVENTS })) {
      if (event.parentCallId !== sticker.parentCallId) continue;
      if (event.type === 'turn/start') turn = { id: event.data.turn, ended: false, initialClaim: null };
      if (turn === undefined) continue;
      if (event.type === 'input/claimed' && event.data.turn === turn.id) turn.initialClaim ??= event.data.wakeSeqs;
      if (event.type === 'turn/end' && event.data.turn === turn.id) turn.ended = true;
    }
    if (turn?.ended !== true || turn.initialClaim === null) return null;
    for (const seq of [...turn.initialClaim].reverse()) {
      const wake = this.log.get(seq);
      if (wake === null) return null;
      if (wake.type === 'wake/channel') return externalKeyOf(wake.data);
    }
    return null;
  }

  /** Old logs record local segments and one external receipt. Verify the exact delivered prefix. */
  private async legacyBubbles(receipt: Extract<AppEvent, { type: 'speak/sent' }>): Promise<ExternalMessage['bubbles']> {
    const { callId, spokenParts, text } = receipt.data;
    if (callId === undefined || spokenParts === undefined || spokenParts < 2 || text === undefined) return;
    const bubbles: NonNullable<ExternalMessage['bubbles']> = [];
    let inCall = false;
    let assistant: Extract<AppEvent, { type: 'message/assistant' }> | undefined;
    for await (const event of this.log.readRange(Math.max(1, receipt.seq - 256), {
      throughSeq: receipt.seq - 1, types: LEGACY_SPEAK_EVENTS,
    })) {
      if (event.parentCallId !== receipt.parentCallId) continue;
      if (event.type === 'tool/call' && event.data.callId === callId && event.data.name === 'speak') inCall = true;
      if (!inCall || event.origin !== receipt.origin) continue;
      if (event.type === 'message/assistant') assistant = event;
      if (event.type === 'speak/sent' && event.data.channel === 'log' && assistant?.seq === event.seq - 1
        && assistant.data.text?.length === event.data.chars) {
        bubbles.push({ text: assistant.data.text, at: event.ts });
        if (bubbles.length === spokenParts) break;
      }
    }
    if (bubbles.length === spokenParts && bubbles.map(bubble => bubble.text).join('') === text) return bubbles;
  }

  async timeline(key: string, limit: number, before?: number, after?: number): Promise<{
    messages: ExternalMessage[]; hasMore: boolean; scannedThrough: number;
  }> {
    await this.ensureDirectoryIndexed();
    const top = Math.min(this.log.latestSeq(), (before ?? Infinity) - 1);
    const deletedThrough = this.deletedThrough.get(key) ?? 0;
    const all = (this.messageSeqs.get(key) ?? []).filter(seq => seq > deletedThrough && seq <= top);
    let selected: number[];
    let hasMore: boolean;
    let scannedThrough: number;
    if (after !== undefined) {
      const candidates = all.filter(seq => seq > after);
      selected = candidates.slice(0, limit);
      hasMore = candidates.length > limit;
      scannedThrough = hasMore ? (selected[selected.length - 1] ?? after) : Math.max(after, top);
    } else {
      const start = Math.max(0, all.length - limit);
      selected = all.slice(start);
      hasMore = start > 0;
      scannedThrough = top;
    }
    const messages: ExternalMessage[] = [];
    const legacy = new Map<number, Extract<AppEvent, { type: 'speak/sent' }>>();
    const seen = new Set<string>();
    const add = (event: AppEvent, row: ExternalTimelineRow): void => {
      // 删除墓碑：`seq <= 墓碑` 的行一律不再露出（入站、speak、贴纸、失败回执都走这一个出口）。
      if (row.message.seq <= deletedThrough) return;
      const id = row.message.messageId;
      const tag = id ? `${row.message.direction}:${id}` : '';
      if (tag && seen.has(tag)) return;
      if (tag) seen.add(tag);
      messages.push(row.message);
      if (event.type === 'speak/sent' && (event.data.spokenParts ?? 0) > 1) legacy.set(event.seq, event);
    };
    const resolveLegacy = async (rows: ExternalMessage[]): Promise<ExternalMessage[]> => {
      for (const row of rows) {
        const receipt = legacy.get(row.seq);
        if (receipt === undefined) continue;
        const bubbles = await this.legacyBubbles(receipt);
        if (bubbles !== undefined) row.bubbles = bubbles;
      }
      return rows;
    };
    for (const seq of selected) {
      const event = this.log.get(seq);
      if (event === null) continue;
      const row = await this.timelineRow(event);
      if (row?.key !== key) continue;
      add(event, row);
    }
    return { messages: await resolveLegacy(messages), hasMore, scannedThrough };
  }
  async audit(key: string, limit = 30): Promise<AppEvent[]> {
    const scope = this.scope(key);
    const result: AppEvent[] = [];
    for await (const event of this.log.readRange(1, { types: STATE_EVENTS })) {
      if (!(event.type === 'external/updated' && event.data.kind !== 'read' && event.data.kind !== 'review'
        && (event.data.key === key || event.data.key === scope))
        && !(event.type === 'external/relationship-context' && event.data.scope === scope)) continue;
      if (result.length >= limit) result.shift();
      result.push(event);
    }
    return result.reverse();
  }

  blockedReply(url: string): boolean {
    const key = externalKeyFromReply(normalizeSid(url));
    return key !== null && this.policy(key).blocked;
  }
}
