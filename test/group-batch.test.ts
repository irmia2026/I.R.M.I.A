/**
 * 群消息攒批门测试 — src/runtime/group-batch.ts
 *
 * 判据是纯函数，所以这里不需要搭循环：直接喂 pending + 事件表 + 时刻，
 * 把「私聊每句都看、群聊攒够再看」与四种不攒的情形逐条钉死。
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { AppEvent, PendingInput } from '../src/log/types.js';
import type { ChannelDebounceConfig } from '../src/config/config.js';
import { emptyProjection } from '../src/log/types.ts';
import { applyOne, wakeSourceOf } from '../src/state/fold.ts';
import { holdsGroupBatch, holdsInboundDebounce, planInboundBatch } from '../src/runtime/group-batch.ts';

const WINDOW_MS = 3 * 60_000;
const NOW = Date.parse('2026-06-01T12:00:00.000Z');

function minutesAgo(minutes: number): string {
  return new Date(NOW - minutes * 60_000).toISOString();
}

/** 造一个 wake/channel 事件（只填判据用到的字段） */
function channelEvent(seq: number, chatType: string, ts: string): AppEvent {
  return {
    seq, ts, type: 'wake/channel', visibility: 'model', origin: 'test/group-batch',
    data: { channel: 'qq-official', chatType, chatId: 'c1', person: 'p1', messageId: `m${seq}`, msgSeq: seq, text: 'x' },
  } as unknown as AppEvent;
}

function pending(...seqs: number[]): PendingInput[] {
  return seqs.map(seq => ({ wakeSeq: seq, source: 'channel' as const, claimCount: 0 }));
}

function gate(p: PendingInput[], events: AppEvent[], windowMs = WINDOW_MS): boolean {
  const bySeq = new Map(events.map(e => [e.seq, e]));
  return holdsGroupBatch({
    pending: p,
    getEvent: (seq) => bySeq.get(seq) ?? null,
    nowMs: NOW,
    windowMs,
  });
}

describe('群消息攒批门', () => {
  test('群聊消息刚进来：攒着（未到窗口）', () => {
    const events = [channelEvent(1, 'group-at', minutesAgo(0.5))];
    assert.equal(gate(pending(1), events), true);
  });

  test('群聊消息在窗口里攒着：到点就放行', () => {
    const events = [channelEvent(1, 'group-at', minutesAgo(3.5))];
    assert.equal(gate(pending(1), events), false, '超过窗口就不该再压着');
  });

  test('最早一条到点即放行，哪怕后面还有新消息', () => {
    const events = [
      channelEvent(1, 'group-at', minutesAgo(4)),
      channelEvent(2, 'group-at', minutesAgo(0.2)),
    ];
    assert.equal(gate(pending(1, 2), events), false);
  });

  test('单聊：每句都及时看，不攒', () => {
    const events = [channelEvent(1, 'c2c', minutesAgo(0.1))];
    assert.equal(gate(pending(1), events), false);
  });

  test('群里混进一条单聊：立即放行（私聊优先，不被人拖着）', () => {
    const events = [
      channelEvent(1, 'group-at', minutesAgo(1)),
      channelEvent(2, 'c2c', minutesAgo(0.1)),
    ];
    assert.equal(gate(pending(1, 2), events), false);
  });

  test('窗口配成 0：不攒，每条都唤醒', () => {
    const events = [channelEvent(1, 'group-at', minutesAgo(0.1))];
    assert.equal(gate(pending(1), events, 0), false);
  });

  test('队列里有非通道来源的唤醒：不攒（定时器/意图那些事不该被群消息拖住）', () => {
    const events = [channelEvent(1, 'group-at', minutesAgo(0.5))];
    const mixed: PendingInput[] = [
      ...pending(1),
      { wakeSeq: 2, source: 'timer', claimCount: 0 },
    ];
    assert.equal(gate(mixed, events), false);
  });

  test('取不到事件或不是通道唤醒：不攒（宁可多起一个 turn，也不把消息压在窗口里）', () => {
    assert.equal(gate(pending(99), [channelEvent(1, 'group-at', minutesAgo(0.5))]), false);
    const wrongType = {
      seq: 1, ts: minutesAgo(0.5), type: 'wake/timer', visibility: 'model', origin: 'x',
      data: { timerId: 't1', scheduledAt: minutesAgo(0.5) },
    } as unknown as AppEvent;
    assert.equal(gate(pending(1), [wrongType]), false);
  });

  test('时间戳全坏：不攒', () => {
    assert.equal(gate(pending(1), [channelEvent(1, 'group-at', 'not-a-time')]), false);
  });

  test('队列为空：不攒（没有要等的消息）', () => {
    assert.equal(gate([], []), false);
  });

  test('将来的 group（全量模式）走同一道攒批门', () => {
    const events = [channelEvent(1, 'group', minutesAgo(0.5))];
    assert.equal(gate(pending(1), events), true);
    const late = [channelEvent(1, 'group', minutesAgo(9))];
    assert.equal(gate(pending(1), late), false);
  });

  test('回归哨兵：真实 fold.applyOne 写入 wake/channel 时 source 必须为 channel，不得穿透攒批门', () => {
    assert.equal(wakeSourceOf('wake/channel'), 'channel');
    const p = emptyProjection();
    const ev = channelEvent(1, 'group-at', minutesAgo(0.5));
    applyOne(p, ev);
    assert.equal(p.pending.length, 1);
    assert.equal(p.pending[0]!.source, 'channel');
    assert.equal(
      holdsGroupBatch({
        pending: p.pending,
        getEvent: (seq) => (seq === ev.seq ? ev : null),
        nowMs: NOW,
        windowMs: WINDOW_MS,
      }),
      true,
    );
  });
});

describe('入站滑窗防抖门（holdsInboundDebounce）', () => {
  const BASE_DEBOUNCE: ChannelDebounceConfig = {
    enabled: true,
    baseMs: 2500,
    extendMs: 1000,
    maxQuietMs: 6000,
    maxWaitMs: 15000,
    guiBaseMs: 0,
    excludeSids: [],
  };

  function atOffset(msFromNow: number): string {
    return new Date(NOW + msFromNow).toISOString();
  }

  function foldEvents(events: AppEvent[]): { pending: PendingInput[]; getEvent: (seq: number) => AppEvent | null } {
    const p = emptyProjection();
    const bySeq = new Map<number, AppEvent>();
    for (const ev of events) {
      applyOne(p, ev);
      bySeq.set(ev.seq, ev);
    }
    return { pending: p.pending, getEvent: (seq) => bySeq.get(seq) ?? null };
  }

  function manualEvent(seq: number, ts: string, via?: string): AppEvent {
    return {
      seq, ts, type: 'wake/manual', visibility: 'model', origin: 'test/group-batch',
      data: { note: 'hi', ...(via === undefined ? {} : { via }) },
    } as unknown as AppEvent;
  }

  test('单条群消息：未满 baseMs 压住，满 baseMs 放行', () => {
    const { pending: p1, getEvent: g1 } = foldEvents([channelEvent(1, 'group-at', atOffset(-2000))]);
    assert.equal(holdsInboundDebounce({ pending: p1, getEvent: g1, nowMs: NOW, debounce: BASE_DEBOUNCE, legacyGroupWindowMs: WINDOW_MS }), true);

    const { pending: p2, getEvent: g2 } = foldEvents([channelEvent(1, 'group-at', atOffset(-2500))]);
    assert.equal(holdsInboundDebounce({ pending: p2, getEvent: g2, nowMs: NOW, debounce: BASE_DEBOUNCE, legacyGroupWindowMs: WINDOW_MS }), false);
  });

  test('连发顺延并受 maxQuietMs 封顶，总耗时受 maxWaitMs 硬顶强制放行', () => {
    // 2 条消息：quietTarget = min(6000, 2500 + 1000) = 3500ms；末条距今 3000ms → 继续等
    const batch2 = foldEvents([
      channelEvent(1, 'group-at', atOffset(-5000)),
      channelEvent(2, 'group-at', atOffset(-3000)),
    ]);
    assert.equal(holdsInboundDebounce({ ...batch2, nowMs: NOW, debounce: BASE_DEBOUNCE, legacyGroupWindowMs: WINDOW_MS }), true);

    // 末条距今 3600ms >= 3500ms → 放行
    const batch2Ready = foldEvents([
      channelEvent(1, 'group-at', atOffset(-5600)),
      channelEvent(2, 'group-at', atOffset(-3600)),
    ]);
    assert.equal(holdsInboundDebounce({ ...batch2Ready, nowMs: NOW, debounce: BASE_DEBOUNCE, legacyGroupWindowMs: WINDOW_MS }), false);

    // 6 条连发：quietTarget 封顶 6000ms，末条刚到 500ms 前，但首条已等满 15000ms → 硬顶强制放行
    const batchHardCap = foldEvents([
      channelEvent(1, 'group-at', atOffset(-15000)),
      channelEvent(2, 'group-at', atOffset(-12000)),
      channelEvent(3, 'group-at', atOffset(-9000)),
      channelEvent(4, 'group-at', atOffset(-6000)),
      channelEvent(5, 'group-at', atOffset(-3000)),
      channelEvent(6, 'group-at', atOffset(-500)),
    ]);
    assert.equal(holdsInboundDebounce({ ...batchHardCap, nowMs: NOW, debounce: BASE_DEBOUNCE, legacyGroupWindowMs: WINDOW_MS }), false);
  });

  test('群聊可选覆盖参数 groupBaseMs 生效，且混入私聊时按较短私聊窗口放行', () => {
    const cfg: ChannelDebounceConfig = { ...BASE_DEBOUNCE, baseMs: 2000, groupBaseMs: 5000 };
    const pureGroup = foldEvents([channelEvent(1, 'group-at', atOffset(-3000))]);
    assert.equal(holdsInboundDebounce({ ...pureGroup, nowMs: NOW, debounce: cfg, legacyGroupWindowMs: WINDOW_MS }), true);

    const mixedWithDirect = foldEvents([
      channelEvent(1, 'group-at', atOffset(-3000)),
      channelEvent(2, 'c2c', atOffset(-2500)),
    ]);
    // 2 条消息，私聊窗口 base=2000, extend=1000 → quietTarget=3000ms；
    // 末条距今 2500ms 仍在 3000ms 内，推进 600ms 到 3100ms 即按私聊窗放行（不等群的 5000ms）
    assert.equal(holdsInboundDebounce({ ...mixedWithDirect, nowMs: NOW, debounce: cfg, legacyGroupWindowMs: WINDOW_MS }), true);
    assert.equal(holdsInboundDebounce({ ...mixedWithDirect, nowMs: NOW + 600, debounce: cfg, legacyGroupWindowMs: WINDOW_MS }), false);
  });

  test('excludeSids（含 group-at 归一）、guiBaseMs=0、系统通报 via、非通道唤醒一律立放', () => {
    const cfgExclude: ChannelDebounceConfig = { ...BASE_DEBOUNCE, excludeSids: ['qq:group:c1'] };
    const groupEv = foldEvents([channelEvent(1, 'group-at', atOffset(-200))]);
    assert.equal(holdsInboundDebounce({ ...groupEv, nowMs: NOW, debounce: cfgExclude, legacyGroupWindowMs: WINDOW_MS }), false);

    // GUI 直聊 guiBaseMs=0 → 立放；guiBaseMs=2000 → 压住；带 via 系统通报 → 永远立放
    const guiEv = foldEvents([manualEvent(1, atOffset(-200))]);
    assert.equal(holdsInboundDebounce({ ...guiEv, nowMs: NOW, debounce: BASE_DEBOUNCE, legacyGroupWindowMs: WINDOW_MS }), false);
    assert.equal(holdsInboundDebounce({ ...guiEv, nowMs: NOW, debounce: { ...BASE_DEBOUNCE, guiBaseMs: 2000 }, legacyGroupWindowMs: WINDOW_MS }), true);

    const sysManual = foldEvents([manualEvent(1, atOffset(-200), 'compact')]);
    assert.equal(holdsInboundDebounce({ ...sysManual, nowMs: NOW, debounce: { ...BASE_DEBOUNCE, guiBaseMs: 2000 }, legacyGroupWindowMs: WINDOW_MS }), false);

    // 混入定时器 → 立放
    const mixedTimer = foldEvents([
      channelEvent(1, 'group-at', atOffset(-200)),
      { seq: 2, ts: atOffset(-100), type: 'wake/timer', visibility: 'model', origin: 'test', data: { timerId: 't1', scheduledAt: atOffset(-100) } } as unknown as AppEvent,
    ]);
    assert.equal(holdsInboundDebounce({ ...mixedTimer, nowMs: NOW, debounce: BASE_DEBOUNCE, legacyGroupWindowMs: WINDOW_MS }), false);
  });

  test('debounce.enabled=false 时平滑回退到旧 legacyGroupWindowMs 固定群窗', () => {
    const offCfg: ChannelDebounceConfig = { ...BASE_DEBOUNCE, enabled: false };
    const groupEv = foldEvents([channelEvent(1, 'group-at', minutesAgo(1))]);
    assert.equal(holdsInboundDebounce({ ...groupEv, nowMs: NOW, debounce: offCfg, legacyGroupWindowMs: WINDOW_MS }), true);
    assert.equal(holdsInboundDebounce({ ...groupEv, nowMs: NOW, debounce: offCfg, legacyGroupWindowMs: 0 }), false);

    // 关闭防抖时单聊立放（旧语义）
    const directEv = foldEvents([channelEvent(1, 'c2c', atOffset(-100))]);
    assert.equal(holdsInboundDebounce({ ...directEv, nowMs: NOW, debounce: offCfg, legacyGroupWindowMs: WINDOW_MS }), false);
  });
});

describe('分会话滑窗防抖与分批规划器（planInboundBatch）', () => {
  const BASE_DEBOUNCE: ChannelDebounceConfig = {
    enabled: true,
    baseMs: 2500,
    extendMs: 1000,
    maxQuietMs: 6000,
    maxWaitMs: 15000,
    guiBaseMs: 0,
    excludeSids: [],
  };

  function atOffset(msFromNow: number): string {
    return new Date(NOW + msFromNow).toISOString();
  }

  function chEv(seq: number, chatType: string, chatId: string, ts: string, channel = 'qq-official'): AppEvent {
    return {
      seq,
      ts,
      type: 'wake/channel',
      visibility: 'model',
      origin: 'test/group-batch',
      data: { channel, chatType, chatId, person: 'p1', messageId: `m${seq}`, msgSeq: seq, text: `msg-${seq}` },
    } as unknown as AppEvent;
  }

  function manEv(seq: number, ts: string, via?: string): AppEvent {
    return {
      seq,
      ts,
      type: 'wake/manual',
      visibility: 'model',
      origin: 'test/group-batch',
      data: { note: `m${seq}`, ...(via === undefined ? {} : { via }) },
    } as unknown as AppEvent;
  }

  function foldAll(events: AppEvent[]): { pending: PendingInput[]; getEvent: (seq: number) => AppEvent | null } {
    const p = emptyProjection();
    const bySeq = new Map<number, AppEvent>();
    for (const ev of events) {
      applyOne(p, ev);
      bySeq.set(ev.seq, ev);
    }
    return { pending: p.pending, getEvent: (seq) => bySeq.get(seq) ?? null };
  }

  test('分会话隔离：群 B 新消息不刷新群 A 静默截止，到期各自独立释放', () => {
    const { pending: p, getEvent } = foldAll([
      chEv(1, 'group-at', 'GA', atOffset(-2000)), // releaseAt = NOW + 500
      chEv(2, 'group-at', 'GB', atOffset(-500)),  // releaseAt = NOW + 2000
    ]);

    const holdPlan = planInboundBatch({ pending: p, getEvent, nowMs: NOW, debounce: BASE_DEBOUNCE, legacyGroupWindowMs: WINDOW_MS });
    assert.deepEqual(holdPlan, { action: 'hold', nextReleaseAtMs: NOW + 500, heldBuckets: 2 });

    // NOW + 500：群 A 到点释放，群 B 仍在自己桶内等待（未受群 A 影响，也未拖延群 A）
    const relA = planInboundBatch({ pending: p, getEvent, nowMs: NOW + 500, debounce: BASE_DEBOUNCE, legacyGroupWindowMs: WINDOW_MS });
    assert.equal(relA.action, 'release');
    if (relA.action === 'release') {
      assert.equal(relA.scopeKey, 'channel:qq:group:GA');
      assert.equal(relA.sessionSid, 'qq:group:GA');
      assert.deepEqual(relA.items.map((i) => i.wakeSeq), [1]);
      assert.equal(relA.heldBuckets, 1);
      assert.equal(relA.nextReleaseAtMs, NOW + 2000);
    }

    // 群 B 在 NOW + 100 连发一条：只顺延群 B 自己，群 A 仍在 NOW + 500 按原计划释放
    const { pending: p2, getEvent: g2 } = foldAll([
      chEv(1, 'group-at', 'GA', atOffset(-2000)),
      chEv(2, 'group-at', 'GB', atOffset(-500)),
      chEv(3, 'group-at', 'GB', atOffset(100)), // 2 条：quietTarget=3500 → NOW + 3600
    ]);
    const relA2 = planInboundBatch({ pending: p2, getEvent: g2, nowMs: NOW + 500, debounce: BASE_DEBOUNCE, legacyGroupWindowMs: WINDOW_MS });
    assert.equal(relA2.action, 'release');
    if (relA2.action === 'release') {
      assert.equal(relA2.sessionSid, 'qq:group:GA');
      assert.deepEqual(relA2.items.map((i) => i.wakeSeq), [1]);
      assert.equal(relA2.nextReleaseAtMs, NOW + 3600);
    }
  });

  test('群 A 防抖中 + c2c / gui / timer / excludeSids 到来：仅放行后者，绝不拖拽释放群 A', () => {
    const cases: Array<{
      label: string;
      extra: AppEvent;
      cfg?: ChannelDebounceConfig;
      expectedScope: string;
      expectedSid: string | null;
    }> = [
      {
        label: 'c2c 较短窗口先就绪（groupBaseMs=8000, baseMs=1000）',
        extra: chEv(2, 'c2c', 'U1', atOffset(-1000)),
        cfg: { ...BASE_DEBOUNCE, baseMs: 1000, groupBaseMs: 8000 },
        expectedScope: 'channel:qq:c2c:U1',
        expectedSid: 'qq:c2c:U1',
      },
      {
        label: 'gui 直聊（guiBaseMs=0）',
        extra: manEv(2, atOffset(-100)),
        expectedScope: 'gui',
        expectedSid: null,
      },
      {
        label: 'timer 唤醒（immediate 桶）',
        extra: {
          seq: 2, ts: atOffset(-100), type: 'wake/timer', visibility: 'model', origin: 'test',
          data: { timerId: 't1', scheduledAt: atOffset(-100) },
        } as unknown as AppEvent,
        expectedScope: 'immediate',
        expectedSid: null,
      },
      {
        label: 'excludeSids 命中群 B（含 group-at 归一）',
        extra: chEv(2, 'group-at', 'GB', atOffset(-100)),
        cfg: { ...BASE_DEBOUNCE, excludeSids: ['qq:group:GB'] },
        expectedScope: 'channel:qq:group:GB',
        expectedSid: 'qq:group:GB',
      },
    ];

    for (const c of cases) {
      const { pending: p, getEvent } = foldAll([
        chEv(1, 'group-at', 'GA', atOffset(-500)),
        c.extra,
      ]);
      const plan = planInboundBatch({
        pending: p,
        getEvent,
        nowMs: NOW,
        debounce: c.cfg ?? BASE_DEBOUNCE,
        legacyGroupWindowMs: WINDOW_MS,
      });
      assert.equal(plan.action, 'release', c.label);
      if (plan.action === 'release') {
        assert.equal(plan.scopeKey, c.expectedScope, c.label);
        assert.equal(plan.sessionSid, c.expectedSid, c.label);
        assert.deepEqual(plan.items.map((i) => i.wakeSeq), [2], `${c.label} 不得拉进仍在防抖的群 A`);
        assert.equal(plan.heldBuckets, 1, `${c.label} 下群 A 仍应在防抖`);
      }
    }
  });

  test('两群同时就绪时按最早 wakeSeq 逐桶出队，绝不跨群混批', () => {
    const { pending: p, getEvent } = foldAll([
      chEv(1, 'group-at', 'GA', atOffset(-5000)),
      chEv(2, 'group-at', 'GB', atOffset(-4500)),
      chEv(3, 'group-at', 'GA', atOffset(-4000)),
      chEv(4, 'group-at', 'GB', atOffset(-3600)),
    ]);

    const first = planInboundBatch({ pending: p, getEvent, nowMs: NOW, debounce: BASE_DEBOUNCE, legacyGroupWindowMs: WINDOW_MS });
    assert.equal(first.action, 'release');
    if (first.action === 'release') {
      assert.equal(first.sessionSid, 'qq:group:GA');
      assert.deepEqual(first.items.map((i) => i.wakeSeq), [1, 3]);
      assert.equal(first.heldBuckets, 0);
      assert.equal(first.nextReleaseAtMs, null);
    }

    const restPending = p.filter((item) => item.wakeSeq !== 1 && item.wakeSeq !== 3);
    const second = planInboundBatch({ pending: restPending, getEvent, nowMs: NOW, debounce: BASE_DEBOUNCE, legacyGroupWindowMs: WINDOW_MS });
    assert.equal(second.action, 'release');
    if (second.action === 'release') {
      assert.equal(second.sessionSid, 'qq:group:GB');
      assert.deepEqual(second.items.map((i) => i.wakeSeq), [2, 4]);
    }
  });

  test('immediate 桶优先于通道桶，且合并 heartbeat 与 self-organize 同批出队', () => {
    const hb = {
      seq: 3, ts: atOffset(-100), type: 'wake/heartbeat', visibility: 'model', origin: 'test',
      data: { quietSeconds: 60, idleTicks: 1, pressure: 0.1, probability: 1, roll: 0.1 },
    } as unknown as AppEvent;
    const selfOrg = manEv(4, atOffset(-50), 'self-organize');
    const { pending: p, getEvent } = foldAll([
      chEv(1, 'group-at', 'GA', atOffset(-500)),   // 防抖中
      chEv(2, 'group-at', 'GB', atOffset(-5000)),  // 已就绪
      hb,
      selfOrg,
    ]);

    const plan = planInboundBatch({ pending: p, getEvent, nowMs: NOW, debounce: BASE_DEBOUNCE, legacyGroupWindowMs: WINDOW_MS });
    assert.equal(plan.action, 'release');
    if (plan.action === 'release') {
      assert.equal(plan.scopeKey, 'immediate');
      assert.equal(plan.sessionSid, null);
      assert.deepEqual(plan.items.map((i) => i.wakeSeq), [3, 4]);
      assert.equal(plan.heldBuckets, 1);
    }
  });

  test('debounce.enabled=false（legacyGroupWindowMs）同样按会话隔离，不跨群拖延也不被 c2c 拖出', () => {
    const offCfg: ChannelDebounceConfig = { ...BASE_DEBOUNCE, enabled: false };
    const { pending: p, getEvent } = foldAll([
      chEv(1, 'group-at', 'GA', minutesAgo(1)),
      chEv(2, 'group-at', 'GB', minutesAgo(0.2)),
    ]);
    const holdPlan = planInboundBatch({ pending: p, getEvent, nowMs: NOW, debounce: offCfg, legacyGroupWindowMs: WINDOW_MS });
    assert.equal(holdPlan.action, 'hold');
    if (holdPlan.action === 'hold') {
      assert.equal(holdPlan.heldBuckets, 2);
      assert.equal(holdPlan.nextReleaseAtMs, Date.parse(minutesAgo(1)) + WINDOW_MS);
    }

    // 混入 c2c 后仅释放 c2c，群 A/B 仍在自己窗口等待
    const { pending: p2, getEvent: g2 } = foldAll([
      chEv(1, 'group-at', 'GA', minutesAgo(1)),
      chEv(2, 'c2c', 'U1', minutesAgo(0.1)),
    ]);
    const relDirect = planInboundBatch({ pending: p2, getEvent: g2, nowMs: NOW, debounce: offCfg, legacyGroupWindowMs: WINDOW_MS });
    assert.equal(relDirect.action, 'release');
    if (relDirect.action === 'release') {
      assert.equal(relDirect.sessionSid, 'qq:c2c:U1');
      assert.deepEqual(relDirect.items.map((i) => i.wakeSeq), [2]);
      assert.equal(relDirect.heldBuckets, 1);
    }
  });

  test('空队列返回 empty；时间戳异常或时钟倒拨（nowMs < earliestMs）fail-open 立即放行', () => {
    assert.deepEqual(
      planInboundBatch({ pending: [], getEvent: () => null, nowMs: NOW, debounce: BASE_DEBOUNCE, legacyGroupWindowMs: WINDOW_MS }),
      { action: 'empty' },
    );

    const badTs = foldAll([chEv(1, 'group-at', 'GA', 'invalid-ts')]);
    const badPlan = planInboundBatch({ ...badTs, nowMs: NOW, debounce: BASE_DEBOUNCE, legacyGroupWindowMs: WINDOW_MS });
    assert.equal(badPlan.action, 'release');
    if (badPlan.action === 'release') assert.deepEqual(badPlan.items.map((i) => i.wakeSeq), [1]);

    const futureEv = foldAll([chEv(1, 'group-at', 'GA', atOffset(5000))]);
    const clockSkewPlan = planInboundBatch({ ...futureEv, nowMs: NOW, debounce: BASE_DEBOUNCE, legacyGroupWindowMs: WINDOW_MS });
    assert.equal(clockSkewPlan.action, 'release');
    if (clockSkewPlan.action === 'release') assert.deepEqual(clockSkewPlan.items.map((i) => i.wakeSeq), [1]);
  });

  test('excludeSids 兼容 onebot-* 家族别名归一（onebot-work:group:12345 豁免 group-at）', () => {
    const cfg: ChannelDebounceConfig = {
      ...BASE_DEBOUNCE,
      excludeSids: ['onebot-work:group:12345'],
    };
    const { pending: p, getEvent } = foldAll([
      chEv(1, 'group-at', '12345', atOffset(-100), 'onebot-work'),
    ]);
    assert.equal(
      holdsInboundDebounce({ pending: p, getEvent, nowMs: NOW, debounce: cfg, legacyGroupWindowMs: WINDOW_MS }),
      false,
    );
    const plan = planInboundBatch({ pending: p, getEvent, nowMs: NOW, debounce: cfg, legacyGroupWindowMs: WINDOW_MS });
    assert.equal(plan.action, 'release');
    if (plan.action === 'release') {
      assert.equal(plan.sessionSid, 'onebot:group:12345');
      assert.deepEqual(plan.items.map((i) => i.wakeSeq), [1]);
    }
  });

  test('immediate 与已就绪 gui 合并为 immediate+gui 出队；gui 防抖中不拖拽、含 memory-maintain 不混入 gui', () => {
    const hb = {
      seq: 1, ts: atOffset(-100), type: 'wake/heartbeat', visibility: 'model', origin: 'test',
      data: { quietSeconds: 60, idleTicks: 1, pressure: 0.1, probability: 1, roll: 0.1 },
    } as unknown as AppEvent;
    const gui = manEv(2, atOffset(-50));

    // ① guiBaseMs=0 已就绪：合并出队 scopeKey === 'immediate+gui'
    const pair1 = foldAll([hb, gui]);
    const mergedReady = planInboundBatch({ ...pair1, nowMs: NOW, debounce: BASE_DEBOUNCE, legacyGroupWindowMs: WINDOW_MS });
    assert.equal(mergedReady.action, 'release');
    if (mergedReady.action === 'release') {
      assert.equal(mergedReady.scopeKey, 'immediate+gui');
      assert.equal(mergedReady.sessionSid, null);
      assert.deepEqual(mergedReady.items.map((i) => i.wakeSeq), [1, 2]);
      assert.equal(mergedReady.heldBuckets, 0);
    }

    // ② guiBaseMs=2000 且未到期：只放 immediate，不拖拽释放防抖中的 gui；到期后合并出队
    const guiDebouncingCfg: ChannelDebounceConfig = { ...BASE_DEBOUNCE, guiBaseMs: 2000 };
    const heldGuiPlan = planInboundBatch({ ...pair1, nowMs: NOW, debounce: guiDebouncingCfg, legacyGroupWindowMs: WINDOW_MS });
    assert.equal(heldGuiPlan.action, 'release');
    if (heldGuiPlan.action === 'release') {
      assert.equal(heldGuiPlan.scopeKey, 'immediate');
      assert.deepEqual(heldGuiPlan.items.map((i) => i.wakeSeq), [1]);
      assert.equal(heldGuiPlan.heldBuckets, 1);
    }
    const guiExpiredPlan = planInboundBatch({ ...pair1, nowMs: NOW + 2000, debounce: guiDebouncingCfg, legacyGroupWindowMs: WINDOW_MS });
    assert.equal(guiExpiredPlan.action, 'release');
    if (guiExpiredPlan.action === 'release') {
      assert.equal(guiExpiredPlan.scopeKey, 'immediate+gui');
      assert.deepEqual(guiExpiredPlan.items.map((i) => i.wakeSeq), [1, 2]);
    }

    // ③ immediate 含 memory-maintain（manual via 或 timer payload）时不混入已就绪 gui
    for (const maintainEv of [
      manEv(1, atOffset(-100), 'memory-maintain'),
      {
        seq: 1, ts: atOffset(-100), type: 'wake/timer', visibility: 'model', origin: 'test',
        data: { timerId: 'mm', scheduledAt: atOffset(-100), payload: { kind: 'memory-maintain' } },
      } as unknown as AppEvent,
    ]) {
      const pairMaintain = foldAll([maintainEv, gui]);
      const pMaintain = planInboundBatch({ ...pairMaintain, nowMs: NOW, debounce: BASE_DEBOUNCE, legacyGroupWindowMs: WINDOW_MS });
      assert.equal(pMaintain.action, 'release');
      if (pMaintain.action === 'release') {
        assert.equal(pMaintain.scopeKey, 'immediate');
        assert.deepEqual(pMaintain.items.map((i) => i.wakeSeq), [1]);
      }
    }
  });
});
