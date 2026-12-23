/**
 * 文件化关系本（2026-12-15 定稿）。
 *
 * 一本关系本 = `persona/RELATIONSHIPS/*.md`，Markdown + 固定 front matter：
 *   - person：identities（平台账号）/ sessions（私聊、本机会话）/ 关系、相处、约定、偏好、近况；
 *   - group ：sessions（群会话）/ 关系、相处、约定、人物、群风、近况。
 *
 * 文件是唯一真相：这里负责解析、校验（单人 ≤300 / 群 ≤500 字）、索引、自动建绑、
 * 多群成员提醒与注入格式；写入仍由 `write_persona`（带版本/审计）完成，本模块只负责
 * 给 write_persona 的路径校验，以及运行时需要的文件级绑定（追加 sessions/identities）。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type RelationshipBookKind = 'person' | 'group';

export interface RelationshipBookMeta {
  kind: RelationshipBookKind;
  target: string;
  identities: string[];
  sessions: string[];
  updated: string;
  sources: number[];
}

export interface RelationshipBook {
  file: string;
  path: string;
  meta: RelationshipBookMeta;
  /** 解析后的字段（顺序见 fieldsOfKind） */
  fields: Record<string, string>;
  /** 每个字段的可见字符数（含标点、不含空白/字段标签/列表符号） */
  fieldChars: Record<string, number>;
  totalChars: number;
  body: string;
  raw: string;
}

export interface RelationshipBookValidation {
  ok: boolean;
  errors: string[];
  book: RelationshipBook | null;
  totalChars: number;
  fieldChars: Record<string, number>;
}

const PERSON_FIELDS = ['关系', '相处', '约定', '偏好', '近况'] as const;
const GROUP_FIELDS = ['关系', '相处', '约定', '人物', '群风', '近况'] as const;
const PERSON_LIMITS: Record<string, number> = { 关系: 40, 相处: 80, 约定: 100, 偏好: 40, 近况: 40 };
const GROUP_LIMITS: Record<string, number> = { 关系: 60, 相处: 120, 约定: 150, 人物: 100, 群风: 40, 近况: 30 };
export const PERSON_TOTAL_LIMIT = 300;
export const GROUP_TOTAL_LIMIT = 500;
const MAX_SOURCES = 8;
const MAX_TARGET_CHARS = 80;
/** 约定每人/每群最多几条、单条上限 */
const AGREEMENT_RULES: Record<RelationshipBookKind, { lines: number; lineChars: number }> = {
  person: { lines: 4, lineChars: 28 },
  group: { lines: 5, lineChars: 28 },
};
const PEOPLE_RULES = { lines: 4, lineChars: 24 };
const GET_ALONG_LINES: Record<RelationshipBookKind, number> = { person: 2, group: 3 };

export function fieldsOfKind(kind: RelationshipBookKind): readonly string[] {
  return kind === 'person' ? PERSON_FIELDS : GROUP_FIELDS;
}

export function limitsOfKind(kind: RelationshipBookKind): Record<string, number> {
  return kind === 'person' ? PERSON_LIMITS : GROUP_LIMITS;
}

export function totalLimitOfKind(kind: RelationshipBookKind): number {
  return kind === 'person' ? PERSON_TOTAL_LIMIT : GROUP_TOTAL_LIMIT;
}

/** 字段的可见字符数：含标点；不含空白、行首列表符号。 */
export function visibleChars(text: string): number {
  return text
    .split(/\r?\n/u)
    .map((line) => line.replace(/^\s*[-*]\s*/u, ''))
    .join('')
    .replace(/\s+/gu, '')
    .length;
}

function fieldLines(text: string): string[] {
  return text.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
}

function stripBullet(line: string): string {
  return line.replace(/^\s*[-*]\s*/u, '').trim();
}

function parseInlineList(raw: string): string[] | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (inner === '') return [];
  return inner.split(',').map((item) => item.trim().replace(/^['"]|['"]$/gu, ''));
}

function normalizeScalar(raw: string): string {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * 解析并校验一份关系本文本（供 write_persona 的路径校验、迁移脚本与加载器共用）。
 * 不合法时 book 仍尽量填充，errors 写清哪一格/哪个元数据；加载器会跳过不合法文件。
 */
export function validateRelationshipBookText(rawText: string, file = '<memory>'): RelationshipBookValidation {
  const errors: string[] = [];
  const raw = rawText.replace(/^\uFEFF/u, '').replace(/\r\n/g, '\n');
  let meta: RelationshipBookMeta = { kind: 'person', target: '', identities: [], sessions: [], updated: '', sources: [] };
  let body = '';
  const fm = /^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/u.exec(raw);
  if (fm === null) {
    errors.push('缺少 front matter（必须由 --- 包住 kind/target/identities/sessions/updated/sources）。');
  } else {
    const fmLines = fm[1]!.split('\n');
    const bodyRaw = fm[2] ?? '';
    body = bodyRaw.replace(/^\n+/u, '').trimEnd();
    let i = 0;
    while (i < fmLines.length) {
      const line = fmLines[i]!;
      if (line.trim() === '' || line.trim().startsWith('#')) { i += 1; continue; }
      const m = /^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/u.exec(line);
      if (m === null) { errors.push(`front matter 第 ${i + 1} 行不是 key: value。`); i += 1; continue; }
      const key = m[1]!;
      const inline = m[2]!.trim();
      if (!['kind', 'target', 'identities', 'sessions', 'updated', 'sources'].includes(key)) {
        errors.push(`front matter 不认识字段 ${key}。`);
        i += 1;
        continue;
      }
      if (key === 'identities' || key === 'sessions' || key === 'sources') {
        const inlineList = inline === '' ? null : parseInlineList(inline);
        const items: string[] = inlineList ?? [];
        i += 1;
        while (i < fmLines.length) {
          const next = fmLines[i]!;
          if (/^\s+-\s+/u.test(next) || /^-\s+/u.test(next)) {
            if (inlineList !== null) errors.push(`${key} 不能同时用行内数组和列表。`);
            items.push(normalizeScalar(next.replace(/^\s*-\s+/u, '')));
            i += 1;
          } else break;
        }
        if (key === 'sources') {
          const nums = items.filter((item) => item !== '').map((item) => Number(item));
          if (nums.some((n) => !Number.isSafeInteger(n) || n < 1)) errors.push('sources 只能是正整数事件序号。');
          meta.sources = [...new Set(nums.filter((n) => Number.isSafeInteger(n) && n >= 1))];
        } else if (key === 'sessions') meta.sessions = [...new Set(items.filter((s) => s !== ''))];
        else meta.identities = [...new Set(items.filter((s) => s !== ''))];
        continue;
      }
      if (key === 'kind') meta.kind = inline === 'group' ? 'group' : inline === 'person' ? 'person' : (errors.push('kind 只能是 person 或 group。'), 'person');
      if (key === 'target') meta.target = normalizeScalar(inline);
      if (key === 'updated') meta.updated = normalizeScalar(inline);
      i += 1;
    }
  }

  if (meta.target === '') errors.push('target 不能为空（给人看的对象名）。');
  if (meta.target.length > MAX_TARGET_CHARS) errors.push(`target 太长（${meta.target.length} > ${MAX_TARGET_CHARS} 字）。`);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(meta.updated)) errors.push('updated 必须是 YYYY-MM-DD。');
  if (meta.sources.length > MAX_SOURCES) errors.push(`sources 最多 ${MAX_SOURCES} 个。`);
  if (meta.kind === 'group') {
    if (meta.sessions.length === 0) errors.push('群关系本的 sessions 不能为空（至少一个群会话 sid）。');
    if (meta.identities.length > 0) errors.push('群关系本不写 identities（只按群会话匹配）。');
  } else {
    if (meta.identities.length === 0) errors.push('个人关系本的 identities 不能为空（至少一个 channel:person）。');
    for (const identity of meta.identities) {
      if (identity !== 'local-owner' && !/^[^:\s]+:[^:\s]+$/u.test(identity)) {
        errors.push(`identity "${identity}" 应为 channel:person（如 onebot:1269541505）或 local-owner。`);
      }
    }
  }
  for (const sid of meta.sessions) {
    if (sid !== 'local-owner' && !/^[^:\s]+:[^:\s]+:[^:\s]+$/u.test(sid)) {
      errors.push(`session "${sid}" 应为规范 sid（如 qq:c2c:… / onebot:group:…）或 local-owner。`);
    }
  }

  const fields: Record<string, string> = {};
  if (body.trim() !== '') {
    const allowed = fieldsOfKind(meta.kind);
    const lines = body.split('\n');
    let current: string | null = null;
    let buffer: string[] = [];
    const flush = (): void => {
      if (current === null) return;
      fields[current] = buffer.join('\n').trim();
    };
    for (const line of lines) {
      const heading = /^##\s+(.+?)\s*$/u.exec(line);
      if (heading !== null) {
        flush();
        const name = heading[1]!.trim();
        if (!allowed.includes(name)) {
          errors.push(`不认识的字段「## ${name}」；${meta.kind === 'person' ? '个人本' : '群本'}只允许 ${allowed.join('/')}。`);
        } else if (Object.hasOwn(fields, name) || current === name) {
          errors.push(`字段「${name}」重复出现。`);
        }
        current = name;
        buffer = [];
        continue;
      }
      if (current === null) {
        if (line.trim() !== '') errors.push('正文必须在固定字段标题（## 关系 等）下面，不能有散落文字。');
        continue;
      }
      buffer.push(line);
    }
    flush();
  }

  // 字段顺序：固定顺序（允许跳过可选字段，但不能乱序）
  const allowedOrder = fieldsOfKind(meta.kind);
  let lastIndex = -1;
  for (const name of Object.keys(fields)) {
    const at = allowedOrder.indexOf(name);
    if (at < lastIndex) errors.push(`字段顺序应为 ${allowedOrder.join(' → ')}；「${name}」放错位置。`);
    lastIndex = Math.max(lastIndex, at);
  }
  const limits = limitsOfKind(meta.kind);
  const fieldChars: Record<string, number> = {};
  let total = 0;
  for (const [name, value] of Object.entries(fields)) {
    const chars = visibleChars(value);
    fieldChars[name] = chars;
    total += chars;
    const limit = limits[name];
    if (limit !== undefined && chars > limit) errors.push(`「${name}」${chars} 字，超过上限 ${limit} 字。`);
    const lines = fieldLines(value);
    if (name === '约定') {
      const rule = AGREEMENT_RULES[meta.kind];
      if (lines.length > rule.lines) errors.push(`「约定」最多 ${rule.lines} 条，现在 ${lines.length} 条。`);
      for (const line of lines) {
        const n = visibleChars(stripBullet(line));
        if (n > rule.lineChars) errors.push(`「约定」单条 ${n} 字，超过 ${rule.lineChars} 字：${stripBullet(line).slice(0, 20)}…`);
      }
    }
    if (name === '人物') {
      if (lines.length > PEOPLE_RULES.lines) errors.push(`「人物」最多 ${PEOPLE_RULES.lines} 条，现在 ${lines.length} 条。`);
      for (const line of lines) {
        const n = visibleChars(stripBullet(line));
        if (n > PEOPLE_RULES.lineChars) errors.push(`「人物」单条 ${n} 字，超过 ${PEOPLE_RULES.lineChars} 字：${stripBullet(line).slice(0, 20)}…`);
      }
    }
    if (name === '相处' && lines.length > GET_ALONG_LINES[meta.kind]) {
      errors.push(`「相处」最多 ${GET_ALONG_LINES[meta.kind]} 行，现在 ${lines.length} 行。`);
    }
  }
  const totalLimit = totalLimitOfKind(meta.kind);
  if (total > totalLimit) errors.push(`关系本正文 ${total} 字，超过${meta.kind === 'person' ? '单人' : '群'}上限 ${totalLimit} 字。`);

  return {
    ok: errors.length === 0,
    errors,
    book: errors.length === 0 ? {
      file, path: '', meta, fields, fieldChars, totalChars: total, body, raw,
    } : null,
    totalChars: total,
    fieldChars,
  };
}

function serializeMeta(meta: RelationshipBookMeta): string {
  const lines = ['---', `kind: ${meta.kind}`, `target: ${meta.target}`];
  if (meta.identities.length > 0) {
    lines.push('identities:');
    for (const identity of meta.identities) lines.push(`  - ${identity}`);
  }
  if (meta.sessions.length > 0) {
    lines.push('sessions:');
    for (const sid of meta.sessions) lines.push(`  - ${sid}`);
  } else if (meta.kind === 'person') {
    lines.push('sessions: []');
  }
  lines.push(`updated: ${meta.updated}`, `sources: [${meta.sources.join(', ')}]`, '---', '');
  return lines.join('\n');
}

export function renderBookText(meta: RelationshipBookMeta, fields: Record<string, string>): string {
  const order = fieldsOfKind(meta.kind);
  let text = serializeMeta(meta);
  for (const name of order) {
    const value = (fields[name] ?? '').trim();
    if (value === '') continue;
    text += `\n## ${name}\n${value}\n`;
  }
  return text;
}

function atomicWrite(path: string, text: string): void {
  const tmp = `${path}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, path);
}

function sanitizeFileName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/gu, '_').replace(/\s+/gu, ' ').trim().slice(0, 48);
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? 'relationship' : cleaned;
}

function shortHash(text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0').slice(0, 6);
}

export function identityOf(channel: string, person: string): string {
  // 与 sid 命名空间同一口径：onebot-* 别名统一为 onebot；qq/qq-official 统一 qq-official。
  const normalized = channel === 'onebot' || channel.startsWith('onebot-')
    ? 'onebot'
    : channel === 'qq' || channel === 'qq-official' ? 'qq-official' : channel;
  return `${normalized}:${person}`;
}

/** 本机日期（`updated` 用；不要用 UTC——东八区 00:00–08:00 会写成昨天）。 */
function localDate(d: Date = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function sidOfWake(channel: string, chatType: string, chatId: string): string {
  const namespace = channel === 'onebot' || channel.startsWith('onebot-') ? 'onebot' : channel === 'qq-official' ? 'qq' : channel;
  return `${namespace}:${chatType === 'group-at' ? 'group' : chatType}:${chatId}`;
}

export class RelationshipBookStore {
  readonly dir: string;
  private readonly membershipPath: string;
  private bookList: RelationshipBook[] = [];
  private sessionIndex = new Map<string, RelationshipBook>();
  private identityIndex = new Map<string, RelationshipBook>();
  /** 冲突不是“谁最后来谁赢”：同一 sid/identity 被多本声称后，本轮索引查不到、且不自动新建。 */
  private conflictedSessions = new Set<string>();
  private conflictedIdentities = new Set<string>();
  private membership: Record<string, { name?: string; groups: string[] }> = {};
  private groupNames: Record<string, string> = {};
  readonly errors: string[] = [];

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'persona', 'RELATIONSHIPS');
    this.membershipPath = join(dataDir, 'relationship-membership.json');
    this.refresh();
    this.loadMembership();
  }

  private loadMembership(): void {
    try {
      if (!existsSync(this.membershipPath)) return;
      const doc = JSON.parse(readFileSync(this.membershipPath, 'utf8')) as {
        members?: Record<string, { name?: string; groups?: string[] }>; groups?: Record<string, string>;
      };
      if (doc.members && typeof doc.members === 'object') {
        for (const [identity, value] of Object.entries(doc.members)) {
          if (value && Array.isArray(value.groups)) this.membership[identity] = { ...(value.name ? { name: value.name } : {}), groups: value.groups };
        }
      }
      if (doc.groups && typeof doc.groups === 'object') this.groupNames = { ...doc.groups };
    } catch { /* 成员索引坏了就当空；提醒是可再生的 */ }
  }

  private saveMembership(): void {
    try {
      mkdirSync(join(this.dir, '..'), { recursive: true });
      atomicWrite(this.membershipPath, JSON.stringify({ v: 1, members: this.membership, groups: this.groupNames }, null, 2) + '\n');
    } catch { /* 不挡主流程 */ }
  }

  refresh(): void {
    this.bookList = [];
    this.sessionIndex.clear();
    this.identityIndex.clear();
    this.conflictedSessions.clear();
    this.conflictedIdentities.clear();
    this.errors.length = 0;
    if (!existsSync(this.dir)) return;
    let files: string[] = [];
    try { files = readdirSync(this.dir).filter((f) => f.endsWith('.md')).sort(); } catch { return; }
    for (const file of files) {
      const path = join(this.dir, file);
      let text: string;
      try { text = readFileSync(path, 'utf8'); } catch { continue; }
      const check = validateRelationshipBookText(text, file);
      if (!check.ok || check.book === null) {
        this.errors.push(`${file}：${check.errors.join('；')}`);
        continue;
      }
      const book = check.book;
      book.path = path;
      this.bookList.push(book);
      for (const sid of book.meta.sessions) {
        const prior = this.sessionIndex.get(sid);
        if (prior !== undefined || this.conflictedSessions.has(sid)) {
          this.errors.push(`${file}：会话 ${sid} 同时被${prior !== undefined ? ` ${prior.file} 和 ` : '多个文件'} ${file} 关联（冲突，不自动选）。`);
          this.conflictedSessions.add(sid);
          this.sessionIndex.delete(sid);
        } else this.sessionIndex.set(sid, book);
      }
      for (const identity of book.meta.identities) {
        const prior = this.identityIndex.get(identity);
        if (prior !== undefined || this.conflictedIdentities.has(identity)) {
          this.errors.push(`${file}：identity ${identity} 同时被${prior !== undefined ? ` ${prior.file} 和 ` : '多个文件'} ${file} 关联（冲突，不自动选）。`);
          this.conflictedIdentities.add(identity);
          this.identityIndex.delete(identity);
        } else this.identityIndex.set(identity, book);
      }
    }
  }

  books(): readonly RelationshipBook[] { return this.bookList; }
  findBySession(sid: string): RelationshipBook | null {
    return this.conflictedSessions.has(sid) ? null : (this.sessionIndex.get(sid) ?? null);
  }
  findBySessionRefreshed(sid: string): RelationshipBook | null {
    this.refresh();
    return this.findBySession(sid);
  }
  findPersonByIdentity(identity: string): RelationshipBook | null {
    if (this.conflictedIdentities.has(identity)) return null;
    const hit = this.identityIndex.get(identity);
    return hit !== undefined && hit.meta.kind === 'person' ? hit : null;
  }
  findPersonByIdentityRefreshed(identity: string): RelationshipBook | null {
    this.refresh();
    return this.findPersonByIdentity(identity);
  }
  findGroupBySession(sid: string): RelationshipBook | null {
    const hit = this.findBySession(sid);
    return hit !== null && hit.meta.kind === 'group' ? hit : null;
  }

  private nextFilePath(kind: RelationshipBookKind, target: string, disambiguate: string): string {
    mkdirSync(this.dir, { recursive: true });
    const base = sanitizeFileName(target);
    let candidate = join(this.dir, `${base}.md`);
    if (existsSync(candidate)) candidate = join(this.dir, `${base}-${shortHash(disambiguate)}.md`);
    let n = 2;
    while (existsSync(candidate)) candidate = join(this.dir, `${base}-${shortHash(disambiguate)}-${n++}.md`);
    return candidate;
  }

  private writeNewBook(meta: RelationshipBookMeta, fields: Record<string, string>): RelationshipBook | null {
    const text = renderBookText(meta, fields);
    const check = validateRelationshipBookText(text, 'new');
    if (!check.ok || check.book === null) {
      this.errors.push(`自动新建关系本失败：${check.errors.join('；')}`);
      return null;
    }
    const path = this.nextFilePath(meta.kind, meta.target, meta.identities.join(',') || meta.sessions.join(','));
    try { atomicWrite(path, text); } catch (error) {
      this.errors.push(`自动新建关系本写入失败：${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    this.refresh();
    return this.books().find((book) => book.path === path) ?? null;
  }

  private rewriteMeta(book: RelationshipBook, meta: RelationshipBookMeta): RelationshipBook | null {
    const next = renderBookText(meta, book.fields);
    const check = validateRelationshipBookText(next, book.file);
    if (!check.ok || check.book === null) {
      this.errors.push(`绑定 ${book.file} 失败：${check.errors.join('；')}`);
      return null;
    }
    try { atomicWrite(book.path, next); } catch (error) {
      this.errors.push(`绑定 ${book.file} 写入失败：${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    this.refresh();
    return this.books().find((item) => item.path === book.path) ?? null;
  }

  bindSession(book: RelationshipBook, sid: string): RelationshipBook | null {
    if (book.meta.sessions.includes(sid)) return book;
    return this.rewriteMeta(book, { ...book.meta, sessions: [...book.meta.sessions, sid], updated: localDate() });
  }

  /** 新私聊 / 本机会话：按 identity 绑定老个人本，找不到才新建空白个人本。 */
  ensurePrivateSession(input: { channel: string; person: string; sid: string; targetName?: string; localOwner?: boolean }): RelationshipBook | null {
    if (this.conflictedSessions.has(input.sid)) {
      this.errors.push(`会话 ${input.sid} 同时被多本关系本声明，不能自动绑定；请先解决冲突。`);
      return null;
    }
    const existingBySession = this.findBySessionRefreshed(input.sid);
    if (this.conflictedSessions.has(input.sid)) {
      this.errors.push(`会话 ${input.sid} 同时被多本关系本声明，不能自动绑定；请先解决冲突。`);
      return null;
    }
    if (existingBySession !== null) return existingBySession;
    const identity = input.localOwner === true ? 'local-owner' : identityOf(input.channel, input.person);
    if (this.conflictedIdentities.has(identity)) {
      this.errors.push(`identity ${identity} 同时被多本关系本声明，不能自动绑定；请先解决冲突。`);
      return null;
    }
    const existing = this.findPersonByIdentityRefreshed(identity);
    if (this.conflictedIdentities.has(identity)) {
      this.errors.push(`identity ${identity} 同时被多本关系本声明，不能自动绑定；请先解决冲突。`);
      return null;
    }
    if (existing !== null) return this.bindSession(existing, input.sid);
    return this.writeNewBook({
      kind: 'person',
      target: (input.targetName ?? '').trim() || (input.localOwner === true ? '本机主人' : input.person),
      identities: [identity],
      sessions: [input.sid],
      updated: localDate(),
      sources: [],
    }, {});
  }

  /** 新群会话：按群 sid 绑定已有群本，找不到才新建空白群本。 */
  ensureGroupSession(input: { channel: string; chatId: string; sid: string; targetName?: string }): RelationshipBook | null {
    if (this.conflictedSessions.has(input.sid)) {
      this.errors.push(`会话 ${input.sid} 同时被多本关系本声明，不能自动建群本；请先解决冲突。`);
      return null;
    }
    const existing = this.findBySessionRefreshed(input.sid);
    if (this.conflictedSessions.has(input.sid)) {
      this.errors.push(`会话 ${input.sid} 同时被多本关系本声明，不能自动建群本；请先解决冲突。`);
      return null;
    }
    if (existing !== null) {
      if (existing.meta.kind === 'group') {
        if (input.targetName && input.targetName.trim() !== '' && existing.meta.target === existing.meta.target) {
          // 群名可能后补；这里不自动改名（避免覆盖人工 target），只在内存提醒表补 name
        }
        this.groupNames[input.sid] = existing.meta.target;
        return existing;
      }
      this.errors.push(`会话 ${input.sid} 已被个人本 ${existing.file} 占用，不能再建群本。`);
      return null;
    }
    const book = this.writeNewBook({
      kind: 'group',
      target: (input.targetName ?? '').trim() || input.chatId,
      identities: [],
      sessions: [input.sid],
      updated: localDate(),
      sources: [],
    }, {});
    if (book !== null) this.groupNames[input.sid] = book.meta.target;
    this.saveMembership();
    return book;
  }

  /**
   * 记录群成员；同一 identity 在 ≥2 个不同群出现时，没有个人本就自动新建空白个人本。
   * 返回该 identity 的个人本（若有）。
   */
  observeGroupMember(input: { channel: string; person: string; groupSid: string; name?: string; groupName?: string }): RelationshipBook | null {
    const identity = identityOf(input.channel, input.person);
    const existingMember = this.membership[identity] ?? { groups: [] };
    const groups = existingMember.groups.includes(input.groupSid) ? existingMember.groups : [...existingMember.groups, input.groupSid];
    this.membership[identity] = { ...(input.name ? { name: input.name } : {}), groups };
    if (input.groupName) this.groupNames[input.groupSid] = input.groupName;
    let book = this.findPersonByIdentityRefreshed(identity);
    if (groups.length >= 2 && book === null && !this.conflictedIdentities.has(identity)) {
      book = this.writeNewBook({
        kind: 'person',
        target: (input.name ?? '').trim() || input.person,
        identities: [identity],
        sessions: [],
        updated: localDate(),
        sources: [],
      }, {});
    }
    this.saveMembership();
    return book ?? this.findPersonByIdentityRefreshed(identity);
  }

  /**
   * 把已有群成员档案同步进跨群索引（`data/group-members.json` 若已记录多群）。
   * 供迁移/启动回填使用；返回新建的个人本数量。
   */
  syncMembers(entries: readonly { identity: string; name?: string; groups: readonly string[]; groupNames?: Record<string, string> }[]): number {
    let created = 0;
    for (const entry of entries) {
      const identity = entry.identity.trim();
      if (identity === '') continue;
      const prior = this.membership[identity] ?? { groups: [] };
      const groups = [...new Set([...prior.groups, ...entry.groups])];
      this.membership[identity] = { ...(entry.name ? { name: entry.name } : prior.name ? { name: prior.name } : {}), groups };
      if (entry.groupNames) for (const [sid, name] of Object.entries(entry.groupNames)) this.groupNames[sid] = name;
      this.refresh();
      if (groups.length >= 2 && this.findPersonByIdentity(identity) === null
        && !this.conflictedIdentities.has(identity)) {
        const book = this.writeNewBook({
          kind: 'person', target: entry.name?.trim() || identity.split(':').slice(1).join(':') || identity,
          identities: [identity], sessions: [], updated: localDate(), sources: [],
        }, {});
        if (book !== null) created += 1;
      }
    }
    this.saveMembership();
    return created;
  }

  groupsForIdentity(identity: string): string[] {
    return [...(this.membership[identity]?.groups ?? [])];
  }

  /**
   * 把一个会话**绑定/迁移**到指定关系本（v111，桌面 GUI「绑定关系本」与 IRMIA 绑不了案的修复）。
   *
   * 用户 2026-12-16 现场：IRMIA 把旧账号的 identity/sessions 追加进目标本，却没从
   * 旧本移除；同一 sid/identity 被两本同时声明 ⇒ 按设计冲突，`/session show` 反而显示
   * "无关系本"。本方法把"移动"做成一条原子操作：
   *   · 目标本补上该 sid（个人本同时补 identity）；
   *   · 其他本里同样的 sid/identity 一并移除；
   *   · 原书被移空且正文为空 ⇒ 自动删掉；原书还有别的内容却会被移成非法空壳 ⇒ 拒绝并说明。
   *
   * 不改正文、不改 target；只动 front matter 的 identities/sessions 与 updated。
   */
  bindConversation(input: {
    sid: string;
    identity?: string;
    targetFile: string;
    conversationKind: 'c2c' | 'group';
  }): {
    ok: boolean;
    message: string;
    changedFiles?: Array<{ file: string; diffHash: string; deleted?: boolean }>;
    movedFrom?: string[];
    removedFiles?: string[];
  } {
    this.refresh();
    const sid = input.sid.trim();
    const identity = input.conversationKind === 'c2c' ? input.identity?.trim() : undefined;
    const expectedKind = input.conversationKind === 'c2c' ? 'person' : 'group';
    const target = this.bookList.find((book) => book.file === input.targetFile);
    if (target === undefined) return { ok: false, message: `找不到关系本 ${input.targetFile}；刷新后再试。` };
    if (target.meta.kind !== expectedKind) {
      return { ok: false, message: `${target.file} 是${target.meta.kind === 'person' ? '个人' : '群'}关系本，不能绑定${input.conversationKind === 'c2c' ? '私聊' : '群聊'}会话。` };
    }
    if (sid === '') return { ok: false, message: '缺少会话 sid。' };
    if (expectedKind === 'person' && (identity === undefined || identity === '')) {
      return { ok: false, message: '绑定私聊需要账号 identity（channel:person）。' };
    }

    const sources = this.bookList.filter((book) => book.file !== target.file
      && (book.meta.sessions.includes(sid) || (identity !== undefined && book.meta.identities.includes(identity))));
    const alreadyTarget = target.meta.sessions.includes(sid)
      && (identity === undefined || target.meta.identities.includes(identity));
    if (alreadyTarget && sources.length === 0) {
      return { ok: true, message: `${target.file} 已经绑定了这个会话（未改动）。` };
    }

    const nextTargetMeta: RelationshipBookMeta = {
      ...target.meta,
      sessions: target.meta.sessions.includes(sid) ? target.meta.sessions : [...target.meta.sessions, sid],
      identities: identity === undefined || target.meta.identities.includes(identity)
        ? target.meta.identities : [...target.meta.identities, identity],
      updated: localDate(),
    };
    const targetText = renderBookText(nextTargetMeta, target.fields);
    const targetCheck = validateRelationshipBookText(targetText, target.file);
    if (!targetCheck.ok) return { ok: false, message: `绑定失败：${target.file} 写入后不合法：${targetCheck.errors.join('；')}` };

    type Planned = { book: RelationshipBook; text: string; delete: boolean };
    const plans: Planned[] = [];
    for (const source of sources) {
      const sessions = source.meta.sessions.filter((item) => item !== sid);
      const identities = identity === undefined
        ? source.meta.identities : source.meta.identities.filter((item) => item !== identity);
      if (sessions.length === 0 && identities.length === 0) {
        if (source.totalChars > 0) {
          return { ok: false, message: `绑定失败：移出后 ${source.file} 没有会话/身份，但还有正文（${source.totalChars} 字）。请先把原书正文合并到目标本，或删除原书后再试。` };
        }
        plans.push({ book: source, text: '', delete: true });
        continue;
      }
      const meta: RelationshipBookMeta = { ...source.meta, sessions, identities, updated: localDate() };
      const text = renderBookText(meta, source.fields);
      const check = validateRelationshipBookText(text, source.file);
      if (!check.ok) {
        return { ok: false, message: `绑定失败：从 ${source.file} 移出后不再合法（${check.errors.join('；')}）。请先手动整理原书，使剩下的会话/身份仍构成有效关系本。` };
      }
      plans.push({ book: source, text, delete: false });
    }

    const hash = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
    const changedFiles: Array<{ file: string; diffHash: string; deleted?: boolean }> = [];
    try {
      if (targetText !== target.raw) {
        atomicWrite(target.path, targetText);
        changedFiles.push({ file: target.file, diffHash: hash(targetText) });
      }
      for (const plan of plans) {
        if (plan.delete) {
          unlinkSync(plan.book.path);
          changedFiles.push({ file: plan.book.file, diffHash: hash(''), deleted: true });
        } else if (plan.text !== plan.book.raw) {
          atomicWrite(plan.book.path, plan.text);
          changedFiles.push({ file: plan.book.file, diffHash: hash(plan.text) });
        }
      }
    } catch (error) {
      this.refresh();
      return { ok: false, message: `绑定写入失败（可能已部分改动，请刷新核对）：${error instanceof Error ? error.message : String(error)}` };
    }
    this.refresh();
    const movedFrom = sources.map((book) => book.file);
    const removedFiles = plans.filter((plan) => plan.delete).map((plan) => plan.book.file);
    const notes = removedFiles.length === 0
      ? (movedFrom.length > 0 ? `从 ${movedFrom.join('、')} 移出` : '')
      : `从 ${movedFrom.join('、')} 移出，并删除已空的 ${removedFiles.join('、')}`;
    return {
      ok: true,
      message: `已把会话 ${sid} 绑到 ${target.file}${notes === '' ? '' : `（${notes}）`}。`
        + (this.errors.length > 0 ? `\n注意：当前仍有关系本冲突：${this.errors.join('；')}` : ''),
      changedFiles, movedFrom, removedFiles,
    };
  }

  groupTitle(sid: string): string {
    return this.groupNames[sid] ?? this.findGroupBySession(sid)?.meta.target ?? sid;
  }

  /** 当前群里在别的群也出现过的成员（供自动跨群提醒；排除当前群）。 */
  crossGroupMembers(groupSid: string): Array<{ identity: string; name: string; otherGroups: string[] }> {
    const out: Array<{ identity: string; name: string; otherGroups: string[] }> = [];
    for (const [identity, member] of Object.entries(this.membership)) {
      if (!member.groups.includes(groupSid) || member.groups.length < 2) continue;
      const otherGroups = member.groups.filter((sid) => sid !== groupSid);
      if (otherGroups.length === 0) continue;
      out.push({ identity, name: member.name ?? identity.split(':').slice(1).join(':'), otherGroups });
    }
    return out;
  }
}

function fieldLine(label: string, value: string): string | null {
  const trimmed = value.trim();
  return trimmed === '' ? null : `${label}：${trimmed}`;
}

export function formatBookFields(book: RelationshipBook): string[] {
  const lines: string[] = [];
  for (const name of fieldsOfKind(book.meta.kind)) {
    const line = fieldLine(name, book.fields[name] ?? '');
    if (line === null) continue;
    // 多行字段保持多行可读：首行接标签，后续原样
    const parts = line.split('\n');
    lines.push(parts.join('\n'));
  }
  return lines;
}

/**
 * 写前查跨本冲突（v111）：同一会话 sid / 同一 identity 只能属于一本关系本。
 *
 * 现场（2026-12-16）：IRMIA 把旧账号手工追加进目标本，没从旧本移出；
 * 按设计这是冲突（两边查询都变"无关系本"）。以前只在加载时报错，写的人看不到；现在在
 * `relationship-book-save` 与 `write_persona` 落盘前直接拒绝，并明确告诉她在哪一本、
 * 怎么迁（桌面管理页的「绑定关系本」会自动移出旧本；手工改则要先从原书移除）。
 */
export function relationshipBookConflicts(relDir: string, file: string, rawText: string): string[] {
  const check = validateRelationshipBookText(rawText, file);
  if (!check.ok || check.book === null || !existsSync(relDir)) return [];
  const { sessions, identities } = check.book.meta;
  if (sessions.length === 0 && identities.length === 0) return [];
  const conflicts: string[] = [];
  let files: string[] = [];
  try { files = readdirSync(relDir).filter((name) => name.endsWith('.md') && name !== file).sort(); } catch { return []; }
  for (const other of files) {
    let text: string;
    try { text = readFileSync(join(relDir, other), 'utf8'); } catch { continue; }
    const otherCheck = validateRelationshipBookText(text, other);
    if (!otherCheck.ok || otherCheck.book === null) continue;
    for (const sid of sessions) {
      if (otherCheck.book.meta.sessions.includes(sid)) {
        conflicts.push(`会话 ${sid} 已在 ${other} 中；同一会话只能属于一本关系本，请先用桌面管理页的「绑定关系本」迁移，或先从原书移除`);
      }
    }
    for (const identity of identities) {
      if (otherCheck.book.meta.identities.includes(identity)) {
        conflicts.push(`identity ${identity} 已在 ${other} 中；同一 identity 只能属于一本关系本，请先用桌面管理页的「绑定关系本」迁移，或先从原书移除`);
      }
    }
  }
  return [...new Set(conflicts)];
}

export function formatPrivateInjection(book: RelationshipBook, sid: string, displaySid: string = sid): string {
  const fields = formatBookFields(book);
  if (fields.length === 0) return '';
  return [
    `【关系本 · ${book.meta.target}】`,
    `当前会话：${displaySid}`,
    '仅适用于当前会话；不要套用到其他会话/其他人/其他群。',
    '本卡不授予权限；与框架规则或主人当前明确要求冲突时，以后者为准。',
    ...fields,
  ].join('\n');
}

export interface GroupInjectionInput {
  sid: string;
  /** 给模型看的会话短引用（不传时退回原始 sid，兼容旧调用点/旧回放）。 */
  displaySid?: string;
  displaySidOf?: (sid: string) => string;
  /** 给模型看的身份标签（不传时保持原来的 channel:person 原始写法）。 */
  displayIdentity?: string;
  displayIdentities?: string[];
  displayIdentityOf?: (identity: string) => string;
  groupBook: RelationshipBook | null;
  speakerBook: RelationshipBook | null;
  identity?: string;
  crossMembers?: Array<{ identity: string; name: string; otherGroups: string[] }>;
  groupTitleOf?: (sid: string) => string;
}

export function formatGroupInjection(input: GroupInjectionInput): string {
  const parts: string[] = [];
  const displaySid = input.displaySid ?? input.sid;
  const displaySidOf = input.displaySidOf ?? ((sid: string) => sid);
  const displayIdentityOf = input.displayIdentityOf ?? ((identity: string) => identity);
  const groupFields = input.groupBook === null ? [] : formatBookFields(input.groupBook);
  if (input.groupBook !== null) {
    const sessions = input.groupBook.meta.sessions;
    parts.push(
      `【关系本 · 群：${input.groupBook.meta.target}】`,
      `关联会话：${sessions.map(displaySidOf).join('、')}`,
      `当前会话：${displaySid}`,
      '这是群关系本，约束你在该群的公开言行；不是任何群友的私人关系本。',
      '仅适用于上述关联会话；不要套用到其他群/私聊/其他会话。',
      '本卡不授予权限；与框架规则或主人当前明确要求冲突时，以后者为准。',
      ...(groupFields.length > 0 ? groupFields : ['本群关系本刚自动建立，尚无记录；有明确约定/群风时再补。']),
    );
  }
  const speakerFields = input.speakerBook === null ? [] : formatBookFields(input.speakerBook);
    if (input.speakerBook !== null && speakerFields.length > 0) {
      const identities = input.displayIdentities ?? input.speakerBook.meta.identities;
      const currentIdentity = input.displayIdentity ?? input.identity;
      parts.push(
        '',
        `【个人关系本 · 当前发言人：${input.speakerBook.meta.target}】`,
        `关联身份：${identities.join('、')}${currentIdentity === undefined ? '' : `（当前：${currentIdentity}）`}`,
      `当前群会话：${displaySid}`,
      '这是当前发言人的个人关系本；可能含私聊语境的内容，不要带到群里或主动提及；群内言行以群关系本为准；本卡不授予权限。',
      ...speakerFields,
    );
  }
  const cross = input.crossMembers ?? [];
  if (cross.length > 0) {
    const titleOf = input.groupTitleOf ?? displaySidOf;
    const lines = cross.slice(0, 5).map((member) => {
      const others = member.otherGroups.map((sid) => `「${titleOf(sid)}」`).join('、');
      return `- ${member.name}（${displayIdentityOf(member.identity)}）：还在${others}出现过。`;
    });
    if (cross.length > 5) lines.push(`- …另有 ${cross.length - 5} 人。`);
    parts.push(
      '',
      '【跨群成员提醒 · 自动】',
      '以下成员在当前群之外也出现过（同一 channel + person）；各群场合不同，别把别群的事带进来，也不要在群里点破你认得他：',
      ...lines,
    );
  }
  return parts.join('\n');
}
