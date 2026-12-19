import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import test from 'node:test';

import { resolveStartupPaths } from '../src/main.ts';
import { createEnv, createSafeReadTool, createSafeWriteTool } from '../src/tools/fs/index.ts';
import { buildCatalogRegistry } from '../src/tools/catalog.ts';
import { createNetTools } from '../src/tools/net.ts';
import { createPwshTool } from '../src/tools/pwsh.ts';
import { createSubagentTools, type SubagentManager } from '../src/runtime/subagent-manager.ts';
import { createVisionTools } from '../src/tools/vision.ts';
import type { ToolContext, ToolDefinition } from '../src/tools/types.ts';
import { TimerStore } from '../src/wake/timer-store.ts';
import { makeRealWakeRig, type RealWakeRig } from './fixtures/real-wake-rig.ts';
import { pngBytes } from './helpers/sticker-fixtures.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

function fixture() {
  const root = tempDirSync('irmia-path-alignment-');
  const install = join(root, 'application');
  const dataDir = join(root, '自定义 数据');
  const workspaceRoot = join(dataDir, 'workspace');
  mkdirSync(install, { recursive: true });
  mkdirSync(workspaceRoot, { recursive: true });
  const ctx: ToolContext = { workspaceRoot, boundaryRoot: null, turn: 1, step: 1,
    callId: 'alignment', signal: new AbortController().signal };
  return { root, install, dataDir, workspaceRoot, ctx };
}

function tool(defs: ToolDefinition[], name: string) {
  const found = defs.find((entry) => entry.name === name);
  assert.ok(found, `Missing tool ${name}`);
  return found;
}

test('custom dataDir: real turns read/write relative paths in the advertised workspace', async (t) => {
  const fx = fixture();
  // GUI-selected/config-relative data directory, launched from a third directory.
  writeFileSync(join(fx.install, 'config.json'), JSON.stringify({
    dataDir: relative(fx.install, fx.dataDir),
  }));
  const startup = await resolveStartupPaths({ configPath: fx.install, cwd: process.cwd(), env: {} });
  assert.equal(startup.dataDir, fx.dataDir);
  mkdirSync(join(fx.workspaceRoot, 'REPORTS'));
  writeFileSync(join(fx.workspaceRoot, 'REPORTS', 'note.txt'), 'workspace-only-marker');
  const env = createEnv({ dataDir: startup.dataDir, backupDir: join(fx.root, 'backups') });
  const read = createSafeReadTool(env);
  const write = createSafeWriteTool(env);
  const roots: string[] = [];
  const cwdBefore = process.cwd();
  const rig = await makeRealWakeRig({
    patchConfig: (config) => {
      config.dataDir = startup.dataDir;
      config.tools.destructiveEnabled = true;
    },
    stream: [
      { toolCalls: [{ callId: 'read', name: 'safe_read', arguments: '{"path":"REPORTS/note.txt"}' }] },
      { toolCalls: [{ callId: 'write', name: 'safe_write', arguments: '{"path":"REPORTS/result.txt","content":"created in workspace"}' }] },
      { text: '', toolCalls: [] },
    ],
    registerTools: [read, write].map((definition) => ({
      name: definition.name, sideEffect: definition.sideEffect,
      handler: async (args, ctx) => { roots.push(ctx.workspaceRoot); return definition.handler(args, ctx); },
    })),
  });
  t.after(() => rig.dispose());
  rig.append('wake/manual', { note: '读取工作区并写出结果' });
  await rig.tick();
  assert.deepEqual(roots, [fx.workspaceRoot, fx.workspaceRoot]);
  assert.equal(readFileSync(join(fx.workspaceRoot, 'REPORTS', 'result.txt'), 'utf8'), 'created in workspace');
  assert.equal(existsSync(join(fx.install, 'REPORTS')), false);
  assert.equal(process.cwd(), cwdBefore, 'Fix must not change the host cwd');
  const events = await rig.events();
  assert.ok(events.some((entry) => entry.type === 'tool/result' && JSON.stringify(entry.data).includes('workspace-only-marker')));
});

test('custom dataDir: data/ and workspace/ prefixes resolve to the two real roots', async (t) => {
  const fx = fixture();
  mkdirSync(join(fx.dataDir, 'browser', 'screenshots'), { recursive: true });
  writeFileSync(join(fx.dataDir, 'browser', 'screenshots', 'shot.png'), pngBytes());
  writeFileSync(join(fx.dataDir, 'browser', 'screenshots', 'note.txt'), 'data-root-marker');
  writeFileSync(join(fx.workspaceRoot, 'CHECK.md'), 'workspace-root-marker');
  const env = createEnv({ dataDir: fx.dataDir, backupDir: join(fx.root, 'backups') });
  const read = createSafeReadTool(env);
  const write = createSafeWriteTool(env);

  const dataRead = await read.handler({ path: 'data/browser/screenshots/note.txt' }, fx.ctx);
  assert.notEqual(dataRead.isError, true, dataRead.content);
  assert.match(dataRead.content, /data-root-marker/);

  const workspaceRead = await read.handler({ path: 'workspace/CHECK.md' }, fx.ctx);
  assert.notEqual(workspaceRead.isError, true, workspaceRead.content);
  assert.match(workspaceRead.content, /workspace-root-marker/);

  const viaDataWorkspace = await read.handler({ path: 'data/workspace/CHECK.md' }, fx.ctx);
  assert.notEqual(viaDataWorkspace.isError, true, viaDataWorkspace.content);
  assert.match(viaDataWorkspace.content, /workspace-root-marker/);

  const dataWrite = await write.handler({
    path: 'data/browser/new-note.txt', content: 'written through data alias',
  }, fx.ctx);
  assert.notEqual(dataWrite.isError, true, dataWrite.content);
  assert.equal(readFileSync(join(fx.dataDir, 'browser', 'new-note.txt'), 'utf8'), 'written through data alias');
  const nestedWrite = await write.handler({
    path: 'data/workspace/nested-note.txt', content: 'written at workspace root',
  }, fx.ctx);
  assert.notEqual(nestedWrite.isError, true, nestedWrite.content);
  assert.equal(readFileSync(join(fx.workspaceRoot, 'nested-note.txt'), 'utf8'), 'written at workspace root');
  assert.equal(existsSync(join(fx.workspaceRoot, 'data')), false);
  assert.equal(existsSync(join(fx.workspaceRoot, 'workspace')), false);

  const attached: Array<{ key: string }> = [];
  const vision = tool(createVisionTools({
    dataDir: fx.dataDir, imagesToContext: true,
    dsClient: { generate: async () => { throw new Error('Inline images must not call a model'); } },
    emit: (_, data) => { attached.push(data); },
  }), 'vision_read');
  const visionResult = await vision.handler({
    paths: ['data/browser/screenshots/shot.png'], inline: true,
  }, fx.ctx);
  assert.notEqual(visionResult.isError, true, visionResult.content);
  assert.equal(attached.length, 1);
  assert.equal(resolve(fx.workspaceRoot, attached[0]!.key),
    join(fx.dataDir, 'browser', 'screenshots', 'shot.png'));
});

test('vision aliases use the configured dataDir for both probing and loading', async () => {
  const fx = fixture();
  mkdirSync(join(fx.dataDir, 'persona'));
  writeFileSync(join(fx.dataDir, 'persona', 'picture.png'), pngBytes());
  const attached: Array<{ key: string }> = [];
  const vision = tool(createVisionTools({
    dataDir: fx.dataDir, imagesToContext: true,
    dsClient: { generate: async () => { throw new Error('Inline images must not call a model'); } },
    emit: (_, data) => { attached.push(data); },
  }), 'vision_read');
  const result = await vision.handler({ paths: ['persona/picture.png'], inline: true }, fx.ctx);
  assert.notEqual(result.isError, true, result.content);
  assert.equal(attached.length, 1);
  assert.equal(resolve(fx.workspaceRoot, attached[0]!.key), join(fx.dataDir, 'persona', 'picture.png'));
});

test('real turn reloads a relative inline image from the same workspace', async (t) => {
  const fx = fixture();
  writeFileSync(join(fx.workspaceRoot, 'screen.png'), pngBytes());
  let rig!: RealWakeRig;
  const vision = tool(createVisionTools({
    dataDir: fx.dataDir, imagesToContext: true,
    dsClient: { generate: async () => { throw new Error('No paid model calls'); } },
    emit: (type, data) => { rig.append(type, data); },
  }), 'vision_read');
  rig = await makeRealWakeRig({
    patchConfig: (config) => { config.dataDir = fx.dataDir; config.vision.imagesToContext = true; },
    stream: [
      { toolCalls: [{ callId: 'image', name: 'vision_read', arguments: '{"paths":["screen.png"],"inline":true}' }] },
      { toolCalls: [] },
    ],
    registerTools: [{ name: 'vision_read', handler: vision.handler }],
  });
  t.after(() => rig.dispose());
  rig.append('wake/manual', { note: '查看工作区的截图' });
  await rig.tick();
  assert.equal(rig.requests.length, 2);
  assert.ok(JSON.stringify(rig.requests[1]!.request).includes('data:image/png;base64,'),
    'The next model request must contain the image, rather than silently dropping it');
});

test('download and safe_read agree on named paths outside the launch directory', async () => {
  const fx = fixture();
  let fetches = 0;
  const download = tool(createNetTools({ dataDir: fx.dataDir, enableDownload: true }, {
    lookup: async () => ['93.184.216.34'],
    fetch: async () => { fetches++; return new Response('downloaded diary'); },
  }), 'http_download');
  for (const path of ['REPORTS/out.txt', 'diary/new.txt']) {
    const result = await download.handler({ url: 'https://example.test/file', dest_path: path }, fx.ctx);
    assert.notEqual(result.isError, true, result.content);
    const read = await createSafeReadTool(createEnv({ dataDir: fx.dataDir })).handler({ path }, fx.ctx);
    assert.notEqual(read.isError, true, read.content);
    assert.match(read.content, /downloaded diary/);
  }
  const rejected = await download.handler({ url: 'https://example.test/file', dest_path: '../outside.txt' },
    { ...fx.ctx, boundaryRoot: fx.workspaceRoot });
  assert.equal(rejected.isError, true);
  assert.equal(fetches, 2, 'Rejected paths must not start a download');
});

test('catalog passes actual dataDir to media aliases, preserving write boundaries', async () => {
  const fx = fixture();
  mkdirSync(join(fx.dataDir, 'persona'));
  writeFileSync(join(fx.dataDir, 'persona', 'picture.png'), pngBytes());
  const posted: string[] = [];
  const { registry } = await buildCatalogRegistry({
    dataDir: fx.dataDir, timers: new TimerStore(null), emit: () => {},
    mediaPoster: { post: async (_, media) => { posted.push(media.path ?? ''); return { ok: true, messageId: 'test' }; } },
  });
  const media = registry.get('send_media');
  assert.ok(media);
  const args = { path: 'persona/picture.png', to: 'onebot:c2c:owner' };
  const sent = await media.handler(args, fx.ctx);
  assert.notEqual(sent.isError, true, sent.content);
  assert.deepEqual(posted, [join(fx.dataDir, 'persona', 'picture.png')]);
  const denied = await media.handler(args, { ...fx.ctx, boundaryRoot: fx.workspaceRoot });
  assert.equal(denied.isError, true);
  assert.equal(posted.length, 1);
});

test('relative shell workdir uses workspace, including persistent sessions', async (t) => {
  const fx = fixture();
  const folder = join(fx.workspaceRoot, '子目录 with spaces');
  mkdirSync(folder);
  const shell = createPwshTool({ destructiveEnabled: true, onWarning: () => {} });
  t.after(async () => { await shell.shutdown(); });
  try { await shell.probe(); } catch {
    t.skip('PowerShell is not installed on this test machine');
    return;
  }
  const command = '(Get-Location).Path';
  const first = await shell.handler({ command, workdir: '子目录 with spaces' }, fx.ctx);
  assert.notEqual(first.isError, true, first.content);
  const outputPath = (content: string) => resolve(content.split(/\r?\n/u)[0]!).toLowerCase();
  assert.equal(outputPath(first.content), folder.toLowerCase(), first.content);
  const retained = await shell.handler({ command }, fx.ctx);
  assert.equal(outputPath(retained.content), folder.toLowerCase(), retained.content);
  const node = await shell.handler({ command: 'console.log(process.cwd())', lang: 'node' }, fx.ctx);
  assert.notEqual(node.isError, true, node.content);
  assert.equal(outputPath(node.content), fx.workspaceRoot.toLowerCase(), node.content);
  const reset = await shell.handler({ command, workdir: '.' }, fx.ctx);
  assert.equal(outputPath(reset.content), fx.workspaceRoot.toLowerCase(), reset.content);
  const denied = await shell.handler({ command, workdir: '../' }, { ...fx.ctx, boundaryRoot: fx.workspaceRoot });
  assert.equal(denied.isError, true);
});

test('subagent create resolves relative project roots using the calling tool workspace', async () => {
  const fx = fixture();
  let projectRoot: string | undefined;
  const manager = { enabled: true, delegate: async (args: { projectRoot?: string }) => {
    projectRoot = args.projectRoot; return { agentId: 'test-only' };
  } } as unknown as SubagentManager;
  const subagent = tool(createSubagentTools(manager), 'subagent');
  const result = await subagent.handler({ action: 'create', task: 'Inspect project', projectRoot: 'project' }, fx.ctx);
  assert.notEqual(result.isError, true, result.content);
  assert.equal(projectRoot, join(fx.workspaceRoot, 'project'));
});

test('custom data directory keeps real persona/skill roots read-only for generic writes', async () => {
  const fx = fixture();
  const paths = ['persona/STATE.md', 'skills/demo/SKILL.md', '.agents/skills/demo/SKILL.md'];
  for (const path of paths) {
    const file = join(fx.dataDir, path);
    mkdirSync(resolve(file, '..'), { recursive: true });
    writeFileSync(file, 'protected content');
  }
  const secret = join(fx.dataDir, '.keys.json');
  writeFileSync(secret, 'protected fixture');
  const { registry } = await buildCatalogRegistry({
    dataDir: fx.dataDir, timers: new TimerStore(null), emit: () => {}, protectedPaths: [secret],
  });
  const write = registry.get('safe_write');
  const read = registry.get('safe_read');
  assert.ok(write && read);
  for (const path of paths) {
    const absolute = join(fx.dataDir, path);
    for (const input of [absolute, relative(fx.workspaceRoot, absolute), path]) {
      const result = await write.handler({ path: input, content: 'must not overwrite' }, fx.ctx);
      assert.equal(result.isError, true, `Write must be rejected: ${input}`);
    }
    assert.equal(readFileSync(absolute, 'utf8'), 'protected content');
    const readable = await read.handler({ path: absolute }, fx.ctx);
    assert.notEqual(readable.isError, true, readable.content);
    const namedRead = await read.handler({ path }, fx.ctx);
    assert.notEqual(namedRead.isError, true, namedRead.content);
    assert.match(namedRead.content, /protected content/);
  }
  const deniedSecret = await write.handler({ path: '../.keys.json', content: 'changed' }, fx.ctx);
  assert.equal(deniedSecret.isError, true);
  assert.equal(readFileSync(secret, 'utf8'), 'protected fixture');
  symlinkSync(join(fx.dataDir, 'persona'), join(fx.workspaceRoot, 'linked-persona'),
    process.platform === 'win32' ? 'junction' : 'dir');
  const deniedLink = await write.handler({ path: 'linked-persona/STATE.md', content: 'changed' }, fx.ctx);
  assert.equal(deniedLink.isError, true);
  assert.equal(readFileSync(join(fx.dataDir, 'persona', 'STATE.md'), 'utf8'), 'protected content');
  const normal = await write.handler({ path: 'REPORTS/normal.txt', content: 'allowed' }, fx.ctx);
  assert.notEqual(normal.isError, true, normal.content);
  assert.equal(readFileSync(join(fx.workspaceRoot, 'REPORTS', 'normal.txt'), 'utf8'), 'allowed');
});

test('offloaded tool results can be read using the exact pointer from a real turn', async (t) => {
  const fx = fixture();
  const text = 'workspace-blob-content\n'.repeat(4000);
  const blobId = createHash('sha256').update(text).digest('hex');
  const rig = await makeRealWakeRig({
    patchConfig: (config) => { config.dataDir = fx.dataDir; },
    stream: [
      { toolCalls: [{ callId: 'large', name: 'large_result', arguments: '{}' }] },
      { toolCalls: [] },
    ],
    registerTools: [{ name: 'large_result', handler: async () => ({ content: text }) }],
  });
  t.after(() => rig.dispose());
  rig.append('wake/manual', { note: '读取完整工具结果' });
  await rig.tick();
  assert.ok(existsSync(join(fx.dataDir, 'blobs', blobId)));
  assert.ok(JSON.stringify(rig.requests[1]!.request).includes(`blobs/${blobId}`));
  const read = await createSafeReadTool(createEnv({ dataDir: fx.dataDir })).handler(
    { path: `blobs/${blobId}` }, fx.ctx);
  assert.notEqual(read.isError, true, read.content);
  assert.match(read.content, /workspace-blob-content/);
});
