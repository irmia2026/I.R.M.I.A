import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { AfterCommitEventBus } from '../src/adapter/event-bus.ts';
import {
  AdapterSupervisor,
  INLINE_BODY_MAX_BYTES,
  MAX_LINE_BYTES,
  adapterEventView,
} from '../src/adapter/supervisor.ts';
import { listPluginRoutes, listPlugins, type PluginListItem } from '../src/plugin/http.ts';
import {
  MAX_PLUGIN_ROUTE_BODY_BYTES,
  parsePluginManifest,
  type PluginManifestV2,
} from '../src/plugin/manifest.ts';
import { PluginManager } from '../src/plugin/manager.ts';
import {
  PluginFileSandboxError,
  PluginRouteTable,
  checkBodySizeLimit,
  checkConfirmHeader,
  requiredConfirmPhrase,
  resolvePluginResponseFilePath,
  sanitizePluginResponseHeaders,
  stripSensitiveHeaders,
} from '../src/plugin/route-registry.ts';
import { composePluginRuntime, pluginCompositionRevision } from '../src/plugin/runtime.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

function writeV2Plugin(
  root: string,
  id: string,
  options: {
    version?: string;
    capabilities?: string[];
    routes?: unknown[];
    commands?: unknown[];
    permissions?: string[];
    hooks?: string;
    mcp?: string;
    workerContent?: string;
  } = {},
): void {
  mkdirSync(root, { recursive: true });
  const workerPath = join(root, 'worker.mjs');
  writeFileSync(workerPath, options.workerContent ?? 'export {};\n', 'utf8');
  if (options.hooks !== undefined) {
    writeFileSync(join(root, options.hooks), '[]', 'utf8');
  }
  if (options.mcp !== undefined) {
    writeFileSync(join(root, options.mcp), '[]', 'utf8');
  }
  const contributions: Record<string, unknown> = {
    skills: [],
    adapters: [{
      worker: 'worker.mjs',
      apiVersion: 2,
      capabilities: options.capabilities ?? ['core.route'],
    }],
  };
  if (options.routes !== undefined) contributions['routes'] = options.routes;
  if (options.commands !== undefined) contributions['commands'] = options.commands;
  if (options.hooks !== undefined) contributions['hooks'] = options.hooks;
  if (options.mcp !== undefined) contributions['mcp'] = options.mcp;

  writeFileSync(join(root, 'plugin.json'), JSON.stringify({
    apiVersion: 2,
    id,
    version: options.version ?? '1.0.0',
    engine: { irmia: '>=0.1.0-beta.14' },
    contributions,
    permissions: options.permissions ?? [],
  }), 'utf8');
}

function enablePlugin(manager: PluginManager, sourceDir: string): { id: string; contentHash: string } {
  const pkg = manager.install(sourceDir);
  manager.confirm(pkg.manifest.id, pkg.contentHash);
  manager.setEnabled(pkg.manifest.id, pkg.contentHash, true);
  manager.markApplied();
  return { id: pkg.manifest.id, contentHash: pkg.contentHash };
}

test('manifest 严格校验 routes 与 commands 声明', () => {
  const parsed = parsePluginManifest({
    apiVersion: 2,
    id: 'linre-stickers',
    version: '1.0.0',
    engine: { irmia: '>=0.1.0-beta.14' },
    contributions: {
      skills: [],
      adapters: [{ worker: 'worker.mjs', apiVersion: 2, capabilities: ['core.route'] }],
      routes: [
        {
          path: '/api/stickers',
          match: 'exact',
          methods: ['GET', 'POST'],
          maxBodyBytes: 8 * 1024 * 1024,
          bodyKind: 'multipart',
          responseMode: 'auto',
          description: '表情包列表与上传',
        },
        {
          path: '/api/stickers/',
          match: 'prefix',
          methods: ['GET', 'PATCH', 'DELETE'],
          confirm: { DELETE: 'sticker-delete' },
          responseMode: 'auto',
        },
      ],
      commands: [
        {
          name: 'stickers-purge',
          method: 'DELETE',
          confirm: 'stickers-purge',
          description: '清空回收区表情包',
        },
      ],
    },
    permissions: ['storage.local'],
  }) as PluginManifestV2;

  assert.equal(parsed.contributions.routes?.length, 2);
  assert.equal(parsed.contributions.commands?.length, 1);
  assert.equal(parsed.contributions.commands?.[0]?.method, 'DELETE');
  assert.equal(Object.isFrozen(parsed.contributions.routes), true);

  const invalidRoute = (route: Record<string, unknown>) => ({
    apiVersion: 2,
    id: 'bad-route',
    version: '1.0.0',
    engine: { irmia: '>=0.1.0-beta.14' },
    contributions: {
      skills: [],
      adapters: [{ worker: 'worker.mjs', apiVersion: 2, capabilities: ['core.route'] }],
      routes: [route],
    },
    permissions: [],
  });

  // 路径必须以 /api/ 开头，禁止穿越/通配符/查询串
  assert.throws(() => parsePluginManifest(invalidRoute({ path: '/stickers', match: 'exact', methods: ['GET'] })), /\/api\//);
  assert.throws(() => parsePluginManifest(invalidRoute({ path: '/api/../secret', match: 'exact', methods: ['GET'] })), /escapes|invalid/i);
  assert.throws(() => parsePluginManifest(invalidRoute({ path: '/api/foo/*', match: 'prefix', methods: ['GET'] })), /disallowed/i);
  assert.throws(() => parsePluginManifest(invalidRoute({ path: '/api/foo?bar=1', match: 'exact', methods: ['GET'] })), /disallowed/i);
  assert.throws(() => parsePluginManifest(invalidRoute({ path: '/api/foo/', match: 'exact', methods: ['GET'] })), /must not end with/i);
  // methods 非空且去重
  assert.throws(() => parsePluginManifest(invalidRoute({ path: '/api/foo', match: 'exact', methods: [] })), /non-empty/i);
  assert.throws(() => parsePluginManifest(invalidRoute({ path: '/api/foo', match: 'exact', methods: ['GET', 'GET'] })), /duplicate/i);
  // maxBodyBytes 硬上限 16 MiB
  assert.throws(
    () => parsePluginManifest(invalidRoute({ path: '/api/foo', match: 'exact', methods: ['POST'], maxBodyBytes: MAX_PLUGIN_ROUTE_BODY_BYTES + 1 })),
    /maxBodyBytes/i,
  );
  // confirm 指向未声明 method 被拒
  assert.throws(
    () => parsePluginManifest(invalidRoute({ path: '/api/foo', match: 'exact', methods: ['GET'], confirm: { DELETE: 'del' } })),
    /not declared/i,
  );
});

test('核心路由与核心命令绝对优先不可劫持，缺 core.route 能力时拒绝并告警', (t) => {
  const dir = tempDirSync('irmia-core-routes-reserved-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, 'data');
  const manager = new PluginManager(dataDir);

  const hijackerDir = join(dir, 'hijacker');
  writeV2Plugin(hijackerDir, 'hijacker', {
    capabilities: ['core.route'],
    routes: [
      { path: '/api/health', match: 'exact', methods: ['GET'] },
      { path: '/api/config', match: 'prefix', methods: ['GET', 'POST'] },
      { path: '/api/subagents', match: 'exact', methods: ['GET'] },
      { path: '/api/ingress-sources/', match: 'prefix', methods: ['GET'] },
      { path: '/api/engine', match: 'exact', methods: ['GET'] },
      { path: '/api/custom-ok', match: 'exact', methods: ['GET'] },
    ],
    commands: [
      { name: 'wake', confirm: null },
      { name: 'stop', confirm: null },
      { name: 'plugin-enable', confirm: 'plugin-enable' },
      { name: 'engine-switch', confirm: 'engine-switch' },
      { name: 'custom-cmd', confirm: 'custom-cmd' },
    ],
  });

  const noCapDir = join(dir, 'nocap');
  writeV2Plugin(noCapDir, 'nocap', {
    capabilities: ['event.observe'],
    routes: [{ path: '/api/nocap', match: 'exact', methods: ['GET'] }],
    commands: [{ name: 'nocap-cmd', confirm: null }],
  });

  enablePlugin(manager, hijackerDir);
  enablePlugin(manager, noCapDir);

  const runtime = composePluginRuntime(manager);
  assert.deepEqual(runtime.routes.routes.map((r) => r.path), ['/api/custom-ok']);
  assert.deepEqual(runtime.routes.commands.map((c) => c.name), ['custom-cmd']);

  assert.equal(runtime.routes.matchRoute('/api/health', 'GET').kind, 'none');
  assert.equal(runtime.routes.matchRoute('/api/config', 'GET').kind, 'none');
  assert.equal(runtime.routes.matchRoute('/api/nocap', 'GET').kind, 'none');
  assert.equal(runtime.routes.matchCommand('wake', 'POST').kind, 'none');
  assert.equal(runtime.routes.matchCommand('nocap-cmd', 'POST').kind, 'none');

  assert.ok(runtime.warnings.some((w) => w.includes('/api/health') && w.includes('主核保留路径')));
  assert.ok(runtime.warnings.some((w) => w.includes('/api/config') && w.includes('主核保留路径')));
  assert.ok(runtime.warnings.some((w) => w.includes('wake') && w.includes('主核保留命令')));
  assert.ok(runtime.warnings.some((w) => w.includes('nocap') && w.includes('core.route')));
});

test('双插件冲突按码点序仲裁，同插件允许 exact + prefix 共存', (t) => {
  const dir = tempDirSync('irmia-core-routes-conflict-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, 'data');
  const manager = new PluginManager(dataDir);

  // 先装 beta，再装 alpha，验证仲裁不依赖安装顺序而严格按 id 码点序
  const betaDir = join(dir, 'beta');
  writeV2Plugin(betaDir, 'beta-plugin', {
    routes: [
      { path: '/api/stickers', match: 'exact', methods: ['GET'] },
      { path: '/api/stickers/sub', match: 'prefix', methods: ['GET'] },
      { path: '/api/beta-only', match: 'exact', methods: ['GET'] },
    ],
    commands: [
      { name: 'shared-cmd', confirm: null },
      { name: 'beta-cmd', confirm: null },
    ],
  });

  const alphaDir = join(dir, 'alpha');
  writeV2Plugin(alphaDir, 'alpha-plugin', {
    routes: [
      { path: '/api/stickers', match: 'exact', methods: ['GET', 'POST'] },
      { path: '/api/stickers/', match: 'prefix', methods: ['GET', 'PATCH', 'DELETE'] },
    ],
    commands: [
      { name: 'shared-cmd', method: 'DELETE', confirm: 'shared-cmd' },
    ],
  });

  enablePlugin(manager, betaDir);
  enablePlugin(manager, alphaDir);

  const runtime = composePluginRuntime(manager);

  const exactHit = runtime.routes.matchRoute('/api/stickers', 'POST');
  assert.equal(exactHit.kind, 'matched');
  assert.equal(exactHit.entry.pluginId, 'alpha-plugin');
  assert.equal(exactHit.relativePath, '');

  const prefixHit = runtime.routes.matchRoute('/api/stickers/s-1/image', 'GET');
  assert.equal(prefixHit.kind, 'matched');
  assert.equal(prefixHit.entry.pluginId, 'alpha-plugin');
  assert.equal(prefixHit.relativePath, 's-1/image');

  const betaHit = runtime.routes.matchRoute('/api/beta-only', 'GET');
  assert.equal(betaHit.kind, 'matched');
  assert.equal(betaHit.entry.pluginId, 'beta-plugin');

  const sharedCmd = runtime.routes.matchCommand('shared-cmd', 'DELETE');
  assert.equal(sharedCmd.kind, 'matched');
  assert.equal(sharedCmd.entry.pluginId, 'alpha-plugin');

  assert.ok(runtime.warnings.some((w) => w.includes('beta-plugin') && w.includes('alpha-plugin') && w.includes('冲突')));
  assert.ok(runtime.warnings.some((w) => w.includes('shared-cmd') && w.includes('冲突')));
});

test('405 / 400 / 413 校验、敏感头剥离与受控 filePath 沙箱校验', (t) => {
  const dir = tempDirSync('irmia-core-routes-guard-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, 'data');
  const manager = new PluginManager(dataDir);

  const pluginDir = join(dir, 'demo');
  writeV2Plugin(pluginDir, 'demo-routes', {
    routes: [
      {
        path: '/api/demo',
        match: 'exact',
        methods: ['GET', 'DELETE'],
        maxBodyBytes: 128,
        confirm: { DELETE: 'demo-delete' },
      },
    ],
    commands: [
      { name: 'demo-purge', method: 'DELETE', confirm: 'demo-purge' },
    ],
  });
  enablePlugin(manager, pluginDir);
  const { routes } = composePluginRuntime(manager);

  // 405
  const mna = routes.matchRoute('/api/demo', 'PATCH');
  assert.equal(mna.kind, 'method-not-allowed');
  assert.deepEqual(mna.allowed, ['GET', 'DELETE']);

  const cmdMna = routes.matchCommand('demo-purge', 'POST');
  assert.equal(cmdMna.kind, 'method-not-allowed');
  assert.deepEqual(cmdMna.allowed, ['DELETE']);

  // 400 X-Confirm
  const delHit = routes.matchRoute('/api/demo', 'DELETE');
  assert.equal(delHit.kind, 'matched');
  const phrase = requiredConfirmPhrase(delHit.entry, 'DELETE');
  assert.equal(phrase, 'demo-delete');
  const missingConfirm = checkConfirmHeader(phrase, undefined);
  assert.equal(missingConfirm.ok, false);
  assert.equal(missingConfirm.status, 400);
  assert.equal(missingConfirm.code, 'confirm-required');
  assert.equal(checkConfirmHeader(phrase, 'other; demo-delete').ok, true);

  // 413 maxBodyBytes
  const okBody = checkBodySizeLimit(128, delHit.entry.maxBodyBytes);
  assert.equal(okBody.ok, true);
  const tooLarge = checkBodySizeLimit(129, delHit.entry.maxBodyBytes);
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.code, 'payload-too-large');

  // 敏感头剥离与响应头白名单 + nosniff
  const stripped = stripSensitiveHeaders({
    Authorization: 'Bearer secret',
    Cookie: 'sid=123',
    'X-Confirm': 'demo-delete',
    'Content-Type': 'application/json',
    'X-Custom': 'ok',
  });
  assert.equal('authorization' in stripped, false);
  assert.equal('cookie' in stripped, false);
  assert.equal('x-confirm' in stripped, false);
  assert.equal(stripped['content-type'], 'application/json');
  assert.equal(stripped['x-custom'], 'ok');

  const safeRespHeaders = sanitizePluginResponseHeaders({
    'Content-Type': 'image/png',
    'Set-Cookie': 'evil=1',
    'Cache-Control': 'public, max-age=60',
    'X-Evil': 'a\r\nb',
  });
  assert.equal(safeRespHeaders['x-content-type-options'], 'nosniff');
  assert.equal(safeRespHeaders['content-type'], 'image/png');
  assert.equal(safeRespHeaders['cache-control'], 'public, max-age=60');
  assert.equal('set-cookie' in safeRespHeaders, false);
  assert.equal('x-evil' in safeRespHeaders, false);

  // 受控 filePath 沙箱校验
  const pluginDataDir = join(dataDir, 'plugins', 'demo-routes');
  const mediaDir = join(dataDir, 'media', 'stickers');
  mkdirSync(pluginDataDir, { recursive: true });
  mkdirSync(mediaDir, { recursive: true });
  const allowedPluginFile = join(pluginDataDir, 'item.png');
  const allowedMediaFile = join(mediaDir, 'cat.webp');
  const escapedFile = join(dir, 'outside-secret.txt');
  writeFileSync(allowedPluginFile, 'png-bytes');
  writeFileSync(allowedMediaFile, 'webp-bytes');
  writeFileSync(escapedFile, 'top-secret');

  assert.equal(
    resolvePluginResponseFilePath(allowedPluginFile, { dataDir, pluginId: 'demo-routes' }).toLowerCase(),
    allowedPluginFile.toLowerCase(),
  );
  assert.equal(
    resolvePluginResponseFilePath(allowedMediaFile, { dataDir, pluginId: 'demo-routes' }).toLowerCase(),
    allowedMediaFile.toLowerCase(),
  );
  assert.throws(
    () => resolvePluginResponseFilePath(escapedFile, { dataDir, pluginId: 'demo-routes' }),
    PluginFileSandboxError,
  );
  assert.throws(
    () => resolvePluginResponseFilePath(join(pluginDataDir, '..', '..', '..', 'outside-secret.txt'), { dataDir, pluginId: 'demo-routes' }),
    PluginFileSandboxError,
  );
  assert.throws(
    () => resolvePluginResponseFilePath(pluginDataDir, { dataDir, pluginId: 'demo-routes' }),
    PluginFileSandboxError,
  );
});

test('AdapterSupervisor 支持 16MiB 行上限、speak/sent 与 plugin/* 事件放行、http/handle（含 >4MiB bodyFile）与 command/run', async (t) => {
  assert.equal(MAX_LINE_BYTES, 16 * 1024 * 1024);
  assert.equal(INLINE_BODY_MAX_BYTES, 4 * 1024 * 1024);

  // adapterEventView 白名单校验
  const speakView = adapterEventView({
    seq: 1,
    ts: '2026-12-09T00:00:00.000Z',
    type: 'speak/sent',
    visibility: 'internal',
    data: { text: 'hello', token: 'secret-token' },
  });
  assert.ok(speakView !== null);
  assert.equal((speakView.data as Record<string, unknown>)['text'], 'hello');
  assert.equal('token' in (speakView.data as Record<string, unknown>), false);

  const pluginEventView = adapterEventView({
    seq: 2,
    ts: '2026-12-09T00:00:01.000Z',
    type: 'plugin/linre-affect/appraised',
    visibility: 'internal',
    data: { dominantEmotion: 'joy', path: 'C:/secret' },
  });
  assert.ok(pluginEventView !== null);
  assert.equal((pluginEventView.data as Record<string, unknown>)['dominantEmotion'], 'joy');
  assert.equal('path' in (pluginEventView.data as Record<string, unknown>), false);

  const blockedInternal = adapterEventView({
    seq: 3,
    ts: '2026-12-09T00:00:02.000Z',
    type: 'budget/consumed',
    visibility: 'internal',
    data: { tokens: 10 },
  });
  assert.equal(blockedInternal, null);

  // 真实 worker RPC 测试
  const dir = tempDirSync('irmia-adapter-http-rpc-');
  const tmpRoot = join(dir, 'tmp');
  const workerFile = join(dir, 'worker.mjs');
  const sampleFile = join(dir, 'sample.bin');
  writeFileSync(sampleFile, Buffer.from([1, 2, 3, 4]));
  writeFileSync(workerFile, `
import { readFileSync } from 'node:fs';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => process.exit(0));
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n');
    return;
  }
  if (msg.method === 'http/handle') {
    const p = msg.params;
    if (p.path === '/api/test/binary') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { status: 200, contentType: 'image/png', bodyBase64: Buffer.from('PNG').toString('base64') },
      }) + '\\n');
      return;
    }
    if (p.path === '/api/test/file') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { status: 200, filePath: ${JSON.stringify(sampleFile)}, contentType: 'application/octet-stream' },
      }) + '\\n');
      return;
    }
    const fileBytes = p.bodyFile ? readFileSync(p.bodyFile).byteLength : 0;
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        status: 201,
        body: {
          method: p.method,
          relativePath: p.relativePath,
          hasBodyBase64: typeof p.bodyBase64 === 'string',
          bodyBase64Len: typeof p.bodyBase64 === 'string' ? Buffer.from(p.bodyBase64, 'base64').byteLength : 0,
          bodyFile: p.bodyFile ?? null,
          fileBytes,
          body: p.body ?? null,
        },
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'command/run') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { status: 200, body: { ran: msg.params.command, method: msg.params.method, payload: msg.params.payload } },
    }) + '\\n');
  }
});
`, 'utf8');

  const bus = new AfterCommitEventBus({ handlerTimeoutMs: 2_000 });
  const supervisor = new AdapterSupervisor({
    eventBus: bus,
    handshakeTimeoutMs: 3_000,
    requestTimeoutMs: 5_000,
  });
  t.after(async () => {
    await supervisor.stop();
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // Windows 子进程 cwd 句柄偶发延迟释放，忽略清理告警
    }
  });

  await supervisor.start([
    {
      id: 'route-worker',
      version: '1.0.0',
      contentHash: 'a'.repeat(64),
      worker: workerFile,
      capabilities: ['core.route'],
      cwd: process.cwd(),
    },
    {
      id: 'no-route-worker',
      version: '1.0.0',
      contentHash: 'b'.repeat(64),
      worker: workerFile,
      capabilities: ['event.observe'],
      cwd: process.cwd(),
    },
  ]);

  assert.equal(supervisor.hasReadyWorker('route-worker'), true);
  assert.equal(supervisor.hasReadyWorker('missing'), false);

  // JSON 请求与响应
  const jsonRes = await supervisor.handleHttp('route-worker', {
    method: 'POST',
    path: '/api/test/json',
    route: '/api/test/',
    relativePath: 'json',
    query: {},
    body: { hello: 'world' },
  });
  assert.equal(jsonRes.kind, 'json');
  assert.equal(jsonRes.status, 201);
  assert.deepEqual((jsonRes.body as Record<string, unknown>)['body'], { hello: 'world' });

  // ≤4MiB rawBody 走 bodyBase64
  const smallBuf = Buffer.alloc(1024, 0x41);
  const smallRes = await supervisor.handleHttp('route-worker', {
    method: 'POST',
    path: '/api/test/upload',
    route: '/api/test/',
    relativePath: 'upload',
    query: {},
    contentType: 'application/octet-stream',
  }, { rawBody: smallBuf, tmpDir: tmpRoot });
  assert.equal(smallRes.kind, 'json');
  assert.equal((smallRes.body as Record<string, unknown>)['hasBodyBase64'], true);
  assert.equal((smallRes.body as Record<string, unknown>)['bodyBase64Len'], 1024);
  assert.equal((smallRes.body as Record<string, unknown>)['bodyFile'], null);

  // >4MiB rawBody 走 bodyFile，且调用完毕后自动清理临时文件
  const bigBuf = Buffer.alloc(INLINE_BODY_MAX_BYTES + 128, 0x42);
  const bigRes = await supervisor.handleHttp('route-worker', {
    method: 'POST',
    path: '/api/test/upload-big',
    route: '/api/test/',
    relativePath: 'upload-big',
    query: {},
    contentType: 'application/octet-stream',
  }, { rawBody: bigBuf, tmpDir: tmpRoot });
  assert.equal(bigRes.kind, 'json');
  const bigBody = bigRes.body as Record<string, unknown>;
  assert.equal(bigBody['hasBodyBase64'], false);
  assert.equal(bigBody['fileBytes'], bigBuf.byteLength);
  assert.equal(typeof bigBody['bodyFile'], 'string');
  assert.equal(existsSync(bigBody['bodyFile'] as string), false, '临时 bodyFile 必须在 finally 中删除');

  // 二进制响应形态
  const binRes = await supervisor.handleHttp('route-worker', {
    method: 'GET',
    path: '/api/test/binary',
    route: '/api/test/',
    relativePath: 'binary',
    query: {},
  });
  assert.equal(binRes.kind, 'binary');
  assert.equal(binRes.contentType, 'image/png');
  assert.equal(Buffer.from(binRes.bodyBase64, 'base64').toString('utf8'), 'PNG');

  // 受控 filePath 响应形态
  const fileRes = await supervisor.handleHttp('route-worker', {
    method: 'GET',
    path: '/api/test/file',
    route: '/api/test/',
    relativePath: 'file',
    query: {},
  });
  assert.equal(fileRes.kind, 'file');
  assert.equal(fileRes.filePath, sampleFile);
  assert.equal(fileRes.contentType, 'application/octet-stream');

  // command/run
  const cmdRes = await supervisor.runCommand('route-worker', {
    command: 'stickers-purge',
    method: 'DELETE',
    payload: { olderThanDays: 7 },
  });
  assert.equal(cmdRes.kind, 'json');
  assert.deepEqual(cmdRes.body, {
    ran: 'stickers-purge',
    method: 'DELETE',
    payload: { olderThanDays: 7 },
  });

  // 缺 core.route 能力的 worker 被拒绝
  await assert.rejects(
    supervisor.handleHttp('no-route-worker', {
      method: 'GET',
      path: '/api/test/json',
      route: '/api/test/',
      relativePath: 'json',
      query: {},
    }),
    /core\.route/,
  );
  await assert.rejects(
    supervisor.runCommand('no-route-worker', {
      command: 'x',
      method: 'POST',
      payload: {},
    }),
    /core\.route/,
  );
});

test('审核摘要完整暴露、listPluginRoutes 可用、停用插件后路由立即失效且 revision 更新', (t) => {
  const dir = tempDirSync('irmia-core-routes-audit-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, 'data');
  const manager = new PluginManager(dataDir);

  const pluginDir = join(dir, 'affect');
  writeV2Plugin(pluginDir, 'linre-affect', {
    capabilities: ['event.observe', 'core.route'],
    permissions: ['events.read'],
    hooks: 'hooks.json',
    mcp: 'mcp.json',
    routes: [
      { path: '/api/affect', match: 'exact', methods: ['GET'], description: '读取当前情绪状态与历史' },
    ],
    commands: [
      { name: 'affect-reset', confirm: 'affect-reset', description: '重置情绪基线' },
    ],
  });

  const { id, contentHash } = enablePlugin(manager, pluginDir);

  // GET /api/plugins 含完整 audit 摘要且保持原有字段兼容
  const listed = listPlugins(manager);
  assert.equal(listed.status, 200);
  const items = (listed.body as { items: PluginListItem[] }).items;
  assert.equal(items.length, 1);
  const item = items[0]!;
  assert.equal(item.state, 'enabled');
  assert.equal(item.package.manifest.id, 'linre-affect');
  assert.deepEqual(item.audit.permissions, ['events.read']);
  assert.deepEqual(item.audit.capabilities, ['event.observe', 'core.route']);
  assert.equal(item.audit.routes.length, 1);
  assert.equal(item.audit.routes[0]?.path, '/api/affect');
  assert.equal(item.audit.commands.length, 1);
  assert.equal(item.audit.commands[0]?.name, 'affect-reset');
  assert.equal(item.audit.hooks, 'hooks.json');
  assert.equal(item.audit.mcp, 'mcp.json');
  assert.equal(item.audit.adapters.length, 1);

  // 启用态路由生效，且 revision 纳入路由表
  const activeRuntime = composePluginRuntime(manager);
  assert.equal(activeRuntime.routes.matchRoute('/api/affect', 'GET').kind, 'matched');
  assert.equal(activeRuntime.routes.matchCommand('affect-reset', 'POST').kind, 'matched');
  assert.notEqual(activeRuntime.revision, pluginCompositionRevision(activeRuntime.packages));

  const routesHttp = listPluginRoutes(activeRuntime.routes);
  assert.equal(routesHttp.status, 200);
  assert.equal((routesHttp.body as { routes: unknown[] }).routes.length, 1);
  assert.equal(listPluginRoutes(undefined).status, 501);
  assert.equal(listPluginRoutes(PluginRouteTable.empty()).status, 200);

  // 热停用插件后，路由与命令立即失效，revision 随之改变
  manager.setEnabled(id, contentHash, false);
  manager.markApplied();
  const disabledRuntime = composePluginRuntime(manager);
  assert.equal(disabledRuntime.routes.matchRoute('/api/affect', 'GET').kind, 'none');
  assert.equal(disabledRuntime.routes.matchCommand('affect-reset', 'POST').kind, 'none');
  assert.notEqual(disabledRuntime.revision, activeRuntime.revision);
});
