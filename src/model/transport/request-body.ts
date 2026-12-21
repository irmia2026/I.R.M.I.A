import { DsClientError } from '../ds-client.ts';

const LIMIT = 48 * 1024 * 1024;

export function serializeRequest(url: string, body: unknown): string {
  const json = JSON.stringify(body);
  // One UTF-16 code unit needs at most three UTF-8 bytes. Avoid scanning small requests twice.
  if (json.length > LIMIT / 3 && /^https:\/\/api\.deepseek\.com(?::443)?\//i.test(url) && Buffer.byteLength(json) > LIMIT) {
    throw new DsClientError({ kind: 'invalid', status: 413, code: 'request_too_large',
      message: '请求体超过 48 MiB，请压缩上下文后重试。' });
  }
  return json;
}
