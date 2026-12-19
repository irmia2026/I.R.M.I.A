import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeCuaTrials } from '../tools/summarize-cua-benchmark.ts';

const row = (project: string, caseId: number, verified: boolean, elapsedMs: number, runId = 'v2') => ({
  runId, model: 'fixture', reasoning: 'low', fixtureHash: 'fixed', project, caseId, round: 1, verified,
  elapsedMs, calls: 2, imageReads: 3, inputTokens: 5000, outputTokens: 100, cachedTokens: 3000, reason: verified ? 'verified_fixture_state' : 'step_limit',
});

test('benchmark comparisons retain failed attempts and separate unmatched trials and protocol versions', () => {
  const report = summarizeCuaTrials([row('irmia', 1, true, 100), row('coopanion', 1, false, 1000), row('irmia', 2, true, 20), row('irmia', 1, true, 10, 'v1')]);
  assert.equal(report.pairedTrials, 1);
  assert.equal(report.unpairedAttempts, 2);
  assert.equal(report.summaries.length, 3);
  const failed = report.pairedSummaries.find(s => s.group.endsWith(':coopanion'))!;
  assert.equal(failed.trials, 1);
  assert.equal(failed.successes, 0);
  assert.equal(failed.imageReads, 3);
  assert.equal(failed.peakEstimatedCny, (2000 * 2 + 3000 * .04 + 100 * 8) / 1e6);
  assert.equal(failed.successfulMedianMs, null);
  assert.equal(failed.p95Ms, 1000);
});

test('duplicate and invalid usage records cannot silently distort the comparison', () => {
  const first = row('irmia', 1, true, 10);
  assert.throws(() => summarizeCuaTrials([first, first]), /Duplicate/);
  assert.throws(() => summarizeCuaTrials([{ ...first, cachedTokens: 5001 }]), /cached/);
  assert.throws(() => summarizeCuaTrials([{ ...first, calls: -1 }]), /metric/);
});

test('failed API attempts keep their image reads and their conservative reservation in the project cost', () => {
  const report = summarizeCuaTrials([
    { ...row('irmia', 1, true, 10), chargedCnyCumulative: .12, attemptedCalls: 3, attemptedImageReads: 4 },
    { ...row('coopanion', 1, false, 100), chargedCnyCumulative: .18, attemptedCalls: 3, attemptedImageReads: 6 },
  ], { v2: .1 });
  assert.equal(report.summaries[1]!.attemptedCalls, 3);
  assert.equal(report.summaries[1]!.imageReads, 6);
  assert.equal(report.summaries[1]!.normalizedImageTokens, 6144);
  assert.ok(Math.abs(report.summaries[1]!.chargedUpperCny! - .06) < 1e-9);
});

test('a budget cutoff keeps costs in totals but cannot become a project failure in the paired comparison', () => {
  const report = summarizeCuaTrials([
    row('irmia', 1, true, 100),
    { ...row('coopanion', 1, false, 10), reason: 'BENCHMARK_BUDGET_EXHAUSTED' },
  ]);
  assert.equal(report.summaries.length, 2);
  assert.equal(report.pairedTrials, 0);
  assert.equal(report.pairedSummaries.length, 0);
});

test('desktop failure before any API request is kept as infrastructure, outside paired project scores', () => {
  const report = summarizeCuaTrials(['irmia', 'coopanion'].map(project => ({ ...row(project, 1, false, 1000), calls: 0, reason: 'winSetCursorPos 2460 100' })));
  assert.equal(report.infrastructureAttempts, 2);
  assert.equal(report.pairedTrials, 0);
  assert.equal(report.summaries.length, 2);
  const focus = summarizeCuaTrials(['irmia', 'coopanion'].map(project => ({ ...row(project, 1, false, 1000), calls: 0, reason: 'FIXTURE_LOST_FOREGROUND' })));
  assert.equal(focus.infrastructureAttempts, 2);
  assert.equal(focus.pairedTrials, 0);
});

test('three-way runs retain complete cohorts and report each matched project pair separately', () => {
  const report = summarizeCuaTrials([
    row('irmia-baseline', 1, true, 300), row('irmia', 1, true, 100), row('coopanion', 1, false, 200),
    row('irmia-baseline', 2, true, 300), row('irmia', 2, true, 100),
    { ...row('coopanion', 2, false, 10), reason: 'BENCHMARK_BUDGET_EXHAUSTED' },
  ]);
  assert.equal(report.pairedTrials, 1);
  assert.equal(report.pairedSummaries.length, 3);
  const native = report.comparisons.find(c => c.group.endsWith(':irmia:irmia-baseline'))!;
  assert.equal(native.pairedTrials, 2, 'a third-project cutoff does not erase a completed native pair');
  assert.equal(report.comparisons.find(c => c.group.endsWith(':coopanion:irmia'))!.pairedTrials, 1);
});
