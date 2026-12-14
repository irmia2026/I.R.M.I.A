/**
 * M3b 契约测试：channels.debounce Web API 热更、RESERVED_CORE_COMMANDS、
 * buildToolCatalog 透传 userSpokeSince、以及启动摘要格式校验。
 *
 * 通过内存 mock IncomingMessage/ServerResponse 触发 `createWebServer().server.emit('request', ...)`，
 * 完全走真实路由/鉴权/文件锁/回读对拍，不绑定物理端口。
 */

import assert from 'node:assert/strict';
import { createHash, scryptSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test, { type TestContext } from 'node:test';

import {
  CHANNEL_DEBOUNCE_BOUNDS,
  defaultConfig,
  type AppConfig,
  type ChannelDebounceConfig,
} from '../src/config/config.ts';
import { EventLog } from '../src/log/event-log.ts';
import type { AppEvent, Projection } from '../src/log/types.js';
import { formatChannelDebounceSummary, renderStartupSummary } from '../src/main.ts';
import { ensurePersonaSeeds, loadPersona } from '../src/persona/loader.ts';
import { composePluginRoutes, RESERVED_CORE_COMMANDS, isReservedCoreCommand } from '../src/plugin/route-registry.ts';
import type { PluginPackage } from '../src/plugin/package-store.ts';
import { RealLoop } from '../src/runtime/real-loop.ts';
import { applyOne, fold } from '../src/state/fold.ts';
import { setSleepForTest } from '../src/tools/admin.ts';
import { buildToolCatalog } from '../src/tools/catalog.ts';
import type { ToolContext } from '../src/tools/types.ts';
import { TimerStore } from '../src/wake/timer-store.ts';
import { AUTH_FILE_NAME, SCRYPT_PARAMS } from '../src/web/auth.ts';
import { createWebServer, type WebServer } from '../src/web/server.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

const T0 = new Date('2026-12-13T06:00:00.000Z');
const TEST_TOKEN = 'debounce-api-token-0123456789abcdef';
const TEST_PASSWORD = 'debounce-test-password-0123456789';
const TEST_SALT = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
const TEST_HASH = scryptSync(TEST_PASSWORD, TEST_SALT, 32, {
  N: SCRYPT_PARAMS.N,
  r: SCRYPT_PARAMS.r,
  p: SCRYPT_PARAMS.p,
}).toString('hex');

const INITIAL_CONFIG_DOC = `${JSON.stringify({
  $comment: ['手写根注释：不可丢失'],
  schemaVersion: 1,
  channels: {
    $comment: '通道注释：不可丢失',
    debounce: {
      enabled: true,
      baseMs: 2500,
      extendMs: 1000,
      maxQuietMs: 6000,
      maxWaitMs: 15000,
      guiBaseMs: 0,
      excludeSids: [],
    },
  },
}, null, 2)}\n`;

function seedAuthFile(dataDir: string): void {
  writeFileSync(
    join(dataDir, AUTH_FILE_NAME),
    `${JSON.stringify({
      v: 1,
      scrypt: { salt: TEST_SALT.toString('hex'), ...SCRYPT_PARAMS },
      hash: TEST_HASH,
      sessions: [{
        id: 'sess01',
        hash: createHash('sha256').update(TEST_TOKEN, 'utf8').digest('hex'),
        createdAt: T0.toISOString(),
        label: 'test',
      }],
    }, null, 2)}\n`,
    'utf8',
  );
}

interface HttpCallResult {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  rawText: string;
}

async function invokeServer(
  web: WebServer,
  method: string,
  path: string,
  options: { token?: string; rawBody?: string; json?: unknown } = {},
): Promise<HttpCallResult> {
  const bodyText = options.rawBody !== undefined
    ? options.rawBody
    : (options.json !== undefined ? JSON.stringify(options.json) : '');
  const req = Readable.from(bodyText === '' ? [] : [Buffer.from(bodyText, 'utf8')]) as unknown as IncomingMessage & {
    method: string;
    url: string;
    headers: Record<string, string>;
    socket: { remoteAddress: string };
  };
  req.method = method;
  req.url = path;
  req.headers = {
    host: '127.0.0.1:18789',
    ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
    ...(bodyText === '' ? {} : {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(bodyText, 'utf8')),
    }),
  };
  req.socket = { remoteAddress: '127.0.0.1' };

  return await new Promise<HttpCallResult>((resolvePromise, rejectPromise) => {
    const res = new EventEmitter() as EventEmitter & {
      statusCode: number;
      headersSent: boolean;
      _headers: Map<string, string>;
      _chunks: Buffer[];
      setHeader(name: string, value: string | number | readonly string[]): void;
      getHeader(name: string): string | undefined;
      removeHeader(name: string): void;
      writeHead(status: number, headers?: Record<string, unknown>): void;
      write(chunk: string | Buffer): boolean;
      end(chunk?: string | Buffer): void;
    };
    res.statusCode = 200;
    res.headersSent = false;
    res._headers = new Map();
    res._chunks = [];
    res.setHeader = (name, value) => {
      res._headers.set(name.toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value));
    };
    res.getHeader = (name) => res._headers.get(name.toLowerCase());
    res.removeHeader = (name) => { res._headers.delete(name.toLowerCase()); };
    res.writeHead = (status, headers) => {
      res.statusCode = status;
      res.headersSent = true;
      if (headers) {
        for (const [k, v] of Object.entries(headers)) res.setHeader(k, v as string | number);
      }
    };
    res.write = (chunk) => {
      res.headersSent = true;
      res._chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
      return true;
    };
    res.end = (chunk) => {
      res.headersSent = true;
      if (chunk !== undefined) {
        res._chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
      }
      const rawText = Buffer.concat(res._chunks).toString('utf8');
      let parsed: unknown = rawText;
      try {
        parsed = rawText === '' ? null : JSON.parse(rawText);
      } catch {
        // non-json
      }
      const hdrs: Record<string, string> = {};
      for (const [k, v] of res._headers.entries()) hdrs[k] = v;
      resolvePromise({ status: res.statusCode, headers: hdrs, body: parsed, rawText });
    };

    const timer = setTimeout(() => rejectPromise(new Error(`invokeServer timeout ${method} ${path}`)), 5000);
    res.on('error', rejectPromise);
    const origEnd = res.end;
    res.end = (chunk?: string | Buffer) => {
      clearTimeout(timer);
      origEnd(chunk);
    };
    web.server.emit('request', req as IncomingMessage, res as unknown as ServerResponse);
  });
}

async function setupServer(
  t: TestContext,
  opts: { withCallback?: boolean } = {},
): Promise<{
  dir: string;
  configPath: string;
  config: AppConfig;
  log: EventLog;
  projection: Projection;
  web: WebServer;
  callbackCalls: ChannelDebounceConfig[];
}> {
  const dir = tempDirSync('irmia-debounce-api-');
  const dataDir = join(dir, 'data');
  const personaRoot = join(dataDir, 'persona');
  mkdirSync(dataDir, { recursive: true });
  ensurePersonaSeeds(personaRoot);
  seedAuthFile(dataDir);

  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, INITIAL_CONFIG_DOC, 'utf8');

  const log = await EventLog.open(join(dataDir, 'events'));
  const projection = fold([]);
  const config = defaultConfig(dataDir);
  const timers = new TimerStore(null);
  const callbackCalls: ChannelDebounceConfig[] = [];

  const web = createWebServer({
    log,
    projection,
    config,
    personaRoot,
    dataDir,
    timers,
    now: () => T0,
    configPath,
    uiToken: null,
    out: () => {},
    ...(opts.withCallback === false ? {} : {
      onChannelDebounce: (applied) => {
        callbackCalls.push(structuredClone(applied));
      },
    }),
  });

  t.after(async () => {
    await web.close().catch(() => {});
    log.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return { dir, configPath, config, log, projection, web, callbackCalls };
}

async function readEvents(log: EventLog): Promise<AppEvent[]> {
  const out: AppEvent[] = [];
  for await (const ev of log.readAll()) out.push(ev);
  return out;
}

test('GET /api/config 与 ?source=saved 暴露 bounds.channelDebounce 且不误报受控热更字段为重启项', async (t) => {
  const { web } = await setupServer(t);

  const liveRes = await invokeServer(web, 'GET', '/api/config', { token: TEST_TOKEN });
  assert.equal(liveRes.status, 200);
  const liveBody = liveRes.body as { bounds?: { channelDebounce?: unknown } };
  assert.deepEqual(liveBody.bounds?.channelDebounce, CHANNEL_DEBOUNCE_BOUNDS);

  const savedRes = await invokeServer(web, 'GET', '/api/config?source=saved', { token: TEST_TOKEN });
  assert.equal(savedRes.status, 200);
  const savedBody = savedRes.body as {
    bounds?: { channelDebounce?: unknown };
    $pending?: { restartRequired: string[] };
  };
  assert.deepEqual(savedBody.bounds?.channelDebounce, CHANNEL_DEBOUNCE_BOUNDS);
  assert.deepEqual(savedBody.$pending?.restartRequired, []);
});

test('POST /api/commands/set-channel-debounce：合法更新保留 $comment、原地 splice、支持 null 清除覆写且仅落 1 条 config/changed', async (t) => {
  const { configPath, config, log, web, callbackCalls } = await setupServer(t);
  const liveExcludeRef = config.channels.debounce.excludeSids;

  // 1. 写入部分更新 + groupBaseMs 覆写 + excludeSids 归一去重
  const r1 = await invokeServer(web, 'POST', '/api/commands/set-channel-debounce', {
    token: TEST_TOKEN,
    json: {
      baseMs: 3200,
      groupBaseMs: 5000,
      groupMaxWaitMs: 20000,
      excludeSids: [' onebot:group-at:1082285662 ', 'onebot:group:1082285662', ''],
    },
  });
  assert.equal(r1.status, 200);
  const b1 = r1.body as {
    ok: boolean;
    effective: boolean;
    restartRequired: boolean;
    debounce: ChannelDebounceConfig;
    bounds: { channelDebounce: unknown };
  };
  assert.equal(b1.ok, true);
  assert.equal(b1.effective, true);
  assert.equal(b1.restartRequired, false);
  assert.deepEqual(b1.bounds.channelDebounce, CHANNEL_DEBOUNCE_BOUNDS);
  assert.equal(b1.debounce.baseMs, 3200);
  assert.equal(b1.debounce.groupBaseMs, 5000);
  assert.equal(b1.debounce.groupMaxWaitMs, 20000);
  assert.deepEqual(b1.debounce.excludeSids, ['onebot:group:1082285662']);

  // 原地 splice 与引用保持
  assert.equal(config.channels.debounce.excludeSids, liveExcludeRef);
  assert.deepEqual(liveExcludeRef, ['onebot:group:1082285662']);
  assert.equal(config.channels.debounce.groupBaseMs, 5000);
  assert.equal(callbackCalls.length, 1);

  // 保留 $comment 且仅写了 1 条 config/changed
  const disk1 = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
  assert.deepEqual(disk1['$comment'], ['手写根注释：不可丢失']);
  assert.equal((disk1['channels'] as Record<string, unknown>)['$comment'], '通道注释：不可丢失');
  const events1 = await readEvents(log);
  const changed1 = events1.filter((e) => e.type === 'config/changed');
  assert.equal(changed1.length, 1);

  // 2. 传 null 清除 groupBaseMs / groupMaxWaitMs 覆写
  const r2 = await invokeServer(web, 'POST', '/api/commands/set-channel-debounce', {
    token: TEST_TOKEN,
    json: {
      groupBaseMs: null,
      groupMaxWaitMs: null,
    },
  });
  assert.equal(r2.status, 200);
  const b2 = r2.body as { debounce: ChannelDebounceConfig };
  assert.equal(b2.debounce.groupBaseMs, undefined);
  assert.equal(b2.debounce.groupMaxWaitMs, undefined);
  assert.equal(config.channels.debounce.groupBaseMs, undefined);
  assert.equal('groupBaseMs' in config.channels.debounce, false);
  assert.equal(callbackCalls.length, 2);

  const disk2 = JSON.parse(readFileSync(configPath, 'utf8')) as {
    channels: { debounce: Record<string, unknown> };
  };
  assert.equal(Object.hasOwn(disk2.channels.debounce, 'groupBaseMs'), false);
  assert.equal(Object.hasOwn(disk2.channels.debounce, 'groupMaxWaitMs'), false);

  const events2 = await readEvents(log);
  assert.equal(events2.filter((e) => e.type === 'config/changed').length, 2);
});

test('POST /api/commands/set-channel-debounce：未传 onChannelDebounce 时返回 effective=false, restartRequired=true', async (t) => {
  const { web } = await setupServer(t, { withCallback: false });
  const res = await invokeServer(web, 'POST', '/api/commands/set-channel-debounce', {
    token: TEST_TOKEN,
    json: { baseMs: 2800 },
  });
  assert.equal(res.status, 200);
  const body = res.body as { ok: boolean; effective: boolean; restartRequired: boolean };
  assert.equal(body.ok, true);
  assert.equal(body.effective, false);
  assert.equal(body.restartRequired, true);
});

test('POST /api/commands/set-channel-debounce：非法补丁/原型污染/$键/越界/跨字段冲突全数 400 且磁盘与内存零改动', async (t) => {
  const { configPath, config, log, web, callbackCalls } = await setupServer(t);
  const diskBefore = readFileSync(configPath, 'utf8');
  const memBefore = JSON.stringify(config.channels.debounce);

  const badRawPayloads = [
    '{}',
    JSON.stringify({ unknownField: 1 }),
    JSON.stringify({ $comment: 'illegal' }),
    '{"__proto__":{"polluted":true}}',
    '{"constructor":{"x":1}}',
    '{"prototype":{"x":1}}',
    JSON.stringify({ enabled: 'yes' }),
    JSON.stringify({ excludeSids: 'onebot:c2c:1' }),
    JSON.stringify({ excludeSids: ['not-three-parts'] }),
    JSON.stringify({ baseMs: -1 }),
    JSON.stringify({ maxWaitMs: CHANNEL_DEBOUNCE_BOUNDS.maxWaitMs[1] + 1 }),
    JSON.stringify({ groupBaseMs: 12.5 }),
    JSON.stringify({ baseMs: 5000, maxWaitMs: 3000 }),
    JSON.stringify({ baseMs: 5000, maxQuietMs: 3000 }),
    JSON.stringify({ groupBaseMs: 20000 }),
  ];

  for (const rawBody of badRawPayloads) {
    const res = await invokeServer(web, 'POST', '/api/commands/set-channel-debounce', {
      token: TEST_TOKEN,
      rawBody,
    });
    assert.ok(res.status >= 400 && res.status < 500, `期望 4xx，实际 ${res.status}，输入 ${rawBody}`);
  }

  assert.equal(readFileSync(configPath, 'utf8'), diskBefore, '所有失败请求不得修改磁盘 config.json');
  assert.equal(JSON.stringify(config.channels.debounce), memBefore, '所有失败请求不得污染内存配置');
  assert.equal(callbackCalls.length, 0);
  assert.equal((await readEvents(log)).filter((e) => e.type === 'config/changed').length, 0);
});

test('RESERVED_CORE_COMMANDS 包含 set-channel-debounce，阻止插件路由覆盖核心命令', () => {
  assert.equal(RESERVED_CORE_COMMANDS.has('set-channel-debounce'), true);
  assert.equal(isReservedCoreCommand('set-channel-debounce'), true);

  const fakePkg = {
    contentHash: 'hash1',
    manifest: {
      apiVersion: 2,
      id: 'third-party',
      contributions: {
        adapters: [{ capabilities: ['core.route'] }],
        routes: [],
        commands: [{ name: 'set-channel-debounce', method: 'POST', confirm: null, description: 'shadow' }],
      },
    },
  } as unknown as PluginPackage;

  const table = composePluginRoutes([fakePkg]);
  assert.equal(table.commands.length, 0);
  assert.ok(table.warnings.some((w) => w.includes('set-channel-debounce') && w.includes('主核保留命令')));
});

test('buildToolCatalog 透传 userSpokeSince 至 speak 打断链路，连发两句插话全量销账', async (t) => {
  const dir = tempDirSync('irmia-catalog-spoke-since-');
  const log = await EventLog.open(join(dir, 'events'));
  const projection = fold([]);
  const config = defaultConfig(dir);
  config.channels.debounce.enabled = false;

  let loop!: RealLoop;
  const ds = {
    modelFor: () => 'fake-heavy',
    generate: async () => ({ text: '{}', usage: { inputTokens: 1, outputTokens: 1, cacheHitTokens: 0, cacheMissTokens: 1 } }),
    stream: async () => ({ text: '', reasoning: '', toolCalls: [], finishReason: 'completed', usage: { inputTokens: 1, outputTokens: 1, cacheHitTokens: 0, cacheMissTokens: 1 } }),
  } as unknown as Parameters<typeof buildToolCatalog>[0]['visionClient'] & never;

  loop = new RealLoop({
    log,
    dataDir: dir,
    projection,
    now: () => T0,
    timezone: 'Asia/Shanghai',
    ds: ds as unknown as ConstructorParameters<typeof RealLoop>[0]['ds'],
    registry: { list: () => [], byName: () => { throw new Error('unused'); } } as unknown as ConstructorParameters<typeof RealLoop>[0]['registry'],
    persona: { identity: 'linre', constitution: 'c', style: 's', state: '', personaHash: 'h' },
    config,
    out: () => {},
  });

  const tools = await buildToolCatalog({
    dataDir: dir,
    timers: new TimerStore(null),
    emit: (type, data, visibility) => {
      const ev = { seq: log.nextSeq(), ts: T0.toISOString(), type, data, visibility } as unknown as AppEvent;
      log.append(ev, { sync: true });
      applyOne(projection, ev);
    },
    speakTyping: { typingEffect: true, charsPerMinute: 90 },
    userSpoke: (scope) => loop.userSpokeNow(scope),
    userSpokeSince: (scope, since) => loop.userSpokeSince(scope, since),
    replyPoster: { post: async () => ({ ok: true, messageId: 'ok-1' }) },
  });

  t.after(() => {
    setSleepForTest(null);
    log.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const speakTool = tools.find((item) => item.name === 'speak');
  assert.ok(speakTool !== undefined);

  let sleepStep = 0;
  let seq1 = 0;
  let seq2 = 0;
  setSleepForTest(async () => {
    sleepStep += 1;
    if (sleepStep === 2) {
      loop.wake({
        type: 'wake/channel',
        data: {
          channel: 'onebot', chatType: 'group-at', chatId: '555666',
          person: 'u1', nickname: '甲', text: '第一句连续插话', messageId: 'i1', msgSeq: 0, mentionsMe: true,
        },
      });
      seq1 = log.latestSeq();
      loop.wake({
        type: 'wake/channel',
        data: {
          channel: 'onebot', chatType: 'group-at', chatId: '555666',
          person: 'u1', nickname: '甲', text: '第二句连续插话', messageId: 'i2', msgSeq: 0, mentionsMe: true,
        },
      });
      seq2 = log.latestSeq();
    }
  });

  const claimedInterrupts: number[] = [];
  const ctx: ToolContext = {
    callId: 'c-cat-speak',
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
    workspaceRoot: dir,
    interruptEpoch: (scope) => loop.interruptEpochFor(scope),
    claimInterruption: (seq) => claimedInterrupts.push(seq),
  };

  const result = await speakTool.handler({ text: '一二三。四五六。七八九。十甲乙', to: 'onebot:group:555666' }, ctx);
  assert.match(result.content, /发言被打断：他刚说「.*第二句连续插话.*」/u);
  assert.deepEqual(claimedInterrupts, [seq1, seq2]);
});

test('formatChannelDebounceSummary 与 renderStartupSummary 在 enabled=true/false 下正确呈现摘要', (t) => {
  const dir = tempDirSync('irmia-debounce-summary-');
  const personaRoot = join(dir, 'persona');
  ensurePersonaSeeds(personaRoot);
  const persona = loadPersona(personaRoot);
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const cfg = defaultConfig(dir).channels.debounce;
  const onPlain = formatChannelDebounceSummary(cfg, 3);
  assert.match(onPlain, /入站滑窗防抖已开启/);
  assert.match(onPlain, /groupBatchMinutes=3 仅作关闭防抖时的兜底/);
  assert.match(onPlain, /base=2500ms/);

  const onOverride = formatChannelDebounceSummary({ ...cfg, groupBaseMs: 4000 }, 3);
  assert.match(onOverride, /群覆写 base=4000ms/);

  const off = formatChannelDebounceSummary({ ...cfg, enabled: false }, 5);
  assert.match(off, /入站滑窗防抖已关闭/);
  assert.match(off, /groupBatchMinutes=5/);

  const summary = renderStartupSummary({
    dataDir: dir,
    configPath: join(dir, 'config.json'),
    dataDirSource: 'config',
    recovery: {
      lock: { pid: 1234, startedAt: T0.toISOString(), release: () => {} } as unknown as Parameters<typeof renderStartupSummary>[0]['recovery']['lock'],
      log: { shardFiles: ['000001.jsonl'] } as unknown as Parameters<typeof renderStartupSummary>[0]['recovery']['log'],
      projection: fold([]),
      repairs: [],
    },
    timers: new TimerStore(null),
    startTurn: 0,
    mode: 'fake',
    persona,
    debounce: { config: cfg, groupBatchMinutes: 3 },
  });
  assert.match(summary, /\[通道\/防抖\] 入站滑窗防抖已开启/);
});
