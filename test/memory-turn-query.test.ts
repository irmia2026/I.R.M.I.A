import assert from 'node:assert/strict';
import test from 'node:test';
import { collectMemoryQueryInputs } from '../src/runtime/real-loop.ts';
import { buildMemoryQuery } from '../src/persona/memory-select.ts';
import type { AppEvent } from '../src/log/types.ts';

const wake = (seq: number, chatId: string, text: string, chatType = 'c2c') => ({
  seq, ts: `2026-12-10T00:00:${String(seq).padStart(2, '0')}.000Z`,
  type: 'wake/channel', visibility: 'model',
  data: { channel: 'onebot', chatType, chatId, person: chatId, text, messageId: String(seq), msgSeq: 0 },
}) as AppEvent;

test('normal queries keep the current message and keywords after the speak preview', () => {
  const source = wake(2, 'here', '补充背景。'.repeat(18) + '橘猫项目');
  const inputs = collectMemoryQueryInputs([source], 2, () => wake(1, 'here', '昨天的无关主题'));
  assert.deepEqual(inputs.map(input => input.seq), [2]);
  assert.match(buildMemoryQuery(inputs).text, /橘猫项目/u);
});

test('a follow-up only borrows recent text from the same conversation', () => {
  const current = wake(5, 'here', '那个方案后来怎么样了', 'group-at');
  const same = wake(2, 'here', '橘猫项目开始安排', 'group');
  const foreign = wake(4, 'elsewhere', '其他会话的项目', 'group');
  const events = new Map([[2, same], [4, foreign], [5, current]]);
  assert.deepEqual(collectMemoryQueryInputs([current], 5, seq => events.get(seq) ?? null)
    .map(input => input.seq), [2, 5]);
});

test('a burst keeps the text before its trailing attachment', () => {
  const first = wake(1, 'here', '橘猫项目的进度');
  const attachment = wake(2, 'here', '');
  assert.deepEqual(collectMemoryQueryInputs([first, attachment], 2, () => null)
    .map(input => input.seq), [1]);
  assert.deepEqual(collectMemoryQueryInputs([attachment], 2, () => first), []);
});

test('follow-ups respect group authors, blocked inputs, reset, and ordinary compaction', () => {
  const first = wake(1, 'group1', '旧主题', 'group');
  const other = wake(3, 'group1', '别人刚提的主题', 'group');
  if (other.type === 'wake/channel') other.data.person = 'other';
  const current = wake(4, 'group1', '继续', 'group-at');
  const run = (boundary: AppEvent) => collectMemoryQueryInputs([current], 4,
    seq => [null, first, boundary, other][seq] ?? null).map(input => input.seq);
  const reset = { ...first, seq: 2, type: 'compaction/summary', visibility: 'internal',
    data: { coveredUpToSeq: 1, summary: 'reset' } } as AppEvent;
  assert.deepEqual(run(reset), [4]);
  assert.deepEqual(run({ ...reset, visibility: 'model' }), [1, 4]);
  assert.deepEqual(run({ ...reset, type: 'input/claimed', data: { reason: 'conversation-blocked', wakeSeqs: [1] } } as AppEvent), [4]);
  assert.deepEqual(collectMemoryQueryInputs([first, other, current], 4, () => null).map(i => i.seq), [1, 4]);
});

test('a long message keeps its final question and reports the clipping', () => {
  const long = '背景。'.repeat(300) + '橘猫项目的回滚负责人是谁';
  const query = buildMemoryQuery([{ seq: 1, text: long }], true);
  assert.equal(query.truncated, true);
  assert.match(query.text, /橘猫项目的回滚负责人是谁$/u);
  assert.ok(query.text.length <= 480);
});
