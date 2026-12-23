/**
 * v3.1 重置与交接回归：真实 EventLog/fold/RealLoop/render，假模型只记录请求。
 * 以及旧版无边界证明摘要的首次请求迁移/隔离（v121）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { makeRealWakeRig, RIG_NOW } from './fixtures/real-wake-rig.ts';
import { fold, applyOne } from '../src/state/fold.ts';
import { RECENT_TAIL_TOKENS } from '../src/runtime/agent-loop.ts';
import type { AppEvent } from '../src/log/types.ts';

const marks = {
  A: 'OLD_JUNIPER_908', B: 'MIDDLE_YEW_314', C: 'NEW_CEDAR_732',
  P: 'PENDING_MAPLE_492', D: 'CURRENT_MOSS_519', F: 'FILE_OAK_684', H: 'CUSTOM_ASH_337',
};
const tag = (text: string): string => Object.keys(marks).filter((k) => text.includes(marks[k as keyof typeof marks])).join('') || '-';
const tagsOf = (event: { data: { summary: string } }): string => tag(event.data.summary);

async function open(dataDir?: string) {
  const rig = await makeRealWakeRig({
    stream: Array.from({ length: 20 }, () => ({})),
    patchConfig(config) {
      if (dataDir !== undefined) config.dataDir = dataDir;
      config.persona.owner = 'local-test';
      config.persona.memoryEnabled = true;
      config.persona.recallEnabled = false;
      config.persona.compactionThresholdTokens = 12000;
    },
  });
  if (dataDir !== undefined) Object.assign(rig.projection, fold(await rig.events()));
  return rig;
}

async function say(rig: Awaited<ReturnType<typeof open>>, note: string) {
  const before = rig.requests.length;
  rig.append('wake/manual', { note, person: 'local-test' });
  await rig.tick();
  assert.equal(rig.requests.length, before + 1, `expected one request for ${note.slice(0, 16)}`);
  return rig.requests.at(-1)!.request;
}

const body = (rig: Awaited<ReturnType<typeof open>>): string => JSON.stringify(rig.requests.at(-1)!.request.input);
const summaries = (events: readonly AppEvent[]) =>
  events.filter((e): e is Extract<AppEvent, { type: 'compaction/summary' }> => e.type === 'compaction/summary');

async function reset(rig: Awaited<ReturnType<typeof open>>, web = false) {
  const before = rig.requests.length;
  if (web) {
    const row = {
      seq: rig.log.nextSeq(), ts: new Date(RIG_NOW).toISOString(), type: 'compaction/summary',
      visibility: 'internal', origin: 'test/web-reset',
      data: { coveredUpToSeq: rig.projection.lastSeq, summary: '清空对话历史' },
    } as unknown as AppEvent;
    rig.log.append(row, { sync: true });
    applyOne(rig.projection, row);
  } else {
    rig.loop.enqueueAgentReset({});
    await rig.tick();
  }
  assert.equal(rig.requests.length, before);
  const now = summaries(await rig.events()).at(-1);
  assert.equal(now?.visibility, 'internal');
  return now!;
}

async function slash(rig: Awaited<ReturnType<typeof open>>, handoff = '') {
  const before = rig.requests.length;
  rig.append('wake/manual', { note: '/compact' + (handoff ? ' ' + handoff : ''), person: 'local-test' });
  await rig.tick();
  assert.equal(rig.requests.length, before);
  const outcome = (await rig.events()).filter((e) => e.type === 'slash/handled').at(-1);
  assert.ok(outcome && outcome.type === 'slash/handled');
  return outcome.data.outcome;
}

function raw(rig: Awaited<ReturnType<typeof open>>, type: string, data: unknown, origin: string,
  visibility: 'model' | 'internal'): AppEvent {
  const event = {
    seq: rig.log.nextSeq(), ts: new Date(RIG_NOW).toISOString(), type, data, origin, visibility,
  } as unknown as AppEvent;
  rig.log.append(event, { sync: true });
  applyOne(rig.projection, event);
  return event;
}

interface ResetPlan {
  name: string;
  auto?: boolean;
  middle?: boolean;
  secondReset?: boolean;
  empty?: boolean;
  pending?: boolean;
  beforeMarker?: boolean;
  keepA?: boolean;
  custom?: boolean;
  file?: boolean;
  web?: boolean;
  expect: string;
}

async function runResetPlan(plan: ResetPlan) {
  const rig = await open();
  try {
    const data = join(rig.dir, 'data');
    if (plan.file) {
      const dir = join(data, 'workspace', 'MEMORIES');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'facts.md'), `## 稳定事实\n- 蓝鲸档案保存在 ${marks.F}\n`);
    }
    const oldSeq = (rig.append('wake/manual', { note: marks.A, person: 'local-test' })).seq;
    await rig.tick();
    assert.ok(body(rig).includes(marks.A));
    if (plan.keepA) {
      assert.equal(await slash(rig), 'compacted');
    } else if (plan.beforeMarker) {
      const p = rig.append('wake/manual', { note: marks.P, person: 'local-test' });
      rig.loop.enqueueAgentReset({});
      await rig.tick();
      const marker = summaries(await rig.events()).at(-1)!;
      assert.equal(marker.visibility, 'internal');
      assert.ok(marker.data.coveredUpToSeq < p.seq && p.seq < marker.seq);
      assert.equal(tag(body(rig)), 'P');
    } else {
      const cut = await reset(rig, plan.web === true);
      assert.ok(cut.data.coveredUpToSeq >= oldSeq);
    }
    if (plan.middle || plan.secondReset) {
      await say(rig, marks.B);
      assert.ok(!body(rig).includes(marks.A));
      if (plan.secondReset) await reset(rig);
      else assert.equal(await slash(rig), 'compacted');
    }
    const start = summaries(await rig.events()).length;
    let outcome: string | undefined;
    let pendingSeq: number | undefined;
    let first = '-';
    if (!plan.empty) {
      const text = marks.C + (plan.auto ? '垫'.repeat(60000) : '');
      first = tag(JSON.stringify((await say(rig, text)).input));
      assert.ok(first.includes('C'));
    }
    if (plan.auto) {
      const decision = (await rig.events()).filter((e) => e.type === 'compaction/decision').at(-1)!.data;
      assert.equal(decision.reason, 'wrote');
      assert.ok((decision.maskedTokens ?? 0) >= RECENT_TAIL_TOKENS);
    } else if (plan.pending) {
      pendingSeq = rig.append('wake/manual', { note: marks.P, person: 'local-test' }).seq;
      rig.loop.enqueueAgentCompact({});
      await rig.tick();
      assert.ok(body(rig).includes(marks.P));
    } else {
      outcome = await slash(rig, plan.custom ? marks.H : '');
    }
    const events = await rig.events();
    const generated = summaries(events).slice(start);
    if (!plan.empty) assert.equal(generated.length, 1, plan.name);
    if (plan.empty) assert.equal(generated.length, 0, `${plan.name}: no new summary`);
    const noteEvent = generated.at(-1);
    const note = noteEvent?.data.summary ?? '';
    if (pendingSeq !== undefined) assert.ok((noteEvent?.data.coveredUpToSeq ?? 0) < pendingSeq);
    await say(rig, marks.D + (plan.file ? ' 蓝鲸档案保存在何处？' : ''));
    const probe = tag(body(rig));
    const afterProbe = await rig.events();
    const injected = afterProbe.filter((e) => e.type === 'memory/selected').at(-1)?.data.injected ?? '';
    if (!plan.keepA) {
      assert.ok(!first.includes('A') && !note.includes(marks.A) && !probe.includes('A'), `${plan.name}: old A leaked`);
    }
    if (plan.secondReset) assert.ok(![first, note, probe].some((t) => t.includes(marks.B)));
    if (plan.pending) assert.ok(!note.includes(marks.P));
    for (const key of plan.expect) assert.ok(note.includes(marks[key as keyof typeof marks]) && probe.includes(key), `${plan.name}: lost ${key}`);
    if (plan.custom) assert.equal(note, marks.H);
    if (plan.file) assert.ok(injected.includes(marks.F));
    assert.ok(events.some((e) => e.type === 'wake/manual' && e.data.note === marks.A), `${plan.name}: original log kept`);
    return { first, note: noteEvent === undefined ? '-' : tagsOf(noteEvent), probe, outcome };
  } finally {
    rig.dispose();
  }
}

test('v3.1 重置边界：手动/自动压缩、连续重置、空历史、排队和普通压缩对照', async () => {
  const plans: ResetPlan[] = [
    { name: 'reset-slash', expect: 'C' },
    { name: 'reset-auto', auto: true, expect: 'C' },
    { name: 'web-event-slash', web: true, expect: 'C' },
    { name: 'reset-twice', secondReset: true, expect: 'C' },
    { name: 'reset-slash-auto', middle: true, auto: true, expect: 'BC' },
    { name: 'reset-empty', empty: true, expect: '' },
    { name: 'reset-pending', pending: true, expect: 'C' },
    { name: 'pending-before-marker', beforeMarker: true, expect: 'CP' },
    { name: 'ordinary-slash-auto', keepA: true, auto: true, expect: 'AC' },
    { name: 'reset-custom', custom: true, expect: 'H' },
    { name: 'reset-file', file: true, expect: 'C' },
  ];
  for (const plan of plans) {
    const result = await runResetPlan(plan);
    assert.ok(result.first !== '-' || plan.empty);
  }
});

test('重置后冷启动仍不把旧标记带进第一次压缩摘要', async () => {
  const rig1 = await open();
  const dataDir = join(rig1.dir, 'data');
  let rig2: Awaited<ReturnType<typeof open>> | undefined;
  try {
    rig1.append('wake/manual', { note: marks.A, person: 'local-test' });
    await rig1.tick();
    await reset(rig1);
    await say(rig1, marks.C);
    assert.ok(!body(rig1).includes(marks.A));
    rig1.loop.stop();
    rig1.log.close();
    rig2 = await open(dataDir);
    assert.equal(await slash(rig2), 'compacted');
    const note = summaries(await rig2.events()).at(-1)!.data.summary;
    assert.ok(note.includes(marks.C) && !note.includes(marks.A));
    await say(rig2, marks.D);
    assert.ok(!body(rig2).includes(marks.A));
  } finally {
    rig2?.dispose();
    rig1.dispose();
  }
});

test('跨进程冷启动：重置后新进程的第一次压缩仍不带旧标记', async () => {
  const rig = await open();
  try {
    rig.append('wake/manual', { note: marks.A, person: 'local-test' });
    await rig.tick();
    await reset(rig);
    rig.loop.stop();
    rig.log.close();
    const dataDir = join(rig.dir, 'data');
    const child = fileURLToPath(new URL('./fixtures/handoff-reset-child.ts', import.meta.url));
    const result = spawnSync(process.execPath, ['--experimental-strip-types', child, dataDir, marks.C, 'slash'], {
      encoding: 'utf8', timeout: 30000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const output = JSON.parse(result.stdout) as {
      requests: number; lastInput: unknown;
      summaries: Array<{ summary: string; source?: string }>;
    };
    const last = JSON.stringify(output.lastInput);
    assert.ok(!last.includes(marks.A), 'cold process first request/next summary must not bring A back');
    assert.ok(last.includes(marks.C) && last.includes(marks.D));
    assert.ok(output.summaries.every((s) => !s.summary.includes(marks.A)));
  } finally {
    rig.dispose();
  }
});

test('旧版框架摘要首次请求前重建：同覆盖点替代生效、旧日志保留、重启不重复追加', async () => {
  const rig1 = await open();
  const dataDir = join(rig1.dir, 'data');
  let rig2: Awaited<ReturnType<typeof open>> | undefined;
  let rig3: Awaited<ReturnType<typeof open>> | undefined;
  try {
    rig1.append('wake/manual', { note: marks.A, person: 'local-test' });
    await rig1.tick();
    await reset(rig1);
    await say(rig1, marks.B);
    const covered = rig1.projection.lastSeq;
    const old = raw(rig1, 'compaction/summary', {
      coveredUpToSeq: covered, summary: `# 交接笔记\n${marks.A} ${marks.B}`,
    }, 'runtime/agent-loop', 'model');
    raw(rig1, 'compaction/decision', {
      turn: 1, historyTokens: 1, thresholdTokens: 0, reason: 'wrote',
      coveredUpToSeq: covered, previousCoveredUpToSeq: 0, maskedTokens: 1,
    }, 'runtime/agent-loop', 'internal');
    rig1.loop.stop();
    rig1.log.close();

    rig2 = await open(dataDir);
    const before = rig2.requests.length;
    assert.equal(before, 0);
    await say(rig2, marks.C);
    const first = tag(body(rig2));
    assert.ok(first.includes('B') && first.includes('C') && !first.includes('A'), `first=${first}`);
    const events = await rig2.events();
    const replacement = summaries(events).at(-1)!;
    assert.equal(replacement.data.coveredUpToSeq, old.data.coveredUpToSeq, 'same coverage replacement');
    assert.equal(replacement.data.source, 'migration');
    assert.equal(replacement.data.handoffRuleVersion, 2);
    assert.equal(replacement.data.supersedes, old.seq);
    assert.ok(replacement.data.summary.includes(marks.B) && !replacement.data.summary.includes(marks.A));
    assert.ok(events.some((e) => e.seq === old.seq && e.data.summary.includes(marks.A)), 'old raw log preserved');
    assert.ok(rig2.lines.some((line) => line.includes('[交接]') && line.includes('已按重置边界重建')));
    rig2.loop.stop();
    rig2.log.close();

    rig3 = await open(dataDir);
    await say(rig3, marks.D);
    assert.equal(summaries(await rig3.events()).length, 3, 'second cold start must not append another repair');
    assert.ok(!body(rig3).includes(marks.A));
    assert.ok(body(rig3).includes(marks.B) && body(rig3).includes(marks.D));
  } finally {
    rig3?.dispose();
    rig2?.dispose();
    rig1.dispose();
  }
});

test('旧版自定义交接保留；来源无法确认的旧框架摘要隔离并提示、重启不重复', async () => {
  const rig1 = await open();
  const dataDir = join(rig1.dir, 'data');
  let rig2: Awaited<ReturnType<typeof open>> | undefined;
  let rig3: Awaited<ReturnType<typeof open>> | undefined;
  try {
    rig1.append('wake/manual', { note: marks.A, person: 'local-test' });
    await rig1.tick();
    await reset(rig1);
    await say(rig1, marks.C);
    const covered = rig1.projection.lastSeq;
    raw(rig1, 'slash/handled', {
      kind: 'compact', name: 'compact', argument: marks.H, outcome: 'compacted',
      inputSeq: 1, coveredUpToSeq: covered, receipt: 'ok',
    }, 'runtime/real-loop', 'internal');
    const custom = raw(rig1, 'compaction/summary', {
      coveredUpToSeq: covered, summary: marks.H,
    }, 'runtime/real-loop', 'model');
    rig1.loop.stop();
    rig1.log.close();

    rig2 = await open(dataDir);
    await say(rig2, marks.D);
    assert.ok(body(rig2).includes(marks.H) && body(rig2).includes(marks.D));
    assert.ok(!body(rig2).includes(marks.A));
    const afterCustom = summaries(await rig2.events());
    assert.equal(afterCustom.length, 2, 'custom handoff must not be replaced');
    assert.equal(afterCustom.at(-1)!.seq, custom.seq);
    assert.equal(afterCustom.at(-1)!.data.summary, marks.H);
    rig2.loop.stop();
    rig2.log.close();

    // 来源不明的 runtime/real-loop 旧摘要（没有 slash/handled 收据）：暂停注入。
    const rigUnknown = await open(dataDir);
    let rigNext: Awaited<ReturnType<typeof open>> | undefined;
    try {
      await say(rigUnknown, marks.C);
      const cov = rigUnknown.projection.lastSeq;
      raw(rigUnknown, 'compaction/summary', {
        coveredUpToSeq: cov, summary: `# 交接笔记\n${marks.A} ${marks.C}`,
      }, 'runtime/real-loop', 'model');
      rigUnknown.loop.stop();
      rigUnknown.log.close();
      rigNext = await open(dataDir);
      await say(rigNext, marks.D);
      assert.ok(!body(rigNext).includes(marks.A));
      const all = summaries(await rigNext.events());
      const quarantine = all.at(-1)!;
      assert.equal(quarantine.data.source, 'quarantine');
      assert.equal(quarantine.data.handoffRuleVersion, 2);
      assert.ok(!quarantine.data.summary.includes(marks.A));
      assert.ok(rigNext.lines.some((line) => line.includes('[交接]') && line.includes('来源无法确认')));
      rigNext.loop.stop();
      rigNext.log.close();
      rig3 = await open(dataDir);
      await say(rig3, marks.B);
      assert.equal(summaries(await rig3.events()).length, all.length, 'quarantine must not repeat');
      assert.ok(!body(rig3).includes(marks.A));
    } finally {
      rigNext?.dispose();
      rigUnknown.dispose();
    }
  } finally {
    rig3?.dispose();
    rig2?.dispose();
    rig1.dispose();
  }
});

test('旧版自动摘要缺少 decision 凭据时隔离；旧版 slash 默认交接有收据才重建', async () => {
  const rig1 = await open();
  const dataDir = join(rig1.dir, 'data');
  let rig2: Awaited<ReturnType<typeof open>> | undefined;
  let rig3: Awaited<ReturnType<typeof open>> | undefined;
  let rig4: Awaited<ReturnType<typeof open>> | undefined;
  try {
    rig1.append('wake/manual', { note: marks.A, person: 'local-test' });
    await rig1.tick();
    await reset(rig1);
    await say(rig1, marks.B);
    const covered = rig1.projection.lastSeq;
    raw(rig1, 'compaction/summary', {
      coveredUpToSeq: covered, summary: `# 交接笔记\n${marks.A} ${marks.B}`,
    }, 'runtime/agent-loop', 'model'); // 没有同覆盖点的 compaction/decision(wrote) 证据
    rig1.loop.stop();
    rig1.log.close();

    rig2 = await open(dataDir);
    await say(rig2, marks.C);
    const firstQuarantined = tag(body(rig2));
    assert.ok(firstQuarantined.includes('C'));
    assert.ok(!firstQuarantined.includes('A') && !firstQuarantined.includes('B'));
    const quarantined = summaries(await rig2.events()).at(-1)!;
    assert.equal(quarantined.data.source, 'quarantine');
    assert.ok(!quarantined.data.summary.includes(marks.A));
    assert.ok(rig2.lines.some((line) => line.includes('[交接]') && line.includes('来源无法确认')));
    rig2.loop.stop();
    rig2.log.close();

    // 另一个全新日志：旧版 slash/默认（有 receipt、argument 为空）可以按重置边界重建。
    const fresh = await open();
    const freshDir = join(fresh.dir, 'data');
    try {
      fresh.append('wake/manual', { note: marks.A, person: 'local-test' });
      await fresh.tick();
      await reset(fresh);
      await say(fresh, marks.B);
      const cov = fresh.projection.lastSeq;
      raw(fresh, 'slash/handled', {
        kind: 'compact', name: 'compact', argument: '', outcome: 'compacted',
        inputSeq: 1, coveredUpToSeq: cov, receipt: 'ok',
      }, 'runtime/real-loop', 'internal');
      raw(fresh, 'compaction/summary', {
        coveredUpToSeq: cov, summary: `# 交接笔记\n${marks.A} ${marks.B}`,
      }, 'runtime/real-loop', 'model');
      fresh.loop.stop();
      fresh.log.close();
      rig3 = await open(freshDir);
      await say(rig3, marks.C);
      const firstRebuilt = tag(body(rig3));
      assert.ok(firstRebuilt.includes('B') && firstRebuilt.includes('C') && !firstRebuilt.includes('A'),
        `slash legacy first=${firstRebuilt}`);
      assert.equal(summaries(await rig3.events()).at(-1)!.data.source, 'migration');
      rig3.loop.stop();
      rig3.log.close();
      rig4 = await open(freshDir);
      await say(rig4, marks.D);
      assert.ok(!body(rig4).includes(marks.A));
    } finally {
      fresh.dispose();
    }
  } finally {
    rig4?.dispose();
    rig3?.dispose();
    rig2?.dispose();
    rig1.dispose();
  }
});

test('旧版摘要在连续重置后以最近重置覆盖点为下界重建', async () => {
  const rig1 = await open();
  const dataDir = join(rig1.dir, 'data');
  let rig2: Awaited<ReturnType<typeof open>> | undefined;
  try {
    rig1.append('wake/manual', { note: marks.A, person: 'local-test' });
    await rig1.tick();
    await reset(rig1);
    await say(rig1, marks.B);
    await reset(rig1);
    await say(rig1, marks.C);
    const covered = rig1.projection.lastSeq;
    raw(rig1, 'compaction/summary', {
      coveredUpToSeq: covered, summary: `# 交接笔记\n${marks.A} ${marks.B} ${marks.C}`,
    }, 'runtime/agent-loop', 'model');
    raw(rig1, 'compaction/decision', {
      turn: 1, historyTokens: 1, thresholdTokens: 0, reason: 'wrote',
      coveredUpToSeq: covered, previousCoveredUpToSeq: 0, maskedTokens: 1,
    }, 'runtime/agent-loop', 'internal');
    rig1.loop.stop();
    rig1.log.close();
    rig2 = await open(dataDir);
    await say(rig2, marks.D);
    const events = await rig2.events();
    const replacement = summaries(events).at(-1)!;
    assert.equal(replacement.data.source, 'migration');
    assert.ok(replacement.data.resetCoveredUpToSeq !== undefined
      && replacement.data.resetCoveredUpToSeq > 13, 'must use the latest reset coverage');
    assert.ok(replacement.data.summary.includes(marks.C));
    assert.ok(!replacement.data.summary.includes(marks.A) && !replacement.data.summary.includes(marks.B));
    assert.ok(!body(rig2).includes(marks.A) && !body(rig2).includes(marks.B));
    assert.ok(body(rig2).includes(marks.C) && body(rig2).includes(marks.D));
  } finally {
    rig2?.dispose();
    rig1.dispose();
  }
});
