import assert from 'node:assert/strict';

import type { AdapterHttpResponse } from '../../src/adapter/supervisor.ts';

export function jsonBodyOf(res: AdapterHttpResponse): Record<string, unknown> {
  assert.equal(res.kind, 'json');
  return res.body as Record<string, unknown>;
}
