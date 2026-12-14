import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { AfterCommitEventBus } from '../src/adapter/event-bus.ts';
import { AdapterSupervisor } from '../src/adapter/supervisor.ts';
import { PluginManager } from '../src/plugin/manager.ts';
import { composePluginRuntime } from '../src/plugin/runtime.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';
import { jsonBodyOf } from './helpers/http.ts';

const BUILTIN_AFFECT_DIR = resolve('plugins/builtin/linre-affect');

function enableBuiltin(manager: PluginManager, sourceDir: string): { id: string; contentHash: string } {
  const pkg = manager.install(sourceDir);
  manager.confirm(pkg.manifest.id, pkg.contentHash);
  manager.setEnabled(pkg.manifest.id, pkg.contentHash, true);
  manager.markApplied();
  return { id: pkg.manifest.id, contentHash: pkg.contentHash };
}

test('linre-affect 声明式核心路由 GET /api/affect、九维键序、事件联动与 /ui/mood 兼容', async (t) => {
  const root = tempDirSync('linre-affect-route-');
  const pluginsDir = join(root, 'plugins');
  const dataDir = join(root, 'plugin-data', 'linre-affect');
  const manager = new PluginManager(pluginsDir);
  enableBuiltin(manager, BUILTIN_AFFECT_DIR);

  const composed = composePluginRuntime(manager);
  assert.deepEqual(composed.routes.warnings, []);
  const getMatch = composed.routes.matchRoute('/api/affect', 'GET');
  assert.equal(getMatch.kind, 'matched');
  assert.equal(getMatch.entry.pluginId, 'linre-affect');
  assert.equal(getMatch.entry.match, 'exact');

  const postMatch = composed.routes.matchRoute('/api/affect', 'POST');
  assert.equal(postMatch.kind, 'method-not-allowed');

  const adapter = composed.adapters.find((a) => a.pluginId === 'linre-affect');
  assert.ok(adapter, 'linre-affect adapter 应存在');
  assert.ok(adapter.capabilities.includes('core.route'));

  const eventBus = new AfterCommitEventBus();
  const appendedEvents: Array<{ pluginId: string; payload: Record<string, unknown> }> = [];
  const supervisor = new AdapterSupervisor({
    eventBus,
    onModelRequest: async () => ({
      text: JSON.stringify({
        joy: 0.85,
        sadness: 0.0,
        anger: 0.0,
        anxiety: 0.05,
        longing: 0.15,
        trust: 0.75,
        pride: 0.3,
        shame: 0.0,
        curiosity: 0.3,
        reasonCode: 'owner_care',
      }),
    }),
    onEventAppend: (pluginId, _hash, payload) => {
      appendedEvents.push({ pluginId, payload: payload as Record<string, unknown> });
      return null;
    },
  });
  t.after(async () => {
    await supervisor.stop();
  });

  await supervisor.start([{
    id: adapter.pluginId,
    version: adapter.version,
    contentHash: adapter.contentHash,
    worker: adapter.worker,
    capabilities: adapter.capabilities,
    config: { dataDir, ownerIds: ['owner-1'] },
  }]);

  // 1. 初始 GET /api/affect 契约校验（对齐 mood_page.dart）
  const initialRes = await supervisor.handleHttp('linre-affect', {
    method: 'GET',
    path: '/api/affect',
    route: '/api/affect',
    relativePath: '',
    query: {},
  });
  assert.equal(initialRes.kind, 'json');
  assert.equal(initialRes.status, 200);
  const initialBody = initialRes.body as Record<string, unknown>;
  assert.equal(initialBody['enabled'], true);
  assert.equal(initialBody['configured'], true);
  assert.equal(initialBody['evaluatorEnabled'], true);
  assert.equal(typeof initialBody['dominantEmotion'], 'string');
  assert.deepEqual(Object.keys(initialBody['emotions'] as Record<string, unknown>), [
    'joy',
    'sadness',
    'anger',
    'anxiety',
    'longing',
    'trust',
    'pride',
    'shame',
    'curiosity',
  ]);
  assert.deepEqual(initialBody['dimensions'], initialBody['emotions']);
  assert.ok(initialBody['mood'] && typeof initialBody['mood'] === 'object');
  assert.ok(Array.isArray(initialBody['causes']));
  assert.ok(Array.isArray(initialBody['history']));

  // 2. 注入用户消息触发评价，校验 /api/affect 更新与 appraised 事件载荷
  eventBus.publishAfterCommit({
    seq: 11,
    ts: new Date().toISOString(),
    type: 'wake/manual',
    visibility: 'model',
    data: { text: '今天辛苦啦，给你带了热奶茶！', person: 'owner-1' },
  });
  await new Promise((r) => setTimeout(r, 80));

  const renderRes = await supervisor.request('linre-affect', 'prompt/render', {
    slot: 'now-layer',
    maxChars: 160,
  }) as { text: string };
  assert.ok(renderRes.text.includes('心绪：'));
  await new Promise((r) => setTimeout(r, 80));

  const appraised = appendedEvents.find((e) => e.payload['type'] === 'plugin/linre-affect/appraised');
  assert.ok(appraised, '应发出 plugin/linre-affect/appraised 事件');
  const appraisedData = appraised.payload['data'] as Record<string, unknown>;
  assert.equal(appraisedData['dominant'], 'joy');
  assert.equal(appraisedData['dominantEmotion'], 'joy');
  assert.equal(appraisedData['reasonCode'], 'owner_care');
  assert.ok(appraisedData['mood'] && typeof appraisedData['mood'] === 'object');

  const updatedRes = await supervisor.handleHttp('linre-affect', {
    method: 'GET',
    path: '/api/affect',
    route: '/api/affect',
    relativePath: '',
    query: {},
  });
  assert.equal(updatedRes.kind, 'json');
  const updatedBody = updatedRes.body as Record<string, unknown>;
  assert.equal(updatedBody['dominantEmotion'], 'joy');
  assert.equal(typeof updatedBody['updatedAt'], 'string');
  const updatedEmotions = updatedBody['emotions'] as Record<string, number>;
  assert.ok(updatedEmotions['joy']! > 0.4, `joy 应显著升高，实际 ${updatedEmotions['joy']}`);
  const causes = updatedBody['causes'] as Array<Record<string, unknown>>;
  assert.equal(causes.length, 1);
  assert.equal(causes[0]!['dominantEmotion'], 'joy');
  assert.equal(causes[0]!['reasonCode'], 'owner_care');
  const history = updatedBody['history'] as Array<Record<string, unknown>>;
  assert.equal(history.length, 1);

  // 3. 兼容既有 /api/plugin/linre-affect/ui/mood 与 ui/invoke
  const uiRes = await supervisor.request('linre-affect', 'ui/handle', { path: '/ui/mood' }) as {
    title: string;
    blocks: unknown[];
  };
  assert.equal(uiRes.title, '情绪');
  assert.ok(Array.isArray(uiRes.blocks) && uiRes.blocks.length >= 4);

  const resetRes = await supervisor.request('linre-affect', 'ui/invoke', { action: 'reset_baseline' }) as {
    ok: boolean;
  };
  assert.equal(resetRes.ok, true);

  // 4. PATCH /api/affect/settings 持久化开关：关闭后停止注入，重拉 worker 仍保持关闭
  const patchMatch = composed.routes.matchRoute('/api/affect/settings', 'PATCH');
  assert.equal(patchMatch.kind, 'matched');
  const patchRes = await supervisor.handleHttp('linre-affect', {
    method: 'PATCH',
    path: '/api/affect/settings',
    route: '/api/affect/settings',
    relativePath: '',
    query: {},
    body: { enabled: false, evaluatorEnabled: false },
  });
  assert.equal(patchRes.status, 200);
  const afterPatch = await supervisor.handleHttp('linre-affect', {
    method: 'GET',
    path: '/api/affect',
    route: '/api/affect',
    relativePath: '',
    query: {},
  });
  const afterBody = jsonBodyOf(afterPatch);
  assert.equal(afterBody['enabled'], false);
  assert.equal(afterBody['evaluatorEnabled'], false);

  const disabledRender = await supervisor.request('linre-affect', 'prompt/render', {
    slot: 'now-layer',
    maxChars: 160,
  }) as { text: string; lines: string[] };
  assert.equal(disabledRender.text, '');
  assert.deepEqual(disabledRender.lines, []);

  // 重启 worker 验证 settings.json 持久恢复
  await supervisor.stop();
  await supervisor.start([{
    id: adapter.pluginId,
    version: adapter.version,
    contentHash: adapter.contentHash,
    worker: adapter.worker,
    capabilities: adapter.capabilities,
    config: { dataDir, ownerIds: ['owner-1'] },
  }]);
  const reloadedRes = await supervisor.handleHttp('linre-affect', {
    method: 'GET',
    path: '/api/affect',
    route: '/api/affect',
    relativePath: '',
    query: {},
  });
  const reloadedBody = jsonBodyOf(reloadedRes);
  assert.equal(reloadedBody['enabled'], false);
  assert.equal(reloadedBody['evaluatorEnabled'], false);
});
