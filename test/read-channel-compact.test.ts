/**
 * read_channel 的新回执契约：一屏有总字数硬上限；默认从最早未读开始按连续前缀补读，
 * 不再用“先只取最后 limit 条、再把水印跳到最大 seq”的办法把中间未读静默吞掉。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  READ_CHANNEL_MAX_ITEM_CHARS,
  READ_CHANNEL_MAX_RESULT_CHARS,
  createAdminTools,
  type ChannelMessageView,
  type ChannelReader,
  type ChannelSpoken,
} from '../src/tools/admin.ts';
import { TimerStore } from '../src/wake/timer-store.ts';
import type { ToolContext } from '../src/tools/types.ts';

const SID = 'qq:group:G1';
const CTX: ToolContext = {
  callId: 'call_read_compact', turn: 3, step: 1,
  signal: new AbortController().signal, workspaceRoot: process.cwd(),
};

function msg(no: number, text = `第 ${no} 句`): ChannelMessageView {
  return {
    sid: SID, channel: 'qq-official', chatType: 'group', chatId: 'G1', person: 'OPENID_A',
    text, messageId: `msg-${no}`, msgSeq: no, seq: 10_000 + no,
    ts: '2026-12-23T12:00:00.000Z',
  };
}

function rig(messages: ChannelMessageView[]) {
  const emitted: Array<{ type: string; data: unknown }> = [];
  const reader: ChannelReader = async (_sid, limit, before, after) => {
    let xs = messages;
    if (after !== undefined) xs = xs.filter((m) => m.seq > after).slice(0, limit);
    else if (before !== undefined) xs = xs.filter((m) => m.seq < before).slice(-limit);
    else xs = xs.slice(-limit);
    return xs;
  };
  const tools = createAdminTools({
    timers: new TimerStore(null),
    emit: (type, data) => { emitted.push({ type, data }); },
    channelReader: reader,
    timezone: 'Asia/Shanghai',
  });
  return {
    emitted,
    read: async (args: Record<string, unknown>) => await tools.byName('read_channel').handler(args, CTX),
    readEvents: () => emitted.filter((e) => e.type === 'channel/read').map((e) => e.data as { upToSeq: number }),
  };
}

function rowNos(content: string): number[] {
  const out: number[] = [];
  for (const line of content.split('\n')) {
    const hit = /第 (\d+) 句/u.exec(line);
    if (hit !== null) out.push(Number(hit[1]));
  }
  return out;
}

test('未读变多时从最早未读开始连续补读：30 条一条不少，也不重复', async () => {
  const messages = Array.from({ length: 25 }, (_, i) => msg(i + 1));
  const r = rig(messages);
  const boot = await r.read({ sid: SID, limit: 5 });
  assert.deepEqual(rowNos(boot.content), [21, 22, 23, 24, 25], boot.content);
  messages.push(...Array.from({ length: 30 }, (_, i) => msg(i + 26)));

  const got: number[] = [];
  for (let round = 0; round < 10; round += 1) {
    const out = await r.read({ sid: SID, limit: 5 });
    const rows = rowNos(out.content);
    if (rows.length === 0) break;
    assert.ok(out.content.includes('继续 read_channel') || out.content.includes('更早：before='), out.content);
    assert.ok(out.content.length <= READ_CHANNEL_MAX_RESULT_CHARS, `回执不能超过硬字数：${out.content.length}`);
    got.push(...rows);
  }
  assert.deepEqual(got, Array.from({ length: 30 }, (_, i) => i + 26),
    `从最早未读往现在走，每条只出现一次：${got.join(',')}`);
});

test('长消息/大 limit：总字数被硬上限夹住，单条正文有截断标记，下一次从下一个未读继续', async () => {
  const messages = [msg(1)];
  const r = rig(messages);
  await r.read({ sid: SID, limit: 5 });
  for (let no = 2; no <= 30; no += 1) messages.push(msg(no, `第 ${no} 句：${'长'.repeat(2000)}`));

  const first = await r.read({ sid: SID, limit: 100 });
  assert.equal(first.isError, undefined, first.content);
  assert.ok(first.content.length <= READ_CHANNEL_MAX_RESULT_CHARS,
    `回执 ${first.content.length} 字，硬上限 ${READ_CHANNEL_MAX_RESULT_CHARS}`);
  assert.match(first.content, /已截断/u);
  assert.ok(first.content.includes('继续 read_channel'), `还有未读要给下一步：\n${first.content}`);
  const firstRows = rowNos(first.content);
  assert.ok(firstRows.length >= 1 && firstRows.length < 30);
  assert.equal(firstRows[0], 2, '从最早未读开始');
  assert.ok(!first.content.includes('[框架提示]'), 'read_channel 不重印框架提示');

  const second = await r.read({ sid: SID, limit: 100 });
  const secondRows = rowNos(second.content);
  assert.equal(secondRows[0], firstRows[firstRows.length - 1]! + 1, '下一次从紧接的未读继续，不重复上一页');
});

test('翻历史：每页也受总字数约束，页脚游标指向本页最旧一条而不是被预算丢掉的那条', async () => {
  const messages = Array.from({ length: 60 }, (_, i) => msg(i + 1, `第 ${i + 1} 句：${'史'.repeat(300)}`));
  const r = rig(messages);
  const page = await r.read({ sid: SID, before: 9_999_999, limit: 100 });
  assert.equal(page.isError, undefined, page.content);
  assert.ok(page.content.length <= READ_CHANNEL_MAX_RESULT_CHARS, `${page.content.length}`);
  const rows = rowNos(page.content);
  assert.ok(rows.length >= 1 && rows.length < 60, '受预算限制而不可能一次把 60 条全量塞进来');
  assert.equal(rows[rows.length - 1], 60, '翻最近一页从最新往前取');
  const hit = /更早：before=(\d+)/u.exec(page.content);
  assert.ok(hit !== null, page.content);
  assert.equal(Number(hit[1]), 10_000 + rows[0]!, '游标 = 本页最旧一条的事件 seq');
  assert.equal(r.readEvents().length, 0, '翻历史不动已读');

  const older = await r.read({ sid: SID, before: Number(hit[1]), limit: 100 });
  assert.ok(older.content.length <= READ_CHANNEL_MAX_RESULT_CHARS);
  assert.equal(rowNos(older.content).at(-1), rows[0]! - 1, '下一页紧接最旧一条之前，不跳过被预算丢掉的条目');
});

test('无新消息只回一句；重复确认不重复写已读', async () => {
  const messages = [msg(1), msg(2)];
  const r = rig(messages);
  await r.read({ sid: SID, limit: 5 });
  assert.equal(r.readEvents().length, 1);
  const quiet = await r.read({ sid: SID, limit: 5 });
  assert.equal(quiet.content, `${SID}：没有新消息。`);
  assert.equal(quiet.content.includes('[external_event'), false);
  assert.equal(r.readEvents().length, 1, '同一个已读位置不写第二笔');
});

test('单条正文上限常量确实会截断；read_channel 回读不再印 flaggedNote', async () => {
  const one = { ...msg(1, '界'.repeat(READ_CHANNEL_MAX_ITEM_CHARS + 50)), flaggedNote: '[框架提示] 不应出现' };
  const r = rig([one]);
  const out = await r.read({ sid: SID, limit: 5 });
  assert.ok(out.content.includes('已截断'));
  assert.equal(out.content.includes('[框架提示]'), false);
  assert.ok(out.content.length <= READ_CHANNEL_MAX_RESULT_CHARS);
});

test('旧事故回归：她自己连发几百条时，小 limit 的首次读取也不会回几百行', async () => {
  const messages = [msg(1)];
  const spoken: ChannelSpoken[] = Array.from({ length: 500 }, (_, i) => ({
    text: `第 ${i + 1} 段旧发言`,
    ts: `2026-12-23T12:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
    parts: 1, seq: 20_000 + i, atMs: Date.parse('2026-12-23T12:00:00.000Z') + i * 1_000,
  }));
  const tools = createAdminTools({
    timers: new TimerStore(null), emit: () => {}, timezone: 'UTC',
    channelReader: async (_sid, limit) => messages.slice(-limit),
    channelSpokenReader: async () => spoken,
  });
  const out = await tools.byName('read_channel').handler({ sid: SID, limit: 10 }, CTX);
  assert.equal(out.isError, undefined, out.content);
  assert.ok(out.content.length <= READ_CHANNEL_MAX_RESULT_CHARS, `${out.content.length}`);
  const rows = out.content.split('\n').filter((line) => /^\d\d-\d\d \d\d:\d\d /u.test(line));
  assert.ok(rows.length >= 1 && rows.length <= 10, `limit=10 最多 10 行，实际 ${rows.length}`);
});
