/**
 * read_channel **默认 = 增量**（2026-10-17 用户的两条口径）——src/tools/admin.ts 的 read_channel
 *
 * 用户原话两条：
 *  ① 「`read_channel` **应当默认只展示上次查看以来的新消息**。**如果上次以来没有新消息就不展示**。
 *     **除非她自己填参数翻历史**。不然每次读取都是大量输入。」
 *  ② 「然后她还有**以为有人在前面 at 了自己**的问题。考虑一下**标识提及消息更明显一点**。
 *     起码要让她**看懂，不再往前翻了**。」
 *
 * 这一份钉住的就是这两条，正反两面都断言：
 *   ① **增量**：有 3 条新的 ⇒ 只给这 3 条；一条没有 ⇒ 一句话（**并且断言它很短**）；
 *   ② **跨重启**：水位从**日志**读回来（换一个工具实例、内存态全空，仍然知道"上次看到哪"）；
 *   ③ **翻历史**：给 `before` 照旧给那一页，**一笔已读都不写**（未读那笔账不受影响）；
 *   ④ **提及**：行首 `▶ ` + 行尾相对年龄；**旧提及（水位之内）必须被点명"不是新消息"**，
 *      且**不许算进"新的 N 条"**；
 *   ⑤ **页脚游标**：她四天前那句老发言**不许**再当页脚游标（那是"她往前翻"的机械原因）。
 *
 * 走**真链路**（真 EventLog → 真 RealLoop 的读取口与 `sessionRows()` → 真 read_channel），
 * 因为"水位跨重启成立"这件事的价值全在"日志里那条 `channel/read` 真的折得回来"，
 * 替身会把这层整个抹掉。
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
import { MAX_DESCRIPTION_TOKENS, estimateTokens } from '../src/tools/registry.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import type { DsClient } from '../src/model/ds-client.ts';
import type { PersonaAssets } from '../src/persona/loader.ts';
import type { ToolHandlerResult } from '../src/tools/types.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

const TZ = 'Asia/Shanghai';
const SID = 'qq:group:G1';
const BASE = Date.parse('2026-10-17T02:00:00.000Z');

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
  /** 落一条通道消息；`at` 是它离基准时刻的**分钟数**（负数 = 更早） */
  write: (no: number, patch?: { at?: boolean; minutes?: number }) => number;
  /** 落一条她自己说出去的话（`speak/sent`；这道闸见 `deliveredToSid`） */
  speak: (text: string, callId: string, minutes?: number) => number;
  /**
   * 读一次。`fresh` = **换一个工具实例**（内存态全空）——用来模拟**重启**：
   * 进程里的 `readState` 没了，只剩日志里那条 `channel/read`。
   */
  read: (args: Record<string, unknown>, opts?: { fresh?: boolean }) => Promise<ToolHandlerResult>;
  /** 这个会话的**未读条数**（会话簿那一份，宿主算的；未读那笔账不该被这一版改动碰到） */
  unread: () => Promise<number>;
  readEvents: () => Array<{ sid: string; upToSeq: number }>;
  /** 第 `no` 句的**真实事件 seq**（从本夹具落库时记下的那一份里查） */
  seqOf: (no: number) => number;
  /** 页脚/正文里最后一个 `before=` 游标 */
  cursorOf: (content: string) => number;
}

function rowNos(content: string): number[] {
  const out: number[] = [];
  for (const line of content.split('\n')) {
    if (!/^(?:▶ )?\d\d-\d\d \d\d:\d\d /u.test(line)) continue;
    const hit = /第 (\d+) 句/u.exec(line);
    if (hit !== null) out.push(Number(hit[1]));
  }
  return out;
}

async function makeRig(t: TestContext): Promise<Rig> {
  const dir = tempDirSync('irmia-channel-incr-');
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
      origin: 'test/channel-incr',
    } as unknown as AppEvent;
    log.append(event, { sync: true });
    applyOne(projection, event);
    return seq;
  };
  const write: Rig['write'] = (no, patch = {}) => {
    const seq = push('channel/message', {
      channel: 'qq-official',
      // `group-at` = 平台 @ 了她（宿主 `mentionedInMessage` 认它）
      chatType: patch.at === true ? 'group-at' : 'group',
      person: 'OPENID_A',
      chatId: 'G1',
      text: `第 ${no} 句`,
      messageId: `m-${no}`,
      msgSeq: no,
      ...(patch.at === true ? { mentionsMe: true } : {}),
    }, patch.minutes ?? 0);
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
  // 预热（`warmUp` → `collectSessions`）走**真入口**：水位那条账就是它折出来的
  await real.tickOnce();
  await real.tickOnce();

  const reads: Array<{ sid: string; upToSeq: number }> = [];
  /**
   * 工具的 `emit` —— **照生产那一口来：它同时就是"落库"**（`main.ts` 把 `emit` 接到日志写入）。
   *
   * 为什么这一份用例必须真落库（别的 read_channel 用例只收进数组就够）：这一份要验的正是
   * 「已读位**跨重启**成立」，而那个前提就是"那条 `channel/read` 真的在日志里"——
   * 只收进数组的话，测的是空气。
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
      origin: 'test/channel-incr',
    } as unknown as AppEvent;
    log.append(event, { sync: true });
    applyOne(projection, event);
  };
  /**
   * 造一个工具实例。**每调一次都是一份全新的内存态**（`fresh` 就是靠它模拟重启）：
   * 只有 `channelSessions` 那一格会把**日志里的**已读位带进来。
   */
  const toolkit = (): ReturnType<typeof createAdminTools> => createAdminTools({
    timers: new TimerStore(null),
    emit,
    channelReader: async (sid, limit, before, after) => await real.readChannelMessages(sid, limit, before, after),
    channelSpokenReader: async (sid) => await real.readChannelSpoken(sid),
    channelSessions: () => real.sessionRows(),
    timezone: TZ,
  });
  let tk = toolkit();
  const ctx = {
    callId: 'call_read', turn: 3, step: 1,
    signal: new AbortController().signal, workspaceRoot: dir,
  };
  return {
    write,
    speak,
    read: async (args, opts = {}) => {
      if (opts.fresh === true) {
        // 「重启」= 宿主先按日志把会话簿折回来（真实链路里就是启动那一次 `warmUp`），
        // 再换一个**内存态全空**的工具实例
        await real.tickOnce();
        tk = toolkit();
      }
      return await tk.byName('read_channel').handler(args, ctx);
    },
    unread: async () => {
      // 会话簿那一份未读：**真入口**（每拍重折），与此刻层清单读的是同一个数
      await real.tickOnce();
      return real.sessionRows().find((it) => it.sid === SID)?.unread ?? 0;
    },
    readEvents: () => [...reads],
    seqOf: (no) => {
      const seq = seqs.get(no);
      assert.ok(seq !== undefined, `第 ${no} 句没落库`);
      return seq;
    },
    cursorOf: (content) => {
      const at = content.lastIndexOf('before=');
      assert.ok(at >= 0, `这一屏没有给翻页游标：\n${content}`);
      const hit = /^before=(\d+)/u.exec(content.slice(at));
      assert.ok(hit !== null, `那个游标不是个正整数：\n${content.slice(at, at + 40)}`);
      return Number(hit[1]);
    },
  };
}

/** 她自己的那一行（`（我）`）——用来断言"没摆下的那些"翻得回来 */
const MINE = '（我）';

// ──────────────────────────────── ① 增量：有 3 条 ⇒ 只给这 3 条 ────────────────────────────────

test('有 3 条新消息 ⇒ 只给这 3 条（不再把之前的旧话一起倒一遍）', async (t) => {
  const rig = await makeRig(t);
  for (let no = 1; no <= 30; no += 1) rig.write(no);
  // 第一次读：**没有水位**（日志里一条 `channel/read` 都没有）⇒ 走既有的"宁可多给一次"
  const boot = await rig.read({ sid: SID, limit: 5 });
  assert.equal(boot.isError, undefined, boot.content);
  assert.deepEqual(rowNos(boot.content), [26, 27, 28, 29, 30], '第一次读给最近一屏（既有取舍，不是这一版改的）');

  // 之后只来 3 条 ⇒ 默认那一屏**只给这 3 条**
  rig.write(31, { minutes: 1 });
  rig.write(32, { minutes: 1 });
  rig.write(33, { minutes: 1 });
  const out = await rig.read({ sid: SID, limit: 20 });
  assert.equal(out.isError, undefined, out.content);
  assert.deepEqual(rowNos(out.content), [31, 32, 33], `只给新来的那 3 条：\n${out.content}`);
  for (const old of ['第 30 句', '第 29 句', '第 26 句']) {
    assert.equal(out.content.includes(old), false, `旧话一个字都不许再倒：${old}\n${out.content}`);
  }
  assert.match(out.content, /上次看过之后 3 条新的/u, `头一行要说清这是增量：\n${out.content}`);
});

// ──────────────────────────────── ② 增量：一条没有 ⇒ 一句话（且很短） ────────────────────────────────

test('一条新的都没有 ⇒ 逐字一句短回执，且没有消息框', async (t) => {
  const rig = await makeRig(t);
  rig.write(1);
  await rig.read({ sid: SID, limit: 5 });
  const out = await rig.read({ sid: SID, limit: 20 });
  assert.equal(out.content, `${SID}：没有新消息。`);
  assert.equal(out.content.includes('[external_event'), false);
  assert.equal(rowNos(out.content).length, 0);
});

// ──────────────────────────────── ③ 跨重启：水位从日志读回来 ────────────────────────────────

test('跨重启：换一个实例（内存态全空）仍然只给"上次查看之后"的', async (t) => {
  const rig = await makeRig(t);
  for (let no = 1; no <= 10; no += 1) rig.write(no);
  await rig.read({ sid: SID, limit: 10 });
  assert.equal(rig.readEvents().length, 1, '第一次读写下了一笔已读（那就是持久的水位）');

  rig.write(11, { minutes: 1 });
  rig.write(12, { minutes: 1 });

  const after = await rig.read({ sid: SID, limit: 20 }, { fresh: true });
  assert.equal(after.isError, undefined, after.content);
  assert.deepEqual(rowNos(after.content), [11, 12],
    `重启后第一次读也只给新的（水位是日志里那一笔）：\n${after.content}`);
  assert.equal(after.content.includes('第 10 句'), false, '旧话不许因为"重启了"就再倒一遍');
  assert.equal(after.content.includes('第一次读它'), false, '它**不是**第一次读——水位读回来了');
});

test('跨重启：没有新消息时也只有一句话（不因为重启就换回一整屏）', async (t) => {
  const rig = await makeRig(t);
  for (let no = 1; no <= 20; no += 1) rig.write(no);
  await rig.read({ sid: SID, limit: 20 });
  const after = await rig.read({ sid: SID, limit: 20 }, { fresh: true });
  assert.equal(after.content, `${SID}：没有新消息。`);
  assert.equal(after.content.includes('[external_event'), false, `不许有框：\n${after.content}`);
});

// ──────────────────────────────── ④ 翻历史：照给那一页，且不标已读 ────────────────────────────────

test('给 before 翻历史：照旧给那一页，**一笔已读都不写**、未读也不受影响', async (t) => {
  const rig = await makeRig(t);
  for (let no = 1; no <= 40; no += 1) rig.write(no);
  await rig.read({ sid: SID, limit: 10 });
  const beforeUnread = await rig.unread();
  const eventsBefore = rig.readEvents().length;

  const page = await rig.read({ sid: SID, before: rig.seqOf(31), limit: 10 });
  assert.deepEqual(rowNos(page.content), [21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
    `翻页照旧给游标之前那一段：\n${page.content}`);
  assert.match(page.content, /不改已读/u, '翻页那一支要把这条口径写在回执里');
  assert.equal(rig.readEvents().length, eventsBefore, '翻历史**一笔已读都不写**');
  assert.equal(await rig.unread(), beforeUnread, '未读那笔账不受翻历史影响');

  // 翻完之后再读一次默认那一屏：仍然只给"上次查看之后"的（翻历史不动水位）
  rig.write(41, { minutes: 1 });
  const out = await rig.read({ sid: SID, limit: 20 });
  assert.deepEqual(rowNos(out.content), [41], `翻历史不许把水位往后带或往前带：\n${out.content}`);
});

// ──────────────────────────────── ⑤ 提及：显式标记 + 相对年龄 + 旧提及 ────────────────────────────────

test('提及行：行首 ▶ + 行尾相对年龄（新提及不带"不是新消息"）', async (t) => {
  const rig = await makeRig(t);
  rig.write(1);
  await rig.read({ sid: SID, limit: 5 });
  rig.write(2, { at: true, minutes: 3 });
  rig.write(3, { minutes: 3 });

  const out = await rig.read({ sid: SID, limit: 20 });
  const marked = out.content.split('\n').filter((line) => line.startsWith('▶ '));
  assert.equal(marked.length, 1, `点了她的那条要带标记：\n${out.content}`);
  assert.ok(marked[0]!.includes('第 2 句'));
  assert.match(marked[0]!, /【.+ · 点名你】/u, `行尾要有相对年龄：${marked[0]}`);
  assert.equal(marked[0]!.includes('旧提及'), false, '它是**新的**，不许被说成旧提及');
  // 图例已搬进 SELF_BRIEF 常驻说明，回执不再每次重印。
  assert.equal(out.content.includes('行首 ▶ 是'), false, `固定图例不再进出每次回执：\n${out.content}`);
});

test('旧提及（水位之内）：后续读取不会反复把它翻出来重讲', async (t) => {
  const rig = await makeRig(t);
  // 第 7 句是那条 @ 她的消息；先把它读过去（水位推到它之后 ⇒ 它是"旧提及"）
  for (let no = 1; no <= 8; no += 1) rig.write(no, no === 7 ? { at: true } : {});
  await rig.read({ sid: SID, limit: 8 });
  assert.equal(rig.readEvents().length, 1, '第一次读把水位推到第 8 句');

  // 之后来了 2 条新的（都没点她）
  rig.write(9, { minutes: 1 });
  rig.write(10, { minutes: 1 });

  const out = await rig.read({ sid: SID, limit: 20 }, { fresh: true });
  assert.equal(out.isError, undefined, out.content);

  // 提醒只在发生的当时出现一次；旧提及已在水位内，后续读取不能反复把它塞回来。
  assert.deepEqual(rowNos(out.content), [9, 10], `只给上次之后的新消息：\n${out.content}`);
  assert.equal(out.content.includes('第 7 句'), false, '旧提醒/旧提及不反复出现');
  assert.match(out.content, /上次看过之后 2 条新的/u, out.content);
  assert.equal(out.content.includes('不是新消息'), false, '不再输出旧提及长说明');
});

test('这一轮没人叫她、也没有新消息 ⇒ 照旧一句话（旧提及不会自己冒出来）', async (t) => {
  const rig = await makeRig(t);
  for (let no = 1; no <= 8; no += 1) rig.write(no, no === 7 ? { at: true } : {});
  await rig.read({ sid: SID, limit: 8 });
  const out = await rig.read({ sid: SID, limit: 20 }, { fresh: true });
  assert.equal(out.content, `${SID}：没有新消息。`);
  assert.equal(out.content.includes('第 7 句'), false,
    `旧提及不许因为"曾经点过她"就每次冒出来：\n${out.content}`);
});

// ──────────────────────────────── ⑥ 页脚游标：不许被她几天前的发言毒到 ────────────────────────────────

test('页脚游标：她四天前那句老发言不许再当游标（取数窗口的最旧一条才是）', async (t) => {
  const rig = await makeRig(t);
  // 四天前她在群里说过一句（`readChannelSpoken` 给的是**全部**，无窗口——这正是毒源）
  const oldSpeechSeq = rig.speak('四天前我说过的那一句', 'call_old', -4 * 24 * 60);
  // 之后攒一批消息（她上次看到第 5 句）
  for (let no = 1; no <= 5; no += 1) rig.write(no, { minutes: -3 * 24 * 60 });
  await rig.read({ sid: SID, limit: 5 });
  for (let no = 6; no <= 25; no += 1) rig.write(no, { minutes: -1 });

  const out = await rig.read({ sid: SID, limit: 20 });
  assert.equal(out.isError, undefined, out.content);
  const cursor = rig.cursorOf(out.content);
  assert.notEqual(cursor, oldSpeechSeq,
    `页脚不许指到她四天前那句发言上（那是"她往前翻"的机械原因）：\n${out.content}`);
  assert.notEqual(cursor, oldSpeechSeq + 1, '也不许指到它旁边那一位');
  // 游标要落在**取数窗口**里（这一次宿主交给这一屏的那 20 条消息的最旧一条）
  assert.equal(cursor, rig.seqOf(6), `游标该是取数窗口最旧那条（第 6 句）：\n${out.content}`);
  assert.ok(cursor > oldSpeechSeq, '游标必须在她的老发言**之后**');
  // 而那个游标翻过去，接得上（第 5 句及更早都在）
  const page = await rig.read({ sid: SID, before: cursor, limit: 10 });
  assert.ok(rowNos(page.content).includes(5), `那个游标要接得上：\n${page.content}`);
});

// ──────────────────── ⑦ 描述：一句都不许停在旧口径上（说明与行为必须同源） ────────────────────

/**
 * **这一条钉的是"说明与行为不符"这个病害本身**（2026-10-17 v67）。
 *
 * 行为在 `fceeffe` 已换成"默认只给「上次查看之后」的新消息"，而 `description` 还停在
 * 2026-10-08 那版（"默认只给未读里点你的那些和它们之前十条"）。为什么这算缺陷而不算"文字陈旧"：
 * **她只能靠描述理解这条能力**（她看不到实现），一句错的描述会让她按旧口径去猜"为什么没给全"，
 * 然后往前翻——正是 `fceeffe` 要治的那件事。
 *
 * 判据按**字**钉（不是"描述里提到了增量"这种可解释的松口径），四件事各一条：
 *   (a) 默认 = "上次查看之后"，且"没有就明说"；
 *   (b) 翻历史要**她自己填参数**（`before`），且**翻历史不改已读**；
 *   (c) 提及行带 `▶` 与相对时间、**旧的写明"不是新消息"**；
 *   (d) **看过的标已读**。
 * 另加两条：**旧口径那半句一个字节都不许留**（留着就是这次没改干净），以及**单件 ≤100 的硬门**
 * ——它不是修辞：超了 `register` 会抛错、这一件**静默消失**（`registry.ts` 的
 * `MAX_DESCRIPTION_TOKENS`，`test/tool-catalog.test.ts` 那一条守的就是这个后果）。
 */
test('描述与当前口径一致：增量、双上限、下一步、短引用符号', async () => {
  const { registry, problems } = await buildCatalogRegistry({
    dataDir: 'data',
    timers: new TimerStore(null),
    emit: () => {},
    destructiveEnabled: true,
  });
  assert.deepEqual(problems, [], `工具因描述超预算被跳过：${problems.join('；')}`);
  const tool = registry.get('read_channel');
  assert.ok(tool !== null, 'read_channel 不在清单里（被跳过了？）');
  const description = tool.description;
  assert.match(description, /默认给上次查看之后的新消息/u, description);
  assert.match(description, /没有就明说/u, description);
  assert.match(description, /看过标已读/u, description);
  assert.match(description, /想看更早给 before，不改已读/u, description);
  assert.match(description, /行数、总字数上限/u, description);
  assert.match(description, /照下一步接着读/u, description);
  assert.match(description, /▶=点名你/u, description);
  assert.match(description, /含你的，行首（我）/u, description);
  assert.match(description, /不给 sid 列会话/u, description);
  assert.match(description, /想接着说就 speak/u, description);
  // 不再描述旧的重复提醒/内部 seq 文案。
  assert.equal(description.includes('不是新消息'), false, description);
  assert.equal(description.includes('已标记读过'), false, description);
  assert.equal(description.includes('之前十条'), false, description);
  const tokens = estimateTokens(description);
  assert.ok(tokens <= MAX_DESCRIPTION_TOKENS, `read_channel 描述 ${tokens} token 超过硬门 ${MAX_DESCRIPTION_TOKENS}`);
  assert.equal(tokens, 70);
  const specs = registry.listForModel({ includeDestructive: true });
  assert.equal(specs.length, 20);
  const catalogTotal = registry.catalogTokens({ includeDestructive: true });
  assert.equal(catalogTotal, 4670);
  assert.ok(5500 - catalogTotal >= 30);
  assert.equal(catalogTotal + 110, 4780);
  assert.equal(
    estimateTokens(tool.name) + tokens + estimateTokens(JSON.stringify(tool.parameters) ?? ''),
    241,
  );
});

test('跨重启：水位在尾窗之外时仍先给现在最近一屏，旧的未读由 before 自己翻', async (t) => {
  const rig = await makeRig(t);
  for (let no = 1; no <= 5; no += 1) rig.write(no);
  assert.deepEqual(rowNos((await rig.read({ sid: SID, limit: 5 })).content), [1, 2, 3, 4, 5]);
  for (let no = 6; no <= 35; no += 1) rig.write(no, { minutes: 1 });

  let out = await rig.read({ sid: SID, limit: 5 }, { fresh: true });
  assert.deepEqual(rowNos(out.content), [31, 32, 33, 34, 35],
    `重启、被提及或直接读都先看现在最近一屏，不把旧未读倒出来：\n${out.content}`);
  assert.match(out.content, /上次看过之后 6\+ 条新的/u, out.content);
  assert.equal(out.content.includes('继续 read_channel'), false, out.content);
  assert.match(out.content, /更早：before=/u, out.content);
  assert.match((await rig.read({ sid: SID, limit: 5 })).content, /没有新消息/u);

  const seen: number[] = [...rowNos(out.content)];
  let before = Number(/更早：before=(\d+)/u.exec(out.content)![1]);
  for (let page = 0; page < 5; page += 1) {
    out = await rig.read({ sid: SID, before, limit: 5 });
    const rows = rowNos(out.content);
    assert.equal(rows.length, 5, out.content);
    seen.unshift(...rows);
    before = Number(/更早：before=(\d+)/u.exec(out.content)![1]);
  }
  assert.deepEqual(seen, Array.from({ length: 30 }, (_, i) => i + 6), '用 before 往前翻覆盖 6–35，不重不漏');
  const marks = rig.readEvents();
  assert.equal(marks.at(-1)!.upToSeq, 35);
  assert.ok((marks.at(-1) as { upToEventSeq?: number }).upToEventSeq! > 0, '同时持久事件级水位');
});

test('跨重启：末尾是她自己的发言时已读过的不再当“新消息”重放', async (t) => {
  const rig = await makeRig(t);
  for (let no = 1; no <= 5; no += 1) rig.write(no);
  await rig.read({ sid: SID, limit: 5 });
  rig.speak('只有我刚说的这一句', 'sp-trailing', 1);
  const before = await rig.read({ sid: SID, limit: 5 });
  assert.ok(before.content.includes('只有我刚说的这一句'), before.content);
  const after = await rig.read({ sid: SID, limit: 5 }, { fresh: true });
  assert.equal(after.content.includes('只有我刚说的这一句'), false, after.content);
  assert.match(after.content, /没有新消息/u, after.content);
});

test('被提及后直接用：先看现在最近一屏，提及在屏内并标 ▶；更早的旧未读不抢位置', async (t) => {
  const rig = await makeRig(t);
  for (let no = 1; no <= 5; no += 1) rig.write(no);
  await rig.read({ sid: SID, limit: 5 });
  for (let no = 6; no <= 39; no += 1) rig.write(no, { minutes: 1 });
  rig.write(40, { minutes: 1, at: true });

  const out = await rig.read({ sid: SID, limit: 5 });
  assert.equal(out.isError, undefined, out.content);
  assert.deepEqual(rowNos(out.content), [36, 37, 38, 39, 40],
    `被提及后默认读现在最近一屏，而不是从第 6 句开始回补：\n${out.content}`);
  const marked = out.content.split('\n').filter(line => line.startsWith('▶ '));
  assert.equal(marked.length, 1, out.content);
  assert.ok(marked[0]!.includes('第 40 句'), out.content);
  assert.match(marked[0]!, /【.+ · 点名你】/u, out.content);
  assert.equal(out.content.includes('第 6 句'), false, '旧未读由 before 自己翻，不自动倒出');
  assert.equal(out.content.includes('继续 read_channel'), false, out.content);
  assert.match(out.content, /更早：before=/u, out.content);
  assert.equal((await rig.read({ sid: SID, limit: 5 })).content, `${SID}：没有新消息。`);
});
