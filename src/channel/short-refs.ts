/**
 * IRMIA 维护的短引用（2026-12-23 read_channel 短 ID 工单）。
 *
 * 模型只抄短引用，宿主在调用平台前解析回真实 ID。短引用按类型分开：
 *   sN 会话 · uN 成员 · mN 消息 · aN 附件 · rN 入群申请。
 *
 * 三条硬约束：
 *   · 真实 ID、平台请求、审计事件一律保留原值；只有给模型看的文本/工具参数用短引用；
 *   · 短引用只在注册时的通道实例 / 登录账号 / 会话范围内有效，不能跨群、跨账号或跨类型复用；
 *   · 计数器只增不减，重启后由 dataDir/short-refs.json 恢复——过期引用报错，绝不重新分配给别的对象。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sidKindOf, sidOf } from './sessions.ts';

export type ShortRefKind = 'session' | 'member' | 'message' | 'attachment' | 'request';

const KIND_PREFIX: Record<ShortRefKind, string> = {
  session: 's', member: 'u', message: 'm', attachment: 'a', request: 'r',
};
const PREFIX_KIND: Record<string, ShortRefKind> = {
  s: 'session', u: 'member', m: 'message', a: 'attachment', r: 'request',
};
const ALIAS_RE = /^([sumar])([1-9]\d*)$/u;
const TTL_DEFAULT_MS = 2 * 60 * 60 * 1000;

export interface ShortRefScope {
  channel: string;
  account?: string;
  chatType?: string;
  chatId?: string;
}

export interface ShortRefRecord {
  alias: string;
  key: string;
  kind: ShortRefKind;
  raw: string;
  channel?: string;
  account?: string;
  chatType?: string;
  chatId?: string;
  messageId?: string;
  index?: number;
  url?: string;
  fileId?: string;
  name?: string;
  capturedAt?: number;
  expiresAt?: number;
  memberRaw?: string;
}

export interface ShortRefOptions {
  dataDir?: string;
  now?: () => number;
  attachmentTtlMs?: number;
  /** 状态文件最多保留的引用条目（超限时优先淘汰最旧的成员/消息/申请/附件；会话不淘汰）。 */
  maxRefs?: number;
  warn?: (message: string) => void;
}

export type RefResolution =
  | { ok: true; raw: string; alias?: string; record?: ShortRefRecord }
  | { ok: false; reason: string; code: 'invalid' | 'expired' | 'wrong-scope' | 'wrong-kind' };

export type SessionResolution =
  | { ok: true; rawSid: string; channel: string; chatType: string; chatId: string; alias?: string; record?: ShortRefRecord }
  | { ok: false; reason: string };

export type AttachmentResolution =
  | { ok: true; alias: string; record: ShortRefRecord; url?: string; fileId?: string; name?: string }
  | { ok: false; reason: string; code: 'unknown' | 'expired' | 'wrong-kind' };

interface StateFile {
  version: 1;
  next: Record<string, number>;
  refs: Record<string, ShortRefRecord>;
}

const cleanAccount = (value: string | undefined): string => (value ?? '').trim();

function scopeText(scope: ShortRefScope): string {
  return `${scope.channel}\u0000${cleanAccount(scope.account)}\u0000${sidKindOf(scope.chatType ?? '')}\u0000${scope.chatId ?? ''}`;
}

function scopeMatches(record: ShortRefRecord, scope: ShortRefScope): boolean {
  if (record.channel !== undefined && record.channel !== scope.channel) return false;
  if (record.chatId !== undefined && record.chatId !== scope.chatId) return false;
  if (record.chatType !== undefined && sidKindOf(record.chatType) !== sidKindOf(scope.chatType ?? '')) return false;
  // 账号未知（例如进程刚起、适配器还没报 self id）时只按通道实例 + 会话范围判；
  // 两边都知道账号时必须一致——不同登录账号的同名/同号会话不能混用引用。
  const a = cleanAccount(record.account);
  const b = cleanAccount(scope.account);
  if (a !== '' && b !== '' && a !== b) return false;
  return true;
}

/** 给宿主工具层做附件二次范围校验（附件工具没有会话参数，需要结合当前唤醒/本轮已读范围）。 */
export function shortRefMatchesScope(record: ShortRefRecord, scope: ShortRefScope): boolean {
  return scopeMatches(record, scope);
}

function aliasKind(value: string): { prefix: string; number: number; kind: ShortRefKind } | null {
  const match = ALIAS_RE.exec(value.trim());
  if (match === null) return null;
  const prefix = match[1]!;
  const kind = PREFIX_KIND[prefix];
  if (kind === undefined) return null;
  return { prefix, number: Number(match[2]), kind };
}

export class ShortRefs {
  private readonly file: string | null;
  private readonly now: () => number;
  private readonly attachmentTtlMs: number;
  private readonly maxRefs: number;
  private readonly warn: (message: string) => void;
  private readonly refs = new Map<string, ShortRefRecord>();
  private readonly byKey = new Map<string, string>();
  private readonly next: Record<string, number> = { s: 1, u: 1, m: 1, a: 1, r: 1 };
  private warnedSave = false;
  private tmpSeq = 0;

  constructor(options: ShortRefOptions = {}) {
    this.file = options.dataDir === undefined ? null : join(options.dataDir, 'short-refs.json');
    this.now = options.now ?? (() => Date.now());
    this.attachmentTtlMs = Math.max(1, options.attachmentTtlMs ?? TTL_DEFAULT_MS);
    this.maxRefs = Math.max(1000, Math.trunc(options.maxRefs ?? 10_000));
    this.warn = options.warn ?? (() => {});
    this.load();
  }

  private load(): void {
    if (this.file === null || !existsSync(this.file)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<StateFile>;
      if (parsed.version !== 1 || typeof parsed.refs !== 'object' || parsed.refs === null) throw new Error('版本或结构不符');
      for (const [prefix, n] of Object.entries(parsed.next ?? {})) {
        if ((prefix === 's' || prefix === 'u' || prefix === 'm' || prefix === 'a' || prefix === 'r')
          && typeof n === 'number' && Number.isSafeInteger(n) && n >= 1) this.next[prefix] = n;
      }
      for (const [alias, raw] of Object.entries(parsed.refs)) {
        if (raw === null || typeof raw !== 'object') continue;
        const rec = raw as Partial<ShortRefRecord>;
        const kind = aliasKind(alias);
        if (kind === null || rec.kind !== kind.kind || typeof rec.key !== 'string' || typeof rec.raw !== 'string') continue;
        const full = rec as ShortRefRecord;
        this.refs.set(alias, full);
        this.byKey.set(full.key, alias);
        this.next[kind.prefix] = Math.max(this.next[kind.prefix] ?? 1, kind.number + 1);
      }
      if (this.prune()) this.save();
    } catch (error) {
      // 索引损坏时宁可跳到一个极大的号段，也不能从 1 重新分配而被旧引用误认成新对象。
      for (const prefix of ['s', 'u', 'm', 'a', 'r']) this.next[prefix] = Math.max(this.next[prefix] ?? 1, 1_000_000);
      this.warn(`短引用索引读取失败，将使用空索引：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private save(): void {
    if (this.file === null) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.${++this.tmpSeq}.tmp`;
      this.prune();
      const state: StateFile = { version: 1, next: this.next, refs: Object.fromEntries(this.refs) };
      writeFileSync(tmp, `${JSON.stringify(state)}\n`, 'utf8');
      renameSync(tmp, this.file);
      this.warnedSave = false;
    } catch (error) {
      if (!this.warnedSave) {
        this.warnedSave = true;
        this.warn(`短引用索引写入失败（重启后稳定性受影响）：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /**
   * 状态文件的有界清理：过期附件只留下失效标记（不再保留签名 URL/fileId），
   * 超过 maxRefs 时从最旧的非会话条目开始淘汰；计数器不回退，淘汰的旧引用不会复用给新对象。
   */
  private prune(): boolean {
    const now = this.now();
    let changed = false;
    for (const record of this.refs.values()) {
      if (record.kind !== 'attachment' || record.expiresAt === undefined || now <= record.expiresAt) continue;
      if (record.url !== undefined) { delete record.url; changed = true; }
      if (record.fileId !== undefined) { delete record.fileId; changed = true; }
      if (record.raw !== '') { record.raw = ''; changed = true; }
    }
    if (this.refs.size > this.maxRefs) {
      let overflow = this.refs.size - this.maxRefs;
      for (const [alias, record] of [...this.refs]) {
        if (overflow <= 0) break;
        if (record.kind === 'session') continue;
        this.refs.delete(alias);
        if (this.byKey.get(record.key) === alias) this.byKey.delete(record.key);
        overflow -= 1;
        changed = true;
      }
    }
    return changed;
  }

  private register(kind: ShortRefKind, key: string, init: Omit<ShortRefRecord, 'alias' | 'key' | 'kind'>): string {
    const existing = this.byKey.get(key);
    if (existing !== undefined) {
      const record = this.refs.get(existing);
      if (record !== undefined) return existing;
    }
    const prefix = KIND_PREFIX[kind];
    const alias = `${prefix}${this.next[prefix] ?? 1}`;
    this.next[prefix] = (this.next[prefix] ?? 1) + 1;
    const record: ShortRefRecord = { ...init, alias, key, kind };
    this.refs.set(alias, record);
    this.byKey.set(key, alias);
    this.save();
    return alias;
  }

  registerSession(input: { channel: string; chatType: string; chatId: string; account?: string }): string {
    const channel = input.channel.trim();
    const chatType = sidKindOf(input.chatType);
    const account = cleanAccount(input.account);
    const key = `session\u0000${channel}\u0000${account}\u0000${chatType}\u0000${input.chatId}`;
    return this.register('session', key, {
      raw: sidOf(channel, chatType, input.chatId),
      channel, chatType, chatId: input.chatId,
      ...(account === '' ? {} : { account }),
    });
  }

  /**
   * 解析会话输入：sN 短引用 → 真实会话信息；原始 sid → 原样交回（由调用方沿用旧解析）。
   * 形似短引用却查不到时返回错误——不要把它当原始 sid 再猜一次。
   */
  resolveSession(input: string): SessionResolution {
    const value = input.trim();
    const kind = aliasKind(value);
    if (kind === null) return { ok: false, reason: '不是短引用' };
    if (kind.kind !== 'session') return { ok: false, reason: `${value} 不是会话引用（会话引用形如 s12）。` };
    const record = this.refs.get(value);
    if (record === undefined || record.channel === undefined || record.chatType === undefined || record.chatId === undefined) {
      return { ok: false, reason: `会话引用 ${value} 无效或已过期，请重新用 session.list 或 read_channel({}) 查询。` };
    }
    return {
      ok: true, alias: value, rawSid: sidOf(record.channel, record.chatType, record.chatId),
      channel: record.channel, chatType: record.chatType, chatId: record.chatId, record,
    };
  }

  registerMember(input: ShortRefScope & { raw: string }): string {
    const raw = input.raw.trim();
    const channel = input.channel.trim();
    const account = cleanAccount(input.account);
    const chatType = sidKindOf(input.chatType ?? '');
    const chatId = input.chatId ?? '';
    const key = `member\u0000${channel}\u0000${account}\u0000${chatType}\u0000${chatId}\u0000${raw}`;
    return this.register('member', key, {
      raw, channel, ...(account === '' ? {} : { account }), chatType, chatId,
    });
  }

  registerMessage(input: ShortRefScope & { raw: string }): string {
    const raw = input.raw.trim();
    const channel = input.channel.trim();
    const account = cleanAccount(input.account);
    const chatType = sidKindOf(input.chatType ?? '');
    const chatId = input.chatId ?? '';
    const key = `message\u0000${channel}\u0000${account}\u0000${chatType}\u0000${chatId}\u0000${raw}`;
    return this.register('message', key, {
      raw, channel, ...(account === '' ? {} : { account }), chatType, chatId,
    });
  }

  registerRequest(input: ShortRefScope & { raw: string; memberRaw?: string }): string {
    const raw = input.raw.trim();
    const channel = input.channel.trim();
    const account = cleanAccount(input.account);
    const chatType = sidKindOf(input.chatType ?? '');
    const chatId = input.chatId ?? '';
    const key = `request\u0000${channel}\u0000${account}\u0000${chatType}\u0000${chatId}\u0000${raw}`;
    return this.register('request', key, {
      raw, channel, ...(account === '' ? {} : { account }), chatType, chatId,
      ...(input.memberRaw === undefined ? {} : { memberRaw: input.memberRaw }),
    });
  }

  registerAttachment(input: ShortRefScope & {
    raw: string; messageId: string; index: number;
    url?: string; fileId?: string; name?: string;
  }): string {
    const channel = input.channel.trim();
    const account = cleanAccount(input.account);
    const chatType = sidKindOf(input.chatType ?? '');
    const chatId = input.chatId ?? '';
    const messageId = input.messageId.trim();
    const raw = input.raw.trim();
    const index = input.index;
    const capturedAt = this.now();
    const expiresAt = capturedAt + this.attachmentTtlMs;
    // 同一 message+index 永远对应同一附件：临时 URL 刷新只更新记录，不换别名、不占新号。
    const key = `attachment\u0000${channel}\u0000${account}\u0000${chatType}\u0000${chatId}\u0000${messageId}\u0000${index}`;
    const alias = this.register('attachment', key, {
      raw, channel, ...(account === '' ? {} : { account }), chatType, chatId, messageId, index,
      ...(input.url === undefined ? {} : { url: input.url }),
      ...(input.fileId === undefined ? {} : { fileId: input.fileId }),
      ...(input.name === undefined ? {} : { name: input.name }),
      capturedAt, expiresAt,
    });
    const record = this.refs.get(alias)!;
    // 同一个 message+index 的附件重新读取时刷新临时地址与有效期；别名不变。
    let changed = false;
    if (input.url !== undefined && record.url !== input.url) { record.url = input.url; changed = true; }
    if (input.fileId !== undefined && record.fileId !== input.fileId) { record.fileId = input.fileId; changed = true; }
    if (input.name !== undefined && record.name !== input.name) { record.name = input.name; changed = true; }
    if (record.capturedAt !== capturedAt || record.expiresAt !== expiresAt) changed = true;
    record.capturedAt = capturedAt;
    record.expiresAt = expiresAt;
    if (changed) this.save();
    return alias;
  }

  private resolveTyped(ref: string, kind: Exclude<ShortRefKind, 'session'>, scope: ShortRefScope | undefined): RefResolution {
    const value = ref.trim();
    const alias = aliasKind(value);
    if (alias === null) return { ok: true, raw: value };
    if (alias.kind !== kind) {
      const label = { session: '会话', member: '成员', message: '消息', attachment: '附件', request: '入群申请' }[kind];
      return { ok: false, code: 'wrong-kind', reason: `${value} 不是${label}引用。` };
    }
    const record = this.refs.get(value);
    if (record === undefined) return { ok: false, code: 'invalid', reason: `引用 ${value} 无效或已过期，请重新查询。` };
    if (kind === 'attachment') {
      if (record.expiresAt !== undefined && this.now() > record.expiresAt) {
        return { ok: false, code: 'expired', reason: `附件引用 ${value} 已过期，请重新 read_channel 获取新引用。` };
      }
      return { ok: true, raw: record.raw, alias: value, record };
    }
    if (scope === undefined) {
      return { ok: false, code: 'invalid', reason: `解析 ${value} 需要目标会话范围。` };
    }
    if (!scopeMatches(record, scope)) {
      return { ok: false, code: 'wrong-scope', reason: `引用 ${value} 不属于当前会话/账号，已拒绝。` };
    }
    return { ok: true, raw: record.raw, alias: value, record };
  }

  resolveMember(ref: string, scope: ShortRefScope): RefResolution { return this.resolveTyped(ref, 'member', scope); }
  resolveMessage(ref: string, scope: ShortRefScope): RefResolution { return this.resolveTyped(ref, 'message', scope); }
  resolveRequest(ref: string, scope: ShortRefScope): RefResolution { return this.resolveTyped(ref, 'request', scope); }

  resolveAttachment(input: string): AttachmentResolution {
    const value = input.trim();
    const alias = aliasKind(value);
    if (alias === null || alias.kind !== 'attachment') {
      return { ok: false, code: 'wrong-kind', reason: `${value} 不是附件引用（附件引用形如 a21）。` };
    }
    const record = this.refs.get(value);
    if (record === undefined || record.kind !== 'attachment') {
      return { ok: false, code: 'unknown', reason: `附件引用 ${value} 无效或已过期，请重新 read_channel。` };
    }
    if (record.expiresAt !== undefined && this.now() > record.expiresAt) {
      return { ok: false, code: 'expired', reason: `附件引用 ${value} 已过期，请重新 read_channel 获取新引用。` };
    }
    return {
      ok: true, alias: value, record,
      ...(record.url === undefined ? {} : { url: record.url }),
      ...(record.fileId === undefined ? {} : { fileId: record.fileId }),
      ...(record.name === undefined ? {} : { name: record.name }),
    };
  }

  /** 用于测试/诊断：只读查看已注册数量。 */
  stats(): { refs: number; next: Readonly<Record<string, number>> } {
    return { refs: this.refs.size, next: { ...this.next } };
  }
}

export function isShortAlias(value: string): boolean {
  return aliasKind(value) !== null;
}

export function isAliasOf(value: string, kind: ShortRefKind): boolean {
  return aliasKind(value.trim())?.kind === kind;
}
