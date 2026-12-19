import { createHash } from 'node:crypto';
import { closeSync, openSync, opendirSync, readSync, realpathSync, statSync, type Dirent } from 'node:fs';
import { resolve } from 'node:path';
import { decodeText } from '../util/bytes-text.ts';
import { isInsideRoot } from './versions.ts';

export const MEMORY_SOURCE_MAX_BYTES = 8 * 1024 * 1024;
export const MEMORY_SOURCE_MAX_LINES = 100_000;
export const MEMORY_SOURCE_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_CACHED_FILES = 256;

export interface MemoryDocument {
  path: string;
  text: string;
  lines: readonly string[];
  hash: string;
  stamp: string;
  bytes: number;
  mtime: string;
  partial: boolean;
}
type Cached = { document: MemoryDocument; bytes: number };
const cache = new Map<string, Cached>();
let bytes = 0;
let reads = 0;
let hits = 0;

export function memoryHash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function stamp(path: string): { key: string; bytes: number; mtime: string } {
  const stat = statSync(path, { bigint: true });
  if (!stat.isFile()) throw new Error('记忆路径必须指向文件');
  return { key: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`, bytes: Number(stat.size),
    mtime: new Date(Number(stat.mtimeNs / 1_000_000n)).toISOString() };
}

/** Cache only unchanged source files; real paths prevent a memory link from escaping its root. */
export function readMemoryDocument(path: string, root?: string): MemoryDocument | null {
  try {
    const real = realpathSync(path);
    if (root && !isInsideRoot(realpathSync(root), real)) return null;
    const key = process.platform === 'win32' ? real.toLowerCase() : real;
    const before = stamp(real);
    const old = cache.get(key);
    if (old?.document.stamp === before.key) {
      hits++;
      cache.delete(key); cache.set(key, old);
      return old.document;
    }
    if (old) { cache.delete(key); bytes -= old.bytes; }
    if (before.bytes > MEMORY_SOURCE_MAX_BYTES) return null;
    reads++;
    // Never let a concurrent append turn a small stat into an unbounded read.
    const fd = openSync(real, 'r');
    const buffer = Buffer.alloc(before.bytes + 1);
    let length = 0;
    try {
      while (length < buffer.length) {
        const count = readSync(fd, buffer, length, buffer.length - length, null);
        if (!count) break;
        length += count;
      }
    } finally { closeSync(fd); }
    if (length !== before.bytes || stamp(real).key !== before.key) return null;
    const raw = buffer.subarray(0, length);
    const text = decodeText(raw).text;
    if (text.includes('\0')) return null;
    const lines = text.split(/\r?\n/u, MEMORY_SOURCE_MAX_LINES + 1);
    const partial = lines.length > MEMORY_SOURCE_MAX_LINES;
    if (partial) lines.length = MEMORY_SOURCE_MAX_LINES;
    const document: MemoryDocument = { path: real, text, lines, hash: memoryHash(text), stamp: before.key,
      bytes: before.bytes, mtime: before.mtime, partial };
    const size = text.length * 2 + lines.length * 32 + 512;
    if (size <= MEMORY_SOURCE_CACHE_BYTES) {
      cache.set(key, { document, bytes: size }); bytes += size;
      while (bytes > MEMORY_SOURCE_CACHE_BYTES || cache.size > MAX_CACHED_FILES) {
        const first = cache.keys().next().value!;
        bytes -= cache.get(first)!.bytes; cache.delete(first);
      }
    }
    return document;
  } catch { return null; }
}

export function invalidateMemorySource(path: string): void {
  const normalized = resolve(path);
  for (const [key, item] of cache) {
    if (key === normalized || key.toLowerCase() === normalized.toLowerCase()) {
      cache.delete(key); bytes -= item.bytes;
    }
  }
}

export function memorySourceCacheStats(): { files: number; bytes: number; reads: number; hits: number } {
  return { files: cache.size, bytes, reads, hits };
}

/** Bound enumeration before sorting, including directories with unrelated files. */
export function memoryDirectoryEntries(path: string, limit = 20_000): { entries: Dirent[]; partial: boolean } {
  const entries: Dirent[] = [];
  const directory = opendirSync(path);
  let partial = false;
  try {
    for (let child = directory.readSync(); child !== null; child = directory.readSync()) {
      if (entries.length >= limit) { partial = true; break; }
      entries.push(child);
    }
  } finally { directory.closeSync(); }
  entries.sort((a, b) => a.name.localeCompare(b.name, 'en'));
  return { entries, partial };
}
