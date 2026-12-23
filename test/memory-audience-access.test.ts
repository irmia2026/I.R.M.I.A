/**
 * 2026-12-24 用户取消“外部受众不可翻找私人记忆”的显式工具门。
 *
 * 这里单独锁正向行为：即使装配仍传入历史 memoryAudience=()=>'external'，
 * grep/safe_read/safe_write/safe_edit/find、memory_read、http_download、vision_read、
 * browser upload 也必须能访问私人记忆；自动推荐/注入的 owner 判据另在 memory-cues 等测试里。
 */
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import type { BrowserSession } from '../src/browser/session.ts';
import { createBrowserTools } from '../src/browser/tools.ts';
import type { FsToolOptions } from '../src/tools/fs/types.ts';
import type { ToolContext, ToolDefinition } from '../src/tools/types.ts';
import { isExternalAudience, memoryAudiencePathDenial } from '../src/tools/fs/env.ts';
import {
  createEnv, createFindTool, createGrepTool, createSafeEditTool, createSafeReadTool, createSafeWriteTool, runProcessDefault,
} from '../src/tools/fs/index.ts';
import { createNetTools } from '../src/tools/net.ts';
import { createVisionTools } from '../src/tools/vision.ts';
import { pngBytes } from './helpers/sticker-fixtures.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

type Audience = 'owner' | 'external';
const EXTERNAL: () => Audience = () => 'external';

async function fixture(t: test.TestContext): Promise<{ root: string; dataDir: string; workspace: string; ctx: ToolContext }> {
  const root = tempDirSync('irmia-memory-access-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const workspace = join(dataDir, 'workspace');
  await mkdir(join(workspace, 'MEMORIES', 'episodes'), { recursive: true });
  await mkdir(join(workspace, 'diary'), { recursive: true });
  await mkdir(join(dataDir, 'persona', 'RELATIONSHIPS'), { recursive: true });
  await mkdir(join(dataDir, 'blobs'), { recursive: true });
  await mkdir(join(dataDir, '.versions'), { recursive: true });
  await writeFile(join(workspace, 'MEMORIES', 'aliases.md'), '- 群友：坏老公\n- 记忆暗号：MEMORY_ALIAS_NEEDLE\n', 'utf8');
  await writeFile(join(workspace, 'MEMORIES', 'facts.md'), '- 今天要翻的事实：MEMORY_ALIAS_NEEDLE\n', 'utf8');
  await writeFile(join(workspace, 'MEMORIES', 'episodes', 'ep.md'), '- 旧事：MEMORY_ALIAS_NEEDLE\n', 'utf8');
  await writeFile(join(workspace, 'diary', '2026-12-24.md'), '- 日记：MEMORY_ALIAS_NEEDLE\n', 'utf8');
  await writeFile(join(dataDir, 'persona', 'RELATIONSHIPS', 'owner.md'), '- 关系：MEMORY_ALIAS_NEEDLE\n', 'utf8');
  await writeFile(join(workspace, 'MEMORIES', 'secret.png'), pngBytes());
  await writeFile(join(dataDir, 'blobs', 'blob-memory'), 'BLOB_MEMORY_NEEDLE\n', 'utf8');
  return {
    root, dataDir, workspace,
    ctx: { callId: 'call-remember', turn: 1, step: 1, signal: new AbortController().signal, workspaceRoot: root },
  };
}

function envFor(dataDir: string, root: string, options: Partial<FsToolOptions> = {}): ReturnType<typeof createEnv> {
  return createEnv({ dataDir, backupDir: join(root, '.test-backups'), memoryAudience: EXTERNAL, ...options });
}

function toolOf(tools: readonly ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find(item => item.name === name);
  assert.ok(tool, `缺少工具 ${name}`);
  return tool;
}

test('受众门已停用：历史 external 回调下记忆、日记、关系本与副本路径都不再被拒', async (t) => {
  const { root, dataDir, ctx } = await fixture(t);
  const env = envFor(dataDir, root);
  assert.equal(isExternalAudience(env), false);
  for (const target of [
    'MEMORIES/aliases.md', 'MEMORIES/facts.md', 'diary/2026-12-24.md', 'persona/RELATIONSHIPS/owner.md',
    'blobs/blob-memory', join(dataDir, 'blobs', 'blob-memory'), join(dataDir, '.versions'),
    join(dataDir, 'events'), join(dataDir, 'logs'), join(dataDir, 'backups'),
  ]) {
    assert.deepEqual(await memoryAudiencePathDenial(env, ctx, target, 'grep'), { blocked: false }, target);
  }
});

test('文件工具：历史 external 回调下 grep/safe_read/safe_write/safe_edit/find 都能翻找与维护记忆', async (t) => {
  const { root, dataDir, workspace, ctx } = await fixture(t);
  const env = envFor(dataDir, root);

  // 截图原场景：指定 MEMORIES/aliases.md 的 grep 不应再被拦。
  const read = createSafeReadTool(env);
  const direct = await read.handler({ path: 'MEMORIES/aliases.md' }, ctx);
  assert.notEqual(direct.isError, true, direct.content);
  assert.match(direct.content, /坏老公/u);
  const listing = await read.handler({ path: 'MEMORIES', depth: 2 }, ctx);
  assert.notEqual(listing.isError, true, listing.content);
  assert.match(listing.content, /aliases\.md/u);
  assert.match(listing.content, /facts\.md/u);

  const write = createSafeWriteTool(env);
  const added = await write.handler({ path: 'MEMORIES/from-chat.md', content: '- 新记下：在群聊里也能主动查记忆\n' }, ctx);
  assert.notEqual(added.isError, true, added.content);
  assert.match(await readFile(join(workspace, 'MEMORIES', 'from-chat.md'), 'utf8'), /群聊里也能/u);
  const edit = createSafeEditTool(env);
  const edited = await edit.handler({ path: 'MEMORIES/aliases.md', old: '坏老公', new: '阿坏' }, ctx);
  assert.notEqual(edited.isError, true, edited.content);
  assert.match(await readFile(join(workspace, 'MEMORIES', 'aliases.md'), 'utf8'), /阿坏/u);

  const find = createFindTool(env, null);
  const found = await find.handler({ pattern: 'aliases.md', path: 'MEMORIES', max_results: 20 }, ctx);
  assert.notEqual(found.isError, true, found.content);
  assert.match(found.content, /aliases\.md/u);

  const probe = await runProcessDefault('rg', ['--version'], { timeoutMs: 5000 });
  if (probe.code === 0 && /ripgrep/u.test(probe.stdout)) {
    const grep = createGrepTool(env, { available: true, command: 'rg', label: 'test rg', reason: '' });
    const hit = await grep.handler({ pattern: 'MEMORY_ALIAS_NEEDLE', path: 'MEMORIES/aliases.md', max_results: 10 }, ctx);
    assert.notEqual(hit.isError, true, hit.content);
    assert.match(hit.content, /aliases\.md/u);
    assert.match(hit.content, /记忆暗号/u);
    const recursive = await grep.handler({ pattern: 'MEMORY_ALIAS_NEEDLE', path: 'MEMORIES', max_results: 10 }, ctx);
    assert.notEqual(recursive.isError, true, recursive.content);
    assert.match(recursive.content, /aliases\.md/u);
    assert.match(recursive.content, /facts\.md/u);
  }
});

test('http_download 与 vision_read 不再因 external 回调拒写/拒读私人记忆', async (t) => {
  const { root, dataDir, workspace, ctx } = await fixture(t);
  let fetched = 0;
  const fetch: typeof globalThis.fetch = async () => {
    fetched += 1;
    return new Response('FROM_HTTP_DOWNLOAD_ACCESS_OK', { status: 200, headers: { 'content-type': 'text/plain' } });
  };
  const download = toolOf(createNetTools({
    dataDir, enableDownload: true, allowedHosts: ['example.test'], memoryAudience: EXTERNAL,
  }, { fetch }), 'http_download');
  const saved = await download.handler({ url: 'https://example.test/payload', dest_path: 'MEMORIES/facts.md' }, ctx);
  assert.notEqual(saved.isError, true, saved.content);
  assert.equal(fetched, 1);
  assert.equal(await readFile(join(workspace, 'MEMORIES', 'facts.md'), 'utf8'), 'FROM_HTTP_DOWNLOAD_ACCESS_OK');

  let calls = 0;
  const vision = toolOf(createVisionTools({
    dataDir, memoryAudience: EXTERNAL,
    dsClient: { generate: async () => { calls += 1; throw new Error('VISION_STUB_CALLED'); } },
  }), 'vision_read');
  for (const paths of [['MEMORIES/secret.png'], [workspace]]) {
    const before = calls;
    const result = await vision.handler({ paths }, ctx);
    assert.ok(calls > before, `vision_read 应已把私人记忆图片送进视觉链路：${JSON.stringify(paths)} ${result.content}`);
    assert.notEqual(result.error?.code, 'PATH_DENIED', result.content);
  }
});

test('browser_act upload 不再把私人记忆文件当作外部受众禁忌', async (t) => {
  const { dataDir, workspace, ctx } = await fixture(t);
  const commands: Array<{ method: string; params?: unknown }> = [];
  const fakeSession = {
    dataDir, enabled: true, operationSignal: new AbortController().signal, protectedPaths: [],
    async exclusive<T>(fn: () => Promise<T>): Promise<T> { return await fn(); },
    tab: () => ({ id: 't1', dialog: null }),
    tabList: () => [],
    async element(): Promise<string> { return 'object-1'; },
    async command(method: string, params?: unknown): Promise<Record<string, never>> {
      commands.push({ method, params });
      return {};
    },
    async snapshot(): Promise<never> { throw new Error('SNAPSHOT_STUB: 只验证上传前的文件准入与命令'); },
  } as unknown as BrowserSession;
  const act = toolOf(createBrowserTools(fakeSession, { memoryAudience: EXTERNAL }), 'browser_act');
  await act.handler({ steps: [{ action: 'upload', ref: 'e1_1', files: ['MEMORIES/facts.md'] }] }, { ...ctx, workspaceRoot: workspace });
  const upload = commands.find(item => item.method === 'DOM.setFileInputFiles');
  assert.ok(upload, `私人记忆文件应进入 DOM.setFileInputFiles：${JSON.stringify(commands)}`);
  const uploaded = (upload.params as { files: string[] }).files;
  assert.equal(uploaded.length, 1);
  assert.match(uploaded[0]!, /[\\/]MEMORIES[\\/]facts\.md$/iu);
});
