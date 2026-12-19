import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ExternalConversations, externalKey } from '../src/channel/external-conversations.ts';
import { EventLog } from '../src/log/event-log.ts';
import { defaultVisibility, type AppEvent } from '../src/log/types.ts';
import { render } from '../src/model/render.ts';
import { maintainExternalRelationships } from '../src/persona/memory-maintain.ts';
import { collectHandoffEntries } from '../src/persona/handoff-note.ts';
import { makeRealWakeRig } from './fixtures/real-wake-rig.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

const now = () => new Date('2026-12-13T10:00:00+08:00');
const key = externalKey('qq-official', 'c2c', 'sample-account');
const other = externalKey('onebot', 'c2c', 'sample-account');

function append(log: EventLog, type: AppEvent['type'], data: unknown): number {
  const seq = log.nextSeq();
  log.append({ seq, ts: now().toISOString(), type, data, visibility: defaultVisibility(type) } as AppEvent, { sync: true });
  return seq;
}

const incoming = (channel: string, text: string, messageId: string) => ({
  channel, chatType: 'c2c', chatId: 'sample-account', person: 'sample-account', text, messageId, msgSeq: 1,
});

test('conversation archive scopes adapters, combines received/sent/failed rows, and persists independent reads and blocking', async t => {
  const root = tempDirSync('irmia-external-');
  const path = join(root, 'events');
  let log = await EventLog.open(path);
  t.after(() => { log.close(); rmSync(root, { recursive: true, force: true }); });
  let store = new ExternalConversations(log, now);
  await store.start();
  const received = append(log, 'wake/channel', incoming('qq-official', 'hello', 'a'));
  append(log, 'channel/message', incoming('qq-official', 'hello', 'a'));
  append(log, 'channel/message', incoming('onebot', 'different account', 'a'));
  append(log, 'speak/sent', { channel: 'log', chars: 16 });
  const sent = append(log, 'speak/sent', { channel: 'reply-url', sid: 'qq:c2c:sample-account', text: 'got it', chars: 6, messageId: 'b' });
  store.recordFailure({ key, kind: 'file', text: 'draft.pdf', reason: 'transport-failed' });
  const latest = await store.timeline(key, 2);
  assert.deepEqual(latest.messages.map(row => [row.text, row.status]), [['got it', 'sent'], ['draft.pdf', 'failed']]);
  assert.equal(latest.hasMore, true);
  assert.deepEqual((await store.timeline(key, 20, sent)).messages.map(row => row.text), ['hello']);
  assert.deepEqual((await store.timeline(other, 20)).messages.map(row => row.text), ['different account']);
  assert.deepEqual((await store.timeline(key, 20, undefined, sent)).messages.map(row => row.text), ['draft.pdf']);
  store.change({ kind: 'read', key, throughSeq: received });
  store.change({ kind: 'policy', key: 'adapter:qq-official', values: { proactive: false } });
  store.change({ kind: 'policy', key, values: { blocked: true, blockedBy: 'owner', proactive: true } });
  log.close();
  log = await EventLog.open(path);
  store = new ExternalConversations(log, now);
  await store.start();
  assert.equal(store.readPosition(key), received);
  assert.equal(store.readPosition(other), 0);
  assert.equal(store.blockedReply('qq:c2c:sample-account'), true);
  assert.equal(store.policy(key).blockedBy, 'owner', '拉黑 actor 要随策略持久化');
  assert.equal(store.policy(other).blocked, false);
  store.change({ kind: 'policy', key, values: { blocked: null, blockedBy: null, proactive: null } });
  assert.equal(store.policy(key).proactive, false);
  assert.equal(store.policy(key).blockedBy, null);
  assert.equal(store.blockedReply('qq:c2c:sample-account'), false);
});

test('timeline emits each delivered bubble once and recovers exact legacy boundaries', async t => {
  const root = tempDirSync('irmia-external-speak-');
  const log = await EventLog.open(join(root, 'events'));
  t.after(() => { log.close(); rmSync(root, { recursive: true, force: true }); });
  const store = new ExternalConversations(log, now);
  await store.start();
  const sid = 'qq:c2c:sample-account';
  append(log, 'tool/call', { name: 'speak', callId: 'legacy', turn: 1, step: 1, arguments: '{}', sideEffect: 'idempotent' });
  for (const segment of ['知道啦', '先让我看一眼', '没来得及送出']) {
    append(log, 'message/assistant', { text: segment });
    append(log, 'speak/sent', { channel: 'log', chars: segment.length });
  }
  const legacy = append(log, 'speak/sent', {
    channel: 'reply-url', sid, text: '知道啦先让我看一眼', spokenParts: 2, callId: 'legacy',
  });
  append(log, 'external/speak-bubble', { sid, text: '第一泡', messageId: 's1' });
  append(log, 'wake/channel', incoming('qq-official', '中间收到的消息', 'in'));
  append(log, 'external/speak-bubble', { sid, text: '第二泡', messageId: 's2' });
  append(log, 'speak/sent', { channel: 'reply-url', sid, text: '第一泡第二泡', spokenParts: 2, recordedBubbles: true, messageId: 's1' });
  const { messages } = await store.timeline(key, 10);
  assert.deepEqual(messages.map(row => row.text), ['知道啦先让我看一眼', '第一泡', '中间收到的消息', '第二泡']);
  assert.deepEqual(messages[0]?.bubbles?.map(bubble => bubble.text), ['知道啦', '先让我看一眼']);
  assert.deepEqual((await store.timeline(key, 10, undefined, legacy)).messages.map(row => row.text),
    ['第一泡', '中间收到的消息', '第二泡']);
  append(log, 'speak/sent', { channel: 'reply-url', sid, text: '无法确认边界', spokenParts: 2, callId: 'legacy' });
  assert.equal((await store.timeline(key, 1)).messages[0]?.bubbles, undefined);
});

test('拉黑通知进入外部会话时间线：blocked-session 显示为 outgoing，owner-alert 不混入', async t => {
  const root = tempDirSync('irmia-blocked-notice-timeline-');
  const log = await EventLog.open(join(root, 'events'));
  t.after(() => { log.close(); rmSync(root, { recursive: true, force: true }); });
  const store = new ExternalConversations(log, now);
  await store.start();
  const blockedKey = externalKey('qq-official', 'c2c', 'BLOCKED_OPENID');
  append(log, 'notice/sent', {
    kind: 'blocked-session', category: 'conversation-blocked', targetSid: 'qq:c2c:BLOCKED_OPENID',
    targetKey: blockedKey, text: '[I.R.M.I.A]：该会话已被伊尔弥亚拉黑，不再接收消息。',
    ok: true, actor: '伊尔弥亚', actorKind: 'agent',
  });
  append(log, 'notice/sent', {
    kind: 'owner-alert', category: 'model-balance', targetSid: 'qq:c2c:OWNER',
    text: '[I.R.M.I.A]：模型余额不足', ok: true,
  });
  const rows = (await store.timeline(blockedKey, 20)).messages;
  assert.deepEqual(rows.map(row => [row.direction, row.status, row.text]), [[
    'outgoing', 'sent', '[I.R.M.I.A]：该会话已被伊尔弥亚拉黑，不再接收消息。',
  ]], '只有该会话的拉黑提示进它的时间线；owner-alert 不混进来');
});

test('timeline keeps new stickers in delivery order and restores legacy stickers only from a proven target', async t => {
  const root = tempDirSync('irmia-external-stickers-');
  const log = await EventLog.open(join(root, 'events'));
  t.after(() => { log.close(); rmSync(root, { recursive: true, force: true }); });
  const store = new ExternalConversations(log, now);
  await store.start();
  const sid = 'qq:c2c:sample-account';
  const sticker = { source: 'active', position: 'after', tag: '开心', stickerId: 'fixture', candidates: [] };
  append(log, 'sticker/sent', sticker);
  const call = append(log, 'tool/call', {
    turn: 10, step: 1, name: 'speak', callId: 'sticker-call', arguments: JSON.stringify({ to: sid, sticker: '开心' }),
  });
  const active = append(log, 'sticker/sent', sticker);
  append(log, 'tool/result', { turn: 10, step: 1, callId: 'sticker-call', callSeq: call });
  const wake = append(log, 'wake/channel', incoming('qq-official', 'hello', 'm1'));
  append(log, 'turn/start', { turn: 11 });
  append(log, 'input/claimed', { turn: 11, wakeSeqs: [wake], claimCounts: [0] });
  append(log, 'turn/end', { turn: 11, spoke: true });
  const passive = append(log, 'sticker/sent', { ...sticker, source: 'passive' });
  const fresh = append(log, 'sticker/sent', { ...sticker, sid, messageId: 's1' });
  const page = await store.timeline(key, 10);
  assert.deepEqual(page.messages.map(row => row.seq), [active, wake, passive, fresh]);
  assert.deepEqual(page.messages.map(row => row.attachments?.[0]?.stickerId), ['fixture', undefined, 'fixture', 'fixture']);
  assert.deepEqual((await store.timeline(other, 10)).messages, []);
  assert.deepEqual((await store.timeline(key, 10, undefined, active)).messages.map(row => row.seq), [wake, passive, fresh]);
});

test('deleted conversations keep their history in the log but drop out of directory and timeline until new inbound arrives', async t => {
  const root = tempDirSync('irmia-external-delete-');
  const path = join(root, 'events');
  let log = await EventLog.open(path);
  t.after(() => { log.close(); rmSync(root, { recursive: true, force: true }); });
  let store = new ExternalConversations(log, now);
  await store.start();
  const first = append(log, 'wake/channel', incoming('qq-official', 'before delete', 'before'));
  const oldReply = append(log, 'speak/sent', {
    channel: 'reply-url', sid: 'qq:c2c:sample-account', text: 'old reply', chars: 9,
  });
  append(log, 'channel/message', incoming('onebot', 'other conversation', 'other'));
  const otherSeq = log.latestSeq();
  assert.equal(store.deletedThrough.get(key), undefined);
  assert.deepEqual((await store.directory()).map(entry => entry.key).sort(), [key, other].sort());
  // 删除 = 墓碑：目录里不再有这个会话，时间线两条路径（after / 向前翻）都为空
  const deleted = store.change({ kind: 'deleted', key });
  assert.equal(store.deletedThrough.get(key), deleted);
  assert.deepEqual((await store.directory()).map(entry => entry.key), [other]);
  assert.deepEqual((await store.timeline(key, 10)).messages, []);
  assert.deepEqual((await store.timeline(key, 10, undefined, 0)).messages, []);
  // 重启后历史扫描也要认墓碑：墓碑事件在 STATE_EVENTS 里，目录扫描必须跳过它之前的行
  log.close();
  log = await EventLog.open(path);
  store = new ExternalConversations(log, now);
  await store.start();
  assert.equal(store.deletedThrough.get(key), deleted);
  assert.deepEqual((await store.directory()).map(entry => entry.key), [other]);
  assert.deepEqual((await store.timeline(key, 10)).messages, []);
  assert.deepEqual((await store.timeline(key, 10, undefined, 0)).messages, []);
  // 删除之后的新入站 seq 必然更大：会话重新建目录，且只看见新的那条（旧的不回来）
  const fresh = append(log, 'wake/channel', incoming('qq-official', 'after delete', 'after'));
  assert.ok(fresh > deleted);
  // 另一个会话不受影响；被删的会话只有新入站这一行（旧的不回来）
  assert.deepEqual((await store.directory()).map(entry => [entry.key, entry.lastSeq]), [[key, fresh], [other, otherSeq]]);
  assert.deepEqual((await store.timeline(key, 10)).messages.map(row => row.text), ['after delete']);
  assert.deepEqual((await store.timeline(key, 10, undefined, deleted)).messages.map(row => row.text), ['after delete']);
  // 原始事件一条不删（日志仍是唯一真相源，界面只是不再露出）
  const events: AppEvent[] = [];
  for await (const event of log.readAll()) events.push(event);
  assert.deepEqual(events.filter(event => event.seq === first || event.seq === oldReply).map(event => event.seq),
    [first, oldReply]);
});

test('light review writes a grounded agreement once and leaves observations intact', async t => {
  const root = tempDirSync('irmia-relationship-light-');
  const log = await EventLog.open(join(root, 'events'));
  t.after(() => { log.close(); rmSync(root, { recursive: true, force: true }); });
  const store = new ExternalConversations(log, now);
  await store.start();
  store.change({ kind: 'identity', key, personId: 'test', role: 'contact', name: 'Test' });
  const scope = store.scope(key);
  store.change({ kind: 'relationship', key: scope, agreements: '', observations: 'Independent observation', sourceSeqs: [], actor: 'local' });
  const seq = append(log, 'channel/message', incoming('qq-official', 'Please show me a preview before posting.', 'a'));
  let calls = 0;
  const opts = {
    now, log,
    ds: {
      modelFor: () => 'fake-light',
      async generate() {
        calls += 1;
        return { model: 'fake-light', durationMs: 1, usage: { inputTokens: 1, outputTokens: 1 },
          outputItems: [{ type: 'message', text: JSON.stringify({ action: 'add', target: '', agreement: 'Show a preview before posting.', sourceSeq: seq }) }] };
      },
    },
  } as Parameters<typeof maintainExternalRelationships>[2];
  await maintainExternalRelationships(store, root, opts, () => true);
  await maintainExternalRelationships(store, root, opts, () => true);
  assert.equal(calls, 1);
  assert.equal(store.notebook(scope)?.observations, 'Independent observation');
  assert.equal(store.notebook(scope)?.agreements, 'Show a preview before posting.');
  assert.deepEqual(store.notebook(scope)?.sourceSeqs, [seq]);
});
