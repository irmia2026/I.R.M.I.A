import assert from 'node:assert/strict';
import test from 'node:test';

import {
  blockedNoticeActor, reflectBlockedInbound, type BlockedInboundSink,
} from '../src/channel/blocked-reflection.ts';
import type { WakeChannel } from '../src/log/types.ts';

function inbound(text = 'testtest'): WakeChannel['data'] {
  return {
    channel: 'qq-official', chatType: 'c2c', chatId: 'OPENID', person: 'OPENID',
    text, messageId: 'm-1', msgSeq: 1, dedupeKey: 'qq:m-1',
  };
}

test('拉黑自动反射：每条入站先记历史，再用原始投递口回同一条提示（agent 发起）', async () => {
  const recorded: WakeChannel['data'][] = [];
  const notices: Array<Parameters<BlockedInboundSink['notifyBlocked']>[0]> = [];
  const errors: unknown[] = [];
  reflectBlockedInbound(inbound(), { blockedBy: 'agent' }, {
    recordIncoming: data => { recorded.push(data); },
    notifyBlocked: async (input) => { notices.push(input); },
    onNotifyError: error => { errors.push(error); },
  });
  await Promise.resolve();
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]!.text, 'testtest');
  assert.deepEqual(notices, [{
    sid: 'qq:c2c:OPENID', actor: 'agent',
    channel: 'qq-official', chatType: 'c2c', chatId: 'OPENID',
  }]);
  assert.deepEqual(errors, []);
});

test('拉黑自动反射：主人拉黑写主人，旧记录缺 blockedBy 时按 agent 兜底', async () => {
  assert.equal(blockedNoticeActor('owner'), 'owner');
  assert.equal(blockedNoticeActor('agent'), 'agent');
  assert.equal(blockedNoticeActor(null), 'agent');
  assert.equal(blockedNoticeActor(undefined), 'agent');

  const notices: Array<Parameters<BlockedInboundSink['notifyBlocked']>[0]> = [];
  reflectBlockedInbound(inbound(), { blockedBy: 'owner' }, {
    recordIncoming: () => {},
    notifyBlocked: async (input) => { notices.push(input); },
  });
  await Promise.resolve();
  assert.equal(notices[0]?.actor, 'owner');
});

test('拉黑自动反射：通知失败不抛出、不丢已记录的入站，只走留痕口', async () => {
  const recorded: string[] = [];
  const errors: unknown[] = [];
  reflectBlockedInbound(inbound('还在吗'), { blockedBy: 'agent' }, {
    recordIncoming: data => { recorded.push(data.text); },
    notifyBlocked: async () => { throw new Error('通道断了'); },
    onNotifyError: error => { errors.push(error); },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(recorded, ['还在吗']);
  assert.equal(errors.length, 1);
  assert.match((errors[0] as Error).message, /通道断了/u);
});
