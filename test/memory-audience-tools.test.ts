import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import type { BrowserSession } from '../src/browser/session.ts';
import { createBrowserTools } from '../src/browser/tools.ts';
import { FS_ERROR_CODES, createEnv, createSafeReadTool } from '../src/tools/fs/index.ts';
import { createNetTools } from '../src/tools/net.ts';
import { createVisionTools } from '../src/tools/vision.ts';
import type { ToolContext, ToolDefinition, ToolHandlerResult } from '../src/tools/types.ts';
import { tempDir } from './helpers/temp-dirs.ts';

type Audience = 'owner' | 'external';

async function fixture(t: test.TestContext): Promise<{
  dataDir: string; workspace: string; ctx: ToolContext;
}> {
  const base = await tempDir('irmia-audience-tools-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const dataDir = join(base, 'data');
  const workspace = join(dataDir, 'workspace');
  await mkdir(join(workspace, 'MEMORIES'), { recursive: true });
  await mkdir(join(dataDir, 'blobs'), { recursive: true });
  await writeFile(join(workspace, 'MEMORIES', 'facts.md'), 'SECRET_MEMORY_BODY\n', 'utf8');
  await writeFile(join(workspace, 'MEMORIES', 'secret.png'), 'SECRET_MEMORY_IMAGE\n', 'utf8');
  await writeFile(join(dataDir, 'blobs', 'blob-secret'), 'SECRET_MEMORY_BLOB\n', 'utf8');
  return {
    dataDir, workspace,
    ctx: { callId: 'c-audience', turn: 1, step: 1, signal: new AbortController().signal, workspaceRoot: workspace },
  };
}

function toolOf(tools: readonly ToolDefinition[], name: string): ToolDefinition {
  const found = tools.find(tool => tool.name === name);
  assert.ok(found, `缺少工具 ${name}`);
  return found;
}

test('外部受众：http_download 不能写 MEMORIES，owner 回调恢复后可正常使用', async t => {
  const { dataDir, ctx } = await fixture(t);
  let audience: Audience = 'external';
  let fetched = 0;
  const fetch: typeof globalThis.fetch = async () => {
    fetched += 1;
    return new Response('overwrite-by-external', { status: 200, headers: { 'content-type': 'text/plain' } });
  };
  const tools = createNetTools({
    dataDir, enableDownload: true, allowedHosts: ['example.test'], memoryAudience: () => audience,
  }, { fetch });
  const download = toolOf(tools, 'http_download');
  for (const dest of ['MEMORIES/facts.md', join(ctx.workspaceRoot, 'MEMORIES', 'facts.md'), join(dataDir, 'blobs', 'new-blob')]) {
    const result = await download.handler({ url: 'https://example.test/payload', dest_path: dest }, ctx);
    assert.equal(result.isError, true, `${dest}\n${result.content}`);
    assert.equal(result.error?.code, FS_ERROR_CODES.PATH_DENIED, result.content);
  }
  assert.equal(fetched, 0, '被拒的下载不得触网');
  assert.equal(await readFile(join(dataDir, 'workspace', 'MEMORIES', 'facts.md'), 'utf8'), 'SECRET_MEMORY_BODY\n');

  audience = 'owner';
  const result = await download.handler({ url: 'https://example.test/payload', dest_path: 'MEMORIES/facts.md' }, ctx);
  assert.equal(result.isError, undefined, result.content);
  assert.equal(fetched, 1);
  assert.equal(await readFile(join(dataDir, 'workspace', 'MEMORIES', 'facts.md'), 'utf8'), 'overwrite-by-external');
});

test('外部受众：safe_read 不能枚举或回读 blobs 别名与绝对路径中的记忆副本', async t => {
  const { dataDir, ctx } = await fixture(t);
  const env = createEnv({ dataDir, backupDir: join(dataDir, 'backups'), memoryAudience: () => 'external' });
  const read = createSafeReadTool(env);
  for (const path of ['blobs', 'blobs/blob-secret', join(dataDir, 'blobs'), join(dataDir, 'blobs', 'blob-secret')]) {
    const result = await read.handler({ path }, ctx);
    assert.equal(result.isError, true, path);
    assert.equal(result.error?.code, FS_ERROR_CODES.PATH_DENIED, result.content);
    assert.equal(result.content.includes('SECRET_MEMORY_BLOB'), false, result.content);
  }
});

test('外部受众：vision_read 不能读私人记忆图片，目录递归也过滤记忆根', async t => {
  const { dataDir, workspace, ctx } = await fixture(t);
  let calls = 0;
  const vision = toolOf(createVisionTools({
    dataDir,
    memoryAudience: () => 'external',
    dsClient: { generate: async () => { calls += 1; throw new Error('外部受众不应调用视觉模型'); } },
  }), 'vision_read');
  for (const path of ['MEMORIES/secret.png', join(workspace, 'MEMORIES', 'secret.png')]) {
    const result = await vision.handler({ paths: [path] }, ctx);
    assert.equal(result.isError, true, result.content);
    assert.equal(result.error?.code, FS_ERROR_CODES.PATH_DENIED, result.content);
  }
  const listed = await vision.handler({ paths: [workspace] }, ctx);
  assert.equal(listed.isError, undefined, listed.content);
  const payload = JSON.parse(listed.content) as { total?: number };
  assert.equal(payload.total, 0, '递归目录不能收集到 MEMORIES 下的图片');
  assert.equal(listed.content.includes('secret.png'), false, listed.content);
  assert.equal(calls, 0);
});

test('外部受众：browser_act upload 不能把私人记忆当上传文件', async t => {
  const { dataDir, workspace, ctx } = await fixture(t);
  const commands: Array<{ method: string; params?: unknown }> = [];
  const fakeSession = {
    dataDir,
    enabled: true,
    operationSignal: new AbortController().signal,
    async exclusive<T>(fn: () => Promise<T>): Promise<T> { return await fn(); },
    tab: () => ({ id: 't1', dialog: null }),
    tabList: () => [],
    async command(method: string, params?: unknown): Promise<Record<string, never>> {
      commands.push({ method, params });
      return {};
    },
    async snapshot(): Promise<never> { throw new Error('测试只验证上传前的隐私门'); },
  } as unknown as BrowserSession;
  const act = toolOf(createBrowserTools(fakeSession, { memoryAudience: () => 'external' }), 'browser_act');
  const result: ToolHandlerResult = await act.handler({
    steps: [{ action: 'upload', ref: 'e1_1', files: ['MEMORIES/facts.md'] }],
  }, { ...ctx, workspaceRoot: workspace });
  assert.equal(result.isError, true, result.content);
  assert.equal(result.error?.code, 'E_UNSAFE_PATH', result.content);
  assert.match(result.content, /外部受众不可读写私人记忆/u, result.content);
  assert.equal(commands.some(item => item.method === 'DOM.setFileInputFiles'), false, '被拒文件不得交给浏览器');
});
