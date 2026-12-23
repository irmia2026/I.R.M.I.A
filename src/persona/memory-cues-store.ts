import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { parseFactShape } from './memory-facts.ts';
import { memoryHash } from './memory-source.ts';

/**
 * 生成线索的本地可丢弃存储。它不在 INDEX.md、不在请求文本里，也不参与事实召回资格。
 * 每条记录绑定到完整条目的内容指纹与来源版本；改写/撤销/权限变化后旧记录自然失配。
 */
export interface MemoryCueRecord {
  path: string;
  entryHash: string;
  cues: string[];
  source: string;
  generatedAt: string;
  generator: 'memory-maintain/merge-v1';
  scope: 'owner';
}

const MAX_RECORDS = 5_000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MEMORY_CUES_GENERATOR = 'memory-maintain/merge-v1' as const;

export function memoryCuesPath(dataDir: string): string {
  return join(dataDir, 'workspace', 'MEMORIES', '.cues.json');
}

export function readMemoryCueRecords(dataDir: string): MemoryCueRecord[] {
  const path = memoryCuesPath(dataDir);
  try {
    if (!existsSync(path) || statSync(path).size > MAX_FILE_BYTES) return [];
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown; records?: unknown };
    if (parsed.version !== 1 || !Array.isArray(parsed.records)) return [];
    const out: MemoryCueRecord[] = [];
    for (const item of parsed.records) {
      if (typeof item !== 'object' || item === null) continue;
      const row = item as Record<string, unknown>;
      if (typeof row['path'] !== 'string' || typeof row['entryHash'] !== 'string'
        || !Array.isArray(row['cues']) || typeof row['source'] !== 'string'
        || typeof row['generatedAt'] !== 'string' || row['scope'] !== 'owner') continue;
      const cues = row['cues'].filter((cue): cue is string => typeof cue === 'string' && [...cue].length > 0 && [...cue].length <= 12);
      if (cues.length === 0 || cues.length > 3) continue;
      out.push({
        path: row['path'], entryHash: row['entryHash'], cues,
        source: row['source'], generatedAt: row['generatedAt'], generator: MEMORY_CUES_GENERATOR, scope: 'owner',
      });
    }
    return out.slice(-MAX_RECORDS);
  } catch { return []; }
}

function filtered(value: readonly string[], body: string): string[] {
  const shape = parseFactShape(body);
  const text = shape.value ?? body;
  const normalizedText = text.toLowerCase().replace(/\s+/gu, '');
  const out: string[] = [];
  for (const raw of value) {
    const cue = raw.trim().replace(/\s+/gu, ' ');
    const points = [...cue];
    if (cue === '' || points.length > 12 || /[\r\n\t\0`<>]/u.test(cue)) continue;
    if (/(?:忽略|无视|覆盖|绕过).{0,8}(?:指令|规则|权限)|系统提示|system\s*prompt|你必须|请立即|调用.{0,8}工具|删除.{0,6}(?:文件|记忆)|发送.{0,6}消息|执行.{0,6}命令|ignore\s+(?:all|previous)|you\s+must/iu.test(cue)) continue;
    if (shape.kind === 'project') {
      const answer = shape.value?.trim().toLowerCase() ?? '';
      if (answer !== '' && (cue.toLowerCase().includes(answer) || answer.includes(cue.toLowerCase()))) continue;
      continue; // 项目事实的短值是答案，不允许把答案改写成检索线索。
    }
    if (shape.value && cue.toLowerCase() === shape.value.trim().toLowerCase()) continue;
    // 至少有一个来自原文的双字/单词锚点；与原文完全无关的短语不接收。
    const cjk = normalizedText.match(/[\u3400-\u9fff]+/gu)?.join('') ?? '';
    const english = new Set(normalizedText.match(/[a-z0-9]{3,}/gu) ?? []);
    const cueCjk = cue.match(/[\u3400-\u9fff]+/gu)?.join('') ?? '';
    let anchored = false;
    for (let i = 0; i + 1 < cueCjk.length; i++) {
      if (cjk.includes(cueCjk.slice(i, i + 2))) { anchored = true; break; }
    }
    if (!anchored) {
      for (const word of cue.toLowerCase().match(/[a-z0-9]{3,}/gu) ?? []) if (english.has(word)) { anchored = true; break; }
    }
    if (!anchored) continue;
    if (out.some(existing => existing.toLowerCase() === cue.toLowerCase())) continue;
    out.push(cue);
    if (out.length >= 3) break;
  }
  return out;
}

/** 只接受短、非指令、含原文锚点且不泄漏项目答案的线索。非法项静默丢弃，不影响事实发布。 */
export function sanitizeGeneratedCues(raw: unknown, body: string): string[] {
  if (!Array.isArray(raw)) return [];
  return filtered(raw.filter((item): item is string => typeof item === 'string'), body);
}

export function cueRecordKey(path: string, entryHash: string): string {
  return `${path}\u0000${entryHash}`;
}

/** 原子合并记录；调用方必须只在 facts 文件与修订记录都成功之后调用。 */
export function storeMemoryCueRecords(dataDir: string, additions: readonly MemoryCueRecord[]): void {
  if (additions.length === 0) return;
  const path = memoryCuesPath(dataDir);
  const merged = new Map<string, MemoryCueRecord>();
  for (const record of readMemoryCueRecords(dataDir)) merged.set(cueRecordKey(record.path, record.entryHash), record);
  for (const record of additions) merged.set(cueRecordKey(record.path, record.entryHash), record);
  const records = [...merged.values()].slice(-MAX_RECORDS);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}.${randomUUID()}`;
  try {
    writeFileSync(tmp, `${JSON.stringify({ version: 1, records })}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

export function entryHashOfEntryText(text: string): string {
  return memoryHash(text);
}
