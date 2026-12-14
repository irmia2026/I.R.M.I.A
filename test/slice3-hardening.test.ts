/**
 * 切片 3（Web/Auth/Grant 安全边界 + 重启保活脚本 + 外围稳定性）回归测试
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

import { Notifier } from '../src/alert/notifier.ts';
import { CONFIG_FILE_NAME, defaultConfig, loadConfig } from '../src/config/config.ts';
import { loadKeysFile, writeKeysFile } from '../src/config/keys.ts';
import { ConfigWatcher } from '../src/config/watcher.ts';
import { MAX_EXTRACT_BYTES, downloadWithNode, readZipEntries } from '../src/deps/install.ts';
import {
  applyGrant,
  grantContentHash,
  grantContextOf,
  grantWakeNoteOf,
  isGrantQuestion,
  parseGrantRequest,
  type GrantRequest,
} from '../src/grant/mcp-grant.ts';
import {
  skillFilePathProblem,
  skillGrantContextOf,
  skillGrantQuestionOf,
  skillScriptNames,
} from '../src/grant/skill-grant.ts';
import { EventLog } from '../src/log/event-log.ts';
import { emptyProjection } from '../src/log/types.ts';
import { ensurePersonaSeeds } from '../src/persona/loader.ts';
import { listPersonaVersions, writePersonaVersion } from '../src/persona/versions.ts';
import { installSnowLuma } from '../src/services/install-snowluma.ts';
import { ManagedProtocolService, discoverWebuiListener } from '../src/services/snowluma.ts';
import { SkillManager } from '../src/skill/skills.ts';
import { checkForUpdate } from '../src/update/check.ts';
import { UPDATE_STATE_FILE_NAME, UpdateService, writeUpdateState, readUpdateState } from '../src/update/service.ts';
import { readBoundedBody } from '../src/util/bounded-response.ts';
import { TimerStore } from '../src/wake/timer-store.ts';
import { AUTH_FILE_NAME, AuthStore } from '../src/web/auth.ts';
import { handleMediaUploadRequest, processMediaUpload } from '../src/web/media-upload.ts';
import { startWebServer, validateRestartGuiExe } from '../src/web/server.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const T0 = new Date('2026-12-13T12:00:00.000Z');
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64',
);

// 构造最小合法 zip（deflate 压缩），用于测试解压炸弹防护
function buildDeflateZip(name: string, payload: Buffer): Buffer {
  const compressed = deflateRawSync(payload);
  const nameBuf = Buffer.from(name, 'utf8');
  const local = Buffer.alloc(30 + nameBuf.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(8, 8); // deflate
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(payload.length >>> 0, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  local.writeUInt16LE(0, 28);
  nameBuf.copy(local, 30);

  const centralOffset = local.length + compressed.length;
  const central = Buffer.alloc(46 + nameBuf.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 8);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(payload.length >>> 0, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt16LE(0, 30);
  central.writeUInt16LE(0, 32);
  central.writeUInt32LE(0, 42);
  nameBuf.copy(central, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([local, compressed, central, eocd]);
}

// ────────────────────── 1. Web Server 重启 guiExe 安全校验 & 插件文件大小闸 ──────────────────────

test('validateRestartGuiExe：拒绝命令注入元字符、非 GUI 文件名、相对路径与目录', (t) => {
  const dir = tempDirSync('linre-guiexe-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const legit = join(dir, 'irmia_gui.exe');
  const legitLinre = join(dir, 'linre_gui.exe');
  const arbitrary = join(dir, 'calc.exe');
  const asDir = join(dir, 'sub', 'irmia_gui.exe');
  writeFileSync(legit, 'MZ', 'utf8');
  writeFileSync(legitLinre, 'MZ', 'utf8');
  writeFileSync(arbitrary, 'MZ', 'utf8');
  mkdirSync(asDir, { recursive: true });

  assert.deepEqual(validateRestartGuiExe(''), { ok: true, value: '' });
  assert.deepEqual(validateRestartGuiExe(legit), { ok: true, value: legit });
  assert.deepEqual(validateRestartGuiExe(legitLinre), { ok: true, value: legitLinre });

  for (const bad of [
    arbitrary,
    `${legit}" & whoami`,
    `${legit}|calc`,
    `${legit}%TEMP%`,
    `${legit}\ncalc.exe`,
    'irmia_gui.exe',
    join(dir, '..', 'irmia_gui.exe'),
    asDir,
  ]) {
    const verdict = validateRestartGuiExe(bad);
    assert.equal(verdict.ok, false, `非法 guiExe 必须被拒：${bad}`);
  }
});

test('POST /api/commands/restart：传入存在但非 GUI 的任意可执行路径被 400 restart-bad-gui-exe 拦截', async (t) => {
  const dir = tempDirSync('linre-restart-sec-');
  const dataDir = join(dir, 'data');
  ensurePersonaSeeds(dataDir);
  const log = await EventLog.open(join(dataDir, 'events'));
  const server = await startWebServer({
    log,
    projection: emptyProjection(),
    config: defaultConfig(dir),
    personaRoot: join(dataDir, 'persona'),
    dataDir,
    timers: new TimerStore(join(dataDir, 'timers.json')),
    now: () => T0,
    uiToken: 'test-token-0123456789abcdef',
    port: 0,
    out: () => {},
  });
  t.after(async () => {
    await server.close();
    log.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const evilExe = join(dir, 'evil.exe');
  writeFileSync(evilExe, 'MZ', 'utf8');

  const res = await fetch(`${server.url()}/api/commands/restart`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer test-token-0123456789abcdef',
      'content-type': 'application/json',
      'x-confirm': 'restart',
    },
    body: JSON.stringify({ guiExe: evilExe }),
  });
  assert.equal(res.status, 400);
  const body = await res.json() as { error: { code: string } };
  assert.equal(body.error.code, 'restart-bad-gui-exe');
});

test('sendAdapterHttpResponse(file)：拒绝目录（404）与超过 32MB 的超大文件（413）', async (t) => {
  const dir = tempDirSync('linre-plugin-file-');
  const dataDir = join(dir, 'data');
  ensurePersonaSeeds(dataDir);
  const pluginDataDir = join(dataDir, 'plugin-data', 'demo-plugin');
  mkdirSync(pluginDataDir, { recursive: true });
  const subDir = join(pluginDataDir, 'folder');
  mkdirSync(subDir, { recursive: true });
  const hugeFile = join(pluginDataDir, 'huge.bin');
  writeFileSync(hugeFile, Buffer.alloc(1));
  truncateSync(hugeFile, 33 * 1024 * 1024);

  const log = await EventLog.open(join(dataDir, 'events'));
  const server = await startWebServer({
    log,
    projection: emptyProjection(),
    config: defaultConfig(dir),
    personaRoot: join(dataDir, 'persona'),
    dataDir,
    timers: new TimerStore(join(dataDir, 'timers.json')),
    now: () => T0,
    uiToken: 'test-token-0123456789abcdef',
    port: 0,
    out: () => {},
  });
  t.after(async () => {
    await server.close();
    log.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const internals = server as unknown as {
    sendAdapterHttpResponse(
      res: unknown,
      pluginId: string,
      response: { kind: 'file'; status: number; filePath: string },
    ): void;
  };
  assert.throws(
    () => internals.sendAdapterHttpResponse({}, 'demo-plugin', { kind: 'file', status: 200, filePath: subDir }),
    (err: unknown) => {
      const status = (err as { status?: number }).status;
      return status === 403 || status === 404;
    },
  );
  assert.throws(
    () => internals.sendAdapterHttpResponse({}, 'demo-plugin', { kind: 'file', status: 200, filePath: hugeFile }),
    (err: unknown) => (err as { status?: number; code?: string }).status === 413
      && (err as { code?: string }).code === 'plugin-file-too-large',
  );
});

// ────────────────────── 2. MCP Grant & Skill Grant & Skills Locate ──────────────────────

test('mcp-grant：grantContentHash 纳入 disabled（防 TOCTOU）且对 env 键排序；isGrantQuestion 涵盖技能申请', async (t) => {
  const base: GrantRequest = {
    kind: 'mcp-add',
    name: 'obscura',
    desc: '读本机浏览器历史与当前标签页',
    command: 'node',
    args: ['C:\\nowhere\\server.js'],
    env: { B: '2', A: '1' },
    disabled: true,
    reason: 'r1',
  };
  const enabled: GrantRequest = { ...base, disabled: false };
  const reorderedEnv: GrantRequest = { ...base, env: { A: '1', B: '2' } };
  assert.notEqual(grantContentHash(base), grantContentHash(enabled), 'disabled 变更必须改变指纹');
  assert.equal(grantContentHash(base), grantContentHash(reorderedEnv), 'env 键序不同不该改变指纹');

  // 端到端验证：审阅期间偷偷把 disabled:true 改成 false ⇒ applyGrant 必须拒为 skipped-stale
  const dir = tempDirSync('linre-grant-toctou-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, 'data');
  mkdirSync(join(dataDir, 'grants'), { recursive: true });
  writeFileSync(join(dir, CONFIG_FILE_NAME), JSON.stringify({ schemaVersion: 1 }, null, 2), 'utf8');
  const grantFile = join(dataDir, 'grants', 'g-toctou.json');
  writeFileSync(grantFile, JSON.stringify({
    kind: 'mcp-add',
    name: 'obscura',
    desc: '读本机浏览器历史与当前标签页',
    command: 'node',
    args: ['C:\\nowhere\\server.js'],
    disabled: true,
  }), 'utf8');
  const parsedBefore = parseGrantRequest(JSON.parse(readFileSync(grantFile, 'utf8')));
  assert.equal(parsedBefore.ok, true);
  const hashBefore = parsedBefore.ok && parsedBefore.request.kind === 'mcp-add'
    ? grantContentHash(parsedBefore.request) : '';

  // 篡改 disabled: true -> false
  writeFileSync(grantFile, JSON.stringify({
    kind: 'mcp-add',
    name: 'obscura',
    desc: '读本机浏览器历史与当前标签页',
    command: 'node',
    args: ['C:\\nowhere\\server.js'],
    disabled: false,
  }), 'utf8');
  const applied = await applyGrant({
    dataDir,
    configPath: join(dir, CONFIG_FILE_NAME),
    id: 'g-toctou',
    requestedHash: hashBefore,
  });
  assert.equal(applied.state, 'skipped-stale');

  // isGrantQuestion 识别全部四类问题
  assert.equal(isGrantQuestion('批准加一个 MCP server「a」？'), true);
  assert.equal(isGrantQuestion('批准从配置里删掉 MCP server「a」？'), true);
  assert.equal(isGrantQuestion(skillGrantQuestionOf({
    kind: 'skill-install', name: 'my-skill', description: 'd', body: '', files: [], reason: '',
  })), true);
  assert.equal(isGrantQuestion(skillGrantQuestionOf({
    kind: 'skill-remove', name: 'my-skill', description: '', body: '', files: [], reason: '',
  })), true);
  assert.equal(isGrantQuestion('普通问题：今天吃什么？'), false);

  // 文案对齐热加载事实，不再误导重启主进程
  assert.match(grantContextOf(enabled), /热加载/u);
  assert.equal(grantContextOf(enabled).includes('重启主进程之后才真的拉起'), false);
  const wakeNote = grantWakeNoteOf({
    id: 'g-1', kind: 'mcp-add', name: 'obscura', outcome: 'approved', reason: null,
    exec: { state: 'ok', landed: 'obscura' },
  });
  assert.match(wakeNote, /热加载/u);
  assert.equal(wakeNote.includes('下次重启进程之后它才会被真的拉起'), false);
});

test('skill-grant：不区分大小写拦截 skill.md，识别大写 Scripts/ 与任意目录可执行脚本', () => {
  for (const bad of ['skill.md', 'Skill.MD', 'nested/skill.md', 'scripts/bad\u0000.js']) {
    assert.notEqual(skillFilePathProblem(bad), null, `应拦截 ${bad}`);
  }
  const files = [
    { path: 'Scripts/Deploy.ps1', content: 'echo 1' },
    { path: 'setup.bat', content: '@echo off' },
    { path: 'tools/helper.py', content: 'print(1)' },
    { path: 'references/guide.md', content: '# guide' },
  ];
  assert.deepEqual(skillScriptNames(files), ['Scripts/Deploy.ps1', 'setup.bat', 'tools/helper.py']);
  const ctx = skillGrantContextOf({
    kind: 'skill-install',
    name: 'demo-skill',
    description: '演示技能：校验脚本风险识别',
    body: '# demo\n',
    files,
    reason: 'test',
  });
  assert.match(ctx, /风险点：它带 3 个可执行脚本/u);
  assert.match(ctx, /另外还带 1 个文件.*references\/guide\.md/u);
});

test('SkillManager.locate：跳过只读插件技能根（scan 扫得到，locate 不返回）', (t) => {
  const dir = tempDirSync('linre-skill-locate-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pkgRoot = join(dir, 'plugins', 'builtin', 'demo', 'skills');
  const pkgSkillDir = join(pkgRoot, 'bundled-skill');
  mkdirSync(pkgSkillDir, { recursive: true });
  writeFileSync(
    join(pkgSkillDir, 'SKILL.md'),
    '---\nname: bundled-skill\ndescription: 插件自带只读技能\n---\n\n正文\n',
    'utf8',
  );
  const manager = new SkillManager({
    baseRoot: dir,
    packageRoots: [{ rootName: 'plugins/builtin/demo/skills', dir: pkgRoot, packageHash: 'a'.repeat(64) }],
    out: () => {},
  });
  assert.equal(manager.scan().candidates.some((c) => c.name === 'bundled-skill'), true);
  assert.equal(manager.locate('bundled-skill'), null, '插件自带只读技能根不应被 locate 返回供删除');
});

// ────────────────────── 3. Web Auth 并发串行化与落盘失败回滚 ──────────────────────

test('AuthStore：并发错密码 login 串行执行不绕过退避', async (t) => {
  const dir = tempDirSync('linre-auth-serial-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const waits: number[] = [];
  const auth = new AuthStore({
    dataDir: dir,
    now: () => T0,
    legacyToken: null,
    wait: async (ms) => {
      waits.push(ms);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
    },
  });
  await auth.setup('correct-password');

  // 并发发起 4 次错误登录：串行化后后到的必须看到递增后的退避，绝不能全是 0
  await Promise.all([
    auth.login('wrong-1'),
    auth.login('wrong-2'),
    auth.login('wrong-3'),
    auth.login('wrong-4'),
  ]);
  assert.deepEqual(waits, [0, 0, 500, 1000]);
});

test('AuthStore：写盘失败时不撕裂内存态（setup 保持未初始化且不作废 legacyToken）', async (t) => {
  const dir = tempDirSync('linre-auth-rollback-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // 故意把 .auth.json 占成一个目录，令 renameSync 必然失败
  mkdirSync(join(dir, AUTH_FILE_NAME), { recursive: true });
  const auth = new AuthStore({
    dataDir: dir,
    now: () => T0,
    legacyToken: 'legacy-token-0123456789abcdef',
    out: () => {},
  });
  await assert.rejects(() => auth.setup('valid-password'));
  assert.equal(auth.initialized, false, '落盘失败后内存不得进入 initialized');
  assert.equal(auth.legacyTokenActive, true, '落盘失败后旧 token 不得被提前作废');
});

// ────────────────────── 4. Media Upload 原子写、超限快拒与超时 ──────────────────────

test('media-upload：原子落盘无 tmp 残留；超限即时 413；慢速连接超时 408', async (t) => {
  const dataDir = tempDirSync('linre-media-hardening-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const uploaded = await processMediaUpload(
    { filename: 'ok.png', contentType: 'image/png', bytes: TINY_PNG },
    { dataDir, now: () => T0 },
  );
  assert.equal(uploaded.ok, true);
  if (uploaded.ok) {
    const dayDir = dirname(uploaded.attachment.localPath);
    assert.equal(readdirSync(dayDir).some((name) => name.includes('.tmp.')), false);
  }

  // 超限即时返回 413（不挂等无限流）
  const bigStream = new PassThrough();
  const fakeReqOversize = Object.assign(bigStream, { headers: { 'content-type': 'application/json' } });
  const oversizePromise = handleMediaUploadRequest(fakeReqOversize as never, {
    dataDir,
    maxRawBodyBytes: 64,
    bodyTimeoutMs: 2_000,
  });
  bigStream.write(Buffer.alloc(128, 0x61));
  const oversizeRes = await oversizePromise;
  assert.equal(oversizeRes.ok, false);
  if (!oversizeRes.ok) assert.equal(oversizeRes.status, 413);

  // 慢速不结束连接触发 408 超时
  const stalledStream = new PassThrough();
  const fakeReqTimeout = Object.assign(stalledStream, { headers: { 'content-type': 'application/json' } });
  const timeoutRes = await handleMediaUploadRequest(fakeReqTimeout as never, {
    dataDir,
    maxRawBodyBytes: 1024,
    bodyTimeoutMs: 40,
  });
  assert.equal(timeoutRes.ok, false);
  if (!timeoutRes.ok) {
    assert.equal(timeoutRes.status, 408);
    assert.equal(timeoutRes.code, 'upload-timeout');
  }
});

// ────────────────────── 5. SnowLuma 异常兜底、stdout/stderr 独立解帧 & 严格目录匹配 ──────────────────────

test('ManagedProtocolService：spawn 触发 error 不崩主进程，stdout/stderr 独立缓冲不串行漏打码', async (t) => {
  const dir = tempDirSync('linre-snowluma-hardening-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'index.mjs'), '// fake\n', 'utf8');

  // ① spawn 异步 error 不抛未捕获异常
  const errorLogs: string[] = [];
  const svcErr = new ManagedProtocolService({
    dir,
    discover: () => null,
    readyTimeoutMs: 500,
    onLog: (line) => errorLogs.push(line),
    spawnFn: (() => {
      const fakeChild = Object.assign(new EventEmitter(), {
        pid: undefined,
        exitCode: null,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: () => true,
      });
      setTimeout(() => fakeChild.emit('error', new Error('ENOENT fake')), 15);
      return fakeChild;
    }) as never,
  });
  const errStatus = await svcErr.start();
  assert.equal(errStatus.state, 'failed');
  assert.match(errStatus.detail, /ENOENT fake/u);

  // ② stdout/stderr 并发交错拆分多字节 UTF-8 与凭据行
  const logs: string[] = [];
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const svcIso = new ManagedProtocolService({
    dir,
    discover: () => null,
    readyTimeoutMs: 120,
    onLog: (line) => logs.push(line),
    spawnFn: (() => {
      const fakeChild = Object.assign(new EventEmitter(), {
        pid: 4242,
        exitCode: null,
        stdout,
        stderr,
        kill: () => {
          fakeChild.emit('exit', 0, null);
          return true;
        },
      });
      return fakeChild;
    }) as never,
  });
  const startPromise = svcIso.start();
  const zhBytes = Buffer.from('中文校验：测试流隔离\n', 'utf8');
  stdout.write(Buffer.from('[WebUI] initial credentials: user=admin pass'));
  stderr.write(zhBytes.subarray(0, 4)); // 拆断多字节中文
  stdout.write(Buffer.from('word=secret-pass-987654\n'));
  stderr.write(zhBytes.subarray(4));
  await startPromise;
  await svcIso.stop();

  assert.equal(logs.some((line) => line.includes('secret-pass-987654')), false, '口令必须被完全打码');
  assert.equal(logs.some((line) => line.includes('中文校验：测试流隔离')), true, 'stderr 中文不得被 stdout 截坏');
});

test('discoverWebuiListener：拒绝仅含通用文件名 index.mjs 但位于其他目录的无关进程', (t) => {
  const dir = tempDirSync('linre-discover-strict-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'index.mjs'), '// fake\n', 'utf8');

  const found = discoverWebuiListener(dir, {
    netstat: () => '  TCP    127.0.0.1:5099         0.0.0.0:0              LISTENING       7777',
    facts: () => new Map([[7777, { commandLine: 'node C:\\other-app\\index.mjs' }]]),
  });
  assert.equal(found, null);
});

test('installSnowLuma：拒绝含路径穿越字符的 asset.name', async (t) => {
  const dataDir = tempDirSync('linre-snowluma-asset-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  let downloadCalled = false;
  const outcome = await installSnowLuma({
    dataDir,
    platform: 'win32',
    fetchText: async () => JSON.stringify({
      tag_name: 'v1.0.0',
      assets: [{
        name: '../../evil-lite-win32.zip',
        browser_download_url: 'https://example.com/evil.zip',
        size: 10,
      }],
    }),
    download: async () => {
      downloadCalled = true;
      return { ok: true, path: '', bytes: 0, finalUrl: '', error: '' };
    },
  });
  assert.equal(outcome.ok, false);
  assert.equal(downloadCalled, false, '非法文件名不得触发下载写盘');
});

// ────────────────────── 6. Deps Install HTTP 支持、畸形重定向与 zip 炸弹 ──────────────────────

test('deps/install：支持 http:// 下载、拦截畸形 Location、防 zip 炸弹提前 OOM', async (t) => {
  const dir = tempDirSync('linre-deps-hardening-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const server = createServer((req, res) => {
    if (req.url === '/ok') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end('hello-http');
      return;
    }
    res.writeHead(302, { location: 'http://[::1' });
    res.end();
  });
  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  t.after(() => new Promise<void>((resolvePromise) => server.close(() => resolvePromise())));
  const port = (server.address() as AddressInfo).port;

  const target = join(dir, 'ok.bin');
  const okRes = await downloadWithNode(`http://127.0.0.1:${port}/ok`, target);
  assert.equal(okRes.ok, true, okRes.error);
  assert.equal(readFileSync(target, 'utf8'), 'hello-http');

  const badRedirect = await downloadWithNode(`http://127.0.0.1:${port}/bad-redirect`, join(dir, 'bad.bin'));
  assert.equal(badRedirect.ok, false);
  assert.match(badRedirect.error, /重定向地址不合法|URL/u);

  // zip 炸弹：全零高压缩比，压缩体积仅约 250KB，但解压目标超过 MAX_EXTRACT_BYTES
  const bomb = buildDeflateZip('bomb.bin', Buffer.alloc(MAX_EXTRACT_BYTES + 1024 * 1024, 0));
  const unzipped = readZipEntries(bomb);
  assert.equal(unzipped.ok, false);
  assert.match(unzipped.error, /解压炸弹|超过上限/u);
});

// ────────────────────── 7. Bounded Response 内存分配与 abort 无未捕获拒绝 ──────────────────────

test('readBoundedBody：小响应不预分配整块 maxBytes，且 abort 不产生 UnhandledPromiseRejection', async () => {
  const maxBytes = 8 * 1024 * 1024;
  const smallPayload = new Uint8Array([1, 2, 3, 4, 5]);
  let sent = false;
  const small = await readBoundedBody(
    {
      body: {
        getReader: () => ({
          read: async () => {
            if (!sent) { sent = true; return { done: false, value: smallPayload }; }
            return { done: true };
          },
          cancel: async () => {},
          releaseLock: () => {},
        }),
      },
      arrayBuffer: async () => new ArrayBuffer(0),
    },
    maxBytes,
    () => new Error('too large'),
  );
  assert.equal(small.byteLength, 5);
  assert.ok(small.buffer.byteLength < maxBytes, '小响应不得钉住整块 maxBytes 底层内存');

  // abort 后底层 reader 随后 reject：不应触发 unhandledRejection
  let unhandled = 0;
  const onUnhandled = (): void => { unhandled += 1; };
  process.on('unhandledRejection', onUnhandled);
  try {
    const ac = new AbortController();
    let rejectRead: ((err: Error) => void) | undefined;
    const promise = readBoundedBody(
      {
        body: {
          getReader: () => ({
            read: () => new Promise((_res, rej) => { rejectRead = rej; }),
            cancel: async () => {
              queueMicrotask(() => rejectRead?.(new Error('stream cancelled late')));
            },
            releaseLock: () => {},
          }),
        },
        arrayBuffer: async () => new ArrayBuffer(0),
      },
      1024,
      () => new Error('too large'),
      ac.signal,
    );
    ac.abort(new Error('aborted-by-test'));
    await assert.rejects(() => promise, /aborted-by-test/u);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    assert.equal(unhandled, 0, 'abort 后不得产生 UnhandledPromiseRejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// ────────────────────── 8. ConfigWatcher / Keys / Persona Versions / Notifier / Update ──────────────────────

test('ConfigWatcher：onControlledHotFields 抛错被隔离且 stop 后不再执行延时重载', async (t) => {
  const dir = tempDirSync('linre-watcher-hardening-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfgPath = join(dir, CONFIG_FILE_NAME);
  writeFileSync(cfgPath, JSON.stringify({ schemaVersion: 1 }, null, 2), 'utf8');
  const initial = await loadConfig(dir);

  const logs: string[] = [];
  const watcher = new ConfigWatcher({
    configDir: dir,
    initial,
    emit: () => {},
    out: (line) => logs.push(line),
    minIntervalMs: 0,
    onControlledHotFields: () => { throw new Error('boom-controlled'); },
  });

  writeFileSync(cfgPath, JSON.stringify({
    schemaVersion: 1,
    channels: { debounce: { baseMs: 1234 } },
    mcp: { servers: [{ name: 's1', command: 'node', args: ['a.js'], desc: '测试热更隔离用服务' }] },
  }, null, 2), 'utf8');

  const outcome = await watcher.reloadNow();
  assert.ok(outcome !== null && outcome.applied === true, '受控热更回调抛错不得打断 mcp.servers 热更');
  assert.ok(logs.some((line) => line.includes('boom-controlled')));

  // stop() 之后在等待间隔内的 reloadOnce 必须直接放弃
  const delayedWatcher = new ConfigWatcher({
    configDir: dir,
    initial: await loadConfig(dir),
    emit: () => assert.fail('stop 后不得再 emit'),
    out: () => {},
    minIntervalMs: 120,
  });
  await delayedWatcher.reloadNow();
  writeFileSync(cfgPath, JSON.stringify({ schemaVersion: 1, mcp: { servers: [] } }, null, 2), 'utf8');
  const pending = delayedWatcher.reloadNow();
  delayedWatcher.stop();
  assert.equal(await pending, null);
});

test('writeKeysFile：并发写入不同键串行化不互相覆盖', async (t) => {
  const dir = tempDirSync('linre-keys-concurrent-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await Promise.all([
    writeKeysFile(dir, { heavy: 'sk-heavy-11111111' }),
    writeKeysFile(dir, { light: 'sk-light-22222222' }),
    writeKeysFile(dir, { qqAppId: '99887766' }),
  ]);
  assert.deepEqual(loadKeysFile(dir), {
    heavy: 'sk-heavy-11111111',
    light: 'sk-light-22222222',
    qqAppId: '99887766',
  });
});

test('persona/versions：listPersonaVersions 通过 statSync 给出准确字节数', async (t) => {
  const dataDir = tempDirSync('linre-versions-stat-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const content = '你好，林芮！\n';
  await writePersonaVersion(dataDir, 'STATE.md', content);
  const versions = listPersonaVersions(dataDir, 'STATE.md');
  assert.equal(versions.length, 1);
  assert.equal(versions[0]!.bytes, Buffer.byteLength(content, 'utf8'));
});

test('Notifier：webhook 200 与 500 分支均主动 cancel 响应体', async (t) => {
  const alertDir = tempDirSync('linre-alert-cancel-');
  t.after(() => rmSync(alertDir, { recursive: true, force: true }));
  let cancelled = 0;
  let statusToReturn = 200;
  const notifier = new Notifier({
    alertDir,
    rateLimitMin: 0,
    webhookUrl: 'https://hooks.example.test/alert',
    now: () => T0,
    fetchImpl: (async () => ({
      ok: statusToReturn >= 200 && statusToReturn < 300,
      status: statusToReturn,
      body: { cancel: async () => { cancelled += 1; } },
    })) as unknown as typeof fetch,
  });
  await notifier.send('warn', 't1', 'b1');
  statusToReturn = 500;
  await notifier.send('critical', 't2', 'b2');
  assert.equal(cancelled, 2);
});

test('UpdateCheck 不跟随 302 重定向；UpdateService disabled 时 applyChannel 不毁落盘状态', async (t) => {
  let requests = 0;
  const server = createServer((_req, res) => {
    requests += 1;
    res.writeHead(302, { location: '/other.json' });
    res.end();
  });
  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  t.after(() => new Promise<void>((resolvePromise) => server.close(() => resolvePromise())));
  const port = (server.address() as AddressInfo).port;

  const res = await checkForUpdate({
    currentVersion: '0.1.0-beta.12',
    channel: 'beta',
    endpoint: `http://127.0.0.1:${port}/releases/latest.json`,
  });
  assert.equal(requests, 1, '不得跟随重定向发第二次请求');
  assert.deepEqual([res.status, res.reason], ['unknown', 'http-302']);

  // UpdateService disabled 时 applyChannel 保留落盘状态
  const dataDir = tempDirSync('linre-update-disabled-');
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const statePath = join(dataDir, UPDATE_STATE_FILE_NAME);
  writeUpdateState(statePath, {
    ...readUpdateState(statePath),
    lastAttemptAt: T0.toISOString(),
    lastStatus: 'available',
    latestVersion: '0.1.0-beta.99',
    channel: 'beta',
  });
  const service = new UpdateService({
    dataDir,
    currentVersion: '0.1.0-beta.12',
    enabled: false,
    channel: 'beta',
    endpoint: `http://127.0.0.1:${port}/releases/latest.json`,
    now: () => T0,
    out: () => {},
  });
  const applied = await service.applyChannel('stable');
  assert.equal(applied.performed, false);
  assert.equal(applied.skipped, 'disabled');
  assert.equal(readUpdateState(statePath).latestVersion, '0.1.0-beta.99', '禁用态切通道不得抹掉磁盘状态');
});

// ────────────────────── 9. 重启与保活脚本静态契约 ──────────────────────

test('tools/restart-agent.ps1 与 linre-keepalive.ps1 契约对齐', () => {
  const restartScript = readFileSync(join(PROJECT_ROOT, 'tools', 'restart-agent.ps1'), 'utf8');
  for (const token of ['IRMIA_MAX_OLD_SPACE_MB', '1024', '$NodeEntry', '$TraceLog', '$ScriptLog', '$GuiOnly', '[回执]', '[结束]']) {
    assert.ok(restartScript.includes(token), `tools/restart-agent.ps1 缺少 ${token}`);
  }
  const keepaliveScript = readFileSync(join(PROJECT_ROOT, 'linre-keepalive.ps1'), 'utf8');
  assert.equal(keepaliveScript.includes('C:\\Users\\admin'), false, 'linre-keepalive.ps1 不得硬编码 C:\\Users\\admin');
  for (const token of ['IRMIA_MAX_OLD_SPACE_MB', '1024', '$Sentinel', 'Stop-KeepalivePidFile $LoopPidPath', 'Get-ExistingKeepaliveProcesses']) {
    assert.ok(keepaliveScript.includes(token), `linre-keepalive.ps1 缺少 ${token}`);
  }
});
