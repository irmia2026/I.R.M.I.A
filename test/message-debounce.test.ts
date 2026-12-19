import assert from 'node:assert/strict';
import test from 'node:test';
import { settleMessageBurst, userInputSession } from '../src/channel/user-input.ts';
import type { AppEvent } from '../src/log/types.ts';
import { makeRealWakeRig } from './fixtures/real-wake-rig.ts';

const epoch = Date.parse('2026-11-21T00:00:00Z');
function message(seq: number, at: number, chatId = 'A', text = '一句话'): AppEvent {
  return { seq, ts: new Date(epoch + at).toISOString(), visibility: 'model', origin: 'test',
    type: 'wake/channel', data: {
      channel: 'onebot', chatType: 'c2c', person: chatId, chatId, text,
      messageId: String(seq), msgSeq: seq,
    },
  };
}

test('防抖按最后一条到达重置，文字和附件原事件都保留', async () => {
  let clock = 0;
  const messages = [message(1, 0), message(2, 200), message(3, 300)];
  let latest = messages[0]!;
  await settleMessageBurst({ settings: { quietMs: 650, maxWaitMs: 2500 },
    now: () => epoch + clock,
    latest: () => latest,
    wait: async ms => {
      clock += ms;
      latest = messages.filter(e => Date.parse(e.ts) <= epoch + clock).at(-1)!;
    },
  });
  assert.equal(clock, 950);
  assert.equal(latest.seq, 3);
});

test('持续输入也在硬上限内结束收集', async () => {
  let clock = 0;
  await settleMessageBurst({ settings: { quietMs: 650, maxWaitMs: 2500 },
    now: () => epoch + clock, latest: () => message(clock + 1, clock),
    wait: async ms => { clock += ms; },
  });
  assert.equal(clock, 2500);
});

test('平台重投同一消息不再进入模型历史；相同文字的新消息仍然保留', async t => {
  const rig = await makeRealWakeRig();
  t.after(() => rig.dispose());
  const data = { ...message(1, 0).data, dedupeKey: 'onebot:platform-message-1' };
  rig.loop.wake({ type: 'wake/channel', data });
  const firstSeq = rig.log.latestSeq();
  rig.loop.wake({ type: 'wake/channel', data });
  assert.equal(rig.log.latestSeq(), firstSeq, '重投不能以第二条新输入的身份进入历史');
  assert.equal(rig.projection.pending.length, 1);
  rig.loop.wake({ type: 'wake/channel', data: {
    ...data, messageId: 'new-message', dedupeKey: 'onebot:new-message',
  } });
  assert.equal(rig.projection.pending.length, 2, '用户重复发送相同文字不等于平台重投');
});

test('工具返回前收到改令和平台重投：并行读结果都保留，独占写入跳过，新轮只收一次改令', async t => {
  let writes = 0;
  const correction = { ...message(2, 0, 'A', '先不要写入').data, dedupeKey: 'onebot:steer-once' };
  const rig = await makeRealWakeRig({
    stream: [{ toolCalls: [
      { callId: 'left', name: 'safe_read', arguments: '{}' },
      { callId: 'right', name: 'grep', arguments: '{}' },
      { callId: 'write', name: 'safe_write', arguments: '{}' },
    ] }, { text: '收到，先不写' }],
    registerTools: [
      { name: 'safe_read', executionMode: 'parallel', handler: async () => {
        rig.loop.wake({ type: 'wake/channel', data: correction });
        rig.loop.wake({ type: 'wake/channel', data: correction });
        return { content: '第一份读结果' };
      } },
      { name: 'grep', executionMode: 'parallel', handler: async () => ({ content: '第二份读结果' }) },
      { name: 'safe_write', executionMode: 'exclusive', handler: async () => { writes += 1; return { content: '已写' }; } },
    ],
  });
  t.after(() => rig.dispose());
  rig.loop.wake({ type: 'wake/channel', data: message(1, 0, 'A', '读后再写').data });
  await rig.tick();
  assert.equal(writes, 0);
  const [pending] = rig.projection.pending;
  assert.equal(rig.projection.pending.length, 1);
  await rig.tick();
  const requests = rig.requests.filter(item => item.lane === 'heavy');
  assert.equal(requests.length, 2);
  const input = requests[1]!.request.input;
  assert.equal(input.filter(item => item.type === 'message' && item.role === 'user'
    && JSON.stringify(item.content).includes('先不要写入')).length, 1);
  assert.deepEqual(input.filter(item => item.type === 'function_call_output')
    .slice(0, 2).map(item => item.output), ['第一份读结果', '第二份读结果']);
  assert.deepEqual(rig.projection.pending, []);
  const events = await rig.events();
  assert.equal(events.filter(event => event.type === 'wake/channel' && event.data.dedupeKey === correction.dedupeKey).length, 1);
  assert.equal(events.filter(event => event.type === 'input/claimed' && event.data.wakeSeqs.includes(pending!.wakeSeq)).length, 1);
});

test('停止信号及时结束等待；关闭防抖和已安静的输入无需固定等待', async () => {
  let clock = 0;
  const stop = new AbortController();
  await settleMessageBurst({ settings: { quietMs: 650, maxWaitMs: 2500 },
    now: () => epoch + clock, latest: () => message(1, 0), signal: stop.signal,
    wait: async ms => { clock += ms; stop.abort(); },
  });
  assert.equal(clock, 50);
  const fail = async () => { assert.fail('不该等待'); };
  await settleMessageBurst({ settings: { quietMs: 0, maxWaitMs: 2500 }, latest: () => message(1, 0), wait: fail });
  await settleMessageBurst({ settings: { quietMs: 650, maxWaitMs: 2500 },
    now: () => epoch + 2000, latest: () => message(1, 0), wait: fail });
});

test('框架通报不作为用户输入，群 @ 与普通消息归同一会话', () => {
  const a = message(1, 0);
  assert.equal(userInputSession(a), 'onebot:c2c:A');
  assert.equal(userInputSession({ ...a, type: 'wake/manual', data: { note: '整理', via: 'compact' } }), null);
  assert.equal(userInputSession({ ...a, type: 'wake/manual', data: { note: '你好' } }), 'local');
  assert.equal(userInputSession({ ...a, type: 'channel/message', visibility: 'internal' }), null);
  const group = { ...a, data: { ...a.data, chatType: 'group-at' } } as AppEvent;
  assert.equal(userInputSession(group), 'onebot:group:A');
});

test('真实调度：同会话文字和表情包合为一轮，另一会话独立排队', async t => {
  const rig = await makeRealWakeRig({ stream: [{ text: '一起回应' }, { text: '回应另一个会话' }] });
  t.after(() => rig.dispose());
  const first = rig.append('wake/channel', (message(1, 0).data));
  const sticker = rig.append('wake/channel', { ...message(2, 10).data, text: '',
    attachments: [{ type: 'image', name: 'smile.webp' }],
  });
  const other = rig.append('wake/channel', message(3, 20, 'B').data);
  await rig.tick();
  assert.equal(rig.requests.filter(e => e.lane === 'heavy').length, 1);
  const request = rig.requests.find(e => e.lane === 'heavy')!.request;
  const input = JSON.stringify(request.input);
  assert.match(input, /同一会话连发 2 条/);
  assert.match(input, /smile\.webp/);
  assert.doesNotMatch(input, /本轮追加输入/);
  const merged = request.input.filter(item => item.role === 'user'
    && JSON.stringify(item.content).includes('smile.webp'));
  assert.equal(merged.length, 1, '同一批的文字与表情必须合在一个 user 消息里');
  assert.match(JSON.stringify(merged[0]!.content), /一句话/, '批首的正文也在同一项里');
  const claims = (await rig.events()).filter(e => e.type === 'input/claimed');
  assert.deepEqual(claims[0]!.data.wakeSeqs, [first.seq, sticker.seq]);
  assert.deepEqual(rig.projection.pending.map(e => e.wakeSeq), [other.seq]);
  await rig.tick();
  assert.equal(rig.requests.filter(e => e.lane === 'heavy').length, 2);
  assert.deepEqual(rig.projection.pending, []);
});

test('同群不同人的连续消息不合并成一段', async t => {
  const rig = await makeRealWakeRig({ stream: [{ text: '分别回应' }] });
  t.after(() => rig.dispose());
  rig.append('wake/channel', {
    ...message(1, 0, 'G').data, chatType: 'group', person: 'A', chatId: 'G',
  });
  rig.append('wake/channel', {
    ...message(2, 1, 'G').data, chatType: 'group', person: 'B', chatId: 'G',
  });
  await rig.tick();
  const request = rig.requests.find(e => e.lane === 'heavy')!.request;
  const users = request.input.filter(item => item.role === 'user');
  assert.equal(users.length, 2, '同一个群但不同的人：仍是两条独立输入');
  assert.doesNotMatch(JSON.stringify(request.input), /同一会话连发 2 条/);
});

test('真实入站：首轮收集期间的附件进入同一请求，消息立即落库', async t => {
  const rig = await makeRealWakeRig({
    nowMs: Date.now(), stream: [{ text: '合并答复' }],
    patchConfig: config => { config.wake.messageDebounceMs = 120; config.wake.messageDebounceMaxMs = 400; },
  });
  t.after(() => rig.dispose());
  rig.loop.wake({ type: 'wake/channel', data: message(1, 0).data });
  const timer = setTimeout(() => {
    rig.loop.wake({ type: 'wake/channel', data: { ...message(2, 0).data, text: '',
      attachments: [{ type: 'image', name: 'follow-up-sticker.png' }],
    } });
    assert.equal(rig.projection.pending.length, 2);
  }, 20);
  t.after(() => clearTimeout(timer));
  await rig.tick();
  assert.equal(rig.requests.filter(e => e.lane === 'heavy').length, 1);
  assert.match(JSON.stringify(rig.requests.find(e => e.lane === 'heavy')!.request.input), /follow-up-sticker.png/);
  assert.deepEqual(rig.projection.pending, []);
});

test('真实调度：一串超过八条的同会话输入完整处理后没有遗留唤醒', async t => {
  const rig = await makeRealWakeRig({ stream: [{ text: '结合整串消息回应' }, { text: '结合整串消息回应' }] });
  t.after(() => rig.dispose());
  for (let i = 1; i <= 11; i += 1) rig.loop.wake({ type: 'wake/channel', data: message(i, i).data });
  await rig.tick();
  // 单批上限 8 条：第一拍处理前 8 条，剩下的 3 条留给下一拍（turn 输入冻结，不混进同一轮）。
  await rig.tick();
  assert.equal(rig.requests.filter(e => e.lane === 'heavy').length, 2);
  assert.deepEqual(rig.projection.pending, []);
  const claims = (await rig.events()).filter(e => e.type === 'input/claimed').flatMap(e => e.data.wakeSeqs);
  assert.equal(claims.length, 11);
  assert.equal(new Set(claims).size, 11);
});

test('收集期间 /stop 即时生效，随后到达的消息留给新一拍，不复用被停的收集', async t => {
  const rig = await makeRealWakeRig({ nowMs: Date.now(), stream: [{ text: '新一拍回应' }],
    patchConfig: config => { config.wake.messageDebounceMs = 120; config.wake.messageDebounceMaxMs = 400; },
  });
  t.after(() => rig.dispose());
  await rig.tick(); // 先完成首次空闲维护，避免把 /stop 注入到尚未开始收集的阶段。
  rig.append('wake/manual', { note: '旧输入' }, new Date().toISOString());
  const running = rig.tick();
  const state = rig.loop as unknown as { busy: boolean };
  for (let i = 0; !state.busy && i < 1000; i += 1) await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(state.busy, true, '必须确实进入当前拍的收集，才能检查其中的停止行为');
  rig.loop.wake({ type: 'wake/manual', data: { note: '/stop' } });
  rig.loop.wake({ type: 'wake/manual', data: { note: '停止后新发的消息' } });
  await running;
  assert.equal(rig.requests.filter(e => e.lane === 'heavy').length, 0);
  assert.equal(rig.projection.pending.length, 1);
  await rig.tick();
  assert.equal(rig.requests.filter(e => e.lane === 'heavy').length, 1);
  assert.deepEqual(rig.projection.pending, []);
});
