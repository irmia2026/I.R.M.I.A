/** OneBot 与 QQ 官方对齐：默认启用短引用，read_channel 与唤醒渲染不吐原始长 ID / 签名 URL。 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ShortRefs } from '../src/channel/short-refs.ts';
import { oneBotActions } from '../src/channel/onebot-actions.ts';
import { channelCommands } from '../src/commands/channel-actions.ts';
import { CommandRegistry } from '../src/commands/registry.ts';
import { createAdminTools, type ChannelMessageView } from '../src/tools/admin.ts';
import { TimerStore } from '../src/wake/timer-store.ts';
import type { ToolContext } from '../src/tools/types.ts';
import { makeRealWakeRig } from './fixtures/real-wake-rig.ts';

const CTX: ToolContext = {
  callId: 'call_onebot_refs', turn: 1, step: 1,
  signal: new AbortController().signal, workspaceRoot: process.cwd(),
};

function tempDir(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'irmia-onebot-refs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('OneBot read_channel：消息/成员/附件都用短引用，签名 URL 不进上下文，调用后能解析回原值', async (t) => {
  const dir = tempDir(t);
  const refs = new ShortRefs({ dataDir: dir });
  const rawSid = 'onebot:group:123456782';
  const rawGroup = '123456782';
  const rawPerson = '987654321';
  const rawMessage = '-754521710';
  const rawImage = 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=LONG_SIGNED_IMAGE&rkey=SECRET_IMAGE';
  const rawFile = 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=LONG_SIGNED_FILE&rkey=SECRET_FILE';
  const row: ChannelMessageView = {
    sid: rawSid, channel: 'onebot', chatType: 'group', chatId: rawGroup,
    person: rawPerson, nickname: '小林', text: '[引用 #-900000001] 看图',
    messageId: rawMessage, msgSeq: 1, seq: 100, ts: '2026-12-23T09:00:00.000Z',
    attachments: [
      { type: 'image', url: rawImage, name: 'cat.png' },
      { type: 'file', url: rawFile, name: 'report.pdf' },
    ],
  };
  const tk = createAdminTools({
    dataDir: dir, timers: new TimerStore(null), emit: (() => {}) as never,
    shortRefs: refs, shortRefAccount: () => 'BOT_QQ', timezone: 'Asia/Shanghai',
    channelReader: async () => [row],
  });
  const out = await tk.byName('read_channel').handler({ sid: rawSid, member_ids: true, limit: 20 }, CTX);
  assert.equal(out.isError, undefined, out.content);
  assert.match(out.content, /^s\d+ · OneBot 11 · 群聊/m, out.content);
  assert.ok(out.content.includes('小林 u1'), out.content);
  assert.ok(out.content.includes('[图片 a1]'), out.content);
  assert.ok(out.content.includes('[文件 report.pdf a2]'), out.content);
  assert.ok(out.content.includes('·m1'), out.content);
  assert.ok(out.content.includes('[引用 ·m2] 看图'), out.content);
  for (const raw of [rawImage, rawFile, rawMessage, rawPerson, rawGroup, '-900000001', 'SECRET_IMAGE', 'SECRET_FILE']) {
    assert.equal(out.content.includes(raw), false, `回执不应吐原始长串：${raw}\n${out.content}`);
  }

  const scope = { channel: 'onebot', chatType: 'group', chatId: rawGroup, account: 'BOT_QQ' };
  const image = refs.resolveAttachment('a1');
  assert.equal(image.ok, true);
  assert.equal(image.ok ? image.url : '', rawImage);
  const file = refs.resolveAttachment('a2');
  assert.equal(file.ok, true);
  assert.equal(file.ok ? file.url : '', rawFile);
  const member = refs.resolveMember('u1', scope);
  assert.equal(member.ok, true);
  assert.equal(member.ok ? member.raw : '', rawPerson);
  const message = refs.resolveMessage('m1', scope);
  assert.equal(message.ok, true);
  assert.equal(message.ok ? message.raw : '', rawMessage);
  const quoted = refs.resolveMessage('m2', scope);
  assert.equal(quoted.ok, true);
  assert.equal(quoted.ok ? quoted.raw : '', '-900000001');
  const session = refs.resolveSession('s1');
  assert.equal(session.ok, true);
  assert.equal(session.ok ? session.rawSid : '', rawSid);
});

test('OneBot 真 RealLoop 唤醒：同样用 sid/person/msg/附件短引用，URL 不进请求', async (t) => {
  const dir = tempDir(t);
  const refs = new ShortRefs({ dataDir: dir });
  const rig = await makeRealWakeRig({
    shortRefs: refs, shortRefAccount: () => 'BOT_QQ',
    stream: [{ text: '', toolCalls: [] }],
  });
  t.after(() => rig.dispose());
  const rawGroup = '123456782';
  const rawPerson = '987654321';
  const rawMessage = '-754521710';
  const rawUrl = 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=LONG_SIGNED_IMAGE&rkey=SECRET_WAKE';
  rig.append('wake/channel', {
    channel: 'onebot', chatType: 'group', chatId: rawGroup, person: rawPerson,
    nickname: '小林', text: '[引用 #-777777] 看这张图', messageId: rawMessage, msgSeq: 1, mentionsMe: false,
    attachments: [{ type: 'image', url: rawUrl, name: 'cat.png' }],
  });
  await rig.tick();
  const heavy = rig.requests.filter((item) => item.lane === 'heavy');
  assert.ok(heavy.length >= 1, 'OneBot 唤醒应发出一轮 heavy 请求');
  const body = JSON.stringify(heavy[0]!.request);
  const wake = heavy[0]!.request.input.map((item) => JSON.stringify(item)).find((text) => text.includes('[external_event')) ?? '';
  assert.ok(wake !== '', '外部唤醒应进入请求');
  assert.match(wake, /source=onebot/u);
  assert.match(wake, /sid=s\d+/u);
  assert.match(wake, /person=.*u\d+/u);
  assert.match(wake, /msg=m\d+#1/u);
  assert.match(wake, /cat\.png a\d+/u);
  assert.match(wake, /\[引用 ·m2\] 看这张图/u);
  for (const raw of [rawGroup, rawMessage, rawUrl, '-777777', 'SECRET_WAKE']) {
    assert.equal(wake.includes(raw), false, `唤醒不应泄露 ${raw}`);
  }
  assert.equal(body.includes('SECRET_WAKE'), false, '整份模型请求不应泄露签名 URL');
});

test('OneBot 短引用单聊也不回原始 QQ 号：显示名字与 uN，并可解析回原值', async (t) => {
  const dir = tempDir(t);
  const refs = new ShortRefs({ dataDir: dir });
  const rawSid = 'onebot:c2c:987654321';
  const rawPerson = '987654321';
  const row: ChannelMessageView = {
    sid: rawSid, channel: 'onebot', chatType: 'c2c', chatId: rawPerson,
    person: rawPerson, nickname: '小林', text: '私聊你好', messageId: '555', msgSeq: 1,
    seq: 100, ts: '2026-12-23T09:00:00.000Z',
  };
  const tk = createAdminTools({
    dataDir: dir, timers: new TimerStore(null), emit: (() => {}) as never,
    shortRefs: refs, shortRefAccount: () => 'BOT_QQ', timezone: 'Asia/Shanghai',
    channelReader: async () => [row],
  });
  const out = await tk.byName('read_channel').handler({ sid: rawSid, limit: 20 }, CTX);
  assert.equal(out.isError, undefined, out.content);
  assert.ok(out.content.includes('小林 u1：私聊你好·m1'), out.content);
  assert.equal(out.content.includes(rawPerson), false, out.content);
  const resolved = refs.resolveMember('u1', { channel: 'onebot', chatType: 'c2c', chatId: rawPerson, account: 'BOT_QQ' });
  assert.equal(resolved.ok && resolved.raw, rawPerson);
});

test('OneBot 群管理与撤回接受 uN/mN：解析为整数后再发平台动作，错账号/错群引用仍拒绝', async (t) => {
  const dir = tempDir(t);
  const refs = new ShortRefs({ dataDir: dir });
  const group = { channel: 'onebot', account: 'BOT_QQ', chatType: 'group', chatId: '123456782' };
  const sid = refs.registerSession(group);
  const member = refs.registerMember({ ...group, raw: '987654321' });
  const message = refs.registerMessage({ ...group, raw: '-754521710' });
  const calls: Array<{ api: string; params: Record<string, unknown> }> = [];
  let currentAccount = 'BOT_QQ';
  const port = {
    name: 'onebot', selfIds: () => [currentAccount], onRequest: undefined as unknown,
    async callAction(api: string, params: Record<string, unknown>) {
      calls.push({ api, params });
      if (api === 'get_msg') {
        return { ok: true, retcode: 0, rows: [],
          data: { message_id: params['message_id'], message_type: 'group', group_id: 123456782, user_id: 987654321 } };
      }
      return { ok: true, retcode: 0, data: {}, rows: [{ ok: true }] };
    },
  };
  const adapter = oneBotActions(port as never, ['group.mute', 'message.recall'], () => {});
  const registry = new CommandRegistry();
  for (const def of channelCommands([adapter], {
    policy: () => ({ blocked: false, blockedBy: null, proactive: true, reply: 'legacy', relationship: true, overrides: {}, adapter: {} }),
  }, async (value) => {
    const resolved = value === sid ? refs.resolveSession(value) : null;
    if (resolved?.ok) return { channel: resolved.channel, kind: resolved.chatType, chatId: resolved.chatId };
    const parts = value.split(':');
    return { channel: 'onebot', kind: parts[1]!, chatId: parts.slice(2).join(':') };
  }, refs)) registry.register(def);

  const mute = await registry.run('group.mute', { sid, user_id: member, duration: 60 }, { actor: 'agent', origin: 'test' });
  assert.equal(mute.ok, true, JSON.stringify(mute));
  const ban = calls.find(call => call.api === 'set_group_ban');
  assert.equal(ban?.params['user_id'], 987654321);
  assert.equal(ban?.params['group_id'], 123456782);

  const recall = await registry.run('message.recall', { sid, message_id: message }, { actor: 'agent', origin: 'test' });
  assert.equal(recall.ok, true, JSON.stringify(recall));
  const get = calls.find(call => call.api === 'get_msg');
  const remove = calls.find(call => call.api === 'delete_msg');
  assert.equal(get?.params['message_id'], -754521710);
  assert.equal(remove?.params['message_id'], -754521710);

  // 一次命令之后若当前账号变了，旧账号签发的 uN 不能在其它账号上执行群管。
  const beforeSwitch = calls.length;
  currentAccount = 'BOT_OTHER';
  const wrongAccount = await registry.run('group.mute', { sid, user_id: member, duration: 60 }, { actor: 'agent', origin: 'test' });
  assert.equal(wrongAccount.ok, false, '错账号的成员引用必须被拒绝');
  assert.equal(calls.length, beforeSwitch, '错账号引用不得触达平台');
  currentAccount = 'BOT_QQ';

  const before = calls.length;
  const unknown = await registry.run('group.mute', { sid, user_id: 'u999', duration: 60 }, { actor: 'agent', origin: 'test' });
  assert.equal(unknown.ok, false);
  assert.equal(calls.length, before, '未知引用不得触达平台');
});

test('外部昵称/附件名无限长时单行受限，2400 字回执仍保留完整安全框与下一步', async (t) => {
  const dir = tempDir(t);
  const refs = new ShortRefs({ dataDir: dir });
  const sid = 'onebot:group:123456782';
  const row = (text: string, messageId: string, seq: number, name: string): ChannelMessageView => ({
    sid, channel: 'onebot', chatType: 'group', chatId: '123456782', person: '987654321',
    nickname: '长'.repeat(5000), text, messageId, msgSeq: seq, seq, ts: '2026-12-23T09:00:00.000Z',
    attachments: Array.from({ length: 30 }, () => ({ type: 'file', name: `${'超长文件名'.repeat(30)}.txt`, url: `https://example.test/${'x'.repeat(20)}` })),
  });
  const tk = createAdminTools({
    dataDir: dir, timers: new TimerStore(null), emit: (() => {}) as never,
    shortRefs: refs, shortRefAccount: () => 'BOT_QQ', timezone: 'Asia/Shanghai',
    channelReader: async () => [row('先来一条', '-1', 1, 'a'), row('正文仍在', '-2', 2, 'b')],
  });
  const out = await tk.byName('read_channel').handler({ sid, limit: 1 }, CTX);
  assert.equal(out.isError, undefined, out.content);
  assert.ok(out.content.length <= 2400, `回执长度 ${out.content.length}`);
  assert.equal(out.content.split('[external_event').length - 1, 1);
  assert.equal(out.content.split('[/external_event]').length - 1, 1, '截断只能发生在框内，不能吃掉结束标签');
  assert.ok(out.content.includes('[/external_event]'), out.content.slice(-120));
  assert.ok(out.content.includes('更早：before='), `超长元数据不能吃掉下一步游标：\n${out.content.slice(-160)}`);
  assert.equal(out.content.includes('长'.repeat(100)), false, '昵称应限长');
});
