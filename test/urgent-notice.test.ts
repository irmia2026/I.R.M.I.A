import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createNotifier } from '../src/alert/notifier.ts';
import { createUrgentNotice } from '../src/alert/urgent-notice.ts';
import { defaultVisibility } from '../src/log/types.ts';
import { RelationshipBookStore } from '../src/persona/relationship-book.ts';
import type { ReplyPoster, ReplyTarget } from '../src/tools/admin.ts';

function ownerBook(sessions: string[]): string {
  return [
    '---',
    'kind: person',
    'target: 主人',
    'identities:',
    '  - local-owner',
    'sessions:',
    ...sessions.map((sid) => `  - ${sid}`),
    'updated: 2026-12-16',
    'sources: []',
    '---',
    '',
    '## 关系',
    '本机主人。',
    '',
    '## 相处',
    '正常。',
    '',
    '## 约定',
    '- 不打扰。',
    '',
    '## 偏好',
    '无。',
    '',
    '## 近况',
    '无。',
    '',
  ].join('\n');
}

function setup(sessions: string[] = ['local-owner', 'qq:c2c:OWNER_OPENID', 'onebot:c2c:1269541505']) {
  const dataDir = mkdtempSync(join(tmpdir(), 'irmia-urgent-notice-'));
  mkdirSync(join(dataDir, 'persona', 'RELATIONSHIPS'), { recursive: true });
  writeFileSync(join(dataDir, 'persona', 'IDENTITY.md'), '# 我是谁\n\n名字：小七\n', 'utf8');
  writeFileSync(join(dataDir, 'persona', 'RELATIONSHIPS', '主人.md'), ownerBook(sessions), 'utf8');
  const books = new RelationshipBookStore(dataDir);
  const posts: Array<{ target: ReplyTarget; text: string }> = [];
  const poster: ReplyPoster = {
    async post(target, text) {
      posts.push({ target, text });
      return { ok: true, status: 200, messageId: `m${posts.length}` };
    },
  };
  const events: Array<{ type: string; data: Record<string, unknown>; visibility?: string }> = [];
  const notice = createUrgentNotice({
    dataDir,
    relationshipBooks: books,
    replyPoster: poster,
    emit: (type, data, visibility) => events.push({ type, data: data as Record<string, unknown>, ...(visibility === undefined ? {} : { visibility }) }),
    now: () => Date.parse('2026-12-16T00:00:00.000Z'),
  });
  return { dataDir, posts, poster, events, notice, books };
}

test('紧急通知：余额不足发给主人关系本的官 bot c2c（不发 OneBot/local-owner），且 IRMIA 可见', async () => {
  const rig = setup();
  try {
    await rig.notice.onAlertDelivered({
      category: 'budget-exhausted', level: 'critical',
      title: '预算耗尽（任务 token）：已用 1.2万 / 上限 1万',
      body: '请充值或加注后恢复。',
      params: { layer: 'task' },
    }, 'fp-budget');
    assert.equal(rig.posts.length, 1);
    assert.match(rig.posts[0]!.text, /^\[I\.R\.M\.I\.A\]：/u, '固定产品前缀，不用她的名字');
    assert.match(rig.posts[0]!.text, /预算耗尽/u);
    assert.match(rig.posts[0]!.target.url, /OWNER_OPENID/u, '只发给官 bot c2c');
    assert.doesNotMatch(rig.posts[0]!.target.url, /1269541505/u, '不发 OneBot c2c');
    assert.equal(defaultVisibility('notice/sent'), 'internal');
    assert.equal(defaultVisibility('notice/visible'), 'model');
    const sent = rig.events.filter((e) => e.type === 'notice/sent');
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.data['kind'], 'owner-alert');
    assert.equal(sent[0]!.data['targetSid'], 'qq:c2c:OWNER_OPENID');
    assert.equal(sent[0]!.visibility, 'internal');
    const visible = rig.events.filter((e) => e.type === 'notice/visible');
    assert.equal(visible.length, 1);
    assert.equal(visible[0]!.visibility, 'model');
    assert.match(String(visible[0]!.data['text']), /模型余额不足，正在通知主人.*预算耗尽/u);
    assert.equal(visible[0]!.data['ok'], true);
  } finally {
    rmSync(rig.dataDir, { recursive: true, force: true });
  }
});

test('紧急通知：连续失败只发主人、不让 IRMIA 看见；拉黑只发该会话本身（主人/agent 两种 actor）', async () => {
  const rig = setup();
  try {
    await rig.notice.onAlertDelivered({
      category: 'model-failure', level: 'critical',
      title: '模型连续失败 3 次：已暂停唤醒', body: '冷却 5 分钟后自动试探一次。', params: { actual: 3 },
    }, 'fp-fail');
    assert.equal(rig.posts.length, 1);
    assert.equal(rig.events.filter((e) => e.type === 'notice/visible').length, 0, '连续失败不回显给 IRMIA');

    await rig.notice.notifyBlocked({ sid: 'qq:c2c:OWNER_OPENID', actor: 'owner' });
    assert.equal(rig.posts.length, 2);
    assert.equal(rig.posts[1]!.text, '[I.R.M.I.A]：该会话已被主人拉黑，不再接收消息。');
    assert.match(rig.posts[1]!.target.url, /OWNER_OPENID/u);
    await rig.notice.notifyBlocked({ sid: 'onebot:c2c:1269541505', actor: 'agent' });
    assert.equal(rig.posts.length, 3);
    assert.equal(rig.posts[2]!.text, '[I.R.M.I.A]：该会话已被小七拉黑，不再接收消息。');
    assert.match(rig.posts[2]!.target.url, /1269541505/u);
    const blockedEvents = rig.events.filter((e) => e.type === 'notice/sent' && e.data['kind'] === 'blocked-session');
    assert.equal(blockedEvents.length, 2);
    assert.equal(blockedEvents[0]!.data['actor'], '主人');
    assert.equal(blockedEvents[0]!.data['actorKind'], 'owner');
    assert.equal(blockedEvents[1]!.data['actor'], '小七');
    assert.equal(blockedEvents[1]!.data['actorKind'], 'agent');
    assert.equal(blockedEvents[1]!.data['targetKey'], JSON.stringify(['onebot', 'c2c', '1269541505']),
      '拉黑通知要带外部会话 key，才能在对应会话时间线里显示为 outgoing');
    assert.equal(rig.events.filter((e) => e.type === 'notice/visible').length, 0, '拉黑不回显给 IRMIA');
  } finally {
    rmSync(rig.dataDir, { recursive: true, force: true });
  }
});

test('紧急通知：主人关系本只有 OneBot c2c 时退到它；没有主人 c2c 时余额不足仍回显失败', async () => {
  const onebot = setup(['onebot:c2c:1269541505']);
  try {
    await onebot.notice.onAlertDelivered({
      category: 'model-balance', level: 'warn', title: '模型余额不足',
      body: '服务端返回 402：充值后恢复。', params: { code: '402' },
    }, 'fp-balance');
    assert.equal(onebot.posts.length, 1);
    assert.match(onebot.posts[0]!.target.url, /1269541505/u);
    assert.ok(onebot.events.some((e) => e.type === 'notice/visible'));
  } finally {
    rmSync(onebot.dataDir, { recursive: true, force: true });
  }

  const none = setup(['local-owner']);
  try {
    await none.notice.onAlertDelivered({
      category: 'model-balance', level: 'warn', title: '模型余额不足',
      body: '服务端返回 402：充值后恢复。', params: { code: '402' },
    }, 'fp-balance-2');
    assert.equal(none.posts.length, 0);
    const visible = none.events.filter((e) => e.type === 'notice/visible');
    assert.equal(visible.length, 1);
    assert.equal(visible[0]!.data['ok'], false);
    assert.match(String(visible[0]!.data['text']), /未找到主人关系本里的外部 c2c 会话/u);
    const sent = none.events.filter((e) => e.type === 'notice/sent');
    assert.equal(sent[0]!.data['ok'], false);
  } finally {
    rmSync(none.dataDir, { recursive: true, force: true });
  }
});

test('notifier.onDelivered：只有新放行的告警触发一次（同指纹限流不重复）', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'irmia-urgent-notifier-'));
  try {
    const delivered: string[] = [];
    const notifier = createNotifier({
      config: { rateLimitMin: 30 },
      dataDir,
      emit: () => undefined,
      now: () => new Date('2026-12-16T00:00:00.000Z'),
      onDelivered: (input) => { delivered.push(input.category); },
    });
    await notifier.alert({ category: 'model-balance', level: 'warn', title: '模型余额不足', body: '402' });
    await notifier.alert({ category: 'model-balance', level: 'warn', title: '模型余额不足', body: '402' });
    assert.deepEqual(delivered, ['model-balance'], '限流窗口内不重复触发');
    await notifier.alert({ category: 'model-failure', level: 'critical', title: '连续失败', body: '3 次' });
    assert.deepEqual(delivered, ['model-balance', 'model-failure']);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('紧急通知：官 bot 发送失败时自动退到 OneBot c2c 备选（不静默丢）', async () => {
  const rig = setup();
  try {
    const attempts: string[] = [];
    const deltas: Array<{ text: string; target: ReplyTarget }> = [];
    const notice = createUrgentNotice({
      dataDir: rig.dataDir,
      relationshipBooks: rig.books,
      replyPoster: {
        async post(target, text) {
          attempts.push(target.url);
          if (target.url.includes('OWNER_OPENID')) return { ok: false, reason: 'qq official 主动消息被拒' };
          deltas.push({ text, target });
          return { ok: true, status: 200 };
        },
      },
      emit: (type, data, visibility) => rig.events.push({ type, data: data as Record<string, unknown>, ...(visibility === undefined ? {} : { visibility }) }),
      now: () => Date.parse('2026-12-16T00:00:00.000Z'),
    });
    await notice.onAlertDelivered({
      category: 'model-balance', level: 'warn', title: '模型余额不足', body: 'HTTP 402', params: { code: '402' },
    }, 'fp-fallback');
    assert.equal(attempts.length, 2, '先试官 bot，失败后再试 OneBot');
    assert.match(attempts[0]!, /OWNER_OPENID/u);
    assert.match(attempts[1]!, /1269541505/u);
    assert.equal(deltas.length, 1);
    assert.match(deltas[0]!.text, /^\[I\.R\.M\.I\.A\]：/u);
    const visible = rig.events.filter((e) => e.type === 'notice/visible').at(-1);
    assert.equal(visible?.data['ok'], true);
    assert.match(String(visible?.data['text']), /模型余额不足，正在通知主人/u);
  } finally {
    rmSync(rig.dataDir, { recursive: true, force: true });
  }
});
