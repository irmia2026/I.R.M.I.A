import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import test, { type TestContext } from 'node:test';

import { createWorkspaceMediaPoster } from '../src/channel/media-poster.ts';
import { QqOfficialChannel } from '../src/channel/qq-official.ts';
import { ShortRefs } from '../src/channel/short-refs.ts';
import { defaultConfig } from '../src/config/config.ts';
import { StickerRuntime } from '../src/stickers/runtime.ts';
import { withStickerSpeak } from '../src/stickers/speak.ts';
import { StickerStore } from '../src/stickers/store.ts';
import { STICKER_TAGS } from '../src/stickers/types.ts';
import type { MediaPoster, MediaRequest, ReplyOutcome } from '../src/tools/admin.js';
import type { WakeChannel } from '../src/log/types.ts';
import { okResult, type ToolDefinition } from '../src/tools/types.ts';
import { pngBytes } from './helpers/sticker-fixtures.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

function rig(t: TestContext, options: {
  mediaFail?: boolean; mediaPoster?: (dir: string) => MediaPoster; shortRefs?: boolean;
  current?: WakeChannel['data'];
} = {}) {
  const dir = tempDirSync('irmia-sticker-speak-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new StickerStore(dir, () => new Date('2026-10-31T04:00:00.000Z'));
  store.init();
  const imported = store.importSticker({ bytes: pngBytes(), mime: 'image/png', source: 'owner' });
  store.applyTagging(imported.entry.id, { tags: ['开心'], intensity: 'obvious', confidence: 1, note: '' }, true);
  const calls: string[] = [];
  const posts: Array<{ url: string; msgId?: string; media: MediaRequest }> = [];
  const events: Array<{ type: string; data: unknown }> = [];
  const runtime = new StickerRuntime({
    store,
    config: () => {
      const config = defaultConfig(dir);
      if (options.current?.channel === 'qq-official') config.channels.qqOfficial.stickers = true;
      return config;
    },
    affect: () => initialAffectForTest(),
    mediaPoster: options.mediaPoster?.(dir) ?? {
      post: async (target, media) => {
        posts.push({ url: target.url, ...(target.msgId === undefined ? {} : { msgId: target.msgId }), media });
        if (options.mediaFail === true) return { ok: false, reason: '测试：媒体投递失败' } as ReplyOutcome;
        return { ok: true, messageId: 'm1' } as ReplyOutcome;
      },
    },
    emit: (type, data) => events.push({ type, data }),
    random: () => 0,
  });
  const base: ToolDefinition = {
    name: 'speak',
    description: '跟人说话',
    parameters: { type: 'object', properties: {}, required: ['text'] },
    handler: async (args) => {
      calls.push(typeof args['text'] === 'string' ? args['text'] : '');
      return okResult('text-sent');
    },
  };
  const current: WakeChannel['data'] = options.current ?? {
    channel: 'onebot', chatType: 'c2c' as const, chatId: 'owner', person: 'owner',
    text: '', messageId: 'm0', msgSeq: 1,
  };
  const refs = options.shortRefs === true ? new ShortRefs({ dataDir: dir }) : null;
  const tool = withStickerSpeak(base, runtime, () => current, refs);
  const shortSid = refs?.registerSession({ channel: current.channel, chatType: current.chatType, chatId: current.chatId });
  return { tool, calls, posts, events, runtime, id: imported.entry.id, shortSid };
}

function initialAffectForTest() {
  return {
    version: 3 as const,
    atMs: 0,
    mood: { valence: 0.2, arousal: 0.35 },
    emotions: { joy: 0, distress: 0, concern: 0, irritation: 0, warmth: 0, shyness: 0 },
    evaluated: { version: 1 as const, chunks: [] },
    causes: [],
  };
}

test('speak schema：纯贴纸可省 text，但 to 始终必填', (t) => {
  const { tool } = rig(t);
  assert.deepEqual(tool.parameters.required, ['to']);
  assert.deepEqual(tool.parameters.properties['sticker']?.['enum'], STICKER_TAGS);
  assert.deepEqual(tool.parameters.properties['stickerPos']?.['enum'], ['after', 'before', 'only']);
  assert.match(tool.description, /sticker/u);
});

test('speak 贴纸分支缺 to：文字与图都不发', async (t) => {
  const { tool, calls, posts } = rig(t);
  for (const args of [
    { text: '在呢', sticker: '开心' },
    { sticker: '开心', stickerPos: 'only' },
    { text: '在呢', sticker: '开心', to: '  ' },
  ]) {
    const result = await tool.handler(args, { turn: 1 });
    assert.equal(result.isError, true, result.content);
    assert.match(result.content, /to/u);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(posts, []);
});

test('speak after：先发文字再发图', async (t) => {
  const { tool, calls, posts, events, id } = rig(t);
  await tool.handler({ to: 'onebot:c2c:owner', text: '在呢', sticker: '开心' }, { turn: 1 });
  assert.deepEqual(calls, ['在呢']);
  assert.equal(posts.length, 1);
  assert.equal(posts[0]?.media.fileType, 1);
  assert.equal(posts[0]?.url, 'onebot:c2c:owner');
  assert.ok(events.some((event) => event.type === 'sticker/sent' && (event.data as { stickerId: string }).stickerId === id));
});

test('speak 短会话引用 sN：after / before / only 都能投递到真实目标，不再误报 channel-unsupported', async (t) => {
  for (const stickerPos of ['after', 'before', 'only'] as const) {
    await t.test(stickerPos, async (sub) => {
      const { tool, calls, posts, events, shortSid } = rig(sub, { shortRefs: true });
      assert.equal(shortSid, 's1');
      const checkedTargets: string[] = [];
      const result = await tool.handler({
        to: shortSid, text: stickerPos === 'only' ? '' : '在呢', sticker: '开心', stickerPos,
      }, { turn: 1, newUserInput: (sid) => { checkedTargets.push(sid); return null; } });
      assert.notEqual(result.isError, true, result.content);
      assert.equal(posts.length, 1, `${stickerPos} 应发出一张贴纸`);
      assert.equal(posts[0]?.url, 'onebot:c2c:owner', '短引用必须解析回原始会话目标');
      assert.equal(calls.length, stickerPos === 'only' ? 0 : 1);
      assert.ok(checkedTargets.length >= 1 && checkedTargets.every((sid) => sid === 'onebot:c2c:owner'),
        `打断判定也必须用短引用还原后的规范 sid：${JSON.stringify(checkedTargets)}`);
      assert.ok(events.some((event) => event.type === 'sticker/sent'));
      assert.equal(events.some((event) => event.type === 'sticker/skipped'
        && (event.data as { reason?: string }).reason === 'channel-unsupported'), false);
    });
  }
});

test('speak 短会话引用 sN：打断判定用规范 sid，新输入到来时置前/纯贴纸都让位', async (t) => {
  for (const args of [{ stickerPos: 'only', text: '' }, { stickerPos: 'before', text: '待发的文字' }]) {
    await t.test(args.stickerPos, async (sub) => {
      const { tool, calls, posts, shortSid } = rig(sub, { shortRefs: true });
      const checkedTargets: string[] = [];
      let deferred = false;
      const result = await tool.handler({ to: shortSid, sticker: '开心', ...args }, {
        turn: 1,
        newUserInput: (sid) => {
          checkedTargets.push(sid);
          return { wakeSeq: 4, text: '补充一句' };
        },
        deferTurn: () => { deferred = true; },
      });
      assert.equal(deferred, true);
      assert.deepEqual(checkedTargets, ['onebot:c2c:owner']);
      assert.match(result.content, /发言被打断/u, result.content);
      assert.deepEqual(calls, []);
      assert.deepEqual(posts, []);
    });
  }
});

test('speak 贴纸回本轮会话沿用被动回复 msgId；发往别的群不带 msgId', async (t) => {
  const { tool, posts, shortSid } = rig(t, {
    shortRefs: true,
    current: {
      channel: 'qq-official', chatType: 'group', chatId: 'GROUP_A', person: 'OPENID_A',
      text: '', messageId: 'TRIGGER_MSG', msgSeq: 5,
    },
  });
  const atCurrent = await tool.handler({ to: shortSid, text: '在呢', sticker: '开心' }, { turn: 1 });
  assert.notEqual(atCurrent.isError, true, atCurrent.content);
  assert.equal(posts[0]?.url, 'qq:group:GROUP_A');
  assert.equal(posts[0]?.msgId, 'TRIGGER_MSG', 'QQ 官方群回复贴纸必须沿用当前消息的 msg_id，走被动回复');

  const otherRig = rig(t, {
    current: {
      channel: 'qq-official', chatType: 'group', chatId: 'GROUP_A', person: 'OPENID_A',
      text: '', messageId: 'TRIGGER_MSG', msgSeq: 5,
    },
  });
  const other = await otherRig.tool.handler({ to: 'qq:group:GROUP_B', text: '去那边', sticker: '开心' }, { turn: 2 });
  assert.notEqual(other.isError, true, other.content);
  assert.equal(otherRig.posts[0]?.url, 'qq:group:GROUP_B');
  assert.equal(otherRig.posts[0]?.msgId, undefined, '不是本轮会话的主动发送不带 msgId');
});

test('speak before：先发图再发文字', async (t) => {
  const { tool, calls, posts } = rig(t);
  await tool.handler({ to: 'onebot:c2c:owner', text: '在呢', sticker: '开心', stickerPos: 'before' }, { turn: 1 });
  assert.equal(posts.length, 1);
  assert.deepEqual(calls, ['在呢']);
});

test('speak only / 空文本：只发图，成功回执为已投递', async (t) => {
  const { tool, calls, posts } = rig(t);
  const result = await tool.handler({ to: 'onebot:c2c:owner', text: '', sticker: '开心', stickerPos: 'only' }, { turn: 1 });
  assert.equal(calls.length, 0);
  assert.equal(posts.length, 1);
  assert.equal(result.content, '已投递');
  assert.notEqual(result.isError, true);
});

test('speak 的纯表情和置前表情也会给新消息让位', async (t) => {
  const { tool, calls, posts } = rig(t);
  let deferred = false;
  const ctx = { turn: 1, newUserInput: () => ({ wakeSeq: 4, text: '补充一句' }),
    deferTurn: () => { deferred = true; } };
  for (const args of [{ stickerPos: 'only' }, { stickerPos: 'before', text: '待发的文字' }]) {
    deferred = false;
    const result = await tool.handler({ to: 'onebot:c2c:owner', sticker: '开心', ...args }, ctx);
    assert.equal(deferred, true);
    assert.match(result.content, /发言被打断/);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(posts, []);
});

test('speak 发出文字后收到新消息，跳过尾随表情', async (t) => {
  const { tool, calls, posts } = rig(t);
  let deferred = false;
  const result = await tool.handler({ to: 'onebot:c2c:owner', sticker: '开心', text: '在呢' }, {
    turn: 1, newUserInput: () => calls.length === 0 ? null : { wakeSeq: 4, text: '补充一句' },
    deferTurn: () => { deferred = true; },
  });
  assert.equal(deferred, true);
  assert.equal(result.content, 'text-sent');
  assert.deepEqual(calls, ['在呢']);
  assert.deepEqual(posts, []);
});

test('QQ 表情上传期间收到插话，上传成功也不发出表情消息', async (t) => {
  for (const stickerPos of ['only', 'before', 'after']) {
    await t.test(stickerPos, async (sub) => {
      const requests: string[] = [];
      let interrupted = false;
      let deferred = false;
      const channel = new QqOfficialChannel({
        appId: 'app', clientSecret: 'secret', log: { info: () => {}, warn: () => {} },
        http: async ({ url }) => {
          if (url.includes('getAppAccessToken')) {
            return { status: 200, text: '', body: { access_token: 'access', expires_in: '7200' } };
          }
          requests.push(new URL(url).pathname);
          if (url.endsWith('/files')) {
            interrupted = true;
            return { status: 200, text: '', body: { file_info: 'upload', ttl: 300 } };
          }
          return { status: 200, text: '', body: { id: 'sent' } };
        },
      });
      const { tool, calls, events } = rig(sub, {
        mediaPoster: dir => createWorkspaceMediaPoster({ dataDir: dir, channels: new Map([[channel.name, channel]]) }),
      });
      const result = await tool.handler({
        to: 'qq:c2c:owner', sticker: '开心', stickerPos, text: stickerPos === 'only' ? '' : '在呢',
      }, {
        turn: 1, newUserInput: () => interrupted ? { wakeSeq: 4, text: '补充一句' } : null,
        deferTurn: () => { deferred = true; }, isTurnDeferred: () => deferred,
      });
      assert.deepEqual(requests, ['/v2/users/owner/files']);
      assert.equal(deferred, true);
      assert.deepEqual(calls, stickerPos === 'after' ? ['在呢'] : []);
      assert.ok(events.some(event => event.type === 'sticker/skipped'
        && (event.data as { reason: string }).reason === 'interrupted'));
      if (stickerPos !== 'after') assert.match(result.content, /发言被打断/);
    });
  }
});

test('speak 未知标签：文字照发、图跳过并留 unknown-tag，回执不提图', async (t) => {
  const { tool, calls, posts, events } = rig(t);
  const result = await tool.handler({ to: 'onebot:c2c:owner', text: '在呢', sticker: '期待' }, { turn: 1 });
  assert.deepEqual(calls, ['在呢']);
  assert.equal(posts.length, 0);
  assert.ok(events.some((event) => event.type === 'sticker/unknown-tag' && (event.data as { tag: string }).tag === '期待'));
  assert.equal(result.content, 'text-sent');
  assert.equal(result.content.includes('表情包'), false);
});

test('speak 群聊 disabled + 只发图：未投递，不设 isError', async (t) => {
  const { tool, calls, posts } = rig(t);
  const result = await tool.handler({
    sticker: '开心', stickerPos: 'only', to: 'qq:group:123',
  }, { turn: 1 });
  assert.equal(calls.length, 0);
  assert.equal(posts.length, 0);
  assert.notEqual(result.isError, true);
  assert.equal(result.content, '未投递');
});

test('speak 群聊 disabled + 带文字：只返回文字结果', async (t) => {
  const { tool, calls, posts } = rig(t);
  const result = await tool.handler({
    text: '在呢', sticker: '开心', to: 'qq:group:123',
  }, { turn: 1 });
  assert.deepEqual(calls, ['在呢']);
  assert.equal(posts.length, 0);
  assert.notEqual(result.isError, true);
  assert.equal(result.content, 'text-sent');
  assert.equal(result.content.includes('表情包'), false);
});

test('speak 媒体投递失败 + 只发图：未投递', async (t) => {
  const { tool, posts, events } = rig(t, { mediaFail: true });
  const result = await tool.handler({ to: 'onebot:c2c:owner', sticker: '开心', stickerPos: 'only' }, { turn: 1 });
  assert.equal(posts.length, 1, '媒体投递确实尝试过');
  assert.notEqual(result.isError, true);
  assert.equal(result.content, '未投递');
  assert.ok(events.some((event) => event.type === 'sticker/skipped' && (event.data as { reason: string }).reason === 'media-failed'));
});

test('speak 媒体投递失败 + 带文字：只返回文字结果', async (t) => {
  const { tool, calls, posts } = rig(t, { mediaFail: true });
  const result = await tool.handler({ to: 'onebot:c2c:owner', text: '在呢', sticker: '开心' }, { turn: 1 });
  assert.deepEqual(calls, ['在呢']);
  assert.equal(posts.length, 1);
  assert.notEqual(result.isError, true);
  assert.equal(result.content, 'text-sent');
  assert.equal(result.content.includes('表情包'), false);
});

test('speak 标签没有候选：只发图时仍未投递', async (t) => {
  const { tool, posts } = rig(t);
  const result = await tool.handler({ to: 'onebot:c2c:owner', sticker: '难过', stickerPos: 'only' }, { turn: 1 });
  assert.equal(posts.length, 0);
  assert.equal(result.content, '未投递');
});

test('speak 连续 5 次不带 sticker：下一次被动强制补一张', async (t) => {
  const { tool, runtime, posts } = rig(t);
  for (let i = 0; i < 5; i += 1) {
    await tool.handler({ to: 'onebot:c2c:owner', text: `第 ${i + 1} 句` }, { turn: 1 });
  }
  const sent = await runtime.passive({
    turn: 2,
    chatType: 'c2c',
    channel: 'onebot',
    target: { url: 'onebot:c2c:owner', idempotencyKey: 'fallback' },
    toolFailure: false,
  });
  assert.equal(sent, true);
  assert.equal(posts.length, 1);
});

test('speak 同一轮第二次不再发图，文字回执不提图', async (t) => {
  const { tool, calls, posts } = rig(t);
  await tool.handler({ to: 'onebot:c2c:owner', text: '第一句', sticker: '开心' }, { turn: 1 });
  const second = await tool.handler({ to: 'onebot:c2c:owner', text: '第二句', sticker: '开心' }, { turn: 1 });
  assert.deepEqual(calls, ['第一句', '第二句']);
  assert.equal(posts.length, 1);
  assert.equal(second.content, 'text-sent');
  assert.equal(second.content.includes('表情包'), false);
});
