import assert from 'node:assert/strict';
import test from 'node:test';
import { BrowserObservations, BrowserSnapshotBuilder, BROWSER_CHECKPOINT_INTERVAL,
  BROWSER_OBSERVATION_TOKENS, type AxNode } from '../src/browser/observation.ts';
import { estimateTokens } from '../src/tools/registry.ts';
import type { ToolContext } from '../src/tools/types.ts';
import { makeRealWakeRig } from './fixtures/real-wake-rig.ts';

const ctx: ToolContext = { callId: 'browser-unit', turn: 1, step: 1, workspaceRoot: '/workspace',
  observationScope: 'main:turn-1', signal: new AbortController().signal };
const node = (id: number, role = 'button', name = `静态按钮 ${id}`): AxNode => ({
  nodeId: String(id), backendDOMNodeId: id, parentId: 'root', role: { value: role }, name: { value: name },
});
const page = () => Array.from({ length: 200 }, (_, index) => node(index + 1));
const capture = (builder: BrowserSnapshotBuilder, nodes: AxNode[], url = 'https://example.test/', title = 'Page') =>
  builder.capture(nodes, url, title);

test('references remain stable for existing nodes and are never reused after removal', () => {
  const builder = new BrowserSnapshotBuilder('e1');
  const first = capture(builder, [node(1)]);
  const second = capture(builder, [node(1, 'button', 'changed name')]);
  assert.equal(first.rows[0]!.ref, second.rows[0]!.ref);
  capture(builder, []);
  const restored = capture(builder, [node(1)]);
  assert.notEqual(restored.rows[0]!.ref, first.rows[0]!.ref);
});

test('observation includes control state and redacts password values', () => {
  const password = { ...node(1, 'textbox', 'Password'), value: { value: 'DO-NOT-EXPOSE' },
    properties: [{ name: 'protected', value: { value: true } }] };
  const checkbox = { ...node(2, 'checkbox', 'Consent'), properties: [
    { name: 'checked', value: { value: false } }, { name: 'disabled', value: { value: true } },
  ] };
  const output = capture(new BrowserSnapshotBuilder('e1'), [password, checkbox]).lines.join('\n');
  assert.doesNotMatch(output, /DO-NOT-EXPOSE/);
  assert.match(output, /密码已隐藏/);
  assert.match(output, /checked=false/);
  assert.match(output, /disabled=true/);
});

test('deltas report additions, removals, body text, values and control state', () => {
  const builder = new BrowserSnapshotBuilder('e1');
  const receipts = new BrowserObservations();
  const nodes = [...page(), node(201, 'textbox', 'Query'), node(202, 'StaticText', 'Submitting')];
  const first = capture(builder, nodes);
  receipts.read('t1', first, ctx);
  const changed = nodes.slice(1).map(n => n.backendDOMNodeId === 201
    ? { ...n, value: { value: 'new input' }, properties: [{ name: 'disabled', value: { value: true } }] }
    : n.backendDOMNodeId === 202 ? node(202, 'StaticText', 'Submitted successfully') : n);
  changed.push(node(203, 'button', 'Continue'));
  const result = receipts.afterAction('t1', capture(builder, changed), ctx);
  assert.match(result, /\[增量 /);
  assert.match(result, /- \[e1_1\]/);
  assert.match(result, /\+ .*Continue/);
  assert.match(result, /~ .*Submitted successfully/);
  assert.match(result, /~ .*new input.*disabled=true/);
  assert.doesNotMatch(result, /静态按钮 100/);
});

test('no-change receipts are small; scopes, navigation, reordering and forceFull rebase', () => {
  const builder = new BrowserSnapshotBuilder('e1');
  const receipts = new BrowserObservations();
  receipts.read('t1', capture(builder, page()), ctx);
  const stable = receipts.afterAction('t1', capture(builder, page()), ctx);
  assert.match(stable, /未变化/);
  assert.ok(estimateTokens(stable) < 100);
  const other = { ...ctx, observationScope: 'worker:turn-1' };
  assert.match(receipts.afterAction('t1', capture(builder, page()), other), /\[全量 /);
  assert.match(receipts.afterAction('t1', capture(builder, page()), other, true), /\[全量 /);
  assert.match(receipts.afterAction('t1', capture(builder, page().reverse()), other), /\[全量 /);
  assert.match(receipts.afterAction('t1', capture(new BrowserSnapshotBuilder('e2'), page()), other), /\[全量 /);
  assert.match(receipts.afterAction('t1', capture(builder, page(), 'https://example.test/new'), other), /\[全量 /);
});

test('periodic full checkpoints bound dependence on old receipts; tab closure clears baselines', () => {
  const builder = new BrowserSnapshotBuilder('e1');
  const receipts = new BrowserObservations();
  receipts.read('t1', capture(builder, page()), ctx);
  for (let index = 0; index < BROWSER_CHECKPOINT_INTERVAL; index++) {
    assert.match(receipts.afterAction('t1', capture(builder, page()), ctx), /\[增量 /);
  }
  assert.match(receipts.afterAction('t1', capture(builder, page()), ctx), /\[全量 /);
  receipts.prune([]);
  assert.match(receipts.afterAction('t1', capture(builder, page()), ctx), /\[全量 /);
});

test('find and pagination do not manufacture mass removals or hide changes outside the filter', () => {
  const builder = new BrowserSnapshotBuilder('e1');
  const receipts = new BrowserObservations();
  const initial = page();
  receipts.read('t1', capture(builder, initial), ctx);
  const changed = initial.map(n => n.backendDOMNodeId === 50 ? node(50, 'button', 'Changed outside filter') : n);
  const filtered = receipts.read('t1', capture(builder, changed), ctx, { text: '静态按钮 100' });
  assert.match(filtered, /静态按钮 100/);
  assert.doesNotMatch(filtered, /Changed outside filter/);
  const next = receipts.afterAction('t1', capture(builder, changed), ctx);
  assert.match(next, /Changed outside filter/);
  assert.doesNotMatch(next, /^- /mu);
  const paged = receipts.read('t1', capture(builder, changed), ctx, { offset: 100, limit: 5 });
  assert.match(paged, /offset=105/);
  assert.match(receipts.afterAction('t1', capture(builder, changed), ctx), /未变化/);
});

test('new rows outside the initial page are reported; unread removals are not fabricated', () => {
  const builder = new BrowserSnapshotBuilder('e1');
  const receipts = new BrowserObservations();
  const nodes = Array.from({ length: 500 }, (_, index) => node(index + 1));
  const first = receipts.read('t1', capture(builder, nodes), ctx);
  assert.match(first, /offset=250/);
  const delta = receipts.afterAction('t1', capture(builder, [...nodes, node(999, 'button', 'New tail action')]), ctx);
  assert.match(delta, /\+ .*New tail action/);
  assert.doesNotMatch(delta, /静态按钮 400/);
  const removed = receipts.afterAction('t1', capture(builder, [...nodes.slice(0, 499), node(999, 'button', 'New tail action')]), ctx);
  assert.match(removed, /移除 1/);
  assert.match(removed, /未展示内容被移除/);
  assert.doesNotMatch(removed, /未变化/);
});

test('unpublished refs after a paged full checkpoint require a read before reuse', () => {
  const builder = new BrowserSnapshotBuilder('e1');
  const receipts = new BrowserObservations();
  const nodes = Array.from({ length: 500 }, (_, index) => node(index + 1));
  const snapshot = capture(builder, nodes);
  const tail = snapshot.rows[499]!.ref!;
  receipts.read('t1', snapshot, ctx);
  assert.equal(receipts.knowsReference('t1', ctx, tail), false);
  receipts.read('t1', capture(builder, nodes), ctx, { text: '静态按钮 500' });
  assert.equal(receipts.knowsReference('t1', ctx, tail), true);
  receipts.afterAction('t1', capture(builder, nodes), ctx, true);
  assert.equal(receipts.knowsReference('t1', ctx, tail), false);
});

test('a filtered read which discovers removed known nodes triggers a full rebase', () => {
  const builder = new BrowserSnapshotBuilder('e1');
  const receipts = new BrowserObservations();
  receipts.read('t1', capture(builder, page()), ctx);
  receipts.read('t1', capture(builder, page().slice(1)), ctx, { text: '按钮 100' });
  assert.match(receipts.afterAction('t1', capture(builder, page().slice(1)), ctx), /\[全量 /);
});

test('clearing an input reports its empty value rather than omitting the field', () => {
  const builder = new BrowserSnapshotBuilder('e1');
  const receipts = new BrowserObservations();
  receipts.read('t1', capture(builder, [...page(), { ...node(500, 'textbox', 'Query'), value: { value: 'old' } }]), ctx);
  const result = receipts.afterAction('t1', capture(builder, [...page(), { ...node(500, 'textbox', 'Query'), value: { value: '' } }]), ctx);
  assert.match(result, /~ .*textbox "Query" value=""/);
});

test('full snapshots stay within output budget and truncated captures never infer deletions', () => {
  const builder = new BrowserSnapshotBuilder('e1');
  const receipts = new BrowserObservations();
  const nodes = Array.from({ length: 1300 }, (_, index) => node(index + 1, 'button', '非常长的页面内容'.repeat(80)));
  const first = capture(builder, nodes);
  assert.equal(first.rows.length, 1200);
  const text = receipts.read('t1', first, ctx);
  assert.ok(estimateTokens(text) < BROWSER_OBSERVATION_TOKENS);
  assert.match(text, /不是完整页面/);
  const next = receipts.afterAction('t1', capture(builder, nodes.slice(1)), ctx);
  assert.match(next, /\[全量 /);
  assert.doesNotMatch(next, /^- /mu);
});

test('synthetic receipt benchmark includes periodic full checkpoints', t => {
  const builder = new BrowserSnapshotBuilder('e1');
  const receipts = new BrowserObservations();
  const nodes = [...page(), node(201, 'StaticText', 'Result 0')];
  receipts.read('t1', capture(builder, nodes), ctx);
  let fullTokens = 0;
  let optimizedTokens = 0;
  let fullCheckpoints = 0;
  for (let index = 1; index <= 20; index++) {
    const snapshot = capture(builder, [...nodes.slice(0, -1), node(201, 'StaticText', `Result ${index}`)]);
    fullTokens += estimateTokens(`标签页 t1 · ${snapshot.title}\n${snapshot.url}\n${snapshot.lines.slice(0, 250).join('\n')}`);
    const text = receipts.afterAction('t1', snapshot, ctx);
    optimizedTokens += estimateTokens(text);
    if (text.includes('[全量 ')) fullCheckpoints++;
  }
  const savings = 1 - optimizedTokens / fullTokens;
  assert.ok(savings > 0.7, `Expected useful output savings, got ${savings}`);
  assert.ok(fullCheckpoints > 0, 'Benchmark must include checkpoint costs');
  t.diagnostic(JSON.stringify({ kind: 'synthetic-browser-receipts', steps: 20, fullTokens,
    optimizedTokens, fullCheckpoints, estimatedSavingsPercent: savings * 100 }));
});

test('real turn execution forwards a distinct observation scope for each turn', async t => {
  const scopes: Array<string | undefined> = [];
  const call = { toolCalls: [{ callId: 'scope', name: 'scope_probe', arguments: '{}' }] };
  const rig = await makeRealWakeRig({ stream: [call, { toolCalls: [] }, call, { toolCalls: [] }],
    registerTools: [{ name: 'scope_probe', handler: async (_, ctx) => {
      scopes.push(ctx.observationScope); return { content: 'ok' };
    } }],
  });
  t.after(() => rig.dispose());
  rig.append('wake/manual', { note: 'first' }); await rig.tick();
  rig.append('wake/manual', { note: 'second' }); await rig.tick();
  assert.equal(scopes.length, 2);
  assert.ok(scopes.every(Boolean));
  assert.notEqual(scopes[0], scopes[1]);
});
