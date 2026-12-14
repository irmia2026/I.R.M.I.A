/**
 * Phase 1B 后端总装配端到端集成测试
 *
 * 覆盖 Wave 2 在 `server.ts` / `admin.ts` / `agent-loop.ts` / `real-loop.ts` / `watcher.ts` 的全部装配点：
 *   1. 插件声明式核心路由 + `GET /api/plugins/routes` + 插件 `DELETE` 命令 + 受控 `filePath` + `nosniff`；
 *   2. Subagents API（`/api/subagents/profiles`、`/api/subagents`、`/api/subagents/:id`、消息/取消/终态 409）；
 *   3. Ingress Sources API 与 `/webhook/*` 优先鉴权 + `always/critical/never` 唤醒门控 + 轮换/停用/删除；
 *   4. Media Upload（`POST /api/media/upload` + `GET /api/media/uploads/...`）+ `wake/manual.attachments`（含无字仅附件与越界路径拒绝）；
 *   5. SSE `/api/events/stream` 推送无 `id:` 的 `text/delta` / `text/delta-reset`（且 EventLog 不落盘）；
 *   6. `POST /api/commands/stop` 直连 `ownerStopDirect`；
 *   7. 双引擎热切（`GET /api/engine`、`DashboardView.engine`、`POST /api/commands/engine-switch` 空闲即切 + 忙碌排队 Turn 边界切 + `engine.mode` 不误报需重启）；
 *   8. Presence 状态机事件闭环（多工具调用 `inlineNotice` + 批次结束安全落盘 `presence/entered`）与 `speak.sticker` 钩子（`before:` 先发图再发字 + `commit`）。
 */

import assert from 'node:assert/strict';
import { createHash, scryptSync } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { AfterCommitEventBus } from '../src/adapter/event-bus.ts';
import { AdapterSupervisor } from '../src/adapter/supervisor.ts';
import { defaultConfig } from '../src/config/config.ts';
import { isControlledHotField } from '../src/config/watcher.ts';
import { EventLog } from '../src/log/event-log.ts';
import { defaultVisibility, emptyProjection, type AppEvent } from '../src/log/types.ts';
import type { DsClient, DsStreamCallbacks, DsStreamResult } from '../src/model/ds-client.ts';
import { ensurePersonaSeeds, loadPersona } from '../src/persona/loader.ts';
import { PluginManager } from '../src/plugin/manager.ts';
import { composePluginRuntime } from '../src/plugin/runtime.ts';
import { runTurn } from '../src/runtime/agent-loop.ts';
import { EngineController, type AgyEngineBundle, type DsClientLike } from '../src/runtime/engine-controller.ts';
import { LiveStreamHub } from '../src/runtime/live-stream.ts';
import { PresenceStateMachine } from '../src/runtime/presence-state.ts';
import { SubagentRegistry } from '../src/runtime/subagent-registry.ts';
import { NativeTurnEngine, type TurnEngine } from '../src/runtime/turn-engine.ts';
import { createAdminTools, type MediaRequest, type SpeakStickerAdvisor } from '../src/tools/admin.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import { TimerStore } from '../src/wake/timer-store.ts';
import { AUTH_FILE_NAME, SCRYPT_PARAMS } from '../src/web/auth.ts';
import { IngressSourceStore } from '../src/web/ingress-sources.ts';
import { startWebServer, type WebServer } from '../src/web/server.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

const T0 = new Date('2026-12-09T10:00:00.000Z');
const TEST_TOKEN = 'p1b-int-session-token-0123456789abcdef';
const TEST_SALT = Buffer.from('102030405060708090a0b0c0d0e0f000', 'hex');
const TEST_HASH = scryptSync('p1b-int-pass-0123456789', TEST_SALT, 32, {
  N: SCRYPT_PARAMS.N,
  r: SCRYPT_PARAMS.r,
  p: SCRYPT_PARAMS.p,
}).toString('hex');

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function seedAuth(dataDir: string): void {
  writeFileSync(join(dataDir, AUTH_FILE_NAME), `${JSON.stringify({
    v: 1,
    scrypt: { salt: TEST_SALT.toString('hex'), ...SCRYPT_PARAMS },
    hash: TEST_HASH,
    sessions: [{
      id: 'p1b-sess-01',
      hash: createHash('sha256').update(TEST_TOKEN, 'utf8').digest('hex'),
      createdAt: T0.toISOString(),
      label: 'p1b-integration',
    }],
  }, null, 2)}\n`, 'utf8');
}

async function apiJson(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; body: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${TEST_TOKEN}`,
    ...extraHeaders,
  };
  let payload: string | undefined;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(payload === undefined ? {} : { body: payload }),
  });
  const text = await res.text();
  const parsed = text.trim() === '' ? {} : (JSON.parse(text) as Record<string, unknown>);
  return { status: res.status, headers: res.headers, body: parsed };
}

function makeFakeDsLike(heavyModel: string, lightModel: string): DsClientLike {
  return {
    modelFor: (lane) => (lane === 'heavy' ? heavyModel : lightModel),
    protocolFor: () => 'responses',
    lastProtocol: 'responses',
    failStreak: 0,
    resetFailStreak: () => {},
    generate: async () => ({
      status: 'completed',
      outputItems: [{ type: 'message', id: 'gen-1', text: 'ok' }],
      usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0, reasoningTokens: 0 },
      incompleteReason: null,
      model: lightModel,
      responseId: 'gen-1',
      durationMs: 1,
    }),
    stream: async () => ({
      status: 'completed',
      text: 'ok',
      reasoning: '',
      toolCalls: [],
      outputItems: [{ type: 'message', id: 'str-1', text: 'ok' }],
      usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0, reasoningTokens: 0 },
      incompleteReason: null,
      model: heavyModel,
      responseId: 'str-1',
      durationMs: 2,
      interrupted: false,
      failure: null,
    }),
    subscribeRetry: () => () => {},
    subscribeProtocol: () => () => {},
    subscribeDegraded: () => () => {},
  };
}

async function createFixture(t: TestContext) {
  const dataDir = tempDirSync('linre-p1b-int-');
  seedAuth(dataDir);
  ensurePersonaSeeds(dataDir);
  const config = defaultConfig(dataDir);
  config.dataDir = dataDir;
  config.tools.taskEnabled = true;
  const configPath = join(dataDir, 'config.json');
  writeFileSync(configPath, `${JSON.stringify({ schemaVersion: 1, engine: { mode: 'native' } }, null, 2)}\n`, 'utf8');

  const log = await EventLog.open(join(dataDir, 'events'));
  const projection = emptyProjection();
  const timers = new TimerStore(join(dataDir, 'timers.json'));
  const liveStream = new LiveStreamHub();
  const ingressSources = new IngressSourceStore({ dataDir, now: () => T0 });
  const subagents = new SubagentRegistry({
    enabled: () => true,
    log,
    now: () => T0.toISOString(),
    toolCountProvider: () => 22,
  });

  t.after(() => {
    liveStream.dispose();
    log.close();
  });

  return { dataDir, config, configPath, log, projection, timers, liveStream, ingressSources, subagents };
}

test('插件声明式核心路由 + GET /api/plugins/routes + DELETE 插件命令 + filePath 沙箱', async (t) => {
  const fx = await createFixture(t);
  const pluginSrc = tempDirSync('linre-p1b-plugin-src-');
  const pluginDataDir = join(fx.dataDir, 'plugins', 'demo-route');
  mkdirSync(pluginDataDir, { recursive: true });
  const sampleFile = join(pluginDataDir, 'sample.txt');
  writeFileSync(sampleFile, 'hello-from-plugin-file', 'utf8');

  const workerScript = `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\\n'); }
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === 'http/handle') {
    const p = msg.params || {};
    if (p.path === '/api/demo-items/file') {
      send({ jsonrpc: '2.0', id: msg.id, result: { kind: 'file', status: 200, filePath: ${JSON.stringify(sampleFile)}, contentType: 'text/plain; charset=utf-8' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { kind: 'json', status: 200, body: { ok: true, method: p.method, path: p.path, body: p.body ?? null } } });
    return;
  }
  if (msg.method === 'command/run') {
    const p = msg.params || {};
    send({ jsonrpc: '2.0', id: msg.id, result: { kind: 'json', status: 200, body: { ok: true, command: p.command, method: p.method } } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
});
`;
  writeFileSync(join(pluginSrc, 'worker.mjs'), workerScript, 'utf8');
  writeFileSync(join(pluginSrc, 'plugin.json'), JSON.stringify({
    apiVersion: 2,
    id: 'demo-route',
    version: '1.0.0',
    engine: { irmia: '>=0.1.0-beta.12' },
    permissions: [],
    contributions: {
      skills: [],
      adapters: [{ apiVersion: 2, worker: 'worker.mjs', capabilities: ['core.route'] }],
      routes: [
        { path: '/api/demo-items', match: 'exact', methods: ['GET', 'POST'] },
        { path: '/api/demo-items/', match: 'prefix', methods: ['GET', 'DELETE'], confirm: { DELETE: 'demo-delete' } },
      ],
      commands: [
        { name: 'demo-purge', method: 'DELETE', confirm: 'demo-purge', description: '清空演示数据' },
      ],
    },
  }, null, 2), 'utf8');

  const pluginEvents: AppEvent[] = [];
  const pluginManager = new PluginManager(fx.dataDir, (type, data) => {
    pluginEvents.push({
      seq: pluginEvents.length + 1,
      ts: T0.toISOString(),
      type,
      data,
      visibility: 'internal',
    } as AppEvent);
  });
  const installed = pluginManager.install(pluginSrc);
  pluginManager.confirm(installed.manifest.id, installed.contentHash);
  pluginManager.setEnabled(installed.manifest.id, installed.contentHash, true);
  pluginManager.setEvents(pluginEvents);

  const composed = composePluginRuntime(pluginManager, []);
  const eventBus = new AfterCommitEventBus();
  const supervisor = new AdapterSupervisor({ eventBus });
  await supervisor.start(composed.adapters.map((a) => ({
    id: a.pluginId,
    version: a.version,
    contentHash: a.contentHash,
    worker: a.worker,
    capabilities: a.capabilities,
  })));
  t.after(async () => { await supervisor.stop(); });

  const server: WebServer = await startWebServer({
    log: fx.log,
    projection: fx.projection,
    config: fx.config,
    configPath: fx.configPath,
    personaRoot: join(fx.dataDir, 'persona'),
    dataDir: fx.dataDir,
    timers: fx.timers,
    now: () => T0,
    plugins: pluginManager,
    pluginRoutes: () => composed.routes,
    adapterSupervisor: supervisor,
  });
  t.after(async () => { await server.close(); });

  const routesRes = await apiJson(server.url(), 'GET', '/api/plugins/routes');
  assert.equal(routesRes.status, 200);
  const routesList = routesRes.body['routes'] as Array<{ path: string }>;
  assert.ok(routesList.some((r) => r.path === '/api/demo-items'));

  const getRes = await apiJson(server.url(), 'GET', '/api/demo-items');
  assert.equal(getRes.status, 200);
  assert.equal(getRes.body['ok'], true);
  assert.equal(getRes.body['method'], 'GET');

  const delMissingConfirm = await apiJson(server.url(), 'DELETE', '/api/demo-items/42');
  assert.equal(delMissingConfirm.status, 400);

  const delOk = await apiJson(server.url(), 'DELETE', '/api/demo-items/42', undefined, { 'x-confirm': 'demo-delete' });
  assert.equal(delOk.status, 200);
  assert.equal(delOk.body['method'], 'DELETE');

  const fileRes = await fetch(`${server.url()}/api/demo-items/file`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` },
  });
  assert.equal(fileRes.status, 200);
  assert.equal(fileRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await fileRes.text(), 'hello-from-plugin-file');

  const cmdNoConfirm = await apiJson(server.url(), 'DELETE', '/api/commands/demo-purge');
  assert.equal(cmdNoConfirm.status, 400);

  const cmdOk = await apiJson(server.url(), 'DELETE', '/api/commands/demo-purge', {}, { 'x-confirm': 'demo-purge' });
  assert.equal(cmdOk.status, 200);
  assert.equal(cmdOk.body['command'], 'demo-purge');
  assert.equal(cmdOk.body['method'], 'DELETE');
});

test('Subagents、Ingress 策略、Media Upload + wake 附件、SSE 无 id: 帧、/stop 与双引擎热切', async (t) => {
  const fx = await createFixture(t);

  // 注册一个运行中的子代理，便于验证控制面读写/发消息/取消/终态 409
  const ac = new AbortController();
  fx.subagents.registerRunning({
    agentId: 'sub-001',
    profileId: 'task',
    parentCallId: 'call-parent-1',
    parentTurn: 1,
    abortController: ac,
    taskText: '分析日志',
    tokenLimit: 20_000,
  });

  let busy = false;
  let agyStopped = 0;
  let stopDirectCount = 0;
  const controller = new EngineController({
    initialMode: 'native',
    initialDs: makeFakeDsLike('deepseek-reasoner', 'deepseek-chat'),
    initialTurnEngine: new NativeTurnEngine(),
    isBusy: () => busy,
    checkNativeReady: () => true,
    createNativeDs: () => makeFakeDsLike('deepseek-reasoner', 'deepseek-chat'),
    createAgyBundle: async (): Promise<AgyEngineBundle> => ({
      client: {
        start: async () => ({ driver: 'agy-cli', heavyModel: 'gemini-heavy', lightModel: 'gemini-light', conversationId: 'conv-1', hasSavedSession: false }),
        stop: async () => { agyStopped += 1; },
        isRunning: () => true,
        heavyModel: 'gemini-heavy',
        lightModel: 'gemini-light',
        get initializedInfo() {
          return { driver: 'agy-cli', heavyModel: 'gemini-heavy', lightModel: 'gemini-light', conversationId: 'conv-1', hasSavedSession: false };
        },
      },
      bridge: {
        stop: async () => {},
        running: true,
      },
      ds: makeFakeDsLike('gemini-heavy', 'gemini-light'),
      turnEngine: { id: 'agy', runTurn: async () => ({ kind: 'completed' }) },
    }),
    getNativeModels: () => ({ heavyModel: 'deepseek-reasoner', lightModel: 'deepseek-chat' }),
    getAgyModels: () => ({ heavyModel: 'gemini-heavy', lightModel: 'gemini-light', driver: 'agy-cli' }),
    persistMode: (mode) => {
      fx.config.engine = { ...fx.config.engine, mode };
    },
  });
  t.after(async () => { await controller.dispose(); });

  const server: WebServer = await startWebServer({
    log: fx.log,
    projection: fx.projection,
    config: fx.config,
    configPath: fx.configPath,
    personaRoot: join(fx.dataDir, 'persona'),
    dataDir: fx.dataDir,
    timers: fx.timers,
    now: () => T0,
    subagents: fx.subagents,
    ingressSources: fx.ingressSources,
    liveStream: fx.liveStream,
    engineController: controller,
    ownerStopDirect: () => {
      stopDirectCount += 1;
      return { outcome: 'stopped', receipt: '已急停', seq: 99, turnStopped: true, cleared: 1 };
    },
  });
  t.after(async () => { await server.close(); });

  // 1. Subagents API & 命令
  const profilesRes = await apiJson(server.url(), 'GET', '/api/subagents/profiles');
  assert.equal(profilesRes.status, 200);
  assert.equal(profilesRes.body['enabled'], true);

  const listRes = await apiJson(server.url(), 'GET', '/api/subagents');
  assert.equal(listRes.status, 200);
  assert.equal((listRes.body['items'] as unknown[]).length, 1);

  const detailRes = await apiJson(server.url(), 'GET', '/api/subagents/sub-001');
  assert.equal(detailRes.status, 200);
  assert.equal(detailRes.body['agentId'], 'sub-001');

  const msgRes = await apiJson(server.url(), 'POST', '/api/commands/subagent-message', { agentId: 'sub-001', text: '优先查 500 错误' });
  assert.equal(msgRes.status, 200);

  const cancelRes = await apiJson(server.url(), 'POST', '/api/commands/subagent-cancel', { agentId: 'sub-001', reason: 'done' });
  assert.equal(cancelRes.status, 200);
  assert.equal(ac.signal.aborted, true);

  const cancelAgain = await apiJson(server.url(), 'POST', '/api/commands/subagent-cancel', { agentId: 'sub-001' });
  assert.equal(cancelAgain.status, 409);

  // 2. Ingress Sources & /webhook/* 唤醒门控
  const createSrc = await apiJson(server.url(), 'POST', '/api/commands/ingress-source-create', {
    name: 'prometheus',
    wake: 'critical',
  });
  assert.equal(createSrc.status, 200);
  const srcToken = String(createSrc.body['token']);
  const srcId = (createSrc.body['source'] as { id: string }).id;
  assert.ok(srcToken.startsWith('ing_'));

  const listSrc = await apiJson(server.url(), 'GET', '/api/ingress-sources');
  assert.equal(listSrc.status, 200);
  assert.equal(JSON.stringify(listSrc.body).includes(srcToken), false);

  const whInfo = await fetch(`${server.url()}/webhook/prom`, {
    method: 'POST',
    headers: { authorization: `Bearer ${srcToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ severity: 'info', title: '常规心跳' }),
  });
  assert.equal(whInfo.status, 200);
  const whInfoBody = await whInfo.json() as { wake: boolean; seq: number };
  assert.equal(whInfoBody.wake, false);
  assert.equal(fx.projection.pending.some((p) => p.wakeSeq === whInfoBody.seq), false);

  const whCrit = await fetch(`${server.url()}/webhook/prom`, {
    method: 'POST',
    headers: { authorization: `Bearer ${srcToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ severity: 'critical', title: '磁盘告急' }),
  });
  assert.equal(whCrit.status, 200);
  const whCritBody = await whCrit.json() as { wake: boolean; seq: number };
  assert.equal(whCritBody.wake, true);
  assert.equal(fx.projection.pending.some((p) => p.wakeSeq === whCritBody.seq), true);

  const rotRes = await apiJson(server.url(), 'POST', '/api/commands/ingress-source-rotate', { id: srcId });
  assert.equal(rotRes.status, 200);
  const oldTokenReject = await fetch(`${server.url()}/webhook/prom`, {
    method: 'POST',
    headers: { authorization: `Bearer ${srcToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ severity: 'critical' }),
  });
  assert.equal(oldTokenReject.status, 401);

  const delSrcNoConfirm = await apiJson(server.url(), 'POST', '/api/commands/ingress-source-delete', { id: srcId });
  assert.equal(delSrcNoConfirm.status, 400);
  const delSrcOk = await apiJson(server.url(), 'POST', '/api/commands/ingress-source-delete', { id: srcId }, { 'x-confirm': 'ingress-source-delete' });
  assert.equal(delSrcOk.status, 200);

  // 3. Media Upload + wake/manual.attachments（无字仅附件 + 越界路径拒绝）
  const upRes = await apiJson(server.url(), 'POST', '/api/media/upload', {
    filename: 'dot.png',
    contentType: 'image/png',
    dataBase64: TINY_PNG_BASE64,
  });
  assert.equal(upRes.status, 201);
  const attachment = upRes.body;
  assert.equal(attachment['kind'], 'image');
  assert.ok(String(attachment['url']).startsWith('/api/media/uploads/'));

  const fetchedMedia = await fetch(`${server.url()}${String(attachment['url'])}`, {
    headers: { authorization: `Bearer ${TEST_TOKEN}` },
  });
  assert.equal(fetchedMedia.status, 200);
  assert.equal(fetchedMedia.headers.get('x-content-type-options'), 'nosniff');

  const wakeAttachOnly = await apiJson(server.url(), 'POST', '/api/commands/wake', {
    note: '',
    attachments: [attachment],
  });
  assert.equal(wakeAttachOnly.status, 200);
  const wakeEv = fx.log.get(Number(wakeAttachOnly.body['seq']));
  assert.equal(wakeEv?.type, 'wake/manual');
  assert.equal((wakeEv?.data as { attachments?: unknown[] }).attachments?.length, 1);

  const wakeBadPath = await apiJson(server.url(), 'POST', '/api/commands/wake', {
    note: 'bad',
    attachments: [{ ...attachment, localPath: join(fx.dataDir, 'events.jsonl') }],
  });
  assert.equal(wakeBadPath.status, 400);

  // 4. SSE 无 id: 的 text/delta / text/delta-reset（且 EventLog 不落盘）
  const seqBeforeSse = fx.log.latestSeq();
  const sseChunks = await new Promise<string>((resolveSse, rejectSse) => {
    let acc = '';
    const req = httpRequest(
      `${server.url()}/api/events/stream`,
      { headers: { authorization: `Bearer ${TEST_TOKEN}` } },
      (res) => {
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          acc += chunk;
          if (acc.includes('event: text/delta') && acc.includes('event: text/delta-reset')) {
            req.destroy();
            resolveSse(acc);
          }
        });
        setTimeout(() => {
          fx.liveStream.pushDelta({ turn: 1, step: 1, engine: 'native', target: 'gui', delta: '你好呀' });
          fx.liveStream.reset({ turn: 1, step: 1, reason: 'retry' });
        }, 30);
      },
    );
    req.on('error', (err) => {
      if (acc.includes('event: text/delta-reset')) resolveSse(acc);
      else rejectSse(err);
    });
    req.end();
  });
  const deltaBlocks = sseChunks.split('\n\n').filter((b) => b.includes('event: text/delta'));
  assert.ok(deltaBlocks.length >= 2);
  for (const block of deltaBlocks) {
    assert.equal(/^id:/mu.test(block), false, `临时流式帧绝不能带 id: 行：\n${block}`);
  }
  assert.equal(fx.log.latestSeq(), seqBeforeSse, '临时流式帧绝不落盘 EventLog');

  // 5. POST /api/commands/stop
  const stopRes = await apiJson(server.url(), 'POST', '/api/commands/stop', {});
  assert.equal(stopRes.status, 200);
  assert.equal(stopRes.body['outcome'], 'stopped');
  assert.equal(stopDirectCount, 1);

  // 6. 双引擎热切 API + DashboardView.engine + engine.mode 受控字段
  assert.equal(isControlledHotField('engine.mode'), true);
  const engBefore = await apiJson(server.url(), 'GET', '/api/engine');
  assert.equal(engBefore.status, 200);
  assert.equal(engBefore.body['mode'], 'native');

  const swAgy = await apiJson(server.url(), 'POST', '/api/commands/engine-switch', { mode: 'agy' });
  assert.equal(swAgy.status, 200);
  assert.equal(swAgy.body['applied'], true);

  const dashAgy = await apiJson(server.url(), 'GET', '/api/stats/dashboard');
  assert.equal(dashAgy.status, 200);
  assert.equal((dashAgy.body['engine'] as { mode: string }).mode, 'agy');

  // 活跃 Turn 期间切回 native 排队至边界
  busy = true;
  const swQueued = await apiJson(server.url(), 'POST', '/api/commands/engine-switch', { mode: 'native' });
  assert.equal(swQueued.status, 200);
  assert.equal(swQueued.body['queued'], true);
  assert.equal(controller.status().mode, 'agy');

  busy = false;
  await controller.applyPendingSwitchIfAny();
  assert.equal(controller.status().mode, 'native');
  assert.equal(agyStopped, 1);
});

test('Presence 多工具批次闭环 + speak.sticker 钩子（before: 先发图再发字并 commit）', async (t) => {
  const fx = await createFixture(t);
  const presence = new PresenceStateMachine({
    dataDir: fx.dataDir,
    now: () => T0.getTime(),
  });

  // 1. 测试 speak.sticker 钩子
  const callOrder: string[] = [];
  let committedId = '';
  const stickerCapture: { req: MediaRequest | null } = { req: null };
  const stickerAdvisor: SpeakStickerAdvisor = {
    async select(input) {
      assert.equal(input.mode, 'active');
      assert.equal(input.tag, 'before:happy');
      return {
        send: true,
        mode: 'active',
        position: 'before',
        id: 'stk-001',
        tag: 'happy',
        path: join(fx.dataDir, 'fake-sticker.png'),
      };
    },
    async commit(input) {
      committedId = input.id;
      callOrder.push('commit');
    },
  };
  const adminKit = createAdminTools({
    timers: fx.timers,
    emit: () => {},
    speakTyping: { typingEffect: false, charsPerMinute: 90 },
    replyTargetOf: () => ({ url: 'onebot:group:12345', idempotencyKey: 'turn-1' }),
    replyPoster: {
      async post() {
        callOrder.push('text');
        return { ok: true, status: 200, messageId: 'm-text-1' };
      },
    },
    mediaPoster: {
      async post(_target, media) {
        stickerCapture.req = media;
        callOrder.push('sticker');
        return { ok: true, status: 200, messageId: 'm-stk-1' };
      },
    },
    stickerAdvisor,
  });
  const speakTool = adminKit.tools.find((tool) => tool.name === 'speak')!;
  const speakResult = await speakTool.handler(
    { text: '开心呀', sticker: 'before:happy' },
    { turn: 1, step: 1, callId: 'c-speak', signal: new AbortController().signal, workspaceRoot: fx.dataDir },
  );
  assert.equal(speakResult.isError, undefined);
  assert.deepEqual(callOrder, ['sticker', 'commit', 'text']);
  assert.equal(committedId, 'stk-001');
  assert.ok(stickerCapture.req !== null);
  assert.equal(stickerCapture.req.isSticker, true);
  assert.equal(stickerCapture.req.subType, 1);
  assert.match(speakResult.content, /已附发表情包（happy）/u);

  // 2. 测试 Native runTurn 中 Presence 双轨输出（inlineNotice + 批次结束后安全落盘 presence/entered）
  const registry = new ToolRegistry();
  registry.register({
    name: 'read_channel',
    description: '读取频道消息',
    parameters: { type: 'object', properties: { sid: { type: 'string' } }, required: ['sid'] },
    executionMode: 'parallel',
    sideEffect: 'none',
    timeoutMs: 5_000,
    handler: async () => ({ content: '群消息：大家好' }),
  });
  registry.register({
    name: 'echo_note',
    description: '回显测试',
    parameters: { type: 'object', properties: { msg: { type: 'string' } }, required: ['msg'] },
    executionMode: 'parallel',
    sideEffect: 'none',
    timeoutMs: 5_000,
    handler: async () => ({ content: 'ok' }),
  });

  let stepCall = 0;
  const fakeDs = {
    modelFor: () => 'deepseek-reasoner',
    protocolFor: () => 'responses',
    lastProtocol: 'responses',
    subscribeRetry: () => () => {},
    subscribeProtocol: () => () => {},
    subscribeDegraded: () => () => {},
    stream: async (_req: unknown, _cb?: DsStreamCallbacks): Promise<DsStreamResult> => {
      stepCall += 1;
      if (stepCall === 1) {
        return {
          status: 'completed',
          text: '',
          reasoning: '先读一下群消息再记笔记',
          toolCalls: [
            { callId: 'call-1', name: 'read_channel', arguments: JSON.stringify({ sid: 'onebot:group:998877' }) },
            { callId: 'call-2', name: 'echo_note', arguments: JSON.stringify({ msg: 'hi' }) },
          ],
          outputItems: [
            { type: 'reasoning', id: 'rs-1', text: '先读一下群消息再记笔记' },
            { type: 'function_call', id: 'fc-1', callId: 'call-1', name: 'read_channel', arguments: JSON.stringify({ sid: 'onebot:group:998877' }) },
            { type: 'function_call', id: 'fc-2', callId: 'call-2', name: 'echo_note', arguments: JSON.stringify({ msg: 'hi' }) },
          ],
          usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 0, reasoningTokens: 10 },
          incompleteReason: null,
          model: 'deepseek-reasoner',
          responseId: 'r-1',
          durationMs: 2,
          interrupted: false,
          failure: null,
        };
      }
      return {
        status: 'completed',
        text: '看完了',
        reasoning: '',
        toolCalls: [],
        outputItems: [{ type: 'message', id: 'msg-2', text: '看完了' }],
        usage: { inputTokens: 120, outputTokens: 10, cachedTokens: 0, reasoningTokens: 0 },
        incompleteReason: null,
        model: 'deepseek-reasoner',
        responseId: 'r-2',
        durationMs: 2,
        interrupted: false,
        failure: null,
      };
    },
  } as unknown as DsClient;

  const wakeEv: AppEvent = {
    seq: fx.log.nextSeq(),
    ts: T0.toISOString(),
    type: 'wake/manual',
    data: { note: '去看看群里说了啥' },
    visibility: defaultVisibility('wake/manual'),
    origin: 'test',
  };
  fx.log.append(wakeEv, { sync: true });

  const persona = loadPersona(fx.dataDir);
  const reason = await runTurn(
    {
      log: fx.log,
      ds: fakeDs,
      registry,
      projection: fx.projection,
      persona,
      now: () => T0.toISOString(),
      timezone: 'Asia/Shanghai',
      workspaceRoot: fx.dataDir,
      presence,
    },
    [wakeEv],
  );
  assert.equal(reason.kind, 'completed');

  const events: AppEvent[] = [];
  for await (const ev of fx.log.readRange(1)) events.push(ev);
  const res1Idx = events.findIndex((e) => e.type === 'tool/result' && e.data.callId === 'call-1');
  const res2Idx = events.findIndex((e) => e.type === 'tool/result' && e.data.callId === 'call-2');
  const presenceIdx = events.findIndex((e) => e.type === 'presence/entered');

  assert.ok(res1Idx >= 0 && res2Idx >= 0 && presenceIdx >= 0, '必须同时存在两条 tool/result 与 presence/entered');
  assert.ok(presenceIdx > res1Idx && presenceIdx > res2Idx, 'presence/entered 必须在整批 tool/result 之后落盘，绝不切断工具调用组');
  assert.match(
    (events[res1Idx] as Extract<AppEvent, { type: 'tool/result' }>).data.content,
    /onebot:group:998877/u,
    'tool/result 末尾必须附加 inlineNotice',
  );
  assert.equal(presence.snapshot().sid, 'onebot:group:998877');
});
