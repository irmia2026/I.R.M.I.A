/**
 * 入站防抖合批、预处理补吸、按会话隔离打断与在场短宽限聚合 — 端到端回归测试
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { defaultConfig } from '../src/config/config.ts';
import { EventLog } from '../src/log/event-log.ts';
import type { AppEvent, WakeChannel } from '../src/log/types.js';
import type { DsClient, DsRequest, DsStreamResult } from '../src/model/ds-client.ts';
import type { PersonaAssets } from '../src/persona/loader.ts';
import { PresenceStateMachine } from '../src/runtime/presence-state.ts';
import { RealLoop } from '../src/runtime/real-loop.ts';
import { applyOne, fold } from '../src/state/fold.ts';
import { createAdminTools, setSleepForTest } from '../src/tools/admin.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import type { ToolContext } from '../src/tools/types.ts';
import { TimerStore } from '../src/wake/timer-store.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

const PERSONA: PersonaAssets = {
  identity: 'linre',
  constitution: 'c',
  style: 's',
  state: '',
  personaHash: 'hash-debounce',
};

function makeGroupWake(messageId: string, chatId: string, text: string, person = 'u1'): WakeChannel['data'] {
  return {
    channel: 'onebot',
    chatType: 'group-at',
    chatId,
    person,
    nickname: `群友_${person}`,
    text,
    messageId,
    msgSeq: 0,
    mentionsMe: true,
    dedupeKey: `onebot:${messageId}`,
  };
}

function makeFakeDs(opts: {
  onGenerate?: (req: unknown) => Promise<void> | void;
} = {}): { ds: DsClient; streamCalls: DsRequest[] } {
  const streamCalls: DsRequest[] = [];
  const ds = {
    modelFor: () => 'fake-heavy',
    generate: async (req: unknown) => {
      await opts.onGenerate?.(req);
      return {
        text: JSON.stringify({ risky: false, reason: 'ok', quotes: [] }),
        usage: { inputTokens: 10, outputTokens: 5, cacheHitTokens: 0, cacheMissTokens: 10 },
        model: 'fake-light',
        responseId: 'gen_1',
        durationMs: 5,
        interrupted: false,
        failure: null,
      };
    },
    stream: async (req: DsRequest): Promise<DsStreamResult> => {
      streamCalls.push(req);
      return {
        text: '',
        reasoning: '',
        toolCalls: [],
        finishReason: 'completed',
        usage: { inputTokens: 20, outputTokens: 2, cacheHitTokens: 0, cacheMissTokens: 20 },
        model: 'fake-heavy',
        responseId: `resp_${streamCalls.length}`,
        durationMs: 5,
        interrupted: false,
        failure: null,
      };
    },
  };
  return { ds: ds as unknown as DsClient, streamCalls };
}

async function allEvents(log: EventLog): Promise<AppEvent[]> {
  const out: AppEvent[] = [];
  for await (const ev of log.readAll()) out.push(ev);
  return out;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5000, stepMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  assert.ok(predicate(), `waitUntil 超时（${timeoutMs}ms）`);
}

test('RealLoop 群消息滑窗防抖：首条压住、连发顺延并合进同一个 turn 一次认领', async (t) => {
  const dir = tempDirSync('irmia-debounce-loop-');
  const log = await EventLog.open(join(dir, 'events'));
  const projection = fold([]);
  let clockMs = Date.parse('2026-12-13T04:00:00.000Z');
  const config = defaultConfig(dir);
  config.channels.debounce = {
    enabled: true,
    baseMs: 2500,
    extendMs: 1000,
    maxQuietMs: 6000,
    maxWaitMs: 15000,
    guiBaseMs: 0,
    excludeSids: [],
  };
  const { ds, streamCalls } = makeFakeDs();
  const loop = new RealLoop({
    log,
    dataDir: dir,
    projection,
    now: () => new Date(clockMs),
    timezone: 'Asia/Shanghai',
    ds,
    registry: new ToolRegistry(),
    persona: PERSONA,
    config,
    out: () => {},
    pollMs: 3_600_000,
  });
  t.after(() => {
    log.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // t=0s：戳一戳进入 pending
  loop.wake({ type: 'wake/channel', data: makeGroupWake('m1', '1082285662', '[群友F 戳了戳 我]') });
  clockMs += 1000;
  await loop.tickOnce();
  assert.equal(streamCalls.length, 0, '未满 baseMs(2.5s) 不应起 turn');

  // t=1.5s：同群紧跟着发"戳戳" → 静默窗顺延到 1.5s + 3.5s = 5.0s
  clockMs += 500;
  loop.wake({ type: 'wake/channel', data: makeGroupWake('m2', '1082285662', '戳戳') });
  clockMs += 2000; // t=3.5s（若没顺延早就放行了）
  await loop.tickOnce();
  assert.equal(streamCalls.length, 0, '连发后静默期应顺延至 3.5s，t=3.5s 仍应压住');

  // t=5.1s：超过静默截止，一次性合成 1 个 turn 认领两条
  clockMs += 1600;
  await loop.tickOnce();
  assert.equal(streamCalls.length, 1, '到期后应合并为 1 个 turn');

  const claimed = (await allEvents(log)).filter((ev) => ev.type === 'input/claimed');
  assert.equal(claimed.length, 1);
  assert.equal((claimed[0] as Extract<AppEvent, { type: 'input/claimed' }>).data.wakeSeqs.length, 2);
});

test('RealLoop 预处理期补吸：judgeChannelWakes 耗时期间新到达的群消息直接并入本轮不裂批', async (t) => {
  const dir = tempDirSync('irmia-debounce-absorb-');
  const log = await EventLog.open(join(dir, 'events'));
  const projection = fold([]);
  let clockMs = Date.parse('2026-12-13T04:10:00.000Z');
  const config = defaultConfig(dir);
  config.channels.debounce.enabled = false;
  config.channels.qqOfficial.groupBatchMinutes = 0;

  let injectedDuringJudge = false;
  let loop!: RealLoop;
  const { ds, streamCalls } = makeFakeDs({
    onGenerate: async () => {
      if (!injectedDuringJudge) {
        injectedDuringJudge = true;
        clockMs += 3000;
        // 模拟 light 注入判定耗时 3 秒期间，群里又来了一条 @ 消息（类似现场 seq 65034）
        loop.wake({ type: 'wake/channel', data: makeGroupWake('m-late', '1082285662', '为什么你不理我', 'u2') });
      }
    },
  });
  loop = new RealLoop({
    log,
    dataDir: dir,
    projection,
    now: () => new Date(clockMs),
    timezone: 'Asia/Shanghai',
    ds,
    registry: new ToolRegistry(),
    persona: PERSONA,
    config,
    out: () => {},
    pollMs: 3_600_000,
  });
  t.after(() => {
    log.close();
    rmSync(dir, { recursive: true, force: true });
  });

  loop.wake({ type: 'wake/channel', data: makeGroupWake('m-first', '1082285662', '第一条消息', 'u1') });
  await loop.tickOnce();

  assert.equal(streamCalls.length, 1, '应合成 1 个 turn 执行');
  assert.equal(projection.pending.length, 0, '补吸后 pending 应已清空，不留尾巴给下一轮');
  const claimed = (await allEvents(log)).filter((ev) => ev.type === 'input/claimed');
  assert.equal(claimed.length, 1);
  assert.equal((claimed[0] as Extract<AppEvent, { type: 'input/claimed' }>).data.wakeSeqs.length, 2, '两条消息应被同一轮认领');
});

test('speak 打断按会话作用域隔离：群 B 与桌面插话绝不掐断群 A 分段发言，同群 A 才打断', async (t) => {
  const dir = tempDirSync('irmia-speak-scope-');
  const log = await EventLog.open(join(dir, 'events'));
  const projection = fold([]);
  const config = defaultConfig(dir);
  const { ds } = makeFakeDs();
  const loop = new RealLoop({
    log,
    dataDir: dir,
    projection,
    now: () => new Date('2026-12-13T04:20:00.000Z'),
    timezone: 'Asia/Shanghai',
    ds,
    registry: new ToolRegistry(),
    persona: PERSONA,
    config,
    out: () => {},
    pollMs: 3_600_000,
  });
  t.after(() => {
    setSleepForTest(null);
    log.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const speech = ['甲一二', '乙三四', '丙五六', '丁七八'].join('。');
  const delivered: string[] = [];
  const claimedInterruptSeqs: number[] = [];

  const tools = createAdminTools({
    timers: new TimerStore(null),
    emit: (type, data) => {
      if (type === 'message/assistant') delivered.push((data as { text: string }).text);
    },
    personaRoot: join(dir, 'persona'),
    speakTyping: { typingEffect: true, charsPerMinute: 90 },
    userSpoke: (scope) => loop.userSpokeNow(scope),
    replyPoster: {
      post: async () => ({ ok: true, messageId: 'sent-1' }),
    },
  });

  // 场景 1：正在对群 A 发言，中途群 B 与桌面各自说话 → 绝不打断群 A，4 段全发完
  let stepCount = 0;
  setSleepForTest(async () => {
    stepCount += 1;
    if (stepCount === 2) {
      loop.wake({ type: 'wake/channel', data: makeGroupWake('b1', '222222', '群B插话') });
      loop.wake({ type: 'wake/manual', data: { note: '桌面插话' } });
    }
  });
  const ctxA: ToolContext = {
    callId: 'c-scope-a',
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
    workspaceRoot: dir,
    interruptEpoch: (scope) => loop.interruptEpochFor(scope),
    claimInterruption: (seq) => claimedInterruptSeqs.push(seq),
  };
  const res1 = await tools.byName('speak').handler({ text: speech, to: 'onebot:group:111111' }, ctxA);
  assert.ok(!res1.content.includes('被打断'), `跨会话插话不该打断群 A：${res1.content}`);
  assert.equal(delivered.length, 4);
  assert.deepEqual(claimedInterruptSeqs, []);

  // 场景 2：正在对群 A 发言，同群 A 来新消息 → 正常打断并只销账群 A 那条
  delivered.length = 0;
  stepCount = 0;
  let groupAInterruptSeq = 0;
  setSleepForTest(async () => {
    stepCount += 1;
    if (stepCount === 2) {
      const before = log.latestSeq();
      loop.wake({ type: 'wake/channel', data: makeGroupWake('a2', '111111', '同群A插话') });
      groupAInterruptSeq = log.latestSeq();
      assert.ok(groupAInterruptSeq > before);
    }
  });
  const res2 = await tools.byName('speak').handler({ text: speech, to: 'onebot:group:111111' }, ctxA);
  assert.match(res2.content, /发言被打断：他刚说「.*同群A插话.*」/u);
  assert.ok(delivered.length < 4, `同群打断应停下剩余段，实际发了 ${delivered.length} 段`);
  assert.deepEqual(claimedInterruptSeqs, [groupAInterruptSeq]);
});

test('linre-presence wait_messages 短宽限聚合：连发两句合并一次返回，graceMs=0 立返', async (t) => {
  const dataDir = tempDirSync('irmia-presence-grace-');
  const eventsDir = join(dataDir, 'events');
  mkdirSync(eventsDir, { recursive: true });
  const eventFile = join(eventsDir, '000001.jsonl');
  writeFileSync(eventFile, '', 'utf8');

  const sm = new PresenceStateMachine({ dataDir, now: () => Date.now() });
  sm.afterToolResult({ toolName: 'read_channel', args: { sid: 'onebot:group:953245617' }, status: 'ok' });

  const serverPath = fileURLToPath(new URL('../plugins/builtin/linre-presence/server.mjs', import.meta.url));
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, IRMIA_DATA_DIR: dataDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    child.kill();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const responses = new Map<number, (msg: Record<string, unknown>) => void>();
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (typeof msg['id'] === 'number') {
        const resolver = responses.get(msg['id']);
        if (resolver) {
          responses.delete(msg['id']);
          resolver(msg);
        }
      }
    }
  });

  const rpc = (id: number, method: string, params: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => rejectPromise(new Error(`rpc timeout ${method}`)), 8000);
      responses.set(id, (msg) => {
        clearTimeout(timer);
        resolvePromise(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  await rpc(1, 'initialize', {});

  const appendMsg = (seq: number, text: string) => {
    const line = `${JSON.stringify({
      seq,
      ts: new Date().toISOString(),
      type: 'channel/message',
      visibility: 'internal',
      data: {
        channel: 'onebot',
        chatType: 'group',
        chatId: '953245617',
        person: '10001',
        nickname: '群友甲',
        text,
        messageId: `m${seq}`,
        msgSeq: seq,
      },
    })}\n`;
    writeFileSync(eventFile, `${readFileSync(eventFile, 'utf8')}${line}`, 'utf8');
  };

  // 短宽限 800ms：150ms 来第一句，400ms 来第二句 → 一次返回带回两句
  const waitBatched = rpc(2, 'tools/call', { name: 'wait_messages', arguments: { seconds: 4, graceMs: 800 } });
  setTimeout(() => appendMsg(10, '第一句连发'), 150);
  setTimeout(() => appendMsg(11, '第二句紧跟'), 400);
  const resBatched = await waitBatched;
  const textBatched = String(((resBatched['result'] as { content?: Array<{ text?: string }> })?.content?.[0]?.text) ?? '');
  assert.match(textBatched, /来了 2 条/u);
  assert.match(textBatched, /第一句连发/u);
  assert.match(textBatched, /第二句紧跟/u);
});

test('RealLoop 防抖静默期内不提前触发 mentionSid 话题概括，到点放行后才触发', async (t) => {
  const dir = tempDirSync('irmia-debounce-topic-');
  const log = await EventLog.open(join(dir, 'events'));
  const projection = fold([]);
  let clockMs = Date.parse('2026-12-13T05:00:00.000Z');
  const config = defaultConfig(dir);
  config.channels.debounce = {
    enabled: true,
    baseMs: 2500,
    extendMs: 1000,
    maxQuietMs: 6000,
    maxWaitMs: 15000,
    guiBaseMs: 0,
    excludeSids: [],
  };

  let topicCalls = 0;
  let topicTriggeredBeforeStream = false;
  const streamCalls: DsRequest[] = [];
  const ds = {
    modelFor: () => 'fake-heavy',
    generate: async (req: { text?: { name?: string } }) => {
      if (req?.text?.name === 'channel_topic') {
        topicCalls += 1;
        return {
          text: JSON.stringify({ topic: '讨论防抖' }),
          outputItems: [{ type: 'message', text: JSON.stringify({ topic: '讨论防抖' }) }],
          usage: { inputTokens: 10, outputTokens: 5, cacheHitTokens: 0, cacheMissTokens: 10 },
          model: 'fake-light',
          responseId: 'topic_1',
          durationMs: 5,
          interrupted: false,
          failure: null,
        };
      }
      return {
        text: JSON.stringify({ risky: false, reason: 'ok', quotes: [] }),
        usage: { inputTokens: 10, outputTokens: 5, cacheHitTokens: 0, cacheMissTokens: 10 },
        model: 'fake-light',
        responseId: 'judge_1',
        durationMs: 5,
        interrupted: false,
        failure: null,
      };
    },
    stream: async (req: DsRequest): Promise<DsStreamResult> => {
      topicTriggeredBeforeStream = topicCalls === 1;
      streamCalls.push(req);
      return {
        text: '',
        reasoning: '',
        toolCalls: [],
        finishReason: 'completed',
        usage: { inputTokens: 20, outputTokens: 2, cacheHitTokens: 0, cacheMissTokens: 20 },
        model: 'fake-heavy',
        responseId: `resp_${streamCalls.length}`,
        durationMs: 5,
        interrupted: false,
        failure: null,
      };
    },
  } as unknown as DsClient;

  const loop = new RealLoop({
    log,
    dataDir: dir,
    projection,
    now: () => new Date(clockMs),
    timezone: 'Asia/Shanghai',
    ds,
    registry: new ToolRegistry(),
    persona: PERSONA,
    config,
    out: () => {},
    pollMs: 3_600_000,
  });
  t.after(() => {
    log.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 先写入 1 条普通群聊信箱消息（提供 unread=1，但 < TOPIC_MIN_UNREAD=5，静默期不应提前跑概括）
  const inboxEv = {
    seq: log.nextSeq(),
    ts: new Date(clockMs).toISOString(),
    type: 'channel/message',
    visibility: 'internal',
    data: {
      channel: 'onebot',
      chatType: 'group',
      chatId: '1082285662',
      person: 'u0',
      nickname: '群友0',
      text: '先铺垫一句群聊上下文',
      messageId: 'm-ctx-1',
      msgSeq: 1,
    },
  } as unknown as AppEvent;
  log.append(inboxEv, { sync: true });
  applyOne(projection, inboxEv);

  // 投递 1 条群 A @ 消息，随后在静默期内 tickOnce
  loop.wake({ type: 'wake/channel', data: makeGroupWake('m-topic-1', '1082285662', '林芮看看这句') });
  clockMs += 1000;
  await loop.tickOnce();
  assert.equal(streamCalls.length, 0, '静默期内不应起 turn');
  assert.equal(topicCalls, 0, '静默期内不得提前触发 mentionSid 话题概括');

  // 满 baseMs(2.5s) 后再次 tickOnce → 放行并触发 1 次话题概括
  clockMs += 1600;
  await loop.tickOnce();
  assert.equal(topicCalls, 1, '放行后应触发 1 次 mentionSid 话题概括');
  assert.equal(topicTriggeredBeforeStream, true, '话题概括应在 runTurn 之前完成');
  assert.equal(streamCalls.length, 1);
});

test('RealLoop 同域有界补吸：连跑两轮吸收同群消息（受 MAX_ABSORB_ROUNDS=2 约束），绝不跨群吸走群 B 或私聊', async (t) => {
  const dir = tempDirSync('irmia-debounce-bounded-');
  const log = await EventLog.open(join(dir, 'events'));
  const projection = fold([]);
  let clockMs = Date.parse('2026-12-13T05:10:00.000Z');
  const config = defaultConfig(dir);
  config.channels.debounce.enabled = false;
  config.channels.qqOfficial.groupBatchMinutes = 0;

  let judgeCall = 0;
  let loop!: RealLoop;
  const { ds, streamCalls } = makeFakeDs({
    onGenerate: async () => {
      judgeCall += 1;
      if (judgeCall === 1) {
        // 第 1 次 judge 期间：同群 A 来 m2，同时来群 B (b1) 与私聊 (c1)
        loop.wake({ type: 'wake/channel', data: makeGroupWake('a-round1', '111111', '同群第一轮补吸', 'u2') });
        loop.wake({ type: 'wake/channel', data: makeGroupWake('b-other', '222222', '群B绝不可混批', 'u3') });
        loop.wake({
          type: 'wake/channel',
          data: {
            channel: 'onebot', chatType: 'c2c', chatId: '99999', person: '99999',
            nickname: '私聊', text: '私聊绝不可混批', messageId: 'c-other', msgSeq: 0, dedupeKey: 'onebot:c-other',
          },
        });
      } else if (judgeCall === 2) {
        // 第 2 次 judge（首轮补吸触发）期间：同群 A 再来 m3（第 2 轮可吸收）
        loop.wake({ type: 'wake/channel', data: makeGroupWake('a-round2', '111111', '同群第二轮补吸', 'u2') });
      } else if (judgeCall === 3) {
        // 第 3 次 judge（第 2 轮补吸触发）期间：再来 m4，因已达 MAX_ABSORB_ROUNDS=2 应留给下一拍
        loop.wake({ type: 'wake/channel', data: makeGroupWake('a-round3', '111111', '超出轮数上限留待下轮', 'u2') });
      }
    },
  });

  loop = new RealLoop({
    log,
    dataDir: dir,
    projection,
    now: () => new Date(clockMs),
    timezone: 'Asia/Shanghai',
    ds,
    registry: new ToolRegistry(),
    persona: PERSONA,
    config,
    out: () => {},
    pollMs: 3_600_000,
  });
  t.after(() => {
    log.close();
    rmSync(dir, { recursive: true, force: true });
  });

  loop.wake({ type: 'wake/channel', data: makeGroupWake('a-init', '111111', '同群初始消息', 'u1') });
  await loop.tickOnce();

  assert.equal(streamCalls.length, 1);
  const events = await allEvents(log);
  const claimed = events.filter((ev) => ev.type === 'input/claimed');
  assert.equal(claimed.length, 1);
  const claimedIds = (claimed[0] as Extract<AppEvent, { type: 'input/claimed' }>).data.wakeSeqs
    .map((seq) => (log.get(seq) as Extract<AppEvent, { type: 'wake/channel' }>).data.messageId);
  assert.deepEqual(claimedIds, ['a-init', 'a-round1', 'a-round2']);

  const remainingIds = projection.pending
    .map((item) => (log.get(item.wakeSeq) as Extract<AppEvent, { type: 'wake/channel' }>).data.messageId);
  assert.deepEqual(remainingIds, ['b-other', 'c-other', 'a-round3']);
});

test('跳过防抖中 pending[0] 认领 c2c 时关系档案对齐本轮 wakeEvents[0]，且积压 >8 条时队尾 /compact 立即消费', async (t) => {
  const dir = tempDirSync('irmia-debounce-rel-slash-');
  const relDir = join(dir, 'persona', 'RELATIONSHIPS');
  mkdirSync(relDir, { recursive: true });
  writeFileSync(join(relDir, 'groupA_person.md'), '# 群A成员\n\n## 群A专属档案节\n不可误注。\n', 'utf8');
  writeFileSync(join(relDir, 'owner_c2c.md'), '# 私聊用户\n\n## 私聊Owner专属档案节\n必须精准注入。\n', 'utf8');

  const log = await EventLog.open(join(dir, 'events'));
  const projection = fold([]);
  let clockMs = Date.parse('2026-12-13T05:20:00.000Z');
  const config = defaultConfig(dir);
  config.channels.debounce = {
    enabled: true,
    baseMs: 2000,
    extendMs: 500,
    maxQuietMs: 5000,
    maxWaitMs: 30000,
    groupBaseMs: 10000,
    groupMaxQuietMs: 12000,
    groupMaxWaitMs: 30000,
    guiBaseMs: 0,
    excludeSids: [],
  };

  const { ds, streamCalls } = makeFakeDs();
  const loop = new RealLoop({
    log,
    dataDir: dir,
    projection,
    now: () => new Date(clockMs),
    timezone: 'Asia/Shanghai',
    ds,
    registry: new ToolRegistry(),
    persona: PERSONA,
    config,
    out: () => {},
    pollMs: 3_600_000,
  });
  t.after(() => {
    log.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 1. 队首压入 9 条（> BATCH_LIMIT=8）防抖中的群 A 消息（带 groupA_person）
  for (let i = 1; i <= 9; i += 1) {
    loop.wake({ type: 'wake/channel', data: makeGroupWake(`ga-${i}`, '111111', `群A第${i}条`, 'groupA_person') });
  }
  // 2. 紧随其后入队 c2c（带 owner_c2c）
  loop.wake({
    type: 'wake/channel',
    data: {
      channel: 'onebot', chatType: 'c2c', chatId: 'owner_c2c', person: 'owner_c2c',
      nickname: '私聊Owner', text: '私聊一句', messageId: 'c2c-1', msgSeq: 0, dedupeKey: 'onebot:c2c-1',
    },
  });
  // 3. 队尾（第 11 条）放一条 GUI /compact
  loop.wake({ type: 'wake/manual', data: { note: '/compact' } });

  // 推进 2.5s：c2c 满 baseMs(2s) 就绪，而群 A(10s) 仍在防抖
  clockMs += 2500;
  await loop.tickOnce();

  const events = await allEvents(log);
  const slashHandled = events.filter((ev) => ev.type === 'slash/handled');
  assert.equal(slashHandled.length, 1, '即使积压 >8 条，队尾 /compact 也必须被 handleSlashCommands 全量扫到并消费');

  assert.equal(streamCalls.length, 1);
  const reqJson = JSON.stringify(streamCalls[0]?.input ?? []);
  assert.match(reqJson, /owner_c2c\.md/);
  assert.match(reqJson, /私聊Owner专属档案节/);
  assert.doesNotMatch(reqJson, /groupA_person\.md/);
  assert.doesNotMatch(reqJson, /群A专属档案节/);
  assert.equal(projection.pending.length, 9, '9 条仍在防抖的群 A 消息保持在 pending 中');
});

test('speak 等待间隙同群连发两句插话：两条 wakeSeq 全部销账、开轮前消息不被误计，下一拍不再重答', async (t) => {
  const dir = tempDirSync('irmia-debounce-double-interrupt-');
  const log = await EventLog.open(join(dir, 'events'));
  const projection = fold([]);
  let clockMs = Date.parse('2026-12-13T05:30:00.000Z');
  const config = defaultConfig(dir);
  config.channels.debounce.enabled = false;
  config.channels.qqOfficial.groupBatchMinutes = 0;

  let loop!: RealLoop;
  const registry = new ToolRegistry();
  const tools = createAdminTools({
    timers: new TimerStore(null),
    emit: (type, data) => {
      if (type === 'message/assistant') return;
      void data;
    },
    personaRoot: join(dir, 'persona'),
    speakTyping: { typingEffect: true, charsPerMinute: 90 },
    userSpoke: (scope) => loop.userSpokeNow(scope),
    userSpokeSince: (scope, since) => loop.userSpokeSince(scope, since),
    replyPoster: { post: async () => ({ ok: true, messageId: 'sent-1' }) },
  });
  registry.register(tools.byName('speak'));

  const streamCalls: DsRequest[] = [];
  let turn1Calls = 0;
  const ds = {
    modelFor: () => 'fake-heavy',
    generate: async () => ({
      text: JSON.stringify({ risky: false, reason: 'ok', quotes: [] }),
      usage: { inputTokens: 10, outputTokens: 5, cacheHitTokens: 0, cacheMissTokens: 10 },
      model: 'fake-light',
      responseId: 'j1',
      durationMs: 5,
      interrupted: false,
      failure: null,
    }),
    stream: async (req: DsRequest): Promise<DsStreamResult> => {
      streamCalls.push(req);
      turn1Calls += 1;
      if (turn1Calls === 1) {
        return {
          text: '',
          reasoning: '',
          toolCalls: [{
            id: 'call_speak_1',
            name: 'speak',
            arguments: JSON.stringify({ text: '一二三。四五六。七八九。十甲乙', to: 'onebot:group:111111' }),
          }],
          finishReason: 'completed',
          usage: { inputTokens: 20, outputTokens: 10, cacheHitTokens: 0, cacheMissTokens: 20 },
          model: 'fake-heavy',
          responseId: 'resp_1',
          durationMs: 5,
          interrupted: false,
          failure: null,
        };
      }
      return {
        text: '',
        reasoning: '',
        toolCalls: [],
        finishReason: 'completed',
        usage: { inputTokens: 20, outputTokens: 2, cacheHitTokens: 0, cacheMissTokens: 20 },
        model: 'fake-heavy',
        responseId: `resp_${turn1Calls}`,
        durationMs: 5,
        interrupted: false,
        failure: null,
      };
    },
  } as unknown as DsClient;

  loop = new RealLoop({
    log,
    dataDir: dir,
    projection,
    now: () => new Date(clockMs),
    timezone: 'Asia/Shanghai',
    ds,
    registry,
    persona: PERSONA,
    config,
    out: () => {},
    pollMs: 3_600_000,
  });
  t.after(() => {
    setSleepForTest(null);
    log.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 开轮前群 A 来两条（保证会在开轮时被认领且从插话队列剔除，不被重复计入插话）
  loop.wake({ type: 'wake/channel', data: makeGroupWake('pre-1', '111111', '开轮前消息1') });
  loop.wake({ type: 'wake/channel', data: makeGroupWake('pre-2', '111111', '开轮前消息2') });

  let sleepIdx = 0;
  let intSeq1 = 0;
  let intSeq2 = 0;
  setSleepForTest(async () => {
    sleepIdx += 1;
    if (sleepIdx === 2) {
      loop.wake({ type: 'wake/channel', data: makeGroupWake('int-1', '111111', '等待期第一句插话') });
      intSeq1 = log.latestSeq();
      loop.wake({ type: 'wake/channel', data: makeGroupWake('int-2', '111111', '等待期第二句插话') });
      intSeq2 = log.latestSeq();
    }
  });

  await loop.tickOnce();
  assert.ok(intSeq1 > 0 && intSeq2 > intSeq1);
  assert.equal(projection.pending.length, 0, '两句插话均应已被销账离开 pending');

  const events = await allEvents(log);
  const speakResults = events.filter(
    (ev): ev is Extract<AppEvent, { type: 'tool/result' }> => ev.type === 'tool/result',
  );
  assert.equal(speakResults.length, 1);
  assert.match(String(speakResults[0]?.data.content), /发言被打断：他刚说「.*等待期第二句插话.*」/u);

  const claimedSeqs = events
    .filter((ev): ev is Extract<AppEvent, { type: 'input/claimed' }> => ev.type === 'input/claimed')
    .flatMap((ev) => ev.data.wakeSeqs);
  assert.equal(claimedSeqs.includes(intSeq1), true, '第一句插话必须销账');
  assert.equal(claimedSeqs.includes(intSeq2), true, '第二句插话必须销账');

  // 下一拍无残留，不再重答第一条插话
  const callsBeforeNext = streamCalls.length;
  await loop.tickOnce();
  assert.equal(streamCalls.length, callsBeforeNext);
});

test('admitWake()===false 时不重排 debounceTimer；running===true 时忙后残余 pending 自动补排释放', async (t) => {
  const dir = tempDirSync('irmia-debounce-reschedule-');
  const log = await EventLog.open(join(dir, 'events'));
  const projection = fold([]);
  let clockMs = Date.parse('2026-12-13T05:40:00.000Z');
  const config = defaultConfig(dir);
  config.channels.debounce.enabled = false;
  config.channels.qqOfficial.groupBatchMinutes = 0;

  let loop!: RealLoop;
  let injectedWhileBusy = false;
  const streamCalls: DsRequest[] = [];
  const ds = {
    modelFor: () => 'fake-heavy',
    generate: async () => ({
      text: JSON.stringify({ risky: false, reason: 'ok', quotes: [] }),
      usage: { inputTokens: 10, outputTokens: 5, cacheHitTokens: 0, cacheMissTokens: 10 },
      model: 'fake-light',
      responseId: 'j',
      durationMs: 5,
      interrupted: false,
      failure: null,
    }),
    stream: async (req: DsRequest): Promise<DsStreamResult> => {
      streamCalls.push(req);
      if (!injectedWhileBusy) {
        injectedWhileBusy = true;
        // 在第 1 轮 busy 期间入队群 B（此时 wake() 不会排定时器，只能靠 finally 忙后补排）
        loop.wake({ type: 'wake/channel', data: makeGroupWake('b-busy', '222222', '忙时到达的群B') });
      }
      return {
        text: '',
        reasoning: '',
        toolCalls: [],
        finishReason: 'completed',
        usage: { inputTokens: 20, outputTokens: 2, cacheHitTokens: 0, cacheMissTokens: 20 },
        model: 'fake-heavy',
        responseId: `resp_${streamCalls.length}`,
        durationMs: 5,
        interrupted: false,
        failure: null,
      };
    },
  } as unknown as DsClient;

  // 1. 先验证 admitWake() === false（task 层不可抬限暂停）时不排 debounceTimer 空转
  const exhaustedEv = {
    seq: log.nextSeq(),
    ts: new Date(clockMs).toISOString(),
    type: 'budget/exhausted',
    data: { layer: 'task', limit: 10, actual: 20, resumable: false },
    visibility: 'internal',
  } as unknown as AppEvent;
  log.append(exhaustedEv, { sync: true });
  applyOne(projection, exhaustedEv);

  loop = new RealLoop({
    log,
    dataDir: dir,
    projection,
    now: () => new Date(clockMs),
    timezone: 'Asia/Shanghai',
    ds,
    registry: new ToolRegistry(),
    persona: PERSONA,
    config,
    out: () => {},
    pollMs: 3_600_000,
  });
  t.after(async () => {
    await loop.stop();
    log.close();
    rmSync(dir, { recursive: true, force: true });
  });

  loop.start();
  // 等 start() 内置的初始空转异步完成
  await new Promise((r) => setTimeout(r, 80));
  loop.wake({ type: 'wake/channel', data: makeGroupWake('a-denied', '111111', '暂停时消息') });
  await loop.tickOnce();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(streamCalls.length, 0, 'admitWake()===false 时不应调用模型也不应排定时器');
  assert.equal(projection.pending.length, 1);

  // 2. 解除暂停后执行一轮，busy 期间新到的群 B 应由 finally 排出的 1ms debounceTimer 自动补排完成
  const resumedEv = {
    seq: log.nextSeq(),
    ts: new Date(clockMs).toISOString(),
    type: 'budget/resumed',
    data: { layer: 'task', by: 'human' },
    visibility: 'internal',
  } as unknown as AppEvent;
  log.append(resumedEv, { sync: true });
  applyOne(projection, resumedEv);

  await loop.tickOnce();
  await waitUntil(() => streamCalls.length === 2 && projection.pending.length === 0, 5000);
  assert.equal(streamCalls.length, 2, 'finally 忙后补排应自动消费残余 pending 完成第 2 轮');
  assert.equal(projection.pending.length, 0);
});

test('真机现场时序回归（000000062585 风格）：戳一戳 + 1.067s 戳戳合批，judge 期间新句同域补吸且不吸跨群消息', async (t) => {
  const dir = tempDirSync('irmia-debounce-replay-');
  const log = await EventLog.open(join(dir, 'events'));
  const projection = fold([]);
  let clockMs = Date.parse('2026-12-13T03:46:55.000Z');
  const config = defaultConfig(dir);
  config.channels.debounce = {
    enabled: true,
    baseMs: 2500,
    extendMs: 1000,
    maxQuietMs: 6000,
    maxWaitMs: 15000,
    guiBaseMs: 0,
    excludeSids: [],
  };

  let judgeTriggered = false;
  let loop!: RealLoop;
  const { ds, streamCalls } = makeFakeDs({
    onGenerate: async () => {
      if (!judgeTriggered) {
        judgeTriggered = true;
        // 模拟 turn 667 judgeChannelWakes 耗时期间群内新到"为什么你不理我"，同时另有一条别的群消息
        clockMs += 4000;
        loop.wake({ type: 'wake/channel', data: makeGroupWake('65034', '617903838', '为什么你不理我', 'u1') });
        loop.wake({ type: 'wake/channel', data: makeGroupWake('65220', '999888777', '别群闲话', 'u9') });
      }
    },
  });
  loop = new RealLoop({
    log,
    dataDir: dir,
    projection,
    now: () => new Date(clockMs),
    timezone: 'Asia/Shanghai',
    ds,
    registry: new ToolRegistry(),
    persona: PERSONA,
    config,
    out: () => {},
    pollMs: 3_600_000,
  });
  t.after(() => {
    log.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // t=0s：戳一戳；t=1.067s："戳戳"
  loop.wake({ type: 'wake/channel', data: makeGroupWake('65096', '617903838', '[群友F 戳了戳 我]', 'u1') });
  clockMs += 1067;
  loop.wake({ type: 'wake/channel', data: makeGroupWake('65101', '617903838', '戳戳', 'u1') });
  await loop.tickOnce();
  assert.equal(streamCalls.length, 0, '连发顺延至 +3500ms，此时应继续压住');

  clockMs += 3600;
  await loop.tickOnce();
  assert.equal(streamCalls.length, 1);

  const claimed = (await allEvents(log)).filter(
    (ev): ev is Extract<AppEvent, { type: 'input/claimed' }> => ev.type === 'input/claimed',
  );
  assert.equal(claimed.length, 1);
  const ids = claimed[0]!.data.wakeSeqs.map(
    (seq) => (log.get(seq) as Extract<AppEvent, { type: 'wake/channel' }>).data.messageId,
  );
  assert.deepEqual(ids, ['65096', '65101', '65034']);
  assert.equal(projection.pending.length, 1);
  assert.equal(
    (log.get(projection.pending[0]!.wakeSeq) as Extract<AppEvent, { type: 'wake/channel' }>).data.messageId,
    '65220',
  );
});
