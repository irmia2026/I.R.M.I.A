import assert from 'node:assert/strict';
import test from 'node:test';
import type { AppEvent } from '../src/log/types.ts';
import { renderHandoffNote } from '../src/persona/handoff-note.ts';

const ts = '2026-12-23T10:00:00.000Z';
function channel(seq: number, chatId: string, person: string, text: string, chatType = 'group'): AppEvent {
  return {
    seq, ts, type: 'wake/channel', visibility: 'model', origin: 'test/handoff-source',
    data: { channel: 'qq-official', chatType, chatId, person, text, messageId: `m${seq}`, msgSeq: seq },
  } as unknown as AppEvent;
}
function user(seq: number, text: string): AppEvent {
  return {
    seq, ts, type: 'message/user', visibility: 'model', origin: 'test/handoff-source',
    data: { text, source: 'human' },
  } as unknown as AppEvent;
}

test('交接逐字合并不会跨群或跨发言人吞掉同文条目', () => {
  const same = 'SAME_TEXT_42';
  const note = renderHandoffNote([
    channel(1, 'GROUP_A', 'PERSON_A', same),
    channel(2, 'GROUP_B', 'PERSON_A', same),
    channel(3, 'GROUP_A', 'PERSON_B', same),
    channel(4, 'GROUP_A', 'PERSON_A', same),
    user(5, same),
  ], { splitAt: '2026-12-23T09:00:00.000Z' });
  const lines = note.text.split('\n').filter((line) => line.includes(same));
  assert.equal(lines.length, 4, note.text);
  assert.ok(lines.some((line) => line.includes('同样的一条重复了 2 次')), note.text);
  assert.ok(lines.every((line) => !line.includes('GROUP_A') && !line.includes('PERSON_A')));
});
