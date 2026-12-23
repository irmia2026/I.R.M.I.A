/** 把附件短引用（aN）按需取到一个本机文件，供 vision_read 直接识图。 */
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { ShortRefs } from '../channel/short-refs.ts';
import type { ToolContext } from './types.ts';
import {
  defaultNetDeps, fetchFollowingRedirects, readBodyLimited, type NetDeps, type SsrfPolicy,
} from './net.ts';

const MAX_SHORT_ATTACHMENT_BYTES = 24 * 1024 * 1024;

function extensionFor(name: string | undefined, contentType: string): string {
  const named = (name ?? '').trim();
  const ext = extname(named).toLowerCase();
  if (/^\.[a-z0-9]{1,5}$/u.test(ext)) return ext;
  const mime = contentType.split(';', 1)[0]!.trim().toLowerCase();
  return new Map([
    ['image/png', '.png'], ['image/jpeg', '.jpg'], ['image/webp', '.webp'],
    ['image/gif', '.gif'], ['image/bmp', '.bmp'],
  ]).get(mime) ?? '.bin';
}

export async function fetchShortAttachmentFile(
  shortRefs: ShortRefs, dataDir: string, ref: string, ctx: ToolContext,
  options: { allowedHosts?: string[]; deps?: Partial<NetDeps> } = {},
): Promise<{ ok: true; path: string; mime: string; name?: string } | { ok: false; reason: string }> {
  const resolved = shortRefs.resolveAttachment(ref);
  if (!resolved.ok) return { ok: false, reason: resolved.reason };
  const url = (resolved.url ?? '').trim();
  if (url === '') return { ok: false, reason: `附件引用 ${ref} 暂时没有可下载地址，请先 read_channel 获取最新引用。` };
  const policy: SsrfPolicy = { allowedHosts: new Set(options.allowedHosts ?? []), maxRedirects: 5 };
  const deps: NetDeps = { ...defaultNetDeps, ...options.deps };
  const timeout = AbortSignal.timeout(30_000);
  const signal = AbortSignal.any([ctx.signal, timeout]);
  const result = await fetchFollowingRedirects(
    url,
    { method: 'GET', headers: { 'user-agent': 'IRMIA-short-attachment/1.0' } },
    policy, deps, signal, ctx, timeout,
  );
  if (!result.ok) return { ok: false, reason: result.message };
  const response = result.response;
  if (response.status < 200 || response.status >= 300) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, reason: `附件下载失败（HTTP ${response.status}）；临时地址可能已过期，请重新 read_channel。` };
  }
  const contentType = response.headers.get('content-type') ?? '';
  const body = await readBodyLimited(response, MAX_SHORT_ATTACHMENT_BYTES);
  if (body.truncated) return { ok: false, reason: '附件超过 24 MiB，不能用短引用直接识图；可改用其他方式读取。' };
  if (body.buf.length === 0) return { ok: false, reason: '附件内容为空或临时地址已失效，请重新 read_channel。' };
  const ext = extensionFor(resolved.name, contentType);
  const dir = join(dataDir, 'workspace', 'downloads', 'short-refs');
  await mkdir(dir, { recursive: true });
  const target = join(dir, `${resolved.alias}${ext}`);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(tmp, body.buf);
    await rename(tmp, target);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    return { ok: false, reason: `附件落盘失败：${error instanceof Error ? error.message : String(error)}` };
  }
  const mime = contentType.split(';', 1)[0]!.trim() || 'application/octet-stream';
  return { ok: true, path: target, mime, ...(resolved.name === undefined ? {} : { name: resolved.name }) };
}
