/** 短引用工单回归：read_channel、消息/成员/入群申请解析、作用域、重启与过期。 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ShortRefs } from '../src/channel/short-refs.ts';
import { TimerStore } from '../src/wake/timer-store.ts';
import { createAdminTools, type ChannelMessageView } from '../src/tools/admin.ts';
import { officialActions } from '../src/channel/qq-official-actions.ts';
import { channelCommands } from '../src/commands/channel-actions.ts';
import { CommandRegistry } from '../src/commands/registry.ts';
import type { ToolContext } from '../src/tools/types.ts';
import { createNetTools } from '../src/tools/net.ts';
import { fetchShortAttachmentFile } from '../src/tools/short-attachment.ts';
import { renderExternalEvent } from '../src/model/render.ts';
import { renderContactNote } from '../src/model/self-brief.ts';
import { makeRealWakeRig } from './fixtures/real-wake-rig.ts';
import { EventLog } from '../src/log/event-log.ts';
import { ExternalConversations } from '../src/channel/external-conversations.ts';
import { createUnifiedCommandRegistry } from '../src/commands/unified.ts';
import { buildToolCatalog } from '../src/tools/catalog.ts';

const CTX: ToolContext = {
  callId: 'call_short', turn: 1, step: 1, signal: new AbortController().signal,
  workspaceRoot: process.cwd(),
};

function tempDir(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'irmia-shortrefs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function recorder() {
  const events: Array<{ type: string; data: unknown }> = [];
  return {
    events,
    emit: (type: string, data: unknown) => { events.push({ type, data }); },
  };
}

test('短引用按类型/会话/账号隔离、重启稳定、过期不换主', (t) => {
  const dir = tempDir(t);
  let now = 1_000_000;
  const refs = new ShortRefs({ dataDir: dir, now: () => now, attachmentTtlMs: 1_000 });
  const g1 = { channel: 'qq-official', account: 'ACCT1', chatType: 'group', chatId: 'GROUP1' };
  const g2 = { channel: 'qq-official', account: 'ACCT1', chatType: 'group', chatId: 'GROUP2' };
  assert.equal(refs.registerSession(g1), 's1');
  assert.equal(refs.registerSession(g1), 's1');
  assert.equal(refs.registerSession(g2), 's2');
  assert.equal(refs.registerMember({ ...g1, raw: 'MEMBER_RAW_A' }), 'u1');
  assert.equal(refs.registerMember({ ...g2, raw: 'MEMBER_RAW_A' }), 'u2');
  assert.equal(refs.registerMember({ ...g1, account: 'ACCT2', raw: 'MEMBER_RAW_A' }), 'u3');
  const m = refs.registerMessage({ ...g1, raw: 'ROBOT_LONG_MESSAGE' });
  assert.equal(m, 'm1');
  const a1 = refs.registerAttachment({
    ...g1, raw: 'https://signed/old', messageId: 'ROBOT_LONG_MESSAGE', index: 0, url: 'https://signed/old', name: 'pic.png',
  });
  assert.equal(a1, 'a1');
  assert.deepEqual(refs.resolveSession('s1'), {
    ok: true, alias: 's1', rawSid: 'qq:group:GROUP1', channel: 'qq-official', chatType: 'group', chatId: 'GROUP1',
    record: refs.resolveSession('s1').ok ? (refs.resolveSession('s1') as { record: unknown }).record : null,
  });
  assert.equal(refs.resolveMember('u1', g1).ok, true);
  assert.equal((refs.resolveMember('u1', g2) as { ok: false; code: string }).code, 'wrong-scope');
  assert.equal((refs.resolveMember('u2', { ...g2, account: 'ACCT2' }) as { ok: false }).ok, false);
  assert.equal((refs.resolveMessage('u1', g1) as { ok: false; code: string }).code, 'wrong-kind');
  assert.deepEqual(refs.resolveMember('u1', g1), {
    ok: true, raw: 'MEMBER_RAW_A', alias: 'u1', record: (refs.resolveMember('u1', g1) as { record: unknown }).record,
  });

  // 重启：同一 dataDir 重新打开，旧别名仍反查到同一原值，计数器继续。
  const revived = new ShortRefs({ dataDir: dir, now: () => now, attachmentTtlMs: 1_000 });
  assert.equal(revived.resolveMember('u1', g1).ok, true);
  assert.equal(revived.resolveMessage('m1', g1).ok, true);
  assert.equal(revived.resolveAttachment('a1').ok, true);
  assert.equal(revived.registerSession(g1), 's1');

  // 同一个 message+index 的临时地址刷新只更新 URL，不换别名；过期报错且不会复用给新附件。
  now += 500;
  const refreshed = revived.registerAttachment({
    ...g1, raw: 'https://signed/new', messageId: 'ROBOT_LONG_MESSAGE', index: 0, url: 'https://signed/new', name: 'pic.png',
  });
  assert.equal(refreshed, 'a1');
  assert.equal(revived.resolveAttachment('a1').ok && revived.resolveAttachment('a1').url, 'https://signed/new');
  now += 1_100;
  assert.equal((revived.resolveAttachment('a1') as { ok: false; code: string }).code, 'expired');
  const a2 = revived.registerAttachment({
    ...g1, raw: 'https://signed/other', messageId: 'OTHER_MESSAGE', index: 0, url: 'https://signed/other', name: 'other.png',
  });
  assert.equal(a2, 'a2');
  const persisted = readFileSync(join(dir, 'short-refs.json'), 'utf8');
  assert.ok(!persisted.includes('signed/old') && !persisted.includes('signed/new'),
    '过期附件的签名地址不应继续留在索引文件里');
  assert.equal((revived.resolveAttachment('a1') as { ok: false }).ok, false);
  assert.equal((revived.resolveAttachment('u999') as { ok: false }).ok, false);
});

test('read_channel 只用短引用；member_ids 不改已读；普通阅读和原始省依然可用', async (t) => {
  const dir = tempDir(t);
  const refs = new ShortRefs({ dataDir: dir });
  const rec = recorder();
  const rawSid = 'qq:group:GROUP_LONG_RAW_ID_000000000000000001';
  const longMsg = 'ROBOT1.0_'.padEnd(140, 'LongSignedMessageId');
  const rawA = 'OPENID_LONG_MEMBER_A_0000000000000001';
  const rawB = 'OPENID_LONG_MEMBER_B_0000000000000002';
  const signedImage = 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=VERY_LONG_SIGNED_VALUE&rkey=SECRET';
  const signedFile = 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=VERY_LONG_SIGNED_FILE&rkey=SECRET2';
  const rows: ChannelMessageView[] = Array.from({ length: 20 }, (_, i) => ({
    sid: rawSid, channel: 'qq-official', chatType: 'group', chatId: 'GROUP_LONG_RAW_ID_000000000000000001',
    person: i < 3 || i % 2 === 0 ? rawA : rawB, nickname: i % 2 === 0 ? '小林' : '小王',
    text: `第 ${i + 1} 条消息`, messageId: `${longMsg}${i}`, msgSeq: i + 1, seq: 100 + i,
    ts: new Date(Date.UTC(2026, 11, 23, 1, 0, i)).toISOString(),
    attachments: i === 0
      ? [{ type: 'image/png', url: signedImage, name: 'photo.png' }, { type: 'application/pdf', url: signedFile, name: 'sample.pdf' }]
      : i === 2 ? [{ type: 'image/jpeg', url: `${signedImage}&i=2` }] : undefined,
  }));
  refs.registerSession({ channel: 'qq-official', chatType: 'group', chatId: 'GROUP_LONG_RAW_ID_000000000000000001', account: 'ACCT1' });
  const tk = createAdminTools({
    dataDir: dir, timers: new TimerStore(null), emit: rec.emit as never, shortRefs: refs,
    shortRefAccount: () => 'ACCT1', timezone: 'Asia/Shanghai',
    channelReader: async (sid) => sid === rawSid ? rows : [],
    resolvePersonName: (person) => person === rawA ? '小林' : person === rawB ? '小林' : null,
  });
  const tool = tk.byName('read_channel');

  // 1) 查成员：短 sid 即可；短消息/成员/附件引用齐全，原始长串不出现。
  const lookup = await tool.handler({ sid: 's1', member_ids: true, limit: 20 }, CTX);
  assert.equal(lookup.isError, undefined, lookup.content);
  assert.match(lookup.content, /^s1 · QQ 官方 Bot API · 群聊\n最近 \d+ 行｜查成员 uN · 不改已读/m);
  assert.match(lookup.content, /小林 u1/);
  assert.match(lookup.content, /小林 u2/);
  assert.match(lookup.content, /\[图片 a1/);
  assert.match(lookup.content, /\[文件 sample\.pdf a2\]/);
  assert.match(lookup.content, /·m1(?!\d)/);
  assert.ok(!lookup.content.includes(rawA) && !lookup.content.includes(rawB));
  assert.ok(!lookup.content.includes('ROBOT1.0_'));
  assert.ok(!lookup.content.includes('multimedia.nt.qq.com.cn'));
  assert.equal(lookup.content.includes('user_id='), false);
  assert.equal(rec.events.filter((e) => e.type === 'channel/read').length, 0, 'member_ids 查询不得写 channel/read');

  // 2) 普通阅读（用短 sid）：仍按原规则写已读，事件与缓存保留真实 sid；
  const normal = await tool.handler({ sid: 's1', limit: 20 }, CTX);
  assert.equal(normal.isError, undefined, normal.content);
  assert.match(normal.content, /^s1 · QQ 官方 Bot API · 群聊\n首次读取｜本页 \d+ 行/m);
  assert.equal(normal.content.includes('小林 u1'), false, '未要求 member_ids 时应省略成员标记');
  const marks = rec.events.filter((e) => e.type === 'channel/read') as Array<{ data: { sid: string; upToSeq: number } }>;
  assert.equal(marks.length, 1);
  assert.deepEqual(marks[0]!.data, { sid: rawSid, upToSeq: 20, upToEventSeq: 119 });

  // 3) 原始长 sid 仍兼容，并得到同一个短会话引用。
  const legacy = await tool.handler({ sid: rawSid, before: 200, limit: 5 }, CTX);
  assert.equal(legacy.isError, undefined, legacy.content);
  assert.match(legacy.content, /^s1 · QQ 官方 Bot API · 群聊\n历史 \d+ 行｜不改已读/m);

  // 同一批 20 条脱敏数据的模型回执：短引用版严格更短，且不再出现长 ID/签名 URL。
  const legacyKit = createAdminTools({
    dataDir: dir, timers: new TimerStore(null), emit: () => {}, timezone: 'Asia/Shanghai',
    channelReader: async (sid) => sid === rawSid ? rows : [],
    resolvePersonName: (person) => person === rawA ? '小林' : person === rawB ? '小林' : null,
    qqGroupRecall: true,
  });
  const legacyRead = await legacyKit.byName('read_channel').handler({ sid: rawSid, member_ids: true, limit: 20 }, CTX);
  assert.equal(legacyRead.isError, undefined, legacyRead.content);
  assert.ok(lookup.content.length < legacyRead.content.length * 0.7,
    `短引用回执应显著变短：${lookup.content.length} vs ${legacyRead.content.length}`);
});

test('群管理 command 只用短引用解析到原始平台参数，跨群/错类型/重启均有明确结果', async (t) => {
  const dir = tempDir(t);
  const refs = new ShortRefs({ dataDir: dir });
  const g1 = { channel: 'qq-official', account: 'ACCT1', chatType: 'group', chatId: 'GROUP1' };
  const g2 = { channel: 'qq-official', account: 'ACCT1', chatType: 'group', chatId: 'GROUP2' };
  const sid = refs.registerSession(g1);
  refs.registerSession(g2);
  const uA = refs.registerMember({ ...g1, raw: 'RAW_MEMBER_A' });
  const uOtherGroup = refs.registerMember({ ...g2, raw: 'RAW_MEMBER_A' });
  const m1 = refs.registerMessage({ ...g1, raw: 'ROBOT_LONG_MSG+/=' });
  const calls: Array<{ group: string; path: string; method: string; body?: unknown }> = [];
  let reply: unknown = null;
  const adapter = officialActions({
    name: 'qq-official', selfIds: () => ['ACCT1'],
    snapshot: () => ({ gateway: { connected: true, reconnectAttempts: 0 } }),
    async requestGroup(group, path, method, body, authorize) {
      authorize();
      calls.push({ group, path, method, body });
      return { status: 200, text: '', body: reply };
    },
  }, undefined, () => {}, refs);
  const registry = new CommandRegistry();
  for (const def of channelCommands([adapter], {
    policy: () => ({ blocked: false, blockedBy: null, proactive: true, reply: 'legacy', relationship: true, overrides: {}, adapter: {} }),
  }, async (value) => {
    const parsed = value.startsWith('qq:') ? { channel: 'qq-official', kind: value.split(':')[1]!, chatId: value.split(':')[2]! }
      : (() => { const r = refs.resolveSession(value); if (!r.ok) throw new Error(r.reason); return { channel: r.channel, kind: r.chatType, chatId: r.chatId }; })();
    return parsed;
  }, refs)) registry.register(def);
  const run = (id: string, args: Record<string, unknown> = {}) => registry.run(id, { sid, ...args }, { actor: 'agent', origin: 'test' });

  // 查入群申请：回执里是短成员/短申请引用，无原始 openid/申请编号。
  reply = { list: [{ member_openid: 'RAW_REQUEST_MEMBER', join_request_id: 'RAW_JOIN_REQUEST_LONG', apply_at: '2026-12-23' }], next_cursor: 'c1' };
  const requests = await run('group.requests');
  assert.ok(requests.ok, requests.summary);
  assert.ok(!requests.summary.includes('RAW_REQUEST_MEMBER') && !requests.summary.includes('RAW_JOIN_REQUEST_LONG'));
  const reqObj = (JSON.parse(requests.summary) as { list: Array<{ member_openid: string; join_request_id: string }> }).list[0]!;
  assert.match(reqObj.member_openid, /^u\d+$/u);
  assert.match(reqObj.join_request_id, /^r\d+$/u);

  // 审批：只用返回的短成员/短申请引用；平台路径/请求体仍是真实值。
  reply = {};
  const review = await run('group.review', { user_id: reqObj.member_openid, request: reqObj.join_request_id, approve: true });
  assert.ok(review.ok, review.summary);
  assert.equal(calls.at(-1)?.method, 'POST');
  assert.equal(calls.at(-1)?.path, 'approval_join_request/RAW_REQUEST_MEMBER');
  assert.deepEqual(calls.at(-1)?.body, { op: 'approve', join_request_id: 'RAW_JOIN_REQUEST_LONG' });

  // 禁言：短成员 ID 只传原始 member_openid。
  reply = { members: [] };
  const muteStart = calls.length;
  const mute = await run('group.mute', { user_id: uA, duration: 60 });
  assert.ok(mute.ok, mute.summary);
  assert.equal(calls.length, muteStart + 2);
  assert.equal((calls.at(-1)?.body as { members: Array<{ member_openid: string }> }).members[0]!.member_openid, 'RAW_MEMBER_A');

  // 撤回：短消息引用还原成真实平台 ID。
  reply = {};
  const recall = await run('message.recall', { message_id: m1 });
  assert.ok(recall.ok, recall.summary);
  assert.equal(calls.at(-1)?.method, 'DELETE');
  assert.equal(calls.at(-1)?.path, 'messages/ROBOT_LONG_MSG%2B%2F%3D');

  // 跨群、错类型、未知引用：都在调用适配器前拒绝，零平台副作用。
  const before = calls.length;
  const mismatchedRequest = refs.registerRequest({ ...g1, raw: 'RAW_OTHER_JOIN_REQUEST', memberRaw: 'RAW_OTHER_MEMBER' });
  for (const [id, args] of [
    ['group.mute', { user_id: uOtherGroup, duration: 60 }],
    ['group.mute', { user_id: m1, duration: 60 }],
    ['message.recall', { message_id: uA }],
    ['group.mute', { user_id: 'u999', duration: 60 }],
    ['message.recall', { message_id: 'm999' }],
    ['group.review', { user_id: uA, request: mismatchedRequest, approve: true }],
  ] as const) {
    const bad = await run(id, args);
    assert.equal(bad.ok, false, `${id} ${JSON.stringify(args)}`);
  }
  assert.equal(calls.length, before, '被拒的短引用不得发出任何平台请求');

  // 重启：新建注册表/适配器/命令表，旧引用继续有效。
  const revived = new ShortRefs({ dataDir: dir });
  const adapter2 = officialActions({
    name: 'qq-official', selfIds: () => ['ACCT1'],
    snapshot: () => ({ gateway: { connected: true, reconnectAttempts: 0 } }),
    async requestGroup(group, path, method, body, authorize) {
      authorize(); calls.push({ group, path, method, body });
      return { status: 200, text: '', body: method === 'GET' ? { members: [] } : {} };
    },
  }, undefined, () => {}, revived);
  const registry2 = new CommandRegistry();
  for (const def of channelCommands([adapter2], {
    policy: () => ({ blocked: false, blockedBy: null, proactive: true, reply: 'legacy', relationship: true, overrides: {}, adapter: {} }),
  }, async () => ({ channel: 'qq-official', kind: 'group', chatId: 'GROUP1' }), revived)) registry2.register(def);
  const afterRestart = await registry2.run('group.mute', { sid, user_id: uA, duration: 0 }, { actor: 'agent', origin: 'test' });
  assert.ok(afterRestart.ok, afterRestart.summary);
  const post = calls.at(-1)?.body as { members: Array<{ member_openid: string; op: string }> };
  assert.equal(post.members[0]!.member_openid, 'RAW_MEMBER_A');
  assert.equal(post.members[0]!.op, 'del');
});

test('附件短引用 aN 可直接下载和取作识图文件，过期或错类型拒绝', async (t) => {
  const dir = tempDir(t);
  const workspace = tempDir(t);
  let now = 5_000_000;
  const refs = new ShortRefs({ dataDir: dir, now: () => now, attachmentTtlMs: 60_000 });
  const imageBytes = Buffer.from('89504e470d0a1a0a0000000d49484452fake-png-body', 'hex');
  let hits = 0;
  const server = createServer((_req, res) => {
    hits += 1;
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(imageBytes.length) });
    res.end(imageBytes);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/signed.png`;
  const g1 = { channel: 'qq-official', account: 'ACCT1', chatType: 'group', chatId: 'GROUP1' };
  const alias = refs.registerAttachment({ ...g1, raw: url, messageId: 'RAW_MSG', index: 0, url, name: 'pic.png' });
  assert.equal(alias, 'a1');

  const download = createNetTools({
    allowedHosts: ['127.0.0.1'], enableDownload: true,
    resolveShortUrl: (ref) => {
      const r = refs.resolveAttachment(ref);
      if (!r.ok) return { ok: false, reason: r.reason };
      return r.url === undefined ? { ok: false, reason: '没有地址' } : { ok: true, url: r.url };
    },
  }).find((tool) => tool.name === 'http_download')!;
  const ctx = { ...CTX, workspaceRoot: workspace };
  const downloaded = await download.handler({ url: alias, dest_path: 'downloads/short.png' }, ctx);
  assert.equal(downloaded.isError, undefined, downloaded.content);
  assert.deepEqual(readFileSync(join(workspace, 'downloads', 'short.png')), imageBytes);
  assert.match(downloaded.content, new RegExp(`\\[来源\\] ${url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'u'));

  const fetched = await fetchShortAttachmentFile(refs, dir, alias, ctx, { allowedHosts: ['127.0.0.1'] });
  assert.equal(fetched.ok, true, fetched.ok ? '' : fetched.reason);
  if (fetched.ok) {
    assert.deepEqual(readFileSync(fetched.path), imageBytes);
    assert.equal(fetched.path.endsWith('a1.png'), true);
  }
  assert.equal(hits, 2);

  now += 60_001;
  const before = hits;
  const expired = await download.handler({ url: alias, dest_path: 'downloads/late.png' }, ctx);
  assert.equal(expired.isError, true);
  assert.match(expired.content, /已过期/u);
  const expiredVision = await fetchShortAttachmentFile(refs, dir, alias, ctx, { allowedHosts: ['127.0.0.1'] });
  assert.equal(expiredVision.ok, false);
  assert.match(expiredVision.ok ? '' : expiredVision.reason, /已过期/u);
  assert.equal(hits, before, '过期引用不得再访问网络');
  const wrong = await download.handler({ url: 'm1', dest_path: 'downloads/wrong.png' }, ctx);
  assert.equal(wrong.isError, true);
});

test('send_media 回执用短会话 sid 与短消息 id，而平台仍收到真实目标', async (t) => {
  const dir = tempDir(t);
  const refs = new ShortRefs({ dataDir: dir });
  const g1 = { channel: 'qq-official', account: 'ACCT1', chatType: 'group', chatId: 'RAW_TARGET_GROUP_00000000000000001' };
  const sid = refs.registerSession(g1);
  const calls: unknown[] = [];
  const tk = createAdminTools({
    dataDir: dir, timers: new TimerStore(null), emit: () => {}, shortRefs: refs, shortRefAccount: () => 'ACCT1',
    mediaPoster: {
      async post(target, media) {
        calls.push({ target, media });
        return { ok: true, messageId: 'RAW_SENT_MESSAGE_ID_00000000000000000001' };
      },
    },
  });
  const out = await tk.byName('send_media').handler({
    to: sid, url: 'https://example.invalid/a.png', kind: 'image',
  }, CTX);
  assert.equal(out.isError, undefined, out.content);
  assert.match(out.content, /已发往 s1/u);
  assert.match(out.content, /id=·m1(?:\s|$)/u);
  assert.ok(!out.content.includes('RAW_TARGET_GROUP'));
  assert.ok(!out.content.includes('RAW_SENT_MESSAGE'));
  const sent = calls[0] as { target: { url: string } };
  assert.equal(sent.target.url, 'qq:group:RAW_TARGET_GROUP_00000000000000001');
  assert.deepEqual(refs.resolveMessage('m1', { channel: 'qq-official', chatType: 'group', chatId: g1.chatId, account: 'ACCT1' }),
    { ok: true, raw: 'RAW_SENT_MESSAGE_ID_00000000000000000001', alias: 'm1',
      record: (refs.resolveMessage('m1', { channel: 'qq-official', chatType: 'group', chatId: g1.chatId, account: 'ACCT1' }) as { record: unknown }).record });
});

test('speak 接受短会话引用：投递目标与打断判定都用还原后的原始 sid', async (t) => {
  const dir = tempDir(t);
  const refs = new ShortRefs({ dataDir: dir });
  const g1 = { channel: 'qq-official', chatType: 'group', chatId: 'RAW_TARGET_GROUP_00000000000000001', account: 'ACCT1' };
  const sid = refs.registerSession(g1);
  const posted: string[] = [];
  const tk = createAdminTools({
    dataDir: dir, timers: new TimerStore(null), emit: () => {}, shortRefs: refs, shortRefAccount: () => 'ACCT1',
    speakTyping: { typingEffect: false, charsPerMinute: 90 },
    replyPoster: {
      async post(target, text) {
        posted.push(`${target.url}|${text}`);
        return { ok: true, status: 200 };
      },
    },
  });
  const sent = await tk.byName('speak').handler({ to: sid, text: '在呢' }, CTX);
  assert.equal(sent.isError, undefined, sent.content);
  assert.deepEqual(posted, ['qq:group:RAW_TARGET_GROUP_00000000000000001|在呢']);

  // 打断判定按会话身份匹配：传短引用时必须改用还原后的规范 sid，不能把 's1' 丢给 pendingSpeakInput。
  const checkedTargets: string[] = [];
  let deferred = false;
  const interrupted = await tk.byName('speak').handler({ to: sid, text: '这一句会被打断' }, {
    ...CTX, turn: 2,
    newUserInput: (raw) => {
      checkedTargets.push(raw);
      return { wakeSeq: 9, text: '补充一句' };
    },
    deferTurn: () => { deferred = true; },
  });
  assert.ok(checkedTargets.length >= 1);
  assert.ok(checkedTargets.every((value) => value === 'qq:group:RAW_TARGET_GROUP_00000000000000001'),
    `打断判定收到的是短引用而不是规范 sid：${JSON.stringify(checkedTargets)}`);
  assert.equal(deferred, true);
  assert.match(interrupted.content, /发言被打断/u, interrupted.content);
  assert.deepEqual(posted, ['qq:group:RAW_TARGET_GROUP_00000000000000001|在呢'], '被打断的那句不得投递');
});

test('GreyHarbor 短会话引用还原为 greyharbor: 回投地址，不会被当作 QQ 官方目标', async (t) => {
  const dir = tempDir(t);
  const refs = new ShortRefs({ dataDir: dir });
  const sid = refs.registerSession({ channel: 'greyharbor', chatType: 'group', chatId: 'LOCATION_1' });
  assert.equal(sid, 's1');
  const wake = {
    channel: 'greyharbor', chatType: 'group' as const, chatId: 'LOCATION_1', person: 'CHARACTER_1',
    text: '有人来了', messageId: 'GH_TRIGGER', msgSeq: 1,
  };
  const posts: Array<{ url: string; msgId?: string; text: string }> = [];
  const mediaTargets: Array<{ url: string; msgId?: string }> = [];
  const tk = createAdminTools({
    dataDir: dir, timers: new TimerStore(null), emit: () => {}, shortRefs: refs,
    currentWakeChannel: () => wake,
    speakTyping: { typingEffect: false, charsPerMinute: 90 },
    replyPoster: {
      async post(target, text) {
        posts.push({ url: target.url, ...(target.msgId === undefined ? {} : { msgId: target.msgId }), text });
        return { ok: true, status: 200, messageId: 'GH_SENT' };
      },
    },
    mediaPoster: {
      async post(target) {
        mediaTargets.push({ url: target.url, ...(target.msgId === undefined ? {} : { msgId: target.msgId }) });
        return { ok: true, messageId: 'GH_MEDIA' };
      },
    },
  });
  const spoke = await tk.byName('speak').handler({ to: sid, text: '来了' }, CTX);
  assert.equal(spoke.isError, undefined, spoke.content);
  assert.equal(posts[0]?.url, 'greyharbor:group:LOCATION_1');
  assert.equal(posts[0]?.msgId, 'GH_TRIGGER', '同一轮回投也应识别为当前会话的被动回复');

  const report = await tk.byName('report').handler({ to: sid, text: '到访记录：一切正常。' }, CTX);
  assert.equal(report.isError, undefined, report.content);
  assert.equal(posts[1]?.url, 'greyharbor:group:LOCATION_1');

  const media = await tk.byName('send_media').handler({ to: sid, url: 'https://example.invalid/a.png', kind: 'image' }, CTX);
  assert.equal(media.isError, undefined, media.content);
  assert.equal(mediaTargets[0]?.url, 'greyharbor:group:LOCATION_1');
  assert.equal(mediaTargets[0]?.msgId, 'GH_TRIGGER');
});

test('外部唤醒与联络地址渲染使用短引用、不重复原始长串', () => {
  const personal = renderExternalEvent({
    channel: 'qq-official', chatType: 'group', chatId: 'RAW_GROUP', person: 'RAW_OPENID_LONG_00000000000000000001',
    text: '收到', messageId: 'RAW_MESSAGE_LONG_0000000000000001', msgSeq: 7,
    attachments: [
      { type: 'image/png', url: 'https://signed.example.invalid/image?rkey=SECRET', name: '图片.png' },
      { type: 'application/pdf', url: 'https://signed.example.invalid/file?rkey=SECRET2', name: 'sample.pdf' },
    ],
  }, {
    sid: 's12', sessionLabel: '群聊', personLabel: '小林', personRef: 'u7', messageRef: 'm81', attachmentRefs: ['a21', 'a22'],
  });
  assert.match(personal, /sid=s12/u);
  assert.match(personal, /person=小林 u7/u);
  assert.match(personal, /msg=m81#7/u);
  assert.match(personal, /\[图片 图片\.png a21\]/u);
  assert.match(personal, /\[文件 sample\.pdf a22\]/u);
  for (const raw of ['RAW_GROUP', 'RAW_OPENID_LONG', 'RAW_MESSAGE_LONG', 'signed.example.invalid', 'rkey']) {
    assert.equal(personal.includes(raw), false, `唤醒不应泄露 ${raw}`);
  }
  const note = renderContactNote({
    qqOfficial: true, onebot: false, alertWebhook: false,
    wakeChannel: { channel: 'qq-official', chatType: 'group', chatId: 'RAW_GROUP', shortSid: 's12' },
    sessions: [{
      sid: 'qq:group:RAW_GROUP', shortSid: 's12', channel: 'qq-official', chatType: 'group', chatId: 'RAW_GROUP',
      person: 'RAW_OPENID_LONG_00000000000000000001', lastText: '', lastSeenAt: '2026-12-23T01:00:00.000Z',
      messages: 1, label: '群聊', readUpToSeq: 0, unread: 1,
    }],
    wakeMessage: {
      channel: 'qq-official', chatType: 'group', chatId: 'RAW_GROUP', person: 'RAW_OPENID_LONG_00000000000000000001',
      shortSid: 's12', shortPerson: 'u7', mentionsMe: true, isNew: true,
    },
    personNameOf: () => '小林',
  }, { timezone: 'Asia/Shanghai', nowMs: Date.parse('2026-12-23T01:01:00.000Z'), withMention: false });
  assert.match(note, /sid s12/u);
  assert.match(note, /sid s12/u);
  assert.ok(!note.includes('RAW_GROUP'));
  assert.ok(!note.includes('RAW_OPENID_LONG'));
});

test('真 RealLoop 链路：外部唤醒与首步此刻层都使用短引用，原始长串不进模型请求', async (t) => {
  const refDir = tempDir(t);
  const refs = new ShortRefs({ dataDir: refDir });
  const rig = await makeRealWakeRig({
    externalConversations: true, shortRefs: refs, shortRefAccount: () => 'ACCT1',
    stream: [{ text: '', toolCalls: [] }],
  });
  t.after(() => rig.dispose());
  const rawGroup = 'RAW_GROUP_LONG_00000000000000000000000001';
  const rawPerson = 'RAW_OPENID_LONG_00000000000000000000000002';
  const rawMessage = 'RAW_MESSAGE_LONG_00000000000000000000000003';
  const rawSecond = 'RAW_MESSAGE_LONG_00000000000000000000000004';
  rig.append('wake/channel', {
    channel: 'qq-official', chatType: 'group', chatId: rawGroup, person: rawPerson,
    text: '你好', messageId: rawMessage, msgSeq: 1, mentionsMe: false,
    attachments: [{ type: 'image/png', name: '图片.png', url: 'https://signed.example.invalid/x?rkey=SECRET' }],
  });
  rig.append('wake/channel', {
    channel: 'qq-official', chatType: 'group', chatId: rawGroup, person: rawPerson,
    text: '补充一条', messageId: rawSecond, msgSeq: 2,
  });
  await rig.tick();
  const heavy = rig.requests.filter((item) => item.lane === 'heavy');
  assert.ok(heavy.length >= 1, '这一拍应发出模型请求');
  const body = JSON.stringify(heavy[0]!.request);
  assert.match(body, /sid s1/u);
  const wake = heavy[0]!.request.input.map((item) => JSON.stringify(item)).find((text) => text.includes('[external_event')) ?? '';
  assert.ok(wake !== '', '外部唤醒应进入请求');
  assert.match(wake, /sid=s1/u);
  assert.match(wake, /person=.*u1/u);
  assert.match(wake, /msg=m1#1/u);
  assert.match(wake, /msg=m2#2/u);
  assert.match(wake, /图片\.png a1/u);
  for (const raw of [rawGroup, rawPerson, rawMessage, rawSecond, 'signed.example.invalid']) {
    assert.equal(wake.includes(raw), false, `唤醒不应泄露 ${raw}`);
    assert.equal(body.includes(raw), false, `模型请求不应泄露原始长串 ${raw}`);
  }
});

test('session.list / session.show 用短 sid，原始 sid 调用仍兼容', async (t) => {
  const dir = tempDir(t);
  const log = await EventLog.open(join(dir, 'events'));
  t.after(() => log.close());
  const store = new ExternalConversations(log, () => new Date('2026-12-23T01:00:00.000Z'));
  await store.start();
  const seq = log.nextSeq();
  log.append({
    seq, ts: '2026-12-23T01:00:00.000Z', type: 'wake/channel', visibility: 'model',
    data: {
      channel: 'qq-official', chatType: 'group', chatId: 'RAW_GROUP_LONG_00000000000000000001',
      person: 'RAW_PERSON_LONG_00000000000000000002', text: 'hi', messageId: 'RAW_MESSAGE_LONG_00000003', msgSeq: 1,
    },
  } as never, { sync: true });
  const refs = new ShortRefs({ dataDir: dir });
  const registry = createUnifiedCommandRegistry({
    getLoop: () => null, getStatus: () => '', external: store, shortRefs: refs, shortRefAccount: () => 'ACCT1',
  });
  const ctx = { actor: 'agent' as const, origin: 'test' };
  const listed = await registry.run('session.list', {}, ctx);
  assert.ok(listed.ok, listed.summary);
  assert.match(listed.summary, /sid=s1/u);
  assert.ok(!listed.summary.includes('RAW_GROUP_LONG') && !listed.summary.includes('RAW_PERSON_LONG'));
  const shown = await registry.run('session.show', { sid: 's1' }, ctx);
  assert.ok(shown.ok, shown.summary);
  assert.match(shown.summary, /sid=s1/u);
  assert.ok(!shown.summary.includes('RAW_GROUP_LONG'));
  const raw = await registry.run('session.show', { sid: 'qq:group:RAW_GROUP_LONG_00000000000000000001' }, ctx);
  assert.ok(raw.ok, raw.summary);
  assert.match(raw.summary, /sid=s1/u);
  assert.equal((await registry.run('session.show', { sid: 's999' }, ctx)).ok, false);
});

test('附件短引用按账号、当前会话和本轮已读范围校验', async (t) => {
  const dir = tempDir(t);
  const workspace = tempDir(t);
  const refs = new ShortRefs({ dataDir: dir });
  const groupA = { channel: 'qq-official', account: 'ACCT', chatType: 'group', chatId: 'GROUP_A' };
  const groupB = { channel: 'qq-official', account: 'ACCT', chatType: 'group', chatId: 'GROUP_B' };
  refs.registerSession(groupA);
  const sB = refs.registerSession(groupB);
  const localUrl = 'http://127.0.0.1:1/blocked.png';
  const aliasB = refs.registerAttachment({
    ...groupB, raw: localUrl, messageId: 'B_MSG', index: 0, url: localUrl, name: 'blocked.png',
  });
  const oldAccountAlias = refs.registerAttachment({
    ...groupB, account: 'OLD_ACCOUNT', raw: localUrl, messageId: 'OLD_MSG', index: 0, url: localUrl, name: 'blocked.png',
  });
  const tools = await buildToolCatalog({
    dataDir: dir, timers: new TimerStore(null), emit: () => {}, destructiveEnabled: true,
    shortRefs: refs, shortRefAccount: () => 'ACCT',
    currentWakeChannel: () => ({
      channel: 'qq-official', chatType: 'group', chatId: 'GROUP_A', person: 'P_A',
      text: 'hi', messageId: 'A_MSG', msgSeq: 1,
    }),
    channelReader: async (sid) => sid === 'qq:group:GROUP_B' ? [{
      sid: 'qq:group:GROUP_B', channel: 'qq-official', chatType: 'group', chatId: 'GROUP_B',
      person: 'P_B', nickname: '小王', text: '发图', messageId: 'B_MSG', msgSeq: 1, seq: 1,
      ts: '2026-12-23T01:00:00.000Z',
      attachments: [{ type: 'image/png', url: localUrl, name: 'blocked.png' }],
    }] : [],
  });
  const download = tools.find((tool) => tool.name === 'http_download')!;
  const read = tools.find((tool) => tool.name === 'read_channel')!;
  const ctx = { ...CTX, workspaceRoot: workspace, turn: 7 };

  const blocked = await download.handler({ url: aliasB, dest_path: 'blocked.png' }, ctx);
  assert.equal(blocked.isError, true);
  assert.match(blocked.content, /不属于当前会话/u);
  const staleAccount = await download.handler({ url: oldAccountAlias, dest_path: 'old.png' }, ctx);
  assert.equal(staleAccount.isError, true);
  assert.match(staleAccount.content, /不属于当前登录账号/u);

  // 在本轮先 read_channel 另一个会话：它返回的附件短引用本轮可直接下载（随后由网络层正常拦私网）。
  const readOther = await read.handler({ sid: sB }, ctx);
  assert.equal(readOther.isError, undefined, readOther.content);
  assert.match(readOther.content, new RegExp(`\\[图片 ${aliasB}`, 'u'));
  const afterRead = await download.handler({ url: aliasB, dest_path: 'other.png' }, ctx);
  assert.equal(afterRead.isError, true);
  assert.equal(afterRead.content.includes('不属于当前会话'), false, '本轮刚读到的其他会话附件不应被范围校验拦截');
});
