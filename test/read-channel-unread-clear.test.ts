/**
 * 「读一个群之后，该群未读=0；直到又来新消息才重新计数」——`read_channel` 的**退出机制**
 * （src/tools/admin.ts 的 read_channel + src/channel/sessions.ts 的未读折叠）
 *
 * 用户 2026-10-24 报的 bug 原话：
 *   「这个未读要有退出机制。一旦 read_channel 过对应的群聊之后，就不把未读标签取消掉了。
 *     直到再次有未读消息。」
 * 截图（运行情况 → 外部会话）：Astrbot猫娘群 未读 418 · 清漪粉丝群 1151 · 用户的熟人小群 61 ·
 * Alife桌宠交流群 510 · IRMIA框架测试群 392 · 待认群名 26。
 *
 * 查下来的机械原因（真日志 235,585 条 / 1474 次 read_channel 对账）：界面那一栏的未读是
 * `msgSeq > readUpToSeq` 的条数，而 `channel/read` **只有一个分支会写**——"这一屏摆出了东西"。
 * 另外两条她也确实读过了的路一笔都不写：
 *   · **没有新消息**那一条（她刚确认过"这儿没有新东西"，这条确认本身就是已读）；
 *   · **翻页翻到了最新**那一页（翻旧话不该动已读，翻到最新就是读过了）。
 * 已读位不动，界面上的数就停在旧水位上——正是用户看到的"标签不消失"。
 *
 * 这一份钉住四条口径（全部走真链路：真 EventLog → 真 RealLoop 的读取口与会话簿 → 真 read_channel）：
 *   ⓐ 5 条未读 → 默认读一次 → 未读 0 → 又来 2 条 → 未读 2（"再来新消息才重新计数"）
 *   ⓑ 5 条未读 → `before` 翻到更早 → **未读保持不变**（既有设计，别改坏）
 *   ⓒ 没有新消息时读一次 → **未读 0**（2026-10-24 的新口径：确认没有新东西 = 已读）
 *   ⓓ 翻页**翻到最新** → 未读 0（同上；只翻旧话仍然一笔不写，见 ⓑ）
 */

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { defaultConfig } from '../src/config/config.ts';
import { EventLog } from '../src/log/event-log.ts';
import { defaultVisibility, type AppEvent } from '../src/log/types.ts';
import { fold, applyOne } from '../src/state/fold.ts';
import { RealLoop } from '../src/runtime/real-loop.ts';
import { createAdminTools } from '../src/tools/admin.ts';
import { TimerStore } from '../src/wake/timer-store.ts';
import { buildCatalogRegistry } from '../src/tools/catalog.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import type { DsClient } from '../src/model/ds-client.ts';
import type { PersonaAssets } from '../src/persona/loader.ts';
import type { ToolHandlerResult } from '../src/tools/types.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

const TZ = 'Asia/Shanghai';
const SID = 'qq:group:G1';
const BASE = Date.parse('2026-10-24T02:00:00.000Z');

const PERSONA: PersonaAssets = {
  identity: 'IDENTITY',
  constitution: 'CONSTITUTION',
  style: 'STYLE',
  state: 'STATE',
  relationship: null,
  personaHash: 'test-hash',
  isSeed: false,
} as unknown as PersonaAssets;

function fakeDs(): DsClient {
  return {
    modelFor: (): string => 'fake',
    generate: async (): Promise<never> => { throw new Error('这一份用例不该调模型'); },
    stream: async (): Promise<never> => { throw new Error('这一份用例不该调模型'); },
  } as unknown as DsClient;
}

interface Rig {
  /** 落一条通道消息（`msgSeq` = 第 `no` 句，与平台序号同量纲）；`minutes` 决定它在时间轴上的位置 */
  write: (no: number, minutes?: number) => number;
  /** 落一条她自己说出去的话（`speak/sent`） */
  speak: (text: string, callId: string, minutes?: number) => number;
  /** 读一次；`fresh` = 换一个工具实例（模拟重启，内存态全空） */
  read: (args: Record<string, unknown>, opts?: { fresh?: boolean }) => Promise<ToolHandlerResult>;
  /** 这个会话的**未读条数**——会话簿那一份，也是界面 `GET /api/sessions` 给的那个数 */
  unread: () => Promise<number>;
  /** 已读位（会话簿折出来的 `readUpToSeq`） */
  readUpToSeq: () => Promise<number>;
  /** 这个会话到目前为止写下的每一笔 `channel/read` */
  readEvents: () => Array<{ sid: string; upToSeq: number }>;
  /** 第 `no` 句的**真实事件 seq**（翻页游标要用它） */
  seqOf: (no: number) => number;
}

async function makeRig(t: TestContext): Promise<Rig> {
  const dir = tempDirSync('irmia-unread-clear-');
  const log = await EventLog.open(join(dir, 'events'));
  const projection = fold([]);
  const now = (): Date => new Date(BASE);
  t.after(() => {
    log.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const seqs = new Map<number, number>();
  const push = (type: string, data: Record<string, unknown>, minutes: number): number => {
    const seq = log.nextSeq();
    const event = {
      seq,
      ts: new Date(BASE + minutes * 60_000).toISOString(),
      type,
      data,
      visibility: defaultVisibility(type as never),
      origin: 'test/unread-clear',
    } as unknown as AppEvent;
    log.append(event, { sync: true });
    applyOne(projection, event);
    return seq;
  };
  const write: Rig['write'] = (no, minutes = 0) => {
    const seq = push('channel/message', {
      channel: 'qq-official',
      chatType: 'group',
      person: 'OPENID_A',
      chatId: 'G1',
      text: `第 ${no} 句`,
      messageId: `m-${no}`,
      msgSeq: no,
    }, minutes);
    seqs.set(no, seq);
    return seq;
  };
  const speak: Rig['speak'] = (text, callId, minutes = 0) => push('speak/sent', {
    channel: 'reply-url', chars: text.length, sid: SID, text, spokenParts: 1, callId, turn: 7,
  }, minutes);

  const real = new RealLoop({
    log,
    dataDir: dir,
    projection,
    now,
    timezone: TZ,
    ds: fakeDs(),
    registry: new ToolRegistry(),
    persona: PERSONA,
    config: defaultConfig(dir),
    out: () => {},
    pollMs: 3_600_000,
  });
  // 预热（`warmUp` → `collectSessions`）走**真入口**：未读与已读位都是它折出来的
  await real.tickOnce();
  await real.tickOnce();

  const reads: Array<{ sid: string; upToSeq: number }> = [];
  /**
   * 工具的 `emit` —— **照生产那一口来：它同时就是"落库"**（`main.ts` 把 `emit` 接到日志写入）。
   * 只收进数组的话，测的就是空气：会话簿折的是**日志里**那条 `channel/read`。
   */
  const emit = (type: string, data: unknown): void => {
    if (type === 'channel/read') reads.push(data as { sid: string; upToSeq: number });
    const seq = log.nextSeq();
    const event = {
      seq,
      ts: now().toISOString(),
      type,
      data,
      visibility: defaultVisibility(type as never),
      origin: 'test/unread-clear',
    } as unknown as AppEvent;
    log.append(event, { sync: true });
    applyOne(projection, event);
  };
  const toolkit = (): ReturnType<typeof createAdminTools> => createAdminTools({
    timers: new TimerStore(null),
    emit,
    channelReader: async (sid, limit, before, after) => await real.readChannelMessages(sid, limit, before, after),
    channelSpokenReader: async (sid) => await real.readChannelSpoken(sid),
    channelSessions: () => real.sessionRows(),
    mentionMessage: () => null,
    timezone: TZ,
  });
  let tk = toolkit();
  const ctx = {
    callId: 'call_read', turn: 3, step: 1,
    signal: new AbortController().signal, workspaceRoot: dir,
  };
  /** 会话簿那一份（**真入口**：每拍重折；界面 `/api/sessions` 折的是同一份） */
  const row = async (): Promise<{ unread: number; readUpToSeq: number }> => {
    await real.tickOnce();
    const hit = real.sessionRows().find((it) => it.sid === SID);
    return { unread: hit?.unread ?? 0, readUpToSeq: hit?.readUpToSeq ?? 0 };
  };
  return {
    write,
    speak,
    read: async (args, opts = {}) => {
      if (opts.fresh === true) {
        await real.tickOnce();
        tk = toolkit();
      }
      return await tk.byName('read_channel').handler(args, ctx);
    },
    unread: async () => (await row()).unread,
    readUpToSeq: async () => (await row()).readUpToSeq,
    readEvents: () => [...reads],
    seqOf: (no) => {
      const seq = seqs.get(no);
      assert.ok(seq !== undefined, `第 ${no} 句没落库`);
      return seq;
    },
  };
}

// ─────────────────── ⓐ 读到最新就清零；直到又来新消息才重新计数 ───────────────────

test('ⓐ 5 条未读 → 默认读一次 → 未读 0 → 又来 2 条 → 未读 2', async (t) => {
  const rig = await makeRig(t);
  for (let no = 1; no <= 5; no += 1) rig.write(no, no);
  assert.equal(await rig.unread(), 5);
  const out = await rig.read({ sid: SID, limit: 20 });
  assert.equal(out.isError, undefined, out.content);
  assert.equal(await rig.unread(), 0);
  assert.deepEqual(rig.readEvents().at(-1), { sid: SID, upToSeq: 5, upToEventSeq: 8 });
  rig.write(6, 6);
  rig.write(7, 6);
  assert.equal(await rig.unread(), 2);
  const again = await rig.read({ sid: SID, limit: 20 });
  assert.ok(again.content.includes('第 6 句') && again.content.includes('第 7 句'), again.content);
  assert.equal(await rig.unread(), 0);
  assert.equal(await rig.readUpToSeq(), 7);
});

test('ⓑ 翻旧话不动已读、不改未读；回执明说「不改已读」', async (t) => {
  const rig = await makeRig(t);
  for (let no = 1; no <= 10; no += 1) rig.write(no, no);
  await rig.read({ sid: SID, limit: 5 });
  for (let no = 11; no <= 15; no += 1) rig.write(no, no);
  assert.equal(await rig.unread(), 5);
  const writesBefore = rig.readEvents().length;
  const paged = await rig.read({ sid: SID, before: rig.seqOf(8), limit: 20 });
  assert.ok(paged.content.includes('第 7 句'), paged.content);
  assert.equal(paged.content.includes('第 8 句'), false);
  assert.match(paged.content, /不改已读/u);
  assert.equal(await rig.unread(), 5);
  assert.equal(rig.readEvents().length, writesBefore);
});

test('ⓒ 没有新消息只回一句；反复确认不多写已读', async (t) => {
  const rig = await makeRig(t);
  for (let no = 1; no <= 3; no += 1) rig.write(no, no);
  await rig.read({ sid: SID, limit: 5 });
  const before = rig.readEvents().length;
  const quiet = await rig.read({ sid: SID, limit: 20 });
  assert.equal(quiet.content, `${SID}：没有新消息。`);
  assert.equal(await rig.unread(), 0);
  await rig.read({ sid: SID, limit: 20 });
  assert.equal(rig.readEvents().length, before, '同一个位置不写第二笔');
});

test('ⓒ′ 跨重启：新来的消息重启后照样读得到并把未读清零', async (t) => {
  const rig = await makeRig(t);
  for (let no = 1; no <= 3; no += 1) rig.write(no, no);
  await rig.read({ sid: SID, limit: 5 });
  rig.write(4, 4);
  rig.write(5, 4);
  assert.equal(await rig.unread(), 2);
  const after = await rig.read({ sid: SID, limit: 20 }, { fresh: true });
  assert.equal(after.isError, undefined, after.content);
  assert.ok(after.content.includes('第 4 句') && after.content.includes('第 5 句'), after.content);
  assert.equal(await rig.unread(), 0);
  assert.equal(await rig.readUpToSeq(), 5);
});

test('ⓓ 翻到最新仍不改已读；只有默认增量读才清零', async (t) => {
  const rig = await makeRig(t);
  for (let no = 1; no <= 10; no += 1) rig.write(no, no);
  await rig.read({ sid: SID, limit: 5 });
  for (let no = 11; no <= 15; no += 1) rig.write(no, no);
  assert.equal(await rig.unread(), 5);
  const before = rig.readEvents().length;
  const page = await rig.read({ sid: SID, before: rig.seqOf(15) + 1, limit: 20 });
  assert.ok(page.content.includes('第 15 句'), page.content);
  assert.match(page.content, /不改已读/u);
  assert.equal(rig.readEvents().length, before, '翻历史/翻到最新都不写已读');
  assert.equal(await rig.unread(), 5);
  const fresh = await rig.read({ sid: SID, limit: 20 });
  assert.ok(fresh.content.includes('第 11 句') && fresh.content.includes('第 15 句'), fresh.content);
  assert.equal(await rig.unread(), 0);
  assert.deepEqual(rig.readEvents().at(-1), { sid: SID, upToSeq: 15, upToEventSeq: 19 });
});
