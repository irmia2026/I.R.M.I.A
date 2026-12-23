/**
 * 关闭态请求字节的**接线前基线**回归。
 *
 * fixture 最初由 `829337f^`（Affect 接入提交的父提交，`RENDER_VERSION=80`）生成一次：
 *
 *   git worktree add --detach <tmp> 829337f^
 *   copy scripts/render-baseline-fixture.mts <tmp>/scripts/
 *   (cd <tmp> && node --experimental-strip-types scripts/render-baseline-fixture.mts) \
 *     > test/fixtures/render-baseline-pre-affect.json
 *
 * ⚠ 正常情况下 fixture 只许由旧树生成；v88 因为 SELF_BRIEF 是用户明确要求的模板换代，
 * 按当前关闭态请求重新锚定了一次。v104（2026-12-15 工具缩编）SELF_BRIEF 把 delegate 改成
 * subagent({action:'create'})——只动 instructions，input/tools/model 逐字相同；按当前关闭态
 * 重新锚定 fixture（不是用它掩盖非预期字节变化）。
 * v108/v109（2026-12-16 桌面主稿两次置换 SELF_BRIEF + WORK_STANDARD）：同样按当前关闭态请求
 * 重新锚定 fixture；这是知情的模板换代，不是 Affect 回潮。
 * v110：图片一次一清只改渲染期挑选、不改这份无图 fixture 的字节。
 * v111：此刻层会话清单加"最近 24 小时"只影响带 contact/sessions 的请求；这份无会话 fixture 不变。
 * v112：会话清单改私聊 3 / 群聊 3 限额；这份无会话 fixture 同样不变。
 * v113：文件化关系本卡改为窗口内冻结累积；这份无关系本卡的 fixture 不变。
 * v114：桌面 SELF_BRIEF §7 改为维护节奏/对象新口径（facts 自动、episodes 追加、STATE 凭印象改）；
 *   这份关闭态 fixture 的 instructions 按当前主稿重新锚定，input/tools 不变。
 * v119：SELF_BRIEF 增加短会话/成员/消息/附件引用说明；按当前关闭态请求重新锚定
 *   instructions（input/tools 不变，本夹具不含外部会话事件）。
 * v123：read_channel 回执换代——固定图例移入 SELF_BRIEF，重复的防注入提醒从此刻层与回执移除；
 *   按当前关闭态请求重新锚定 instructions（input/tools/model 仍逐字相同）。
 * v124：read_channel 默认改为现在最近一屏（更早由 before 自翻）；仅 instructions 改写，
 *   重新锚定 instructions 字段，input/tools/model 仍逐字不变。
 *
 * ## 为什么不是逐字节全等
 *
 * v88 因三件发言工具显式 to 与 speak 新回执修改了 `SELF_BRIEF`；v104 因工具缩编改了
 * `SELF_BRIEF` 的两处 delegate 指引；两次都按当前关闭态请求重新锚定 fixture；
 * 这是知情的模板换代，不是 Affect 回潮。
 *
 * 如果将来 `RENDER_VERSION` 又变、`SELF_BRIEF` 再改，`V82_STICKER_RULES` 会失配而红——
 * 这是有意的：那时要重新审视基线，而不是让这条用例悄悄失效。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EventLog } from '../src/log/event-log.ts';
import { fold } from '../src/state/fold.ts';
import { loadLatestSnapshot, writeSnapshot } from '../src/state/snapshot.ts';
import { loadProjectionCache, saveProjectionCache } from '../src/state/projection-cache.ts';
import { recover, timersOf } from '../src/runtime/recover.ts';
import { deriveRequest } from '../src/runtime/agent-loop.ts';
import type { AppEvent } from '../src/log/types.js';

const FIXTURE_URL = new URL('./fixtures/render-baseline-pre-affect.json', import.meta.url);
// Compare JSON bytes after normalizing Git's platform-dependent checkout line endings.
const FIXTURE_TEXT = readFileSync(FIXTURE_URL, 'utf8').replace(/\r\n/gu, '\n').trimEnd();
const FIXTURE = JSON.parse(FIXTURE_TEXT) as {
  model: string;
  instructions: string;
  input: unknown;
  tools: unknown;
};

// v85 重新锚定：SELF_BRIEF 已包含「情绪与欲望」节，条件静态后缀删除。
// fixture 是当前关闭态请求的完整字节；之后任何非知情变化都应让这条用例变红。

const NOW = '2026-10-29T10:00:00.000Z';
const PERSONA = {
  identity: '兼容性验证角色',
  constitution: '不越过工具授权边界',
  style: '简洁',
  state: '',
  personaHash: 'fixture',
  relationship: null,
};
const TOOLS = [{
  name: 'speak',
  description: '发送简短消息',
  parameters: { type: 'object', properties: { text: { type: 'string' } } },
}];

/** 固定事件夹具：一条用户消息 + 一条助理消息。seq/ts 固定，不读时钟。 */
const EVENTS: AppEvent[] = [
  {
    seq: 1,
    ts: '2026-10-29T09:58:00.000Z',
    type: 'message/user',
    visibility: 'model',
    data: { text: '基线夹具：今天有点累。', source: 'human' },
  } as AppEvent,
  {
    seq: 2,
    ts: '2026-10-29T09:58:30.000Z',
    type: 'message/assistant',
    visibility: 'model',
    data: { text: '那就先歇一会儿。', toolCalls: [] },
  } as AppEvent,
];

function request(events: readonly AppEvent[], affectLine: string | null) {
  return deriveRequest({
    persona: PERSONA,
    tools: TOOLS,
    timezone: 'Asia/Shanghai',
    lane: 'heavy',
    events,
    wakeEvent: null,
    taskCard: { title: '核对消息', turn: 1, step: 1, todoOpen: [] },
    now: NOW,
    model: 'fixture',
    channelRender: null,
    affectLine,
  });
}

function canonical(req: ReturnType<typeof request>): {
  model: string;
  instructions: string;
  input: unknown;
  tools: unknown;
} {
  return {
    model: req.model,
    instructions: req.instructions,
    input: req.input,
    tools: req.tools,
  };
}

/** 关闭态断言：整份关闭态请求与 v104 重新锚定的 fixture 逐字节相等。 */
function assertDisabledMatchesPreAffect(events: readonly AppEvent[] = EVENTS): void {
  const actual = canonical(request(events, null));
  assert.equal(JSON.stringify(actual, null, 2), FIXTURE_TEXT, '关闭态请求必须与 v104 fixture 逐字节相等');
}

test('关闭态：整份请求与 v104 重新锚定的 fixture 逐字节相等', () => {
  assertDisabledMatchesPreAffect();
});

test('开启态：规范已在 SELF_BRIEF，只多出此刻层情绪行；instructions 不变', () => {
  const disabled = canonical(request(EVENTS, null));
  const enabled = canonical(request(EVENTS, '情绪：平稳。'));

  assert.equal(enabled.model, disabled.model);
  assert.deepEqual(enabled.tools, disabled.tools, '情绪行绝不能改工具清单');
  assert.equal(enabled.instructions, disabled.instructions, '开关不再改系统前缀');
  assert.notEqual(
    JSON.stringify(enabled.input),
    JSON.stringify(disabled.input),
    '开启态必须多出此刻层情绪行',
  );
  const dumped = JSON.stringify(enabled.input);
  assert.equal(dumped.split('情绪：平稳。').length - 1, 1, '情绪行恰好一次');
});

type RecoverKind = 'cache' | 'snapshot';

/**
 * 两条恢复路径：
 *   · cache  —— 写一份与日志末尾严格相等的 projection.json，recover 必须命中它；
 *   · snapshot —— 不写 cache，只写 snap-<seq>.json，recover 必须从快照增量折叠。
 * 恢复后用**日志里的同一批事件**重新渲染，结果必须与 fixture 的关闭态基线一致。
 */
async function recoverEvents(kind: RecoverKind): Promise<readonly AppEvent[]> {
  const dir = await mkdtemp(join(tmpdir(), `irmia-affect-byte-${kind}-`));
  let log: EventLog | null = null;
  let recovered: Awaited<ReturnType<typeof recover>> | null = null;
  try {
    log = await EventLog.open(join(dir, 'events'));
    for (const event of EVENTS) {
      log.append({ ...event, seq: log.nextSeq() } as AppEvent, { sync: true });
    }
    const projection = fold(EVENTS);
    assert.equal(projection.lastSeq, 2, '夹具投影必须折到 seq 2');

    if (kind === 'cache') {
      await saveProjectionCache(dir, projection, projection.lastSeq);
      assert.notEqual(await loadProjectionCache(dir), null, 'cache 路径必须有一份可命中的投影缓存');
    } else {
      await writeSnapshot(dir, projection);
      assert.equal(await loadProjectionCache(dir), null, 'snapshot 路径必须没有投影缓存');
      assert.notEqual(await loadLatestSnapshot(dir), null, 'snapshot 路径必须有可用快照');
    }

    log.close();
    log = null;
    const recoveryLines: string[] = [];
    recovered = await recover({
      dataDir: dir,
      log: (_level, message) => {
        recoveryLines.push(message);
      },
    });
    // 证明 recover 真的走了预期那条恢复路径，而不是碰巧全量重放。
    const expected = kind === 'cache' ? '投影取自缓存' : '投影由快照增量折叠';
    assert.ok(
      recoveryLines.some((line) => line.includes(expected)),
      `${kind} 路径必须真的命中（期望日志含「${expected}」，实际：${recoveryLines.join(' / ')}）`,
    );

    const events: AppEvent[] = [];
    for await (const event of recovered.log.readAll()) events.push(event);
    assert.equal(events.length, EVENTS.length, '恢复不得凭空写事件，也不得丢事件');
    return events;
  } finally {
    timersOf(recovered as NonNullable<typeof recovered>)?.stop();
    recovered?.log.close();
    recovered?.lock.release();
    log?.close();
    await rm(dir, { recursive: true, force: true });
  }
}

for (const kind of ['cache', 'snapshot'] as const) {
  test(`恢复路径 ${kind}：关闭态渲染仍与 pre-affect fixture 一致`, async () => {
    const events = await recoverEvents(kind);
    assertDisabledMatchesPreAffect(events);

    // 两条路都应该与同一份 fixture 对齐；这里再明确断言 model/input/tools。
    const actual = canonical(request(events, null));
    assert.equal(actual.model, FIXTURE.model);
    assert.deepEqual(actual.input, FIXTURE.input);
    assert.deepEqual(actual.tools, FIXTURE.tools);
  });
}
