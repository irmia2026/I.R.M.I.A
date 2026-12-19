import type { AppEvent } from '../log/types.js';

interface Batch {
  start: number;
  end: number;
  scope: string | null;
  calls: Set<number>;
  results: Set<number>;
}

function stepKey(event: AppEvent & { type: 'tool/call' | 'tool/result' | 'tool/skipped' | 'message/reasoning' }): string {
  return JSON.stringify([event.parentCallId ?? null, event.data.turn, event.data.step]);
}

function callKey(event: AppEvent & { type: 'tool/call' | 'tool/result' }): string {
  return JSON.stringify([stepKey(event), event.data.callId]);
}

/**
 * Keep a model response's settled tool calls and outputs together. Incoming messages,
 * attached images and tool-authored speech can arrive between sibling calls in the
 * log; render them after the batch rather than splitting its original reasoning.
 * An explicit skip is already a complete pair. A declaration alone remains insufficient.
 */
export function orderToolBatchEvents(events: readonly AppEvent[]): AppEvent[] {
  const results = new Map<string, { index: number; seq: number }>();
  for (const [index, event] of events.entries()) {
    if (event.type === 'tool/result') results.set(callKey(event), { index, seq: event.seq });
  }
  const owners = new Map<string, Batch>();
  const batches: Batch[] = [];
  for (const [index, event] of events.entries()) {
    if (event.type === 'message/assistant' && Array.isArray(event.data.toolCalls) && event.data.toolCalls.length > 0) {
      const batch: Batch = { start: index, end: index, scope: null, calls: new Set(), results: new Set() };
      batches.push(batch);
      for (const call of event.data.toolCalls) {
        owners.set(JSON.stringify([event.parentCallId ?? null, call.callId]), batch);
      }
    } else if (event.type === 'tool/call' || event.type === 'tool/skipped') {
      // Entries without a step identity cannot establish a batch.
      if (!Number.isInteger(event.data.turn) || !Number.isInteger(event.data.step)) continue;
      const batch = owners.get(JSON.stringify([event.parentCallId ?? null, event.data.callId]));
      const scope = stepKey(event);
      if (batch === undefined || (batch.scope !== null && batch.scope !== scope)) continue;
      batch.scope = scope;
      batch.calls.add(event.seq);
      batch.end = Math.max(batch.end, index);
      const result = event.type === 'tool/call' ? results.get(callKey(event)) : undefined;
      if (result !== undefined && result.index > index) {
        batch.results.add(result.seq);
        batch.end = Math.max(batch.end, result.index);
      }
    }
  }
  const actual = batches.filter(batch => batch.calls.size > 0);
  const ordered: AppEvent[] = [];
  let cursor = 0;
  for (const [index, batch] of actual.entries()) {
    // Overlapping model responses are not a serial tool batch; retain their order.
    if (batch.start < cursor || (actual[index + 1]?.start ?? Infinity) <= batch.end) continue;
    while (cursor < batch.start) ordered.push(events[cursor++]!);
    const deferred: AppEvent[] = [];
    for (; cursor <= batch.end; cursor += 1) {
      const event = events[cursor]!;
      const core = cursor === batch.start || batch.calls.has(event.seq) || batch.results.has(event.seq)
        || (event.type === 'message/reasoning' && stepKey(event) === batch.scope);
      if (core) ordered.push(event);
      else deferred.push(event);
    }
    for (const event of deferred) ordered.push(event);
  }
  while (cursor < events.length) ordered.push(events[cursor++]!);
  return ordered;
}
