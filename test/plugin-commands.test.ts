import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { defaultConfig } from '../src/config/config.ts';
import { EventLog } from '../src/log/event-log.ts';
import { defaultVisibility, emptyProjection, type AppEvent } from '../src/log/types.ts';
import { PluginManager } from '../src/plugin/manager.ts';
import { TimerStore } from '../src/wake/timer-store.ts';
import { startWebServer, type WebServer } from '../src/web/server.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

const TOKEN = 'plugin-api-test-token';
const NOW = new Date('2026-10-24T00:00:00.000Z');

interface Fixture {
  dir: string;
  dataDir: string;
  source: string;
  manager?: PluginManager | undefined;
  server: WebServer;
  events(): Promise<AppEvent[]>;
}

async function setup(t: TestContext, options: { withManager?: boolean; apply?: () => Promise<void>; builtinPluginsDir?: string } = {}): Promise<Fixture> {
  const withManager = options.withManager ?? true;
  const dir = tempDirSync('irmia-plugin-http-');
  const dataDir = join(dir, 'data');
  const source = join(dir, 'source');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'plugin.json'), JSON.stringify({
    apiVersion: 1, id: 'demo', version: '1.2.3', engine: { irmia: '>=0.1.0-beta.12' },
    contributions: { skills: ['skills'], hooks: 'hooks.json' }, permissions: ['filesystem.read'],
  }));
  mkdirSync(join(source, 'skills'));
  writeFileSync(join(source, 'hooks.json'), '{"hooks":[]}');
  const log = await EventLog.open(join(dataDir, 'events'));
  let manager: PluginManager | undefined;
  if (withManager) {
    manager = new PluginManager(dataDir, (type, data) => {
      const event = { seq: log.nextSeq(), ts: NOW.toISOString(), type, data, visibility: defaultVisibility(type) } as AppEvent;
      log.append(event, { sync: true });
    });
  }
  const server = await startWebServer({
    log, projection: emptyProjection(), config: defaultConfig(dir), personaRoot: join(dataDir, 'persona'),
    dataDir, timers: new TimerStore(join(dataDir, 'timers.json'), { now: () => NOW }), now: () => NOW,
    uiToken: TOKEN, port: 0, ...(manager === undefined ? {} : { plugins: manager }),
    ...(options.apply === undefined ? {} : { pluginApply: options.apply }),
    ...(options.builtinPluginsDir === undefined ? {} : { builtinPluginsDir: options.builtinPluginsDir }),
  });
  t.after(async () => {
    await server.close();
    log.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir, dataDir, source, manager, server,
    events: async () => {
      const events: AppEvent[] = [];
      for await (const event of log.readAll()) events.push(event);
      return events;
    },
  };
}

async function call(fx: Fixture, path: string, body?: unknown, confirm?: string) {
  const headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` };
  if (confirm !== undefined) headers['x-confirm'] = confirm;
  const response = await fetch(`${fx.server.url()}${path}`, {
    method: body === undefined ? 'GET' : 'POST', headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) as any };
}

async function command(fx: Fixture, name: string, body: unknown, confirm: string | undefined = name) {
  return await call(fx, `/api/commands/${name}`, body, confirm);
}

test('缺少 PluginManager 时读写接口都清晰返回 501', async (t) => {
  const fx = await setup(t, { withManager: false });
  const listed = await call(fx, '/api/plugins');
  assert.equal(listed.status, 501);
  assert.equal(listed.body.error.code, 'not-implemented');
  for (const name of ['plugin-install', 'plugin-confirm', 'plugin-enable', 'plugin-disable', 'plugin-reload']) {
    const res = await command(fx, name, {});
    assert.equal(res.status, 501, res.text);
    assert.equal(res.body.error.code, 'not-implemented');
  }
});

test('所有插件写命令都沿用 UI 鉴权与项目确认短语', async (t) => {
  const fx = await setup(t);
  const unauthenticated = await fetch(`${fx.server.url()}/api/plugins`);
  assert.equal(unauthenticated.status, 401);
  for (const name of ['plugin-install', 'plugin-confirm', 'plugin-enable', 'plugin-disable', 'plugin-reload']) {
    const res = await call(fx, `/api/commands/${name}`, {});
    assert.equal(res.status, 400, res.text);
    assert.equal(res.body.error.code, 'confirm-required');
    assert.match(res.body.error.message, new RegExp(name));
  }
});

test('安装不授予信任，确认和启停返回最新状态且启停要求重启', async (t) => {
  const fx = await setup(t);
  const installed = await command(fx, 'plugin-install', { sourceDir: fx.source });
  assert.equal(installed.status, 200, installed.text);
  assert.equal(installed.body.ok, true);
  assert.equal(installed.body.plugin.state, 'untrusted');
  assert.equal(installed.body.plugin.package.manifest.version, '1.2.3');
  assert.equal(installed.body.plugin.package.manifest.contributions.skills[0], 'skills');
  const { id } = installed.body.plugin.package.manifest;
  const hash = installed.body.plugin.package.contentHash;
  assert.deepEqual((await fx.events()).map((event) => event.type), []);

  const confirmed = await command(fx, 'plugin-confirm', { id, contentHash: hash });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.body.plugin.state, 'disabled');
  const enabled = await command(fx, 'plugin-enable', { id, contentHash: hash });
  assert.equal(enabled.status, 200, enabled.text);
  assert.equal(enabled.body.restartRequired, true);
  assert.equal(enabled.body.plugin.state, 'enabled');
  assert.equal(enabled.body.plugin.requiresRestart, true);
  assert.equal((await command(fx, 'plugin-confirm', { id, contentHash: hash })).status, 200);
  // 宿主已经按这份日志装配过一次（等价于重启后重放）：在此基础上重复启用同一条，
  // 运行面一点没变，回执就不该再说「要重启」
  fx.manager!.setEvents(await fx.events());
  const duplicateEnable = await command(fx, 'plugin-enable', { id, contentHash: hash });
  assert.equal(duplicateEnable.status, 200);
  assert.equal(duplicateEnable.body.restartRequired, false);
  assert.equal(duplicateEnable.body.plugin.requiresRestart, false);
  assert.deepEqual((await fx.events()).map((event) => event.type), ['plugin/installed', 'plugin/enabled']);
  const disabled = await command(fx, 'plugin-disable', { id, contentHash: hash });
  assert.equal(disabled.status, 200, disabled.text);
  assert.equal(disabled.body.restartRequired, true);
  assert.equal(disabled.body.plugin.state, 'disabled');
  assert.deepEqual((await fx.events()).map((event) => event.type), ['plugin/installed', 'plugin/enabled', 'plugin/disabled']);

  const listed = await call(fx, '/api/plugins');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.items.length, 1);
  assert.equal(listed.body.items[0].package.manifest.id, 'demo');
  assert.equal(listed.body.items[0].state, 'disabled');
  assert.deepEqual(listed.body.items[0].problems, []);
});

test('接入热重组装口后，启用/禁用当场生效、不再要求重启', async (t) => {
  let applies = 0;
  // apply 里读 requiresRestart：验证「先 markApplied 放行门、再重组装」的顺序——
  // 若顺序反了，这里读到的会是 true（门没放，组合把这颗包剔在外头）。
  let requiresRestartAtApply: boolean | undefined;
  const fx = await setup(t, {
    apply: () => {
      applies += 1;
      requiresRestartAtApply = fx.manager!.list()[0]?.requiresRestart;
      return Promise.resolve();
    },
  });
  const installed = await command(fx, 'plugin-install', { sourceDir: fx.source });
  const { id } = installed.body.plugin.package.manifest;
  const hash = installed.body.plugin.package.contentHash;
  await command(fx, 'plugin-confirm', { id, contentHash: hash });
  assert.equal(applies, 0, '确认不改变运行组合，不该触发重组装');

  const enabled = await command(fx, 'plugin-enable', { id, contentHash: hash });
  assert.equal(enabled.status, 200, enabled.text);
  assert.equal(enabled.body.restartRequired, false);
  assert.equal(enabled.body.plugin.requiresRestart, false);
  assert.equal(applies, 1);
  assert.equal(requiresRestartAtApply, false);

  const disabled = await command(fx, 'plugin-disable', { id, contentHash: hash });
  assert.equal(disabled.status, 200, disabled.text);
  assert.equal(disabled.body.restartRequired, false);
  assert.equal(disabled.body.plugin.requiresRestart, false);
  assert.equal(applies, 2);
  assert.deepEqual((await fx.events()).map((event) => event.type),
    ['plugin/installed', 'plugin/enabled', 'plugin/disabled']);
});

test('热重组装失败：回执保持「重启后生效」、如实带 applyError，重试可成功', async (t) => {
  let fail = true;
  const fx = await setup(t, { apply: async () => { if (fail) throw new Error('compose boom'); } });
  const installed = await command(fx, 'plugin-install', { sourceDir: fx.source });
  const { id } = installed.body.plugin.package.manifest;
  const hash = installed.body.plugin.package.contentHash;
  await command(fx, 'plugin-confirm', { id, contentHash: hash });

  const enabled = await command(fx, 'plugin-enable', { id, contentHash: hash });
  assert.equal(enabled.status, 200, enabled.text);
  assert.equal(enabled.body.restartRequired, true, '重组装失败就必须回到「重启兜底」');
  assert.equal(enabled.body.plugin.requiresRestart, true);
  assert.match(enabled.body.applyError, /compose boom/);

  fail = false;
  const retried = await command(fx, 'plugin-enable', { id, contentHash: hash });
  assert.equal(retried.status, 200, retried.text);
  assert.equal(retried.body.restartRequired, false, '重试重组装成功即当场生效');
  assert.equal(retried.body.plugin.requiresRestart, false);
  assert.equal(retried.body.applyError, undefined);
});

test('没接热重组装口的宿主保持旧语义：启停如实回答「要重启」', async (t) => {
  const fx = await setup(t);
  const installed = await command(fx, 'plugin-install', { sourceDir: fx.source });
  const { id } = installed.body.plugin.package.manifest;
  const hash = installed.body.plugin.package.contentHash;
  await command(fx, 'plugin-confirm', { id, contentHash: hash });
  const enabled = await command(fx, 'plugin-enable', { id, contentHash: hash });
  assert.equal(enabled.body.restartRequired, true);
  assert.equal(enabled.body.plugin.requiresRestart, true);
});

test('相对路径和非法包被安全拒绝，不写事件', async (t) => {
  const fx = await setup(t);
  const relative = await command(fx, 'plugin-install', { sourceDir: 'source' });
  assert.equal(relative.status, 400);
  assert.equal(relative.body.error.code, 'invalid-source');
  const networkPath = await command(fx, 'plugin-install', { sourceDir: '\\\\server\\share\\plugin' });
  assert.equal(networkPath.status, 400);
  assert.equal(networkPath.body.error.code, 'invalid-source');
  const invalidSource = join(fx.dir, 'invalid');
  mkdirSync(invalidSource);
  writeFileSync(join(invalidSource, 'plugin.json'), '{bad json');
  const invalid = await command(fx, 'plugin-install', { sourceDir: invalidSource });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error.code, 'plugin-error');
  assert.deepEqual(await fx.events(), []);
});

test('错误 hash 不会确认或启停其他内容', async (t) => {
  const fx = await setup(t);
  const installed = fx.manager!.install(fx.source);
  for (const name of ['plugin-confirm', 'plugin-enable', 'plugin-disable']) {
    const res = await command(fx, name, { id: installed.manifest.id, contentHash: '0'.repeat(64) });
    assert.equal(res.status, 400, res.text);
    assert.equal(res.body.error.code, 'plugin-error');
  }
  assert.equal(fx.manager!.list()[0]?.state, 'untrusted');
  assert.deepEqual(await fx.events(), []);
});

test('GET 原样报告 circuit 隔离原因、贡献、次数和 retryAt', async (t) => {
  const fx = await setup(t);
  const installed = fx.manager!.install(fx.source);
  fx.manager!.confirm('demo', installed.contentHash);
  fx.manager!.setEnabled('demo', installed.contentHash, true);
  fx.manager!.quarantine({
    pluginId: 'demo', contentHash: installed.contentHash, contributionKind: 'hook', contributionName: 'PreToolUse',
    category: 'timeout', message: 'hook timed out',
  }, 3, '2026-10-24T00:00:30.000Z', NOW.toISOString());
  const listed = await call(fx, '/api/plugins');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.items[0].state, 'quarantined');
  assert.deepEqual(listed.body.items[0].circuit, {
    state: 'quarantined', contributionKind: 'hook', contributionName: 'PreToolUse', category: 'timeout',
    count: 3, retryAt: '2026-10-24T00:00:30.000Z', lastError: 'hook timed out', strikes: 1,
  });
  assert.equal(JSON.stringify(listed.body).includes('hook timed out'), true);
});

test('plugin-reload：原地修改插件内容后一键重算哈希、停旧启新并热重组装（零重启）', async (t) => {
  let applyCount = 0;
  let shouldFailApply = false;
  const fx = await setup(t, {
    apply: async () => {
      applyCount += 1;
      if (shouldFailApply) throw new Error('模拟热重载失败');
    },
  });

  // 1. 先安装、确认、启用 v1
  const installed = await command(fx, 'plugin-install', { sourceDir: fx.source });
  const hashV1 = installed.body.plugin.package.contentHash;
  await command(fx, 'plugin-confirm', { id: 'demo', contentHash: hashV1 });
  const enabled = await command(fx, 'plugin-enable', { id: 'demo', contentHash: hashV1 });
  assert.equal(enabled.body.restartRequired, false);
  assert.equal(applyCount, 1);

  // 2. 原地修改插件源码（v1.2.4）并调用 plugin-reload
  writeFileSync(join(fx.source, 'plugin.json'), JSON.stringify({
    apiVersion: 1, id: 'demo', version: '1.2.4', engine: { irmia: '>=0.1.0-beta.12' },
    contributions: { skills: ['skills'], hooks: 'hooks.json' }, permissions: ['filesystem.read'],
  }));
  const reloaded = await command(fx, 'plugin-reload', { sourceDir: fx.source });
  assert.equal(reloaded.status, 200, reloaded.text);
  assert.equal(reloaded.body.ok, true);
  assert.equal(reloaded.body.reloaded, true);
  assert.equal(reloaded.body.restartRequired, false);
  assert.deepEqual(reloaded.body.previousHashes, [hashV1]);
  const hashV2 = reloaded.body.plugin.package.contentHash;
  assert.notEqual(hashV2, hashV1);
  assert.equal(reloaded.body.plugin.state, 'enabled');
  assert.equal(reloaded.body.plugin.package.manifest.version, '1.2.4');
  assert.equal(applyCount, 2);

  // 旧版本已停用，当前只有一个活跃版本
  assert.equal(fx.manager!.active().length, 1);
  assert.equal(fx.manager!.active()[0]?.contentHash, hashV2);

  // 3. 热重组装失败时自动回滚，如实报告 restartRequired=true 与 applyError
  shouldFailApply = true;
  writeFileSync(join(fx.source, 'plugin.json'), JSON.stringify({
    apiVersion: 1, id: 'demo', version: '1.2.5', engine: { irmia: '>=0.1.0-beta.12' },
    contributions: { skills: ['skills'], hooks: 'hooks.json' }, permissions: ['filesystem.read'],
  }));
  const failed = await command(fx, 'plugin-reload', { sourceDir: fx.source });
  assert.equal(failed.status, 200, failed.text);
  assert.equal(failed.body.restartRequired, true);
  assert.match(failed.body.applyError, /模拟热重载失败/u);
});

test('plugin-reload：内置插件仅传 id 自动从 builtinPluginsDir 定位并热重载', async (t) => {
  const dir = tempDirSync('irmia-plugin-builtin-reload-');
  const builtinRoot = join(dir, 'builtin');
  const pkgDir = join(builtinRoot, 'builtin-demo');
  mkdirSync(join(pkgDir, 'skills'), { recursive: true });
  writeFileSync(join(pkgDir, 'plugin.json'), JSON.stringify({
    apiVersion: 1, id: 'builtin-demo', version: '0.1.0', engine: { irmia: '>=0.1.0-beta.12' },
    contributions: { skills: ['skills'] }, permissions: [],
  }));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });

  let applied = 0;
  const fx = await setup(t, {
    builtinPluginsDir: builtinRoot,
    apply: async () => { applied += 1; },
  });

  const res = await command(fx, 'plugin-reload', { id: 'builtin-demo' });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.restartRequired, false);
  assert.equal(res.body.plugin.package.manifest.id, 'builtin-demo');
  assert.equal(res.body.plugin.state, 'enabled');
  assert.equal(applied, 1);

  const badId = await command(fx, 'plugin-reload', { id: '../escape' });
  assert.equal(badId.status, 400);
});

test('plugin-reload：manifest.id 与 requestedId 不一致时在 install 前拒绝，不写入脏包', async (t) => {
  const dir = tempDirSync('irmia-plugin-mismatch-reload-');
  const builtinRoot = join(dir, 'builtin');
  const mismatchDir = join(builtinRoot, 'expected-id');
  mkdirSync(join(mismatchDir, 'skills'), { recursive: true });
  writeFileSync(join(mismatchDir, 'plugin.json'), JSON.stringify({
    apiVersion: 1, id: 'actual-other-id', version: '0.1.0', engine: { irmia: '>=0.1.0-beta.12' },
    contributions: { skills: ['skills'] }, permissions: [],
  }));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });

  let applied = 0;
  const fx = await setup(t, {
    builtinPluginsDir: builtinRoot,
    apply: async () => { applied += 1; },
  });

  // 1) 显式传 id + sourceDir 不一致
  const bySource = await command(fx, 'plugin-reload', { id: 'wrong-id', sourceDir: fx.source });
  assert.equal(bySource.status, 400, bySource.text);
  assert.equal(bySource.body.error.code, 'bad-request');
  assert.match(bySource.body.error.message, /不一致/u);
  assert.equal(fx.manager!.list().length, 0, '前置校验拒绝后绝不能把脏包写入包库');

  // 2) 内置插件目录名与 manifest.id 不一致
  const byBuiltin = await command(fx, 'plugin-reload', { id: 'expected-id' });
  assert.equal(byBuiltin.status, 400, byBuiltin.text);
  assert.equal(byBuiltin.body.error.code, 'bad-request');
  assert.match(byBuiltin.body.error.message, /不一致/u);
  assert.equal(fx.manager!.list().length, 0, '内置插件 manifest.id 不一致时也不能写入脏包');
  assert.equal(applied, 0);
  assert.deepEqual(await fx.events(), []);
});
