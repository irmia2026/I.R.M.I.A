import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

export async function withNetworkSignal<T>(work: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) { void work.catch(() => undefined); throw signal.reason; }
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => { signal.removeEventListener('abort', abort); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

type ResolveHost = (host: string) => Promise<Array<{ address: string; family: number }>>;

/** Resolve once per connection and give the socket a vetted IP, retaining TLS SNI and Host. */
export async function pinnedHttpFetch(url: string, init: RequestInit, allowedHosts: ReadonlySet<string>,
  blocked: (address: string) => boolean,
  resolveHost: ResolveHost = host => lookup(host, { all: true })): Promise<Response> {
  init.signal?.throwIfAborted();
  const parsed = new URL(url);
  const host = parsed.hostname.replace(/^\[|\]$/gu, '');
  const addresses = await withNetworkSignal(resolveHost(host), init.signal);
  if (addresses.length === 0 || (!allowedHosts.has(host.toLowerCase()) && addresses.some(item => blocked(item.address)))) {
    throw Object.assign(new Error('目标 DNS 地址被 SSRF 防护拒绝。'), { code: 'SSRF_BLOCKED' });
  }
  init.signal?.throwIfAborted();
  const address = addresses[0]!;
  return new Promise((resolve, reject) => {
    const request = (parsed.protocol === 'https:' ? httpsRequest : httpRequest)(parsed, {
      method: init.method ?? 'GET', headers: Object.fromEntries(new Headers(init.headers).entries()),
      agent: false, signal: init.signal ?? undefined,
      lookup: (_hostname, _options, callback) => {
        // Node's family-selection lookup can request an array of addresses.
        if (typeof _options === 'object' && _options.all) callback(null, addresses as any);
        else callback(null, address.address, address.family);
      },
    }, incoming => {
      try {
        const status = incoming.statusCode ?? 502;
        const noBody = [204, 205, 304].includes(status);
        if (status < 200 || status > 599) throw new Error(`HTTP 响应状态码不受支持：${status}`);
        const headers = new Headers();
        for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
          headers.append(incoming.rawHeaders[index]!, incoming.rawHeaders[index + 1]!);
        }
        const encoding = headers.get('content-encoding')?.trim().toLowerCase();
        const decoder = noBody ? null : encoding === 'gzip' ? createGunzip() : encoding === 'br' ? createBrotliDecompress()
          : encoding === 'deflate' ? createInflate() : null;
        let stream: Readable = incoming;
        if (decoder) {
          incoming.on('error', error => decoder.destroy(error));
          decoder.once('close', () => incoming.destroy());
          stream = incoming.pipe(decoder);
          headers.delete('content-encoding');
          headers.delete('content-length');
        }
        if (noBody) incoming.resume();
        resolve(new Response(noBody ? null : Readable.toWeb(stream) as ReadableStream<Uint8Array>, {
          status, statusText: incoming.statusMessage ?? '', headers,
        }));
      } catch (error) {
        incoming.destroy();
        request.destroy();
        reject(error);
      }
    });
    request.on('error', reject);
    if (init.body !== undefined && init.body !== null) request.write(init.body);
    request.end();
  });
}
