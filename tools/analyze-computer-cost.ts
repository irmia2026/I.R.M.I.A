/** Replay the actual media selectors without calling an LLM or operating the desktop. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import ts from 'typescript';
import { pickedImageSeqs } from '../src/model/render.ts';
import type { AppEvent } from '../src/log/types.ts';

const root = process.argv[2];
if (!root) throw new Error('Usage: node --experimental-strip-types tools/analyze-computer-cost.ts <Coopanion root>');
const path = join(root, 'packages/cortico-provider-coo/src/context.ts');
const original = readFileSync(path, 'utf8');
const source = 'const RESERVED_FRAME_NAMES = new Set(["fixture_frame"]);\n'
  + original.replace(/^import[^\n]*\n/gmu, '');
const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const { sinceLastDelivery } = await import('data:text/javascript;base64,' + Buffer.from(compiled).toString('base64'));
const event = (seq: number, type: string, data: unknown): AppEvent => ({ seq, type, data, visibility: 'model', at: '2026-11-19T00:00:00.000Z' } as AppEvent);
const observations = 11;

function irmia(native: boolean, selected = new Set(Array.from({ length: observations }, (_, i) => i))): number[] {
  const events: AppEvent[] = [];
  const counts: number[] = [];
  for (let i = 0; i < observations; i++) {
    if (i) events.push(event(events.length + 1, 'tool/call', { name: native ? 'computer_act' : 'mcp', turn: 1, step: i, callId: String(i), arguments: '{}', sideEffect: 'destructive' }));
    if (selected.has(i)) events.push(event(events.length + 1, 'image/attached', { key: `attachments/${native ? 'computer' : 'mcp/deskhand'}/${i}.jpg`, mime: 'image/jpeg' }));
    counts.push(pickedImageSeqs(events, 0, 2).size);
  }
  return counts;
}

function coo(newBatchEachStep: boolean): number[] {
  const context: unknown[] = [{ item: { type: 'message', role: 'user', content: 'fixture' }, context: {} }];
  const counts: number[] = [];
  for (let i = 0; i < observations; i++) {
    if (i && newBatchEachStep) context.push({ item: { type: 'function_call', name: 'fixture_frame', call_id: `f${i}`, arguments: '{}' }, context: {} });
    context.push({ item: { type: 'function_call', name: 'pet_cua_screenshot', call_id: `s${i}`, arguments: '{}' }, context: {} });
    context.push({ item: { type: 'function_call_output', call_id: `s${i}`, output: 'screenshot' }, context: { blobs: [{ handle: `log:${i}.jpg`, mime: 'image/jpeg' }] } });
    const filtered = sinceLastDelivery(context);
    counts.push(filtered.reduce((n: number, row: any) => n + (row.context.blobs?.length ?? 0), 0));
  }
  return counts;
}
function cost(reads: number[]) {
  const total = reads.reduce((a, b) => a + b, 0);
  return { imagesPerRequest: reads, imageReads: total, imageTokens: total * 1024 };
}
console.log(JSON.stringify({
  assumptions: { actions: 10, decisionRequests: observations, tokensPerImageRead: 1024, includesText: false, includesCacheDiscount: false },
  reference: { file: path, sha256: createHash('sha256').update(original).digest('hex') },
  cooContinuousBatch: cost(coo(false)), cooFreshBatchEveryStep: cost(coo(true)),
  irmiaLegacyMcp: cost(irmia(false)), irmiaNativeSameScreenshots: cost(irmia(true)),
  irmiaNativeTextVerifiedSteps: cost(irmia(true, new Set([0, 5, 10]))),
}, null, 2));
