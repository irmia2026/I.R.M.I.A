/**
 * read_channel 翻页与"默认只读未读"（2026-10-08 用户的两条要求）
 * ——src/tools/admin.ts 的 read_channel、src/runtime/real-loop.ts 的读取口
 *
 * 用户原话：「**read_channel 提供一下翻页吧**」「read_channel 默认行为应该是读到未读消息。
 * 因为之前的已经读过，进入上下文了。**如果开启翻页模式，就可以读到全部消息。每页 50 条**」
 * ⚠ 那句里的页大小**v80（2026-10-23）起改成 15 条**（她的原话：「50 条太多了」）——
 * 原话照抄不改，读到的页大小一律以 `READ_CHANNEL_PAGE_SIZE` 为准（⑨ 钉的就是它）。
 * 「**未读也是只读提及和之前十条**」「**不视作已处理。提示她还有没看到的，往上翻页**」。
 *
 * 两条路径、两套判据，这一份把两条都钉住：
 *   ① **默认（不给游标）= 只给"上次查看之后"的新的那几条**（⚠ **口径已换**：v67/`fceeffe` 之前
 *      是"未读里点了她的那些 + 每条之前十条"，那版已废——见下面 `默认：只给"上次查看之后的"那一窗`
 *      那一条与 `read-channel-incremental.test.ts`）；已读的旧消息不再倒一遍。
 *      已读**只推进到"确实给她看过的那几条"**（没给她的保持未读，下次仍然会被告诉"还有没看到"）。
 *   ② **翻页（给 `before` 游标）= 读全部历史，一页 15 条、一个字都不动已读**。
 *   ③ **缺省 `limit` 按分支给**（⑩）：有游标 ⇒ 一页 `READ_CHANNEL_PAGE_SIZE`（15），
 *      无游标 ⇒ 默认那一屏 `READ_CHANNEL_DEFAULT_LIMIT`（20）——**页脚上那个数必须等于
 *      下一页真的发多少行**，否则她照页脚算翻页节奏就会算错。
 *
 * 走**真链路**（真 EventLog → 真 RealLoop 的两个读取口 → 真 read_channel）：游标这件事的价值
 * 全在"日志里那个 seq 真的能当游标用"，替身会把这层抹掉。
 *
 * 判据只紧不松：无重复、无空洞、不越已读位，都是**正面**断言（不是"没报错"）。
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
import { createAdminTools, READ_CHANNEL_DEFAULT_LIMIT, READ_CHANNEL_PAGE_SIZE } from '../src/tools/admin.ts';
import { TimerStore } from '../src/wake/timer-store.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import type { DsClient } from '../src/model/ds-client.ts';
import type { PersonaAssets } from '../src/persona/loader.ts';
import type { ToolHandlerResult } from '../src/tools/types.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

const TZ = 'Asia/Shanghai';
const SID = 'qq:group:G1';

const PERSONA: PersonaAssets = {
  identity: 'IDENTITY',
  constitution: 'CONSTITUTION',
  style: 'STYLE',
  state: 'STATE',
  relationship: null,
  personaHash: 'test-hash',
  isSeed: false,
} as unknown as PersonaAssets;

/** 模型替身：这一份测的是工具与读取口，一次模型调用都不该发生（真调了就是设计跑偏） */
function fakeDs(): DsClient {
  return {
    modelFor: (): string => 'fake',
    generate: async (): Promise<never> => { throw new Error('这一份用例不该调模型'); },
    stream: async (): Promise<never> => { throw new Error('这一份用例不该调模型'); },
  } as unknown as DsClient;
}

interface Rig {
  log: EventLog;
  /** 落一条通道消息，返回它的事件 seq（**翻页游标就是它**）。正文里带上自己那一句的编号 */
  write: (no: number, patch?: { at?: boolean; text?: string }) => number;
  /**
   * 落一条**她自己说出去的话**（`speak/sent`，v67 的用例要用它撑出"未读多过一屏"的形状）。
   *
   * 为什么要它：`readChannelSpoken` 是**无界**的（她在那个会话里说过的全部），所以"她自己的行"
   * 是把未读撑到 `limit` 以上、从而触发"没摆下的新消息"那一支的唯一自然来源
   *（消息那一侧宿主只回最近 `limit` 条，永远撑不满）。
   */
  speak: (text: string, callId: string) => number;
  /**
   * 把夹具的**时钟**往前拨 `seconds` 秒（v67 加）。
   *
   * 为什么需要它：`write` 与 `speak` 默认落在**同一毫秒**上（这个文件的既有取舍：先后只由事件 seq
   * 决定）。而"她自己说过的话"那一类的同毫秒次序键是**投递时刻的毫秒**（`atMs`），它天然压过
   * 消息的平台序号——于是同一毫秒里的发言会排到消息**之后**。要构造"她的旧发言 + 更新的消息"
   * 这种真实形状，就得让两者的时刻真的分开。
   */
  at: (seconds: number) => void;
  read: (args: Record<string, unknown>) => Promise<ToolHandlerResult>;
  readEvents: () => Array<{ sid: string; upToSeq: number }>;
  /**
   * 第 `no` 句的**真实事件 seq**——从日志里读回来，不是落库时猜的。
   *
   * ⚠️ 为什么必须从日志读（写下这一条时刚踩到）：`RealLoop` 自己启动时会往同一个日志里写事件
   * （预热那几条），而 `EventLog.nextSeq()` 是**进程内自增**的；于是"第 N 次调用 nextSeq()"与
   * "第 N 条落库的 seq"能差出好几号。夹具按分配次序记 seq，断言就会拿一个**错的游标**去测——
   * 而错的游标恰好也能"跑通"，于是这条用例会安静地测错东西。
   */
  seqOf: (no: number) => number;
}

/**
 * 一台真链路测试台：真日志 → 真 RealLoop 的读取口 → 真 read_channel。
 *
 * `emit` 把 `channel/read` 收进数组，于是"已读位被推到哪"是一条**可正面断言**的事实。
 */
async function makeRig(t: TestContext): Promise<Rig> {
  const dir = tempDirSync('irmia-channel-page-');
  const log = await EventLog.open(join(dir, 'events'));
  const projection = fold([]);
  /** 夹具时钟：默认停在 `2026-10-08T07:00:00Z`，`at()` 拨动它（见 `Rig.at` 的说明） */
  let clockMs = Date.parse('2026-10-08T07:00:00.000Z');
  const now = (): Date => new Date(clockMs);
  t.after(() => {
    log.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const seqs = new Map<number, number>();
  const write: Rig['write'] = (no, patch = {}) => {
    const seq = log.nextSeq();
    const event = {
      seq,
      // 一律同一时刻：于是先后**只由事件 seq 决定**（这正是翻页要守住的性质）
      ts: now().toISOString(),
      type: 'channel/message',
      data: {
        channel: 'qq-official',
        // `group-at` 就是"平台 @ 了她"那条消息形态（宿主 `mentionedInMessage` 认它）
        chatType: patch.at === true ? 'group-at' : 'group',
        person: 'OPENID_A',
        chatId: 'G1',
        text: patch.text ?? `第 ${no} 句`,
        messageId: `m-${no}`,
        msgSeq: no,
        ...(patch.at === true ? { mentionsMe: true } : {}),
      },
      visibility: defaultVisibility('channel/message'),
      origin: 'test/channel-page',
    } as unknown as AppEvent;
    log.append(event, { sync: true });
    applyOne(projection, event);
    seqs.set(no, seq);
    return seq;
  };
  /**
   * 她自己说出去的一句（真形状：`channel: 'reply-url'` + 非空 `text` + `sid` 就是
   * `deliveredToSid` 认的那一条凭据，见 `src/tools/admin.ts`）。
   */
  const speak: Rig['speak'] = (text, callId) => {
    const seq = log.nextSeq();
    const event = {
      seq,
      ts: now().toISOString(),
      type: 'speak/sent',
      data: { channel: 'reply-url', chars: text.length, sid: SID, text, spokenParts: 1, callId, turn: 7 },
      visibility: defaultVisibility('speak/sent'),
      origin: 'test/channel-page',
    } as unknown as AppEvent;
    log.append(event, { sync: true });
    applyOne(projection, event);
    return seq;
  };

  const real = new RealLoop({    log,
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

  const reads: Array<{ sid: string; upToSeq: number }> = [];
  const tk = createAdminTools({
    timers: new TimerStore(null),
    emit: (type, data) => {
      if (type === 'channel/read') reads.push(data as { sid: string; upToSeq: number });
    },
    channelReader: async (sid, limit, before, after) => await real.readChannelMessages(sid, limit, before, after),
    channelSpokenReader: async (sid) => await real.readChannelSpoken(sid),
    timezone: TZ,
  });
  const ctx = {
    callId: 'call_read', turn: 3, step: 1,
    signal: new AbortController().signal, workspaceRoot: dir,
  };
  return {
    log,
    write,
    speak,
    at: (seconds) => { clockMs = Date.parse('2026-10-08T07:00:00.000Z') + seconds * 1000; },
    read: async (args) => await tk.byName('read_channel').handler(args, ctx),
    readEvents: () => [...reads],
    // **从日志读回**那一条的真实 seq（别用落库时那次 `nextSeq()` 的返回值：
    // RealLoop 预热也会往同一个日志里写事件，两次"分配"之间能差出好几号——
    // 而一个错的游标照样能让用例跑通，于是它会安静地测错东西）
    seqOf: (no) => {
      const seq = seqs.get(no);
      assert.ok(seq !== undefined, `第 ${no} 句没落库`);
      return seq;
    },
  };
}

/**
 * 一屏里的**消息编号**（正序）——正文每一行都写着自己的编号，于是"这一屏给了哪几条"是
 * 从**她看到的那份文本**里读出来的，不是从实现内部的数组里拿的（判据不依赖内部形状）。
 *
 * ⚠️ 只认**真消息行**（`MM-DD HH:MM …`，提及那行前面多一个 `▶ `）：不这么收，"第 41 句"这种
 * 出现在**页眉/页脚**里的游标数字会被当成一条消息（写这条时刚踩到：游标恰好等于某条的编号时，
 * 行数会凭空多 1，而那种错很难看出来）。
 */
function rowNos(content: string): number[] {
  const out: number[] = [];
  for (const line of content.split('\n')) {
    // 真消息行：`MM-DD HH:MM 谁：…`（提及那行前面多一个 `▶ `）
    if (!/^(?:▶ )?\d\d-\d\d \d\d:\d\d /u.test(line)) continue;
    const hit = /第 (\d+) 句/u.exec(line);
    if (hit !== null) out.push(Number(hit[1]));
  }
  return out;
}

/** 页脚里那个游标（"带上 before=1234 重读一次"）——**取最后一个**：页眉里也有一个 before=（那是本页自己的） */
function cursorOf(content: string): number {
  const at = content.lastIndexOf('before=');
  assert.ok(at >= 0, `这一屏没有给翻页游标：\n${content}`);
  const hit = /^before=(\d+)/u.exec(content.slice(at));
  assert.ok(hit !== null, `页脚那个游标不是个正整数：\n${content.slice(at, at + 40)}`);
  return Number(hit[1]);
}

// ──────────────────────────────── ① 往回翻：无重复、无空洞 ────────────────────────────────

test('往回翻两页：连续、无重复、无空洞（用真实 seq 断言连续性）', async (t) => {
  const rig = await makeRig(t);
  for (let no = 1; no <= 40; no += 1) rig.write(no);
  const first = await rig.read({ sid: SID, limit: 10 });
  assert.equal(first.isError, undefined, first.content);
  const page1 = rowNos(first.content);
  assert.deepEqual(page1, [31, 32, 33, 34, 35, 36, 37, 38, 39, 40]);
  const cursor1 = cursorOf(first.content);
  assert.equal(cursor1, rig.seqOf(31));
  const second = await rig.read({ sid: SID, before: cursor1, limit: 10 });
  const page2 = rowNos(second.content);
  assert.deepEqual(page2, [21, 22, 23, 24, 25, 26, 27, 28, 29, 30]);
  const third = await rig.read({ sid: SID, before: cursorOf(second.content), limit: 10 });
  const page3 = rowNos(third.content);
  assert.deepEqual(page3, [11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  const all = [...page1, ...page2, ...page3];
  assert.equal(new Set(all).size, 30);
  assert.deepEqual([...all].sort((a, b) => a - b), Array.from({ length: 30 }, (_, i) => i + 11));
});

test('翻页不改已读、不把旧话标成未读；翻过页后新消息照常接续', async (t) => {
  const rig = await makeRig(t);
  for (let no = 1; no <= 40; no += 1) rig.write(no);
  await rig.read({ sid: SID, limit: 20 });
  const before = rig.readEvents();
  assert.equal(before.length, 1);
  assert.equal(before[0]!.upToSeq, 40);
  const paged = await rig.read({ sid: SID, before: rig.seqOf(15), limit: 10 });
  assert.deepEqual(rowNos(paged.content), [5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
  assert.match(paged.content, /不改已读/u);
  const deeper = await rig.read({ sid: SID, before: rig.seqOf(5), limit: 10 });
  assert.deepEqual(rowNos(deeper.content), [1, 2, 3, 4]);
  assert.deepEqual(rig.readEvents(), before);
  assert.match(deeper.content, /不改已读/u);
  rig.write(99, { text: '第 99 句', at: true });
  const fresh = await rig.read({ sid: SID, limit: 5 });
  assert.ok(fresh.content.includes('第 99 句'), fresh.content);
});

test('翻到最早：不再给「更早」游标，空页说清是这一段没有', async (t) => {
  const rig = await makeRig(t);
  for (let no = 1; no <= 7; no += 1) rig.write(no);
  const page = await rig.read({ sid: SID, before: rig.seqOf(5), limit: 10 });
  assert.deepEqual(rowNos(page.content), [1, 2, 3, 4]);
  assert.equal(page.content.includes('更早：before='), false, page.content);
  const empty = await rig.read({ sid: SID, before: rig.seqOf(1), limit: 10 });
  assert.equal(empty.isError, undefined, empty.content);
  assert.match(empty.content, /没有更早的消息了/u);
  assert.match(empty.content, /过期/u);
  assert.match(empty.content, /不带 before/u);
  assert.equal(rig.readEvents().length, 0, '翻页（含空页）一笔已读都不写');
});

// ──────────────────────────────── ② 默认：只给现在最近一屏；更早的由 before 自己往前翻 ────────────────────────────────

test('超过一屏的新消息先给最近一屏：旧的未读不自动倒出，用 before 往前翻能全部接上', async (t) => {
  const rig = await makeRig(t);
  for (let no = 1; no <= 5; no += 1) rig.write(no);
  const boot = await rig.read({ sid: SID, limit: 5 });
  assert.deepEqual(rowNos(boot.content), [1, 2, 3, 4, 5]);
  for (let no = 6; no <= 45; no += 1) rig.write(no);

  const now = await rig.read({ sid: SID, limit: 10 });
  assert.equal(now.isError, undefined, now.content);
  assert.deepEqual(rowNos(now.content), [36, 37, 38, 39, 40, 41, 42, 43, 44, 45],
    `默认先看现在发生的一屏：\n${now.content}`);
  assert.equal(now.content.includes('继续 read_channel'), false, now.content);
  assert.match(now.content, /更早：before=/u, now.content);

  const got: number[] = rowNos(now.content);
  let before = Number(/更早：before=(\d+)/u.exec(now.content)![1]);
  for (let round = 0; round < 3; round += 1) {
    const older = await rig.read({ sid: SID, before, limit: 10 });
    const rows = rowNos(older.content);
    assert.equal(rows.length, 10, older.content);
    got.unshift(...rows);
    assert.match(older.content, /历史 10 行｜不改已读/u, older.content);
    before = Number(/更早：before=(\d+)/u.exec(older.content)![1]);
  }
  assert.deepEqual(got, Array.from({ length: 40 }, (_, i) => i + 6), '靠 before 往前翻覆盖 6–45，不重不漏');
});

test('默认多提及：每条都带 ▶ 与短相对年龄，不因提及另开额外上下文', async (t) => {
  const rig = await makeRig(t);
  rig.write(1);
  await rig.read({ sid: SID, limit: 5 });
  for (let no = 2; no <= 20; no += 1) rig.write(no, no === 6 || no === 18 ? { at: true } : {});
  const out = await rig.read({ sid: SID, limit: 30 });
  assert.deepEqual(rowNos(out.content), Array.from({ length: 19 }, (_, i) => i + 2));
  const marked = out.content.split('\n').filter((line) => line.startsWith('▶ '));
  assert.equal(marked.length, 2, out.content);
  assert.ok(marked[0]!.includes('第 6 句') && marked[1]!.includes('第 18 句'));
  assert.match(marked[0]!, /【.+ · 点名你】/u);
  assert.equal(out.content.includes('不是新消息'), false);
});

test('默认没新消息：只回一句，不摆旧内容、不再写已读；重复读不重发旧提醒', async (t) => {
  const rig = await makeRig(t);
  for (let no = 1; no <= 30; no += 1) rig.write(no);
  const boot = await rig.read({ sid: SID, limit: 5 });
  assert.deepEqual(rowNos(boot.content), [26, 27, 28, 29, 30]);
  assert.equal(rig.readEvents().length, 1);
  const quiet = await rig.read({ sid: SID, limit: 5 });
  assert.equal(quiet.content, `${SID}：没有新消息。`);
  assert.equal(quiet.content.includes('[external_event'), false);
  assert.equal(quiet.content.length < 100, true);
  assert.equal(rig.readEvents().length, 1);
});

// ──────────────────────────────── ③ 双上限与游标报错 ────────────────────────────────

test('limit 仍夹在 100 行以内，但总字数 2400 先成为真实边界；游标指向本页最旧展示条', async (t) => {
  const rig = await makeRig(t);
  for (let no = 1; no <= 100; no += 1) rig.write(no);
  const huge = await rig.read({ sid: SID, limit: 100000 });
  assert.equal(huge.isError, undefined, huge.content);
  const rows = rowNos(huge.content);
  assert.ok(rows.length >= 1 && rows.length <= 100);
  assert.ok(huge.content.length <= 2400, `${huge.content.length}`);
  assert.ok(rows.length < 100, '100 行已经超过总字数硬上限，必须按预算裁剪');
  assert.equal(cursorOf(huge.content), rig.seqOf(rows[0]!), '游标是本页最旧展示条，不是被裁掉的');

  const page = await rig.read({ sid: SID, before: rig.seqOf(61), limit: 7 });
  assert.deepEqual(rowNos(page.content), [54, 55, 56, 57, 58, 59, 60]);
  assert.match(page.content, /历史 7 行｜不改已读/u);
  assert.equal(cursorOf(page.content), rig.seqOf(54));
});

test('游标非法：参数错 + 出路；翻页永远不写已读（翻到最新也一样）', async (t) => {
  const rig = await makeRig(t);
  rig.write(1);
  for (const bad of ['abc', '12abc', '-3', 0, 1.5, 'NaN']) {
    const out = await rig.read({ sid: SID, before: bad });
    assert.equal(out.isError, true);
    assert.equal(out.error?.code, 'E_INVALID_ARGS');
    assert.match(out.content, /before/u);
    assert.match(out.content, /不翻页就别给这个参数|默认那一屏/u, out.content);
  }
  assert.equal((await rig.read({ sid: SID, before: 2 })).isError, undefined);
  assert.equal((await rig.read({ sid: SID, before: '2' })).isError, undefined);
  assert.deepEqual(rig.readEvents(), [], '翻页/翻到最新都不改已读；默认读取才推进');
});

test('每页默认 15、默认屏 20；页脚改用「更早：before=」而不是重复行数常量', async (t) => {
  assert.equal(READ_CHANNEL_PAGE_SIZE, 15);
  assert.equal(READ_CHANNEL_DEFAULT_LIMIT, 20);
  const rig = await makeRig(t);
  for (let no = 1; no <= 60; no += 1) rig.write(no);
  const page = await rig.read({ sid: SID, before: rig.seqOf(56), limit: READ_CHANNEL_PAGE_SIZE });
  assert.deepEqual(rowNos(page.content), Array.from({ length: 15 }, (_, i) => i + 41));
  assert.match(page.content, /历史 15 行｜不改已读/u);
  assert.equal(cursorOf(page.content), rig.seqOf(41));

  const rig2 = await makeRig(t);
  for (let no = 1; no <= 40; no += 1) rig2.write(no);
  const first = await rig2.read({ sid: SID });
  const rows = rowNos(first.content);
  assert.deepEqual(rows, Array.from({ length: 20 }, (_, i) => i + 21));
  const cursor = cursorOf(first.content);
  assert.equal(cursor, rig2.seqOf(21));
  const flip = await rig2.read({ sid: SID, before: cursor });
  assert.deepEqual(rowNos(flip.content), Array.from({ length: 15 }, (_, i) => i + 6));
});
