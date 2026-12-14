import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import test from 'node:test';

import { defaultVisibility, emptyProjection, type AppEvent } from '../src/log/types.ts';
import { applyOne } from '../src/state/fold.ts';
import {
  INGRESS_SOURCES_FILE_NAME,
  IngressSourceStore,
  ingressFieldsOf,
  shouldWakeByPolicy,
} from '../src/web/ingress-sources.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

test('IngressSourceStore：创建/落盘仅存 sha256/鉴权/跨实例恢复', (t) => {
  const dir = tempDirSync('linre-ingress-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 11, 9, 12, 0, tick++));
  const store = new IngressSourceStore({ dataDir: dir, now });

  assert.deepEqual(store.list(), []);

  const created = store.create({ name: 'Prometheus', wake: 'critical' });
  assert.equal(created.ok, true);
  if (!created.ok) return;

  assert.match(created.token, /^ing_[A-Za-z0-9_-]+$/u);
  assert.equal(created.source.name, 'Prometheus');
  assert.equal(created.source.wake, 'critical');
  assert.equal(created.source.enabled, true);
  assert.equal('hash' in created.source, false);

  // 盘上文件仅存 sha256，绝不含明文 token
  const rawDisk = readFileSync(store.filePath(), 'utf8');
  assert.ok(store.filePath().endsWith(INGRESS_SOURCES_FILE_NAME));
  assert.equal(rawDisk.includes(created.token), false);
  const parsedDisk = JSON.parse(rawDisk) as { v: number; sources: Array<{ hash: string }> };
  assert.equal(parsedDisk.v, 1);
  assert.match(parsedDisk.sources[0]!.hash, /^[0-9a-f]{64}$/u);

  // 鉴权命中且不暴露 hash
  const authed = store.authenticate(created.token);
  assert.ok(authed !== null);
  assert.equal(authed.id, created.source.id);
  assert.equal('hash' in authed, false);
  assert.equal(store.authenticate('ing_wrong_token'), null);
  assert.equal(store.authenticate(''), null);

  // 新实例从盘上加载仍可正常鉴权
  const reloaded = new IngressSourceStore({ dataDir: dir, now });
  assert.equal(reloaded.list().length, 1);
  assert.equal(reloaded.authenticate(created.token)?.id, created.source.id);
});

test('IngressSourceStore：参数校验、轮换、停用与删除', (t) => {
  const dir = tempDirSync('linre-ingress-ops-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let sec = 0;
  const store = new IngressSourceStore({
    dataDir: dir,
    now: () => new Date(Date.UTC(2026, 11, 9, 12, 0, sec++)),
  });

  assert.equal(store.create({ name: '   ', wake: 'always' }).ok, false);
  assert.equal(store.create({ name: 'a'.repeat(65), wake: 'always' }).ok, false);
  assert.equal(store.create({ name: 'ok', wake: 'bogus' as never }).ok, false);

  const created = store.create({ name: 'HomeAssistant', wake: 'always' });
  assert.equal(created.ok, true);
  if (!created.ok) return;

  // 不区分大小写防重名
  const dup = store.create({ name: 'homeassistant', wake: 'never' });
  assert.equal(dup.ok, false);
  if (!dup.ok) assert.equal(dup.code, 'duplicate-name');

  // 轮换：旧 token 立即失效，新 token 生效
  const rotated = store.rotate(created.source.id);
  assert.equal(rotated.ok, true);
  if (!rotated.ok) return;
  assert.notEqual(rotated.token, created.token);
  assert.equal(store.authenticate(created.token), null);
  assert.equal(store.authenticate(rotated.token)?.id, created.source.id);
  assert.notEqual(rotated.source.rotatedAt, created.source.createdAt);

  // 停用：当前 token 立即失效；重新启用恢复
  const disabled = store.toggle(created.source.id);
  assert.equal(disabled.ok, true);
  if (!disabled.ok) return;
  assert.equal(disabled.source.enabled, false);
  assert.equal(store.authenticate(rotated.token), null);

  const reenabled = store.toggle(created.source.id, true);
  assert.equal(reenabled.ok, true);
  assert.equal(store.authenticate(rotated.token)?.id, created.source.id);

  // 删除：彻底移除并失效
  const deleted = store.delete(created.source.id);
  assert.equal(deleted.ok, true);
  assert.equal(store.list().length, 0);
  assert.equal(store.authenticate(rotated.token), null);
  assert.equal(store.rotate(created.source.id).ok, false);
});

test('ingressFieldsOf 与 shouldWakeByPolicy 及 fold 门控联动', () => {
  assert.deepEqual(ingressFieldsOf(null), {});
  assert.deepEqual(ingressFieldsOf(['not-an-object']), {});

  const fields = ingressFieldsOf({
    source: '  alertmanager ',
    kind: 'disk-space',
    severity: 'CRITICAL',
    title: 'Root partition > 95%',
    message: 'Host web-01 has 1.2GB left',
    observedAt: '2026-12-09T12:00:00Z',
    extraIgnored: 123,
  });
  assert.deepEqual(fields, {
    source: 'alertmanager',
    kind: 'disk-space',
    severity: 'critical',
    title: 'Root partition > 95%',
    message: 'Host web-01 has 1.2GB left',
    observedAt: '2026-12-09T12:00:00Z',
  });

  // 三档唤醒策略矩阵
  assert.equal(shouldWakeByPolicy('always', 'info'), true);
  assert.equal(shouldWakeByPolicy('always', undefined), true);
  assert.equal(shouldWakeByPolicy('critical', 'critical'), true);
  assert.equal(shouldWakeByPolicy('critical', 'CRITICAL'), true);
  assert.equal(shouldWakeByPolicy('critical', 'warning'), false);
  assert.equal(shouldWakeByPolicy('critical', undefined), false);
  assert.equal(shouldWakeByPolicy('never', 'critical'), false);

  // 与 fold.ts 门控联动：wake:false 不进 pending，wake:true 正常入队
  const projection = emptyProjection();
  const nonWakeEvent = {
    seq: 1,
    ts: '2026-12-09T12:00:00.000Z',
    type: 'wake/webhook',
    data: {
      path: '/webhook/metrics',
      body: '{"severity":"info"}',
      headers: {},
      ingressSourceId: 'ing_1',
      severity: 'info',
      wake: shouldWakeByPolicy('critical', 'info'),
    },
    visibility: 'internal',
    origin: 'web/server',
  } as unknown as AppEvent;
  applyOne(projection, nonWakeEvent);
  assert.equal(projection.pending.length, 0);

  const wakeEvent = {
    seq: 2,
    ts: '2026-12-09T12:01:00.000Z',
    type: 'wake/webhook',
    data: {
      path: '/webhook/alerts',
      body: '{"severity":"critical"}',
      headers: {},
      ingressSourceId: 'ing_1',
      severity: 'critical',
      wake: shouldWakeByPolicy('critical', 'critical'),
    },
    visibility: defaultVisibility('wake/webhook'),
    origin: 'web/server',
  } as unknown as AppEvent;
  applyOne(projection, wakeEvent);
  assert.equal(projection.pending.length, 1);
  assert.equal(projection.pending[0]?.wakeSeq, 2);
});
