/**
 * Ingress 来源注册表与策略辅助。
 *
 * 一条来源 = 一个外部脚本 / 监控服务：
 *   · 独立 token（`ing_<base64url>`，盘上只存 sha256，原文仅在创建 / 轮换响应里返回一次）；
 *   · 独立唤醒策略（`always` / `critical` / `never`）；
 *   · 独立启用开关（停用后旧 token 立即失效）。
 *
 * 落盘复用 `src/web/atomic.ts` 的 `writeFileAtomicSync`（tmp + fsync + rename + Windows EPERM 重试），
 * 避免与并发请求竞争把凭据文件写坏。
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { IngressSeverity } from '../log/types.js';
import { writeFileAtomicSync } from './atomic.ts';

export const INGRESS_SOURCES_FILE_NAME = '.ingress-sources.json';

export type IngressWakePolicy = 'always' | 'critical' | 'never';

const VALID_WAKE_POLICIES: ReadonlySet<string> = new Set<IngressWakePolicy>(['always', 'critical', 'never']);

export interface IngressSourceView {
  id: string;
  name: string;
  enabled: boolean;
  wake: IngressWakePolicy;
  createdAt: string;
  rotatedAt: string;
}

interface IngressSourceRecord extends IngressSourceView {
  hash: string;
}

interface IngressSourcesFileV1 {
  v: 1;
  sources: IngressSourceRecord[];
}

export interface IngressSourceCreateResult {
  ok: true;
  token: string;
  source: IngressSourceView;
}

export interface IngressSourceToggleResult {
  ok: true;
  source: IngressSourceView;
}

export interface IngressSourceDeleteResult {
  ok: true;
  source: IngressSourceView;
}

export interface IngressSourceError {
  ok: false;
  code: string;
  message: string;
}

export type IngressSourceMutation = IngressSourceCreateResult | IngressSourceError;
export type IngressSourceToggleMutation = IngressSourceToggleResult | IngressSourceError;
export type IngressSourceDeleteMutation = IngressSourceDeleteResult | IngressSourceError;

/** 从 webhook 载荷提取的结构化 ingress 字段（全部可选，缺省不落键以符合 exactOptionalPropertyTypes） */
export interface IngressParsedFields {
  source?: string;
  kind?: string;
  severity?: IngressSeverity | (string & {});
  title?: string;
  message?: string;
  observedAt?: string;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function viewOf(record: IngressSourceRecord): IngressSourceView {
  return {
    id: record.id,
    name: record.name,
    enabled: record.enabled,
    wake: record.wake,
    createdAt: record.createdAt,
    rotatedAt: record.rotatedAt,
  };
}

function isWakePolicy(value: unknown): value is IngressWakePolicy {
  return typeof value === 'string' && VALID_WAKE_POLICIES.has(value);
}

function isSourceRecord(value: unknown): value is IngressSourceRecord {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v['id'] === 'string'
    && v['id'].length > 0
    && typeof v['name'] === 'string'
    && v['name'].length > 0
    && typeof v['hash'] === 'string'
    && /^[0-9a-f]{64}$/iu.test(v['hash'])
    && typeof v['enabled'] === 'boolean'
    && isWakePolicy(v['wake'])
    && typeof v['createdAt'] === 'string'
    && typeof v['rotatedAt'] === 'string';
}

export interface IngressSourceStoreOptions {
  dataDir: string;
  now?: () => Date;
  random?: (bytes: number) => Buffer;
}

export class IngressSourceStore {
  private readonly file: string;
  private readonly now: () => Date;
  private readonly random: (bytes: number) => Buffer;
  private loaded = false;
  private sources: IngressSourceRecord[] = [];

  constructor(options: IngressSourceStoreOptions) {
    this.file = resolve(options.dataDir, INGRESS_SOURCES_FILE_NAME);
    this.now = options.now ?? (() => new Date());
    this.random = options.random ?? randomBytes;
  }

  /** 落盘文件路径（测试与诊断用） */
  filePath(): string {
    return this.file;
  }

  /** 列出全部来源视图（永不含 hash/token） */
  list(): IngressSourceView[] {
    this.load();
    return this.sources.map(viewOf);
  }

  /** 按 id 查找单个来源视图 */
  get(id: string): IngressSourceView | null {
    this.load();
    const record = this.sources.find((source) => source.id === id);
    return record === undefined ? null : viewOf(record);
  }

  /**
   * 校验传入的 Bearer token：使用 `timingSafeEqual` 对 sha256 摘要做常量时间比对。
   * 停用的来源不通过认证；命中后只返回公开 view（不含 hash/token）。
   */
  authenticate(token: string): IngressSourceView | null {
    const trimmed = token.trim();
    if (trimmed === '') return null;
    this.load();
    const digest = Buffer.from(hashToken(trimmed), 'hex');
    for (const source of this.sources) {
      if (!source.enabled) continue;
      const expected = Buffer.from(source.hash, 'hex');
      if (expected.length === digest.length && timingSafeEqual(expected, digest)) {
        return viewOf(source);
      }
    }
    return null;
  }

  /** 新建来源：明文 token（`ing_<base64url>`）仅在此返回一次 */
  create(input: { name: string; wake?: IngressWakePolicy }): IngressSourceMutation {
    this.load();
    const name = input.name.trim();
    if (name === '' || name.length > 64) {
      return { ok: false, code: 'invalid-name', message: '来源名必须是 1–64 个字符' };
    }
    if (this.sources.some((source) => source.name.toLowerCase() === name.toLowerCase())) {
      return { ok: false, code: 'duplicate-name', message: `来源名已存在：${name}` };
    }
    const wake = input.wake ?? 'always';
    if (!isWakePolicy(wake)) {
      return { ok: false, code: 'invalid-wake', message: 'wake 只能是 always / critical / never' };
    }
    const token = `ing_${this.random(24).toString('base64url')}`;
    const now = this.now().toISOString();
    const id = this.allocateId();
    const record: IngressSourceRecord = {
      id,
      name,
      hash: hashToken(token),
      enabled: true,
      wake,
      createdAt: now,
      rotatedAt: now,
    };
    this.sources.push(record);
    const saved = this.save();
    if (!saved.ok) {
      this.sources.pop();
      return saved;
    }
    return { ok: true, token, source: viewOf(record) };
  }

  /** 轮换指定来源的 token：旧 token 立即失效，新明文仅返回一次 */
  rotate(id: string): IngressSourceMutation {
    this.load();
    const record = this.sources.find((source) => source.id === id);
    if (record === undefined) {
      return { ok: false, code: 'not-found', message: `来源不存在：${id}` };
    }
    const prevHash = record.hash;
    const prevRotatedAt = record.rotatedAt;
    const token = `ing_${this.random(24).toString('base64url')}`;
    record.hash = hashToken(token);
    record.rotatedAt = this.now().toISOString();
    const saved = this.save();
    if (!saved.ok) {
      record.hash = prevHash;
      record.rotatedAt = prevRotatedAt;
      return saved;
    }
    return { ok: true, token, source: viewOf(record) };
  }

  /** 切换或显式设置启用状态（`enabled` 省略时翻转当前值） */
  toggle(id: string, enabled?: boolean): IngressSourceToggleMutation {
    this.load();
    const record = this.sources.find((source) => source.id === id);
    if (record === undefined) {
      return { ok: false, code: 'not-found', message: `来源不存在：${id}` };
    }
    const prevEnabled = record.enabled;
    record.enabled = enabled ?? !record.enabled;
    const saved = this.save();
    if (!saved.ok) {
      record.enabled = prevEnabled;
      return saved;
    }
    return { ok: true, source: viewOf(record) };
  }

  /** `toggle(id, enabled)` 的语义别名（兼容上游调用） */
  setEnabled(id: string, enabled: boolean): IngressSourceToggleMutation {
    return this.toggle(id, enabled);
  }

  /** 删除指定来源 */
  delete(id: string): IngressSourceDeleteMutation {
    this.load();
    const index = this.sources.findIndex((source) => source.id === id);
    if (index < 0) {
      return { ok: false, code: 'not-found', message: `来源不存在：${id}` };
    }
    const [removed] = this.sources.splice(index, 1);
    const saved = this.save();
    if (!saved.ok && removed !== undefined) {
      this.sources.splice(index, 0, removed);
      return saved;
    }
    return { ok: true, source: viewOf(removed!) };
  }

  /** `delete(id)` 的语义别名（兼容上游调用） */
  remove(id: string): IngressSourceDeleteMutation {
    return this.delete(id);
  }

  private allocateId(): string {
    for (let i = 0; i < 8; i += 1) {
      const candidate = `ing_${this.random(6).toString('hex')}`;
      if (!this.sources.some((s) => s.id === candidate)) return candidate;
    }
    return `ing_${this.random(12).toString('hex')}`;
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!existsSync(this.file)) return;
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.file, 'utf8'));
      if (typeof parsed !== 'object' || parsed === null) return;
      const raw = (parsed as { sources?: unknown }).sources;
      if (!Array.isArray(raw)) return;
      this.sources = raw.filter(isSourceRecord);
    } catch {
      // 坏文件按空表处理：不拖死启动与投递，下次写入时覆盖恢复
      this.sources = [];
    }
  }

  private save(): { ok: true } | IngressSourceError {
    try {
      const doc: IngressSourcesFileV1 = { v: 1, sources: this.sources };
      writeFileAtomicSync(this.file, `${JSON.stringify(doc, null, 2)}\n`);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        code: 'write-failed',
        message: `Ingress 来源注册表写入失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}

// ──────────────────────────────── 载荷解析与唤醒策略 ────────────────────────────────

function pickTrimmedString(obj: Record<string, unknown>, key: string, maxLen: number): string | undefined {
  const raw = obj[key];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  return trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen);
}

/**
 * 从已解析的 webhook JSON 载荷中提取结构化 ingress 字段。
 * 非对象或缺失字段一律忽略，绝不抛出。
 */
export function ingressFieldsOf(parsed: unknown): IngressParsedFields {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {};
  }
  const obj = parsed as Record<string, unknown>;
  const out: IngressParsedFields = {};
  const source = pickTrimmedString(obj, 'source', 128);
  if (source !== undefined) out.source = source;
  const kind = pickTrimmedString(obj, 'kind', 128);
  if (kind !== undefined) out.kind = kind;
  const rawSeverity = pickTrimmedString(obj, 'severity', 64);
  if (rawSeverity !== undefined) {
    out.severity = rawSeverity.toLowerCase();
  }
  const title = pickTrimmedString(obj, 'title', 256);
  if (title !== undefined) out.title = title;
  const message = pickTrimmedString(obj, 'message', 4_000);
  if (message !== undefined) out.message = message;
  const observedAt = pickTrimmedString(obj, 'observedAt', 64);
  if (observedAt !== undefined) out.observedAt = observedAt;
  return out;
}

/**
 * 依据来源的唤醒策略与事件严重级别判断是否应唤醒 turn。
 * - `always`：始终唤醒；
 * - `critical`：仅当 `severity` 为 `critical`（大小写不敏感）时唤醒；
 * - `never`：从不唤醒（仅落 internal 事件留痕）。
 */
export function shouldWakeByPolicy(wake: IngressWakePolicy, severity?: string | null): boolean {
  switch (wake) {
    case 'always':
      return true;
    case 'never':
      return false;
    case 'critical':
      return typeof severity === 'string' && severity.trim().toLowerCase() === 'critical';
  }
}
