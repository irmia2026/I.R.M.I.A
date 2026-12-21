import { readFileSync, statSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildContextImage, sniffImageMediaType } from '../log/types.ts';
import { ensureGifMatrix } from '../channel/gif-matrix.ts';
import { writePillowImage } from './pillow.ts';

export const IMAGE_BYTE_LIMIT = 1_500_000;

// Conservative shortcut for the worker's unchanged case. Unknown layouts and
// orientation metadata always go through Pillow, as do images near the size limit.
export function canReuseImage(bytes: Buffer): boolean {
  if (bytes.length < 32 || bytes.length > 600_000) return false;
  const fits = (w: number, h: number) => w > 0 && h > 0 && Math.max(w, h) <= 4096
    && Math.ceil(h / 42) * (Math.ceil(w / 42) + 1) + 2 <= 1024;
  if (bytes.length <= 300_000 && bytes.toString('hex', 0, 16) === '89504e470d0a1a0a0000000d49484452') {
    return !bytes.includes('eXIf') && fits(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
  }
  if (bytes.readUInt16BE(0) !== 0xffd8 || bytes.includes('Exif')) return false;
  // Walk JPEG segments by their declared lengths, never search compressed data for dimensions.
  for (let pos = 2; pos + 9 < bytes.length && bytes[pos] === 0xff;) {
    const marker = bytes[pos + 1]!;
    const length = bytes.readUInt16BE(pos + 2);
    if (length < 2 || pos + 2 + length > bytes.length) return false;
    if (marker === 0xc0 || marker === 0xc2) {
      return length >= 11 && fits(bytes.readUInt16BE(pos + 7), bytes.readUInt16BE(pos + 5));
    }
    if (marker !== 0xdb && marker !== 0xc4 && marker !== 0xfe && (marker < 0xe0 || marker > 0xef)) return false;
    pos += 2 + length;
  }
  return false;
}

export async function prepareImageFile(source: string, dest: string, precise = false, timeoutMs = 4000) {
  try {
    if ((await stat(source)).size <= 600_000 && canReuseImage(await readFile(source))) return { changed: false };
  } catch { return { error: '图片原件无法读取' }; }
  return encodeFile(source, dest, precise, timeoutMs);
}

async function encodeFile(source: string, dest: string, precise: boolean, timeoutMs: number) {
  const result = await writePillowImage('context', source, dest, [String(IMAGE_BYTE_LIMIT), precise ? 'precise' : 'auto'],
    timeoutMs, file => statSync(file).size <= IMAGE_BYTE_LIMIT && sniffImageMediaType(readFileSync(file)) !== null);
  if ('error' in result) return result;
  const value = result.value as { static?: boolean } | null;
  return { changed: value?.static !== true };
}

// Work on a snapshot so a tool editing its source cannot change the bytes under a vision cache key.
export async function prepareImageBytes(bytes: Buffer, precise = false) {
  if (bytes.length < 32 || bytes.length > 24 * 1024 * 1024 || !sniffImageMediaType(bytes) || canReuseImage(bytes)) return null;
  const dir = await mkdtemp(join(tmpdir(), 'irmia-image-'));
  try {
    const source = join(dir, 'source');
    const dest = join(dir, 'result');
    await writeFile(source, bytes, { flag: 'wx', mode: 0o600 });
    if (sniffImageMediaType(bytes) === 'image/gif') {
      const matrix = await ensureGifMatrix(source, dest + '.jpg', { timeoutMs: 3500 });
      if (matrix.ok && matrix.path && statSync(matrix.path).size <= IMAGE_BYTE_LIMIT) return buildContextImage(await readFile(matrix.path), '');
      return null;
    }
    const result = await encodeFile(source, dest, precise, 4000);
    if ('error' in result || !result.changed) return null;
    return buildContextImage(await readFile(dest), '');
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
