/**
 * 隔离安装端到端回归测试：
 * 验证 linre-presence / linre-stickers / linre-memewiki 及 linre-file-helper
 * 在经 installPluginPackage 拷贝至内容寻址仓 `<dataDir>/plugins/packages/<id>/<sha256>/` 后
 * （脱离源码目录，不存在同级 ../_shared/），其 MCP Server 与 Adapter Worker 均可 100% 正常启动与调用。
 */
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { AfterCommitEventBus } from '../src/adapter/event-bus.ts';
import { AdapterSupervisor } from '../src/adapter/supervisor.ts';
import { McpClientPool } from '../src/mcp/client.ts';
import { composePluginMcp } from '../src/plugin/contributions.ts';
import { installPluginPackage } from '../src/plugin/package-store.ts';
import { composePluginAdapters } from '../src/plugin/runtime.ts';
import { ensureBuiltinPlugins } from '../src/plugin/seed.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

test('ensureBuiltinPlugins 扫描真实 plugins/builtin 零失败（自动跳过 _shared 等非插件目录）', (t) => {
  const dataDir = tempDirSync('irmia-builtin-seed-e2e-');
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const report = ensureBuiltinPlugins(dataDir, resolve('plugins/builtin'));
  assert.equal(report.failures.length, 0, `存在内置插件安装失败：${JSON.stringify(report.failures)}`);
  assert.equal(report.state, 'created');
  const ids = report.installed.map((pkg) => pkg.manifest.id);
  assert.ok(ids.includes('linre-presence'));
  assert.ok(ids.includes('linre-stickers'));
  assert.ok(ids.includes('linre-memewiki'));
});

test('隔离安装后三大内置插件（linre-presence / linre-stickers / linre-memewiki）MCP 与 Adapter 双栈均能真实拉起', async (t) => {
  const dataDir = tempDirSync('irmia-isolated-plugins-e2e-');
  mkdirSync(join(dataDir, 'events'), { recursive: true });
  mkdirSync(join(dataDir, 'presence'), { recursive: true });

  const presencePkg = installPluginPackage(resolve('plugins/builtin/linre-presence'), dataDir);
  const stickersPkg = installPluginPackage(resolve('plugins/builtin/linre-stickers'), dataDir);
  const memewikiPkg = installPluginPackage(resolve('plugins/builtin/linre-memewiki'), dataDir);
  const pkgs = [presencePkg, stickersPkg, memewikiPkg];

  const composedMcp = composePluginMcp(pkgs);
  assert.equal(composedMcp.warnings.length, 0, `MCP 装配告警：${composedMcp.warnings.join('; ')}`);

  // 注入 IRMIA_DATA_DIR 保证全部读写落在临时目录
  const servers = composedMcp.servers.map((entry) => ({
    ...entry,
    env: { ...(entry.env ?? {}), IRMIA_DATA_DIR: dataDir },
  }));

  const pool = new McpClientPool({
    servers,
    dataDir,
    emit: () => {},
    rssSampler: null,
    toolsCache: false,
    requestTimeoutMs: 15_000,
  });

  const bus = new AfterCommitEventBus({ handlerTimeoutMs: 3_000 });
  const adapterErrors: Array<{ id: string; error: string }> = [];
  const supervisor = new AdapterSupervisor({
    eventBus: bus,
    handshakeTimeoutMs: 8_000,
    requestTimeoutMs: 8_000,
    onFailure: (id, err) => adapterErrors.push({ id, error: err instanceof Error ? err.message : String(err) }),
  });

  t.after(async () => {
    await supervisor.stop();
    await pool.shutdown();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. 验证三属性解析（不再全硬编码 none/parallel）
  assert.deepEqual(pool.resolveAttributes('linre-presence__presence', 'leave_channel'), {
    sideEffect: 'idempotent',
    executionMode: 'exclusive',
    timeoutMs: 150000,
  });
  assert.deepEqual(pool.resolveAttributes('linre-presence__presence', 'wait_messages'), {
    sideEffect: 'none',
    executionMode: 'exclusive',
    timeoutMs: 150000,
  });
  assert.deepEqual(pool.resolveAttributes('linre-stickers__stickers', 'sticker_find')?.sideEffect, 'none');
  assert.deepEqual(pool.resolveAttributes('linre-stickers__stickers', 'sticker_steal')?.sideEffect, 'destructive');
  assert.deepEqual(pool.resolveAttributes('linre-memewiki__memewiki', 'lookup_meme')?.sideEffect, 'none');
  assert.deepEqual(pool.resolveAttributes('linre-memewiki__memewiki', 'feedback_meme')?.sideEffect, 'destructive');

  // 2. 真实拉起三个隔离安装后的 MCP Server 并调用工具
  const presenceTools = await pool.listTools('linre-presence__presence', { requireConnected: true });
  assert.deepEqual(presenceTools.map((tool) => tool.name).sort(), ['enter_channel', 'leave_channel', 'wait_messages']);

  const enterRes = await pool.callTool('linre-presence__presence', 'enter_channel', { sid: 'onebot:group:123456' });
  assert.equal(enterRes.isError ?? false, false, enterRes.content);
  assert.match(enterRes.content, /已进频道 onebot:group:123456/u);

  const leaveRes = await pool.callTool('linre-presence__presence', 'leave_channel', {});
  assert.equal(leaveRes.isError ?? false, false, leaveRes.content);
  assert.match(leaveRes.content, /已退出 onebot:group:123456/u);

  const stickersTools = await pool.listTools('linre-stickers__stickers', { requireConnected: true });
  assert.deepEqual(stickersTools.map((tool) => tool.name).sort(), ['sticker_find', 'sticker_steal']);
  const stickerFindRes = await pool.callTool('linre-stickers__stickers', 'sticker_find', { query: '猫' });
  assert.equal(stickerFindRes.isError ?? false, false, stickerFindRes.content);

  const memeTools = await pool.listTools('linre-memewiki__memewiki', { requireConnected: true });
  assert.deepEqual(memeTools.map((tool) => tool.name).sort(), ['feedback_meme', 'lookup_meme', 'random_meme']);
  const memeLookupRes = await pool.callTool('linre-memewiki__memewiki', 'lookup_meme', { query: '测试不存在词条xyz' });
  assert.equal(memeLookupRes.isError ?? false, false, memeLookupRes.content);

  // 3. 真实拉起三个隔离安装后的 Adapter Worker 并校验就绪与 UI RPC
  const composedAdapters = composePluginAdapters(pkgs);
  assert.equal(composedAdapters.warnings.length, 0);
  await supervisor.start(
    composedAdapters.adapters.map((adapter) => ({
      id: adapter.pluginId,
      version: adapter.version,
      contentHash: adapter.contentHash,
      worker: adapter.worker,
      capabilities: adapter.capabilities,
      cwd: adapter.rootDir,
      env: { IRMIA_DATA_DIR: dataDir },
      config: {
        dataDir: join(dataDir, 'plugin-data', adapter.pluginId),
        rootDataDir: dataDir,
      },
    })),
  );

  assert.deepEqual(adapterErrors, [], `隔离安装后存在 adapter 启动失败：${JSON.stringify(adapterErrors)}`);
  assert.equal(supervisor.hasReadyWorker('linre-presence'), true);
  assert.equal(supervisor.hasReadyWorker('linre-stickers'), true);
  assert.equal(supervisor.hasReadyWorker('linre-memewiki'), true);

  const presenceUi = await supervisor.request('linre-presence', 'ui/handle', { path: '/ui/presence' }) as { title?: string };
  assert.equal(presenceUi.title, '在场频道');
});

test('src/plugins-src/linre-file-helper 零外部依赖隔离安装后可正常握手拉清单', async (t) => {
  const dataDir = tempDirSync('irmia-file-helper-e2e-');
  const pkg = installPluginPackage(resolve('src/plugins-src/linre-file-helper'), dataDir);
  const composedMcp = composePluginMcp([pkg]);
  assert.equal(composedMcp.warnings.length, 0);

  const pool = new McpClientPool({
    servers: composedMcp.servers,
    dataDir,
    emit: () => {},
    rssSampler: null,
    toolsCache: false,
    requestTimeoutMs: 10_000,
  });
  t.after(async () => {
    await pool.shutdown();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const tools = await pool.listTools('linre-file-helper__send_file', { requireConnected: true });
  assert.deepEqual(tools.map((tool) => tool.name), ['send_file']);
});
