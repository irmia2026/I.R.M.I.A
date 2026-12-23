import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * 逐条事实的写入/修订时间。旧库在升级前没有逐条记录，保持 null（未知）而不是拿整份文件
 * 的最近修改时间冒充；此后由整理写路径对实际变化的条目记录时间。可丢弃，不参与原文/权限。
 */
export interface MemoryFactTimeRecord {
  path: string;
  entryHash: string;
  recordedAt: string;
}

const MAX_RECORDS = 50_000;
const MAX_FILE_BYTES = 4 * 1024 * 1024;

export function memoryFactMetaPath(dataDir: string): string {
  return join(dataDir, 'workspace', 'MEMORIES', '.fact-meta.json');
}

export function factTimeKey(path: string, entryHash: string): string {
  return `${path}\u0000${entryHash}`;
}

export function readMemoryFactTimes(dataDir: string): Map<string, string> {
  const map = new Map<string, string>();
  const path = memoryFactMetaPath(dataDir);
  try {
    if (!existsSync(path) || statSync(path).size > MAX_FILE_BYTES) return map;
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown; records?: unknown };
    if (parsed.version !== 1 || !Array.isArray(parsed.records)) return map;
    for (const item of parsed.records) {
      if (typeof item !== 'object' || item === null) continue;
      const row = item as Record<string, unknown>;
      if (typeof row['path'] !== 'string' || typeof row['entryHash'] !== 'string'
        || typeof row['recordedAt'] !== 'string' || !Number.isFinite(Date.parse(row['recordedAt']))) continue;
      map.set(factTimeKey(row['path'], row['entryHash']), row['recordedAt']);
    }
    return map;
  } catch { return map; }
}

/** 原子合并逐条记录；调用方只在 facts 与修订记录都成功后调用。 */
export function storeMemoryFactTimes(dataDir: string, additions: readonly MemoryFactTimeRecord[]): void {
  if (additions.length === 0) return;
  const path = memoryFactMetaPath(dataDir);
  const merged = new Map<string, MemoryFactTimeRecord>();
  try {
    if (existsSync(path) && statSync(path).size <= MAX_FILE_BYTES) {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown; records?: unknown };
      if (parsed.version === 1 && Array.isArray(parsed.records)) {
        for (const item of parsed.records) {
          if (typeof item !== 'object' || item === null) continue;
          const row = item as Record<string, unknown>;
          if (typeof row['path'] !== 'string' || typeof row['entryHash'] !== 'string'
            || typeof row['recordedAt'] !== 'string') continue;
          merged.set(factTimeKey(row['path'], row['entryHash']), {
            path: row['path'], entryHash: row['entryHash'], recordedAt: row['recordedAt'],
          });
        }
      }
    }
  } catch { /* 旧派生文件损坏时重建，不影响事实 */ }
  for (const record of additions) merged.set(factTimeKey(record.path, record.entryHash), record);
  const records = [...merged.values()].slice(-MAX_RECORDS);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}.${randomUUID()}`;
  try {
    writeFileSync(tmp, `${JSON.stringify({ version: 1, records })}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}
