import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, rename } from 'node:fs/promises';
import { closeSync, existsSync, openSync, opendirSync, readSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileVersionPathOf, isInsideRoot, VERSION_SCOPE_WORKSPACE, writeFileVersion } from './versions.ts';
import { expandRealPath } from '../util/real-path.ts';
import { invalidateMemorySource, memoryHash, readMemoryDocument } from './memory-source.ts';

const queues = new Map<string, Promise<unknown>>();
const JOURNAL_MAX_BYTES = 256 * 1024;

export interface MemoryChange { path: string; before: string | null; after: string | null }
export interface MemoryRevision { hash: string; bytes: number; at: string; source: string }

export function memoryHistoryPath(dataDir: string, input: string): string | null {
  const path = input.replace(/\\/gu, '/');
  const parts = path.split('/');
  if (parts.length < 2 || !['MEMORIES', 'diary'].includes(parts[0]!) || !/\.md$/iu.test(path)
    || parts.some(part => !part || part === '..' || part.startsWith('.')) || parts.at(-1) === 'INDEX.md') return null;
  return path;
}

export function memoryPathForAbsolute(dataDir: string, path: string): string | null {
  const root = expandRealPath(resolve(dataDir, 'workspace'));
  const target = expandRealPath(path);
  if (!isInsideRoot(root, target)) return null;
  return memoryHistoryPath(dataDir, relative(root, target).replace(/\\/gu, '/'));
}

function journalPath(dataDir: string, path: string): string {
  return join(dataDir, '.versions', 'memory-history', `${memoryHash(path)}.jsonl`);
}

/** Reuse the existing immutable version store. The journal holds metadata, never note bodies. */
export async function recordMemoryChanges(dataDir: string, changes: readonly MemoryChange[], source: string): Promise<void> {
  const managed = changes.filter(change => memoryHistoryPath(dataDir, change.path) !== null && change.before !== change.after);
  if (!managed.length) return;
  const key = resolve(dataDir);
  const write = (queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    for (const change of managed) {
      const before = change.before === null ? null : await writeFileVersion(dataDir, VERSION_SCOPE_WORKSPACE, change.path, change.before);
      const after = change.after === null ? null : await writeFileVersion(dataDir, VERSION_SCOPE_WORKSPACE, change.path, change.after);
      const path = journalPath(dataDir, change.path);
      await mkdir(dirname(path), { recursive: true });
      if (existsSync(path) && statSync(path).size > JOURNAL_MAX_BYTES) await rename(path, `${path}.previous`);
      await appendFile(path, JSON.stringify({ id: randomUUID(), at: new Date().toISOString(), source: source.slice(0, 120),
        before: before?.diffHash ?? null, after: after?.diffHash ?? null }) + '\n', { mode: 0o600 });
      invalidateMemorySource(join(dataDir, 'workspace', change.path));
    }
  });
  queues.set(key, write);
  try { await write; }
  finally { if (queues.get(key) === write) queues.delete(key); }
}

function journalRows(dataDir: string, path: string): Array<{ at: string; source: string; before: string | null; after: string | null }> {
  const file = journalPath(dataDir, path);
  const rows: Array<{ at: string; source: string; before: string | null; after: string | null }> = [];
  for (const candidate of [`${file}.previous`, file]) {
    let fd: number | undefined;
    try {
      const size = statSync(candidate).size;
      const start = Math.max(0, size - JOURNAL_MAX_BYTES);
      const buffer = Buffer.alloc(size - start);
      fd = openSync(candidate, 'r'); readSync(fd, buffer, 0, buffer.length, start);
      const lines = buffer.toString('utf8').split('\n');
      if (start) lines.shift();
      for (const line of lines) {
        try {
          const row = JSON.parse(line);
          if (typeof row.at === 'string' && Number.isFinite(Date.parse(row.at)) && typeof row.source === 'string'
            && (row.before === null || /^[a-f0-9]{64}$/u.test(row.before))
            && (row.after === null || /^[a-f0-9]{64}$/u.test(row.after))) rows.push(row);
        } catch { /* Ignore a torn final journal line. Immutable versions remain readable. */ }
      }
    } catch { /* A file can predate its journal. */ }
    finally { if (fd !== undefined) closeSync(fd); }
  }
  return rows;
}

/** 最近一次由受管写路径记录的修订时间；旧文件没有日志时返回 null，由调用方明确降级。 */
export function latestMemoryRecordedAt(dataDir: string, input: string): string | null {
  const path = memoryHistoryPath(dataDir, input);
  if (!path) return null;
  const rows = journalRows(dataDir, path);
  for (let i = rows.length - 1; i >= 0; i--) {
    const at = Date.parse(rows[i]!.at);
    if (Number.isFinite(at)) return new Date(at).toISOString();
  }
  return null;
}

export function listMemoryRevisions(dataDir: string, input: string, limit = 50): MemoryRevision[] {
  const path = memoryHistoryPath(dataDir, input);
  if (!path) throw new Error('版本历史只接受 MEMORIES/ 或 diary/ 下的 Markdown 文件。');
  const recent = new Map<string, { at: string; source: string; order: number }>();
  let order = 0;
  for (const row of journalRows(dataDir, path)) {
    if (row.before && !recent.has(row.before)) recent.set(row.before, { at: row.at, source: '修改前', order: order++ });
    if (row.after) recent.set(row.after, { at: row.at, source: row.source, order: order++ });
  }
  const directory = dirname(fileVersionPathOf(dataDir, VERSION_SCOPE_WORKSPACE, path, '0'.repeat(64)));
  const found: Array<MemoryRevision & { time: number; order: number }> = [];
  const take = Number.isFinite(limit) ? Math.max(1, Math.min(100, Math.floor(limit))) : 50;
  let dir;
  try {
    if (!isInsideRoot(realpathSync(join(dataDir, '.versions')), realpathSync(directory))) return [];
    dir = opendirSync(directory);
  } catch { return []; }
  try {
    for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
      if (!entry.isFile() || !/^[a-f0-9]{64}\.md$/u.test(entry.name)) continue;
      const hash = entry.name.slice(0, -3);
      const stat = statSync(join(directory, entry.name));
      const meta = recent.get(hash);
      const at = meta?.at ?? stat.mtime.toISOString();
      found.push({ hash, bytes: stat.size, at, source: meta?.source ?? '版本快照', time: Date.parse(at), order: meta?.order ?? -1 });
      found.sort((a, b) => b.time - a.time || b.order - a.order || a.hash.localeCompare(b.hash));
      if (found.length > take) found.pop();
    }
  } finally { dir.closeSync(); }
  return found.map(({ time: _time, order: _order, ...revision }) => revision);
}

export function readMemoryRevision(dataDir: string, input: string, revision: string): string | null {
  const path = memoryHistoryPath(dataDir, input);
  if (!path || !/^[a-f0-9]{64}$/u.test(revision)) throw new Error('请提供记忆路径及历史列表中的完整版本指纹。');
  const file = fileVersionPathOf(dataDir, VERSION_SCOPE_WORKSPACE, path, revision);
  if (!existsSync(file)) return null;
  const document = readMemoryDocument(file, join(dataDir, '.versions'));
  if (!document) throw new Error('历史版本超出读取上限、不可读取或链接超出版本目录。');
  const text = document.text;
  if (memoryHash(text) !== revision) throw new Error('历史版本的内容指纹不符，拒绝读取。');
  return text;
}
