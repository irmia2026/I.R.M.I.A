import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createServer, type RequestListener } from 'node:http';
import { gzipSync, brotliCompressSync, deflateSync } from 'node:zlib';
import { createNetTools, isBlockedAddress } from '../src/tools/net.ts';
import { pinnedHttpFetch } from '../src/tools/http-transport.ts';
import { htmlImageCandidates } from '../src/tools/html-to-md.ts';

async function serve(t: TestContext, handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => {
    server.closeAllConnections(); server.close(error => error ? reject(error) : resolve());
  }));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
const ctx = { callId: 'fetch-upgrade', turn: 1, step: 1, workspaceRoot: process.cwd(), signal: new AbortController().signal };
function tools(options: Parameters<typeof createNetTools>[0] = {}) {
  const defs = createNetTools({ allowedHosts: ['127.0.0.1'], ...options });
  return (name: string, args: unknown) => defs.find(tool => tool.name === name)!.handler(args, ctx);
}

test('HTTP pins the vetted DNS result and preserves the hostname; mixed private answers fail before dialing', async t => {
  let host = '';
  let calls = 0;
  const origin = await serve(t, (req, res) => { calls++; host = req.headers.host!; res.end('pinned'); });
  const url = origin.replace('127.0.0.1', 'browser-fixture.invalid');
  let resolutions = 0;
  const response = await pinnedHttpFetch(url, { signal: AbortSignal.timeout(3000) }, new Set(['browser-fixture.invalid']), isBlockedAddress,
    async () => { resolutions++; return [{ address: '127.0.0.1', family: 4 }]; });
  assert.equal(await response.text(), 'pinned');
  assert.equal(resolutions, 1);
  assert.equal(host, new URL(url).host);
  await assert.rejects(pinnedHttpFetch(url, {}, new Set(), isBlockedAddress, async () => [
    { address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 },
  ]), { code: 'SSRF_BLOCKED' });
  assert.equal(calls, 1);
  await assert.rejects(pinnedHttpFetch(url, { signal: AbortSignal.timeout(20) }, new Set(), isBlockedAddress,
    () => new Promise(() => undefined)), { name: 'TimeoutError' });
});

test('HTTP streams decoded gzip/br/deflate within the response limit, preserves text and handles empty statuses', async t => {
  const text = '中文正文\n' + 'x'.repeat(8000);
  const encoders = { gzip: gzipSync, br: brotliCompressSync, deflate: deflateSync };
  const origin = await serve(t, (req, res) => {
    const name = req.url!.slice(1);
    if (name === 'empty') { res.writeHead(204, { 'content-encoding': 'gzip' }); res.end(); return; }
    const data = encoders[name as keyof typeof encoders](Buffer.from(text));
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-encoding': name, 'content-length': data.length });
    res.end(data);
  });
  const invoke = tools();
  for (const encoding of Object.keys(encoders)) {
    const result = await invoke('http_get', { url: `${origin}/${encoding}` });
    assert.equal(result.isError, undefined, result.content);
    assert.ok(result.content.includes(text));
  }
  const limited = await tools({ maxResponseBytes: 256 })('http_get', { url: `${origin}/gzip` });
  assert.match(limited.content, /按字节截断/u);
  assert.ok(limited.content.length < 2000);
  assert.equal((await invoke('http_get', { url: `${origin}/empty` })).isError, undefined);
});

test('cross-origin redirects remove credentials and POST-to-GET removes body framing headers', async t => {
  let observed: { method?: string; authorization?: string; cookie?: string; length?: string; contentType?: string } = {};
  const target = await serve(t, (req, res) => {
    observed = { method: req.method, authorization: req.headers.authorization, cookie: req.headers.cookie,
      length: req.headers['content-length'], contentType: req.headers['content-type'] };
    res.setHeader('content-type', 'text/plain'); res.end('redirected');
  });
  const source = await serve(t, (_req, res) => { res.writeHead(303, { location: target }); res.end(); });
  const result = await tools({ enablePost: true })('http_post', { url: source, body: 'body', headers: { Authorization: 'secret', Cookie: 'private' } });
  assert.equal(result.isError, undefined, result.content);
  assert.deepEqual(observed, { method: 'GET', authorization: undefined, cookie: undefined, length: undefined, contentType: undefined });
});

test('HTML candidates use metadata/lazy srcset, resolve URLs, reject unsafe schemes, deduplicate and bound output', () => {
  const html = `<base href="/assets/"><meta property="og:image" content="cover.jpg#preview">
    <img src="cover.jpg" alt="duplicate"><img data-src="lazy.jpg" alt="图">
    <source srcset="small.jpg 300w, large.jpg 1200w"><img src="pixel.gif" width="1">
    <img src="data:image/png;base64,a"><img src="javascript:alert(1)"><img src="https://user:pass@site.test/private.jpg">`;
  const images = htmlImageCandidates(html, 'https://site.test/article');
  assert.deepEqual(images.map(image => image.url), ['https://site.test/assets/cover.jpg', 'https://site.test/assets/lazy.jpg', 'https://site.test/assets/large.jpg']);
  assert.equal(images[1]!.alt, '图');
  assert.equal(htmlImageCandidates(html, 'https://site.test/article', 1).length, 1);
  assert.deepEqual(htmlImageCandidates(html, 'https://site.test/article', 0), []);
  assert.deepEqual(htmlImageCandidates('<img '.repeat(100_000), 'https://site.test'), []);
});

test('GET continuation uses one bounded snapshot, refresh fetches new text, and output format stays separate', async t => {
  let count = 0;
  const origin = await serve(t, (_req, res) => { count++; res.setHeader('content-type', 'text/plain'); res.end(`${count}abcdefghijk`); });
  const invoke = tools();
  assert.match((await invoke('http_get', { url: origin, max_chars: 4 })).content, /1abc/u);
  assert.match((await invoke('http_get', { url: origin, max_chars: 4, offset: 4 })).content, /defg/u);
  assert.equal(count, 1);
  await invoke('http_get', { url: origin, offset: 4, refresh: true });
  assert.equal(count, 2);
  await invoke('http_get', { url: origin });
  assert.equal(count, 3);
  const html = '<html><title>标题</title><body><h1>正文</h1><img src="/image.png"></body></html>';
  const page = await serve(t, (_req, res) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(html); });
  assert.match((await invoke('http_get', { url: page })).content, /图片候选/u);
  const raw = await invoke('http_get', { url: page, format: 'html' });
  assert.ok(raw.content.includes(html));
  assert.doesNotMatch(raw.content, /图片候选/u);
  assert.doesNotMatch((await invoke('http_get', { url: page, images: false })).content, /图片候选/u);
  assert.equal((await invoke('http_get', { url: page, images: 'false' })).error?.code, 'E_INVALID_ARGS');
});

test('fresh no-store responses invalidate an older continuation snapshot, and custom headers override case-insensitively', async t => {
  let count = 0;
  let agent = '';
  const origin = await serve(t, (req, res) => {
    count++; agent = req.headers['user-agent']!;
    res.setHeader('content-type', 'text/plain');
    if (count > 1) res.setHeader('cache-control', 'no-store');
    res.end(`${count}abcdefghijk`);
  });
  const invoke = tools();
  const headers = { 'User-Agent': 'custom-agent' };
  await invoke('http_get', { url: origin, headers, max_chars: 3 });
  assert.equal(agent, 'custom-agent');
  await invoke('http_get', { url: origin, headers, refresh: true });
  await invoke('http_get', { url: origin, headers, offset: 3 });
  assert.equal(count, 3, 'no-store must not leave the previous page available for continuation');
});
