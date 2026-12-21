import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditPrefix } from '../src/model/prefix-audit.ts';
import type { RenderedRequest } from '../src/model/render.ts';

function request(lines: string[], tail = '', tools = 'tools'): RenderedRequest {
  return {
    input: [...lines, tail].map(content => ({ type: 'message', role: 'user', content })),
    context: {
      memory: { items: 0, hash: 'm' }, tools: { hash: tools }, instructions: { hash: 'i' },
      history: { items: lines.length }, wake: { items: 0 }, now: { tokens: 20 }, hint: { tokens: 0 },
    },
  } as unknown as RenderedRequest;
}

test('prefix audit compares beyond head, excludes volatile tail and stores no content', () => {
  const scope = {};
  const lines = Array.from({ length: 20 }, (_, i) => 'private' + i);
  const run = (values: string[], tail = '', tools?: string) =>
    auditPrefix(scope, request(values, tail, tools), 'm', 'responses', 50000, 100);
  assert.equal(run(lines).change, 'seed');
  const stable = run(lines, 'different');
  assert.equal(stable.change, 'stable');
  assert.ok(stable.largeHitGap);
  assert.equal(run([...lines, 'private']).change, 'append');
  const rewritten = run([...lines, 'private2b']);
  assert.equal(rewritten.change, 'rewrite');
  assert.equal(rewritten.firstItem, 21);
  assert.ok(!JSON.stringify(rewritten).includes('private'));
  assert.equal(run(['insert', ...lines, 'private2b']).change, 'insert');
  assert.equal(run([...lines, 'private2b']).change, 'remove');
  assert.equal(run(lines, '', 'changed').change, 'tools');
  assert.equal(auditPrefix({}, request(lines), 'm', 'responses', 1, 0).change, 'seed');
});

test('同一历史中的图片变化可见，尾部操作截图不当作历史改写', () => {
  const scope = {};
  function run(url: string, observation: boolean) {
    const r = request(['']);
    const image = { type: 'message' as const, role: 'user' as const,
      content: [{ type: 'input_image' as const, image_url: url }] };
    r.input[0] = image;
    if (observation) r.input.push(image);
    return auditPrefix(scope, r, 'm', 'responses', 50000, 20);
  }
  run('a', true);
  const next = run('a', false);
  assert.equal(next.change, 'stable');
  assert.equal(next.observationTail, true);
  assert.equal(next.largeHitGap, undefined);
  assert.equal(run('b', false).change, 'rewrite');
});

test('结构变化优先归因，未报告缓存时不推算落差', () => {
  const scope = {};
  const r = request(['a', 'b']);
  auditPrefix(scope, r, 'm', 'responses', 50000, 0);
  assert.equal(auditPrefix(scope, r, 'm', 'responses', 50000, 0).largeHitGap, undefined);
  assert.equal(auditPrefix(scope, request(['b', 'a']), 'm', 'responses', 50000, 20).change, 'move');
  assert.equal(auditPrefix(scope, r, 'm', 'chat', 50000, 20).change, 'protocol');
  assert.equal(auditPrefix(scope, r, 'm2', 'chat', 50000, 20).change, 'model');
  r.context.memory.hash = 'new';
  assert.equal(auditPrefix(scope, r, 'm2', 'chat', 50000, 20).change, 'memory');
});
