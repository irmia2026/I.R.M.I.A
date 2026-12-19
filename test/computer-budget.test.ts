import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { BenchmarkBudget } from '../src/computer/benchmark-budget.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';
import { existsSync, writeFileSync } from 'node:fs';

test('paid benchmark reserves the worst case and retains unknown billing after restart', () => {
  const file = join(tempDirSync('irmia-cua-budget-'), 'budget.json');
  const first = new BenchmarkBudget(file, 0.1);
  const request = first.reserve(10_000, 2, 2048);
  const reserved = first.charged;
  first.settle(request, null);
  assert.equal(first.charged, reserved);
  assert.throws(() => new BenchmarkBudget(file, 0.1), /EEXIST/);
  first.close();
  const resumed = new BenchmarkBudget(file, 0.1);
  try {
    assert.equal(resumed.charged, reserved);
    assert.throws(() => resumed.reserve(100_000, 100, 4096), /EXHAUSTED/);
  } finally { resumed.close(); }
});

test('a malformed budget journal preserves the file but releases the exclusive lock', () => {
  const file = join(tempDirSync('irmia-cua-budget-'), 'budget.json');
  writeFileSync(file, JSON.stringify({ rows: [{ id: 0, reserved: 1, charged: -1, settled: true }] }));
  assert.throws(() => new BenchmarkBudget(file), /Invalid budget journal/);
  assert.equal(existsSync(file + '.lock'), false);
  assert.equal(existsSync(file), true);
  assert.throws(() => new BenchmarkBudget(file, 11), /Invalid budget limit/);
});

test('settlement includes reasoning within output, rejects over-reservation and cannot settle twice', () => {
  const file = join(tempDirSync('irmia-cua-budget-'), 'budget.json');
  const budget = new BenchmarkBudget(file, 3);
  try {
    const id = budget.reserve(20_000, 1, 2048);
    budget.settle(id, { inputTokens: 4000, cachedTokens: 3000, outputTokens: 500 });
    assert.equal(budget.charged, (1000 * 2 + 3000 * 0.04 + 500 * 8) / 1e6);
    assert.throws(() => budget.settle(id, null), /Invalid/);
    const excessive = budget.reserve(0, 0, 10);
    const before = budget.charged;
    assert.throws(() => budget.settle(excessive, { inputTokens: 1e6, cachedTokens: 0, outputTokens: 0 }), /EXCEEDED/);
    assert.equal(budget.charged, before);
  } finally { budget.close(); }
});

test('a new authorized campaign can use ten yuan without raising a previous journal limit', () => {
  const root = tempDirSync('irmia-cua-new-budget-');
  const old = new BenchmarkBudget(join(root, 'previous.json'), 3);
  old.reserve(100, 1, 100); old.close();
  assert.throws(() => new BenchmarkBudget(join(root, 'previous.json'), 10), /journal limit differs/);
  const next = new BenchmarkBudget(join(root, 'next.json'), 10);
  try { assert.equal(next.charged, 0); assert.equal(next.limit, 10); }
  finally { next.close(); }
});
