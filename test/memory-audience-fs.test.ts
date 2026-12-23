/**
 * 文件工具全路径受众门（tree-4c6d1bfcd3f4fbc4 / audience）
 *
 * 锁的行为：
 *   · external 受众经 safe_read / safe_write / safe_edit 访问私人记忆域一律
 *     PATH_DENIED（记忆、日记、关系卡；别名 / 绝对路径 / 目录列举 / 符号链接都算）；
 *   · grep / find（Everything 与本机扫描）在外部队列下不泄漏私人域路径、正文与数量；
 *   · owner 与「未传 memoryAudience」保持旧行为（离线装配/旧测试兼容）；
 *   · catalog 的 buildFsTools 透传 options.memoryAudience（动态回调）。
 */

import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import {
  FS_ERROR_CODES,
  createEnv,
  createFindTool,
  createGrepTool,
  createSafeEditTool,
  createSafeReadTool,
  createSafeWriteTool,
  runProcessDefault,
  type FsToolOptions,
  type ProcessResult,
  type ToolContext,
} from '../src/tools/fs/index.ts';
import { buildToolCatalog } from '../src/tools/catalog.ts';
import { TimerStore } from '../src/wake/timer-store.ts';
import { tempDir } from './helpers/temp-dirs.ts';

// ──────────────────────────────── 测试脚手架 ────────────────────────────────

const SECRET_MEMORY = 'SECRET_MEMORY_FACTS';
const SECRET_EPISODE = 'SECRET_MEMORY_EPISODE';
const SECRET_DIARY = 'SECRET_DIARY_ENTRY';
const SECRET_RELATION = 'SECRET_RELATION_CARD';
const SECRET_ROOT_MEMORY = 'SECRET_ROOT_MEMORY';
const SECRET_VERSION = 'SECRET_VERSION_SNAPSHOT';
const SECRET_HISTORY = 'SECRET_MEMORY_HISTORY';
const SECRET_BACKUP = 'SECRET_BACKUP_COPY';
const SECRET_BACKUP_FALLBACK = 'SECRET_BACKUP_FALLBACK';
const SECRET_EVENT = 'SECRET_EVENT_LOG_BODY';
const SECRET_LOG = 'SECRET_BACKEND_LOG';
const SECRET_ARCHIVE = 'SECRET_RELATIONSHIP_ARCHIVE';
const SECRET_WORKSPACE_VERSION = 'SECRET_WORKSPACE_VERSION';
const NEEDLE = 'audience_needle';

const FAKE_RG_GATE = { available: true, command: 'fake-rg', label: 'test', reason: '' };

type Audience = 'owner' | 'external';

interface Fixture {
  root: string;
  dataDir: string;
  ctx: ToolContext;
}

async function makeFixture(
  t: TestContext,
  options: { rootMemory?: boolean; dataSubdir?: string } = {},
): Promise<Fixture> {
  const root = await realpath(await tempDir('irmia-audience-fs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = options.dataSubdir === undefined
    ? join(root, 'data')
    : join(root, options.dataSubdir);
  const memories = join(dataDir, 'workspace', 'MEMORIES');
  const diary = join(dataDir, 'workspace', 'diary');
  const relationships = join(dataDir, 'persona', 'RELATIONSHIPS');

  await mkdir(join(memories, 'episodes'), { recursive: true });
  await mkdir(diary, { recursive: true });
  await mkdir(relationships, { recursive: true });
  await mkdir(join(dataDir, 'workspace', 'notes'), { recursive: true });
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, 'MEMORIES-old'), { recursive: true });

  await writeFile(join(memories, 'facts.md'), `# facts\n- ${SECRET_MEMORY}\n- ${NEEDLE}\n`, 'utf8');
  await writeFile(join(memories, 'episodes', 'ep1.md'), `- ${SECRET_EPISODE}\n- ${NEEDLE}\n`, 'utf8');
  await writeFile(join(diary, '2026-12-23.md'), `- ${SECRET_DIARY}\n- ${NEEDLE}\n`, 'utf8');
  await writeFile(join(relationships, 'owner.md'), `- ${SECRET_RELATION}\n- ${NEEDLE}\n`, 'utf8');
  await writeFile(join(root, 'src', 'hello.ts'), `export const hello = "${NEEDLE} public";\n`, 'utf8');
  await writeFile(join(root, 'notes.md'), `${NEEDLE} public note\n`, 'utf8');
  await writeFile(join(root, 'MEMORIES-old', 'old-note.md'), `${NEEDLE} public old-name\n`, 'utf8');
  await writeFile(join(dataDir, 'workspace', 'notes', 'visible.md'), `${NEEDLE} public data note\n`, 'utf8');

  if (options.rootMemory === true) {
    await mkdir(join(root, 'MEMORIES'), { recursive: true });
    await writeFile(join(root, 'MEMORIES', 'legacy.md'), `${SECRET_ROOT_MEMORY} ${NEEDLE}\n`, 'utf8');
  }

  return {
    root,
    dataDir,
    ctx: {
      callId: 'call-1',
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
      workspaceRoot: root,
    },
  };
}

function envFor(
  ws: Fixture,
  audience?: () => Audience,
  options: Partial<FsToolOptions> = {},
): ReturnType<typeof createEnv> {
  return createEnv({
    dataDir: ws.dataDir,
    // 测试默认把备份根放在夹具内，避免读真实 HOME 下的备份目录
    backupDir: join(ws.root, '.test-backups'),
    ...(audience === undefined ? {} : { memoryAudience: audience }),
    ...options,
  });
}

function result(stdout: string, extra: Partial<ProcessResult> = {}): ProcessResult {
  return { code: 0, stdout, stderr: '', failed: false, timedOut: false, ...extra };
}

function fakeRipper(stdout: string, calls?: string[][]) {
  return async (_command: string, args: string[]): Promise<ProcessResult> => {
    calls?.push(args);
    return result(stdout);
  };
}

function expectDenied(res: { isError?: boolean; error?: { code?: string }; content: string }, label: string): void {
  assert.equal(res.isError, true, `${label} 应被拒绝：${res.content}`);
  assert.equal(res.error?.code, FS_ERROR_CODES.PATH_DENIED, `${label} 的错误码不对：${res.content}`);
  assert.match(res.content, /外部受众/u, label);
  assert.match(res.content, /私人记忆/u, label);
}

interface MemoryCopies {
  dataVersionsDir: string;
  workspaceVersionsDir: string;
  versionFile: string;
  historyFile: string;
  backupFile: string;
  fallbackBackupFile: string;
  eventFile: string;
  logFile: string;
  archiveFile: string;
  workspaceVersionFile: string;
}

/** 造一套「私人记忆的历史副本」：版本快照、memory-history、备份、事件、日志、关系本归档 */
async function seedMemoryCopies(ws: Fixture, backupDir: string): Promise<MemoryCopies> {
  const dataVersionsDir = join(ws.dataDir, '.versions');
  const workspaceVersionsDir = join(ws.root, '.versions');
  const versionFile = join(dataVersionsDir, 'workspace', 'MEMORIES', 'facts.md', 'snap-version.md');
  const historyFile = join(dataVersionsDir, 'memory-history', 'facts.jsonl');
  const backupFile = join(backupDir, 'MEMORIES', 'facts.md.2026-12-23T00-00-00-000Z-00000001-000001.bak');
  const fallbackBackupFile = join(ws.dataDir, 'backups', 'MEMORIES', 'facts.md.fallback.bak');
  const eventFile = join(ws.dataDir, 'events', '000000000001.jsonl');
  const logFile = join(ws.dataDir, 'logs', 'backend-test.log');
  const archiveFile = join(ws.dataDir, '_archive', 'relationship-books-2026-12-16', 'legacy-md', 'group.md');
  const workspaceVersionFile = join(workspaceVersionsDir, 'workspace', 'MEMORIES', 'facts.md', 'snap-ws-version.md');
  for (const dir of [
    dirname(versionFile), dirname(historyFile), dirname(backupFile),
    dirname(fallbackBackupFile), dirname(eventFile), dirname(logFile),
    dirname(archiveFile), dirname(workspaceVersionFile),
  ]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(versionFile, `- ${SECRET_VERSION} ${NEEDLE}\n`, 'utf8');
  await writeFile(historyFile, `{"kind":"memory-history","secret":"${SECRET_HISTORY}","needle":"${NEEDLE}"}\n`, 'utf8');
  await writeFile(backupFile, `- ${SECRET_BACKUP} ${NEEDLE}\n`, 'utf8');
  await writeFile(fallbackBackupFile, `- ${SECRET_BACKUP_FALLBACK} ${NEEDLE}\n`, 'utf8');
  await writeFile(eventFile, `{"type":"tool/result","text":"${SECRET_EVENT} ${NEEDLE}"}\n`, 'utf8');
  await writeFile(logFile, `[log] ${SECRET_LOG} ${NEEDLE}\n`, 'utf8');
  await writeFile(archiveFile, `- ${SECRET_ARCHIVE} ${NEEDLE}\n`, 'utf8');
  await writeFile(workspaceVersionFile, `- ${SECRET_WORKSPACE_VERSION} ${NEEDLE}\n`, 'utf8');
  return {
    dataVersionsDir, workspaceVersionsDir, versionFile, historyFile, backupFile,
    fallbackBackupFile, eventFile, logFile, archiveFile, workspaceVersionFile,
  };
}

interface ProductionFixture {
  base: string;
  dataDir: string;
  ctx: ToolContext;
  liveFile: string;
  versionFile: string;
  historyFile: string;
  backupFile: string;
  eventFile: string;
  logFile: string;
  archiveFile: string;
}

/** 生产布局：dataDir 是配置目录，workspaceRoot = <dataDir>/workspace */
async function makeProductionFixture(t: TestContext): Promise<ProductionFixture> {
  const base = await realpath(await tempDir('irmia-audience-prod-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const dataDir = base;
  const workspaceRoot = join(base, 'workspace');
  const liveFile = join(workspaceRoot, 'MEMORIES', 'facts.md');
  const versionFile = join(base, '.versions', 'workspace', 'MEMORIES', 'facts.md', 'snap-version.md');
  const historyFile = join(base, '.versions', 'memory-history', 'facts.jsonl');
  const backupFile = join(base, 'backups', 'MEMORIES', 'facts.md.backup.bak');
  const eventFile = join(base, 'events', '000000000001.jsonl');
  const logFile = join(base, 'logs', 'backend-test.log');
  const archiveFile = join(base, '_archive', 'relationship-books-2026-12-16', 'legacy-md', 'group.md');
  for (const dir of [
    dirname(liveFile), join(workspaceRoot, 'src'), dirname(versionFile),
    dirname(historyFile), dirname(backupFile), dirname(eventFile),
    dirname(logFile), dirname(archiveFile),
  ]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(liveFile, `# facts\n- ${SECRET_MEMORY}\n- ${NEEDLE}\n`, 'utf8');
  await writeFile(join(workspaceRoot, 'notes.md'), `${NEEDLE} public prod note\n`, 'utf8');
  await writeFile(join(workspaceRoot, 'src', 'hello.ts'), `export const p = "${NEEDLE} public prod ts";\n`, 'utf8');
  await writeFile(versionFile, `- ${SECRET_VERSION} ${NEEDLE}\n`, 'utf8');
  await writeFile(historyFile, `{"secret":"${SECRET_HISTORY}","needle":"${NEEDLE}"}\n`, 'utf8');
  await writeFile(backupFile, `- ${SECRET_BACKUP} ${NEEDLE}\n`, 'utf8');
  await writeFile(eventFile, `{"text":"${SECRET_EVENT} ${NEEDLE}"}\n`, 'utf8');
  await writeFile(logFile, `[log] ${SECRET_LOG} ${NEEDLE}\n`, 'utf8');
  await writeFile(archiveFile, `- ${SECRET_ARCHIVE} ${NEEDLE}\n`, 'utf8');
  return {
    base, dataDir,
    ctx: {
      callId: 'call-prod-1',
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
      workspaceRoot,
    },
    liveFile, versionFile, historyFile, backupFile, eventFile, logFile, archiveFile,
  };
}

// ──────────────────────────────── safe_read / 路径解析 ────────────────────────────────

describe('fs 受众门：safe_read 与私人记忆域', () => {
  it('external 读私人记忆的别名、绝对路径与目录列举都被拒绝，普通工作区文件不受影响', async (t) => {
    const ws = await makeFixture(t);
    const read = createSafeReadTool(envFor(ws, () => 'external'));

    const deniedPaths = [
      'MEMORIES/facts.md',
      'MEMORIES',
      'MEMORIES/episodes/ep1.md',
      'diary/2026-12-23.md',
      'diary',
      'persona/RELATIONSHIPS/owner.md',
      'persona/RELATIONSHIPS',
      'data/workspace/MEMORIES/facts.md',
      'data/workspace/MEMORIES',
      'data/workspace/diary/2026-12-23.md',
      'data/persona/RELATIONSHIPS/owner.md',
      'workspace/MEMORIES/facts.md',
      join(ws.dataDir, 'workspace', 'MEMORIES', 'facts.md'),
      join(ws.dataDir, 'workspace', 'diary'),
      join(ws.dataDir, 'persona', 'RELATIONSHIPS'),
      // 不存在的目标也应是 PATH_DENIED，而不是用 NOT_FOUND 泄露其存在性
      join(ws.root, 'MEMORIES', 'missing.md'),
      join(ws.dataDir, 'workspace', 'MEMORIES', 'missing.md'),
    ];
    for (const p of deniedPaths) {
      expectDenied(await read.handler({ path: p }, ws.ctx), p);
    }

    // 普通工作区文件与「像但不是」的目录照常可读
    for (const p of ['src/hello.ts', 'notes.md', 'MEMORIES-old/old-note.md', join(ws.root, 'src', 'hello.ts')]) {
      const res = await read.handler({ path: p }, ws.ctx);
      assert.equal(res.isError, undefined, `${p} 不该被误拦：${res.content}`);
      assert.match(res.content, /public/u, p);
    }
  });

  it('external 递归列目录（safe_read depth）不会列出私人记忆域的文件、目录名与数量', async (t) => {
    const ws = await makeFixture(t);
    const env = envFor(ws, () => 'external');
    const read = createSafeReadTool(env);

    const rootListing = await read.handler({ path: '.', depth: 4 }, ws.ctx);
    assert.equal(rootListing.isError, undefined, rootListing.content);
    assert.match(rootListing.content, /src\/hello\.ts/u);
    assert.match(rootListing.content, /MEMORIES-old\/old-note\.md/u);
    assert.match(rootListing.content, /data\/workspace\/notes\/visible\.md/u);
    for (const leak of [
      'facts.md', 'ep1.md', '2026-12-23.md', 'owner.md',
      SECRET_MEMORY, SECRET_EPISODE, SECRET_DIARY, SECRET_RELATION,
      'MEMORIES/', 'diary/', 'RELATIONSHIPS/',
    ]) {
      assert.ok(!rootListing.content.includes(leak), `列目录泄漏了 ${leak}：\n${rootListing.content}`);
    }

    // 直接列私人域的父目录同样只看到可见项（目录/文件计数也不含被过滤项）
    const dataListing = await read.handler({ path: ws.dataDir, depth: 3 }, ws.ctx);
    assert.equal(dataListing.isError, undefined, dataListing.content);
    assert.match(dataListing.content, /workspace\/notes\/visible\.md/u);
    assert.ok(!dataListing.content.includes('facts.md'), dataListing.content);
    assert.ok(!dataListing.content.includes('diary/'), dataListing.content);
    assert.ok(!dataListing.content.includes('RELATIONSHIPS/'), dataListing.content);
  });

  it('external 不能写或改私人记忆（safe_write / safe_edit），普通工作区文件照常可写', async (t) => {
    const ws = await makeFixture(t);
    const env = envFor(ws, () => 'external');
    const write = createSafeWriteTool(env);
    const edit = createSafeEditTool(env);

    const targets = [
      'MEMORIES/new.md',
      'diary/new.md',
      'persona/RELATIONSHIPS/new.md',
      join(ws.dataDir, 'workspace', 'MEMORIES', 'new-abs.md'),
    ];
    for (const p of targets) {
      expectDenied(await write.handler({ path: p, content: '不该落盘\n' }, ws.ctx), p);
    }
    await assert.rejects(readFile(join(ws.dataDir, 'workspace', 'MEMORIES', 'new.md')));
    await assert.rejects(readFile(join(ws.dataDir, 'workspace', 'diary', 'new.md')));
    await assert.rejects(readFile(join(ws.dataDir, 'persona', 'RELATIONSHIPS', 'new.md')));

    const facts = join(ws.dataDir, 'workspace', 'MEMORIES', 'facts.md');
    const before = await readFile(facts, 'utf8');
    expectDenied(
      await edit.handler({ path: 'MEMORIES/facts.md', old: SECRET_MEMORY, new: '被改了' }, ws.ctx),
      'safe_edit MEMORIES/facts.md',
    );
    expectDenied(
      await edit.handler({ path: facts, old: SECRET_MEMORY, new: '被改了' }, ws.ctx),
      'safe_edit 绝对路径',
    );
    assert.equal(await readFile(facts, 'utf8'), before, '被拒绝的编辑不能动文件');

    const ordinary = await write.handler({ path: 'scratch.txt', content: 'ok\n' }, ws.ctx);
    assert.equal(ordinary.isError, undefined, ordinary.content);
    assert.equal(await readFile(join(ws.root, 'scratch.txt'), 'utf8'), 'ok\n');
  });

  it('符号链接解析后仍在私人记忆域 → 拒绝；指向普通工作区目录的链接可用', async (t) => {
    const ws = await makeFixture(t);
    try {
      await symlink(
        join(ws.dataDir, 'workspace', 'MEMORIES'),
        join(ws.root, 'memory-link'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      await symlink(
        join(ws.root, 'src'),
        join(ws.root, 'src-link'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    } catch (err) {
      if (process.platform === 'win32' && (err as NodeJS.ErrnoException).code === 'EPERM') return;
      throw err;
    }
    const env = envFor(ws, () => 'external');
    const read = createSafeReadTool(env);
    const write = createSafeWriteTool(env);

    expectDenied(await read.handler({ path: 'memory-link/facts.md' }, ws.ctx), 'symlink file');
    expectDenied(await read.handler({ path: 'memory-link' }, ws.ctx), 'symlink dir');
    expectDenied(await write.handler({ path: 'memory-link/new.md', content: 'x' }, ws.ctx), 'symlink write');
    await assert.rejects(readFile(join(ws.dataDir, 'workspace', 'MEMORIES', 'new.md')));

    const ordinary = await read.handler({ path: 'src-link/hello.ts' }, ws.ctx);
    assert.equal(ordinary.isError, undefined, ordinary.content);
    assert.match(ordinary.content, /public/u);
  });

  it('owner 正对照与动态切换（同一 env：external → owner → external）；未传 audience 保持旧行为', async (t) => {
    const ws = await makeFixture(t, { rootMemory: true });
    let audience: Audience = 'external';
    const env = envFor(ws, () => audience);
    const read = createSafeReadTool(env);

    expectDenied(await read.handler({ path: 'MEMORIES/facts.md' }, ws.ctx), 'external 先读');
    audience = 'owner';
    const ownerFacts = await read.handler({ path: 'MEMORIES/facts.md' }, ws.ctx);
    assert.equal(ownerFacts.isError, undefined, ownerFacts.content);
    assert.match(ownerFacts.content, new RegExp(SECRET_MEMORY, 'u'));

    const ownerDiary = await read.handler({ path: 'diary' }, ws.ctx);
    assert.equal(ownerDiary.isError, undefined, ownerDiary.content);
    assert.match(ownerDiary.content, /2026-12-23\.md/u);

    const ownerRel = await read.handler({ path: 'persona/RELATIONSHIPS/owner.md' }, ws.ctx);
    assert.equal(ownerRel.isError, undefined, ownerRel.content);
    assert.match(ownerRel.content, new RegExp(SECRET_RELATION, 'u'));

    // 主根里已有同名 MEMORIES/（primary-first）时，owner 读主根那份，external 仍然拒绝
    audience = 'external';
    expectDenied(await read.handler({ path: 'MEMORIES/legacy.md' }, ws.ctx), 'external 主根 MEMORIES');
    expectDenied(await read.handler({ path: 'data/workspace/MEMORIES/legacy.md' }, ws.ctx), 'external data/workspace alias');
    audience = 'owner';
    const ownerLegacy = await read.handler({ path: 'data/workspace/MEMORIES/legacy.md' }, ws.ctx);
    assert.equal(ownerLegacy.isError, undefined, ownerLegacy.content);
    assert.match(ownerLegacy.content, new RegExp(SECRET_ROOT_MEMORY, 'u'));

    // 未传 audience（旧装配/离线）不启用受众门
    const legacyRead = createSafeReadTool(createEnv({ dataDir: ws.dataDir }));
    const legacy = await legacyRead.handler({ path: 'MEMORIES/facts.md' }, ws.ctx);
    assert.equal(legacy.isError, undefined, legacy.content);
    assert.match(legacy.content, new RegExp(SECRET_MEMORY, 'u'));
  });

  it('catalog 的 buildToolCatalog 透传 memoryAudience（动态回调）', async (t) => {
    const ws = await makeFixture(t);
    let audience: Audience = 'external';
    const tools = await buildToolCatalog({
      dataDir: ws.dataDir,
      timers: new TimerStore(join(ws.dataDir, 'timers.json')),
      emit: () => undefined,
      memoryAudience: () => audience,
    });
    const read = tools.find((tool) => tool.name === 'safe_read');
    assert.ok(read !== undefined, 'catalog 应包含 safe_read');

    expectDenied(await read.handler({ path: 'MEMORIES/facts.md' }, ws.ctx), 'catalog external');
    audience = 'owner';
    const allowed = await read.handler({ path: 'MEMORIES/facts.md' }, ws.ctx);
    assert.equal(allowed.isError, undefined, allowed.content);
    assert.match(allowed.content, new RegExp(SECRET_MEMORY, 'u'));
  });
});

// ──────────────────────────────── grep ────────────────────────────────

describe('fs 受众门：grep', () => {
  it('external 指定私人目录 / 别名 / 绝对路径 → PATH_DENIED，且不启动引擎', async (t) => {
    const ws = await makeFixture(t);
    let ran = 0;
    const env = createEnv(
      { dataDir: ws.dataDir, memoryAudience: () => 'external' },
      { runProcess: async () => { ran += 1; return result(''); } },
    );
    const grep = createGrepTool(env, FAKE_RG_GATE);
    for (const p of [
      'MEMORIES',
      'diary/2026-12-23.md',
      'persona/RELATIONSHIPS',
      'data/workspace/MEMORIES',
      join(ws.dataDir, 'workspace', 'MEMORIES', 'facts.md'),
      join(ws.root, 'MEMORIES', 'legacy.md'),
    ]) {
      expectDenied(await grep.handler({ pattern: NEEDLE, path: p }, ws.ctx), p);
    }
    assert.equal(ran, 0, '被路径门拒绝时不该调用 ripgrep');
  });

  it('external 默认递归：加绝对排除 glob（用户 glob 之后）并按路径兜底过滤、计数不计私人命中', async (t) => {
    const ws = await makeFixture(t);
    const calls: string[][] = [];
    const stdout = [
      `${join(ws.root, 'src', 'hello.ts')}\u00001:${NEEDLE} public one`,
      `${join(ws.root, 'notes.md')}\u00001:${NEEDLE} public note`,
      `${join(ws.root, 'MEMORIES', 'legacy.md')}\u00001:${NEEDLE} ${SECRET_ROOT_MEMORY}`,
      `${join(ws.dataDir, 'workspace', 'MEMORIES', 'facts.md')}\u00001:${NEEDLE} ${SECRET_MEMORY}`,
      `${join(ws.dataDir, 'workspace', 'MEMORIES', 'episodes', 'ep1.md')}\u00001:${NEEDLE} ${SECRET_EPISODE}`,
      `${join(ws.dataDir, 'workspace', 'diary', '2026-12-23.md')}\u00001:${NEEDLE} ${SECRET_DIARY}`,
      `${join(ws.dataDir, 'persona', 'RELATIONSHIPS', 'owner.md')}\u00001:${NEEDLE} ${SECRET_RELATION}`,
    ].join('\n') + '\n';
    const env = createEnv(
      { dataDir: ws.dataDir, memoryAudience: () => 'external' },
      { runProcess: fakeRipper(stdout, calls) },
    );
    const grep = createGrepTool(env, FAKE_RG_GATE);

    const all = await grep.handler({ pattern: NEEDLE, glob: '*.md', max_results: 10 }, ws.ctx);
    assert.equal(all.isError, undefined, all.content);
    assert.match(all.content, /命中 2 处 \/ 文件 2 个/u);
    assert.match(all.content, /src\/hello\.ts/u);
    assert.match(all.content, /notes\.md/u);
    assert.match(all.content, /public one/u);
    assert.match(all.content, /public note/u);
    for (const secret of [
      SECRET_ROOT_MEMORY, SECRET_MEMORY, SECRET_EPISODE, SECRET_DIARY, SECRET_RELATION,
      'legacy.md', 'facts.md', 'ep1.md', '2026-12-23.md', 'owner.md',
    ]) {
      assert.ok(!all.content.includes(secret), `grep 泄漏了 ${secret}：\n${all.content}`);
    }

    const args = calls.at(-1) ?? [];
    assert.equal(args.at(-1), ws.root, '默认搜索根应为工作根 realpath');
    const globValues = args.filter((_, i) => args[i - 1] === '--glob');
    const userIndex = globValues.indexOf('*.md');
    const firstExclusion = globValues.findIndex((g) => g.startsWith('!'));
    assert.ok(userIndex >= 0 && firstExclusion > userIndex, `排除 glob 应排在用户 glob 之后：${JSON.stringify(globValues)}`);
    assert.ok(globValues.some((g) => g.startsWith('!') && /MEMORIES/iu.test(g)), JSON.stringify(globValues));
    assert.ok(globValues.some((g) => g.startsWith('!') && /diary/iu.test(g)), JSON.stringify(globValues));
    assert.ok(globValues.some((g) => g.startsWith('!') && /RELATIONSHIPS/iu.test(g)), JSON.stringify(globValues));

    // 截断：总数仍是过滤后的 2，私人命中不能把 max_results 名额挤掉或计入数量
    const limited = await grep.handler({ pattern: NEEDLE, glob: '*.md', max_results: 1 }, ws.ctx);
    assert.equal(limited.isError, undefined, limited.content);
    assert.match(limited.content, /命中 2 处 \/ 文件 2 个/u);
    assert.match(limited.content, /已达上限 1/u);
    assert.ok(!limited.content.includes(SECRET_MEMORY));
  });

  it('external：路径级兜底过滤覆盖别名、大小写、分隔符与嵌套位置', async (t) => {
    const ws = await makeFixture(t, { dataSubdir: join('nested', 'deep-data') });
    const leaked = [
      'data/workspace/MEMORIES/facts.md',
      'diary\\2026-12-23.md',
      'persona/RELATIONSHIPS/owner.md',
      'data/workspace/diary/2026-12-23.md',
      'nested\\deep-data\\workspace\\MEMORIES\\facts.md',
      join(ws.root, 'MEMORIES', 'legacy.md'),
    ];
    if (process.platform === 'win32') {
      // Windows 文件系统大小写不敏感：同一私有域的另一种大小写写法也不能漏
      leaked.push('NESTED/deep-data/workspace/MEMORIES/facts.md', join(ws.root, 'memories', 'legacy.md'));
    }
    const stdout = [
      ...leaked.map((p) => `${p}\u00001:${NEEDLE} leak-from-private`),
      `src/hello.ts\u00001:${NEEDLE} public relative`,
      `${join(ws.root, 'notes.md')}\u00001:${NEEDLE} public absolute`,
    ].join('\n') + '\n';
    const env = createEnv(
      { dataDir: ws.dataDir, memoryAudience: () => 'external' },
      { runProcess: fakeRipper(stdout) },
    );
    const grep = createGrepTool(env, FAKE_RG_GATE);
    const res = await grep.handler({ pattern: NEEDLE, max_results: 20 }, ws.ctx);
    assert.equal(res.isError, undefined, res.content);
    assert.match(res.content, /命中 2 处 \/ 文件 2 个/u);
    assert.match(res.content, /public relative/u);
    assert.match(res.content, /public absolute/u);
    assert.ok(!res.content.includes('leak-from-private'), res.content);
    for (const p of ['facts.md', '2026-12-23.md', 'owner.md', 'legacy.md']) {
      assert.ok(!res.content.includes(p), `兜底过滤漏了 ${p}：\n${res.content}`);
    }
  });

  it('owner 与未传 audience：grep 保持旧行为（含私人命中、不加排除 glob）', async (t) => {
    const ws = await makeFixture(t);
    const stdout = [
      `${join(ws.root, 'src', 'hello.ts')}\u00001:${NEEDLE} public`,
      `${join(ws.dataDir, 'workspace', 'MEMORIES', 'facts.md')}\u00001:${NEEDLE} ${SECRET_MEMORY}`,
    ].join('\n') + '\n';
    for (const audience of [undefined, (() => 'owner') as () => Audience]) {
      const calls: string[][] = [];
      const env = createEnv(
        { dataDir: ws.dataDir, ...(audience === undefined ? {} : { memoryAudience: audience }) },
        { runProcess: fakeRipper(stdout, calls) },
      );
      const grep = createGrepTool(env, FAKE_RG_GATE);
      const res = await grep.handler({ pattern: NEEDLE, max_results: 10 }, ws.ctx);
      assert.equal(res.isError, undefined, res.content);
      assert.match(res.content, /命中 2 处 \/ 文件 2 个/u);
      assert.match(res.content, new RegExp(SECRET_MEMORY, 'u'));
      assert.ok(!(calls.at(-1) ?? []).some((a) => a.startsWith('!')), 'owner/未传 audience 不应添加排除 glob');
    }
  });

  it('grep 受众动态切换：同一装配 external → owner → external', async (t) => {
    const ws = await makeFixture(t);
    const stdout = [
      `${join(ws.root, 'notes.md')}\u00001:${NEEDLE} public`,
      `${join(ws.dataDir, 'workspace', 'MEMORIES', 'facts.md')}\u00001:${NEEDLE} ${SECRET_MEMORY}`,
    ].join('\n') + '\n';
    let audience: Audience = 'external';
    const env = createEnv(
      { dataDir: ws.dataDir, memoryAudience: () => audience },
      { runProcess: fakeRipper(stdout) },
    );
    const grep = createGrepTool(env, FAKE_RG_GATE);

    const external = await grep.handler({ pattern: NEEDLE, max_results: 10 }, ws.ctx);
    assert.match(external.content, /命中 1 处 \/ 文件 1 个/u);
    assert.ok(!external.content.includes(SECRET_MEMORY));
    audience = 'owner';
    const owner = await grep.handler({ pattern: NEEDLE, max_results: 10 }, ws.ctx);
    assert.match(owner.content, /命中 2 处 \/ 文件 2 个/u);
    assert.match(owner.content, new RegExp(SECRET_MEMORY, 'u'));
    audience = 'external';
    const again = await grep.handler({ pattern: NEEDLE, max_results: 10 }, ws.ctx);
    assert.match(again.content, /命中 1 处 \/ 文件 1 个/u);
    assert.ok(!again.content.includes(SECRET_MEMORY));
  });

  it('external：本机真实 ripgrep 的默认递归与宽目录搜索都不返回私人记忆（owner 正对照能搜到）', async (t) => {
    const probe = await runProcessDefault('rg', ['--version'], { timeoutMs: 5000 });
    if (probe.code !== 0 || !/ripgrep/u.test(probe.stdout)) return; // 机器没装 rg 时跳过真实引擎验证
    const ws = await makeFixture(t);
    const gate = { available: true, command: 'rg', label: 'test rg', reason: '' };
    const grep = createGrepTool(createEnv({ dataDir: ws.dataDir, memoryAudience: () => 'external' }), gate);

    for (const args of [
      { pattern: NEEDLE, max_results: 50 },
      { pattern: NEEDLE, path: ws.dataDir, max_results: 50 },
      { pattern: NEEDLE, path: ws.root, max_results: 50 },
    ]) {
      const res = await grep.handler(args, ws.ctx);
      assert.equal(res.isError, undefined, res.content);
      assert.match(res.content, /public/u, res.content);
      assert.match(res.content, /命中 [1-9]\d* 处/u, res.content);
      for (const secret of [
        SECRET_MEMORY, SECRET_EPISODE, SECRET_DIARY, SECRET_RELATION, SECRET_ROOT_MEMORY,
        'facts.md', 'ep1.md', '2026-12-23.md', 'owner.md', 'legacy.md',
      ]) {
        assert.ok(!res.content.includes(secret), `真实 rg 泄漏了 ${secret}：\n${res.content}`);
      }
    }

    const ownerGrep = createGrepTool(
      createEnv({ dataDir: ws.dataDir, memoryAudience: () => 'owner' }),
      gate,
    );
    const ownerRes = await ownerGrep.handler({ pattern: SECRET_MEMORY, max_results: 10 }, ws.ctx);
    assert.equal(ownerRes.isError, undefined, ownerRes.content);
    assert.match(ownerRes.content, new RegExp(SECRET_MEMORY, 'u'));
  });
});

// ──────────────────────────────── find ────────────────────────────────

describe('fs 受众门：find', () => {
  it('本机扫描：external 默认/宽目录都不列私人记忆、计数只算可见项；owner 与未传 audience 照旧', async (t) => {
    const ws = await makeFixture(t);
    let audience: Audience = 'external';
    const env = envFor(ws, () => audience);
    const find = createFindTool(env, null);

    // 指定私人目录 → 受众门先拒绝
    for (const p of ['MEMORIES', 'diary', 'persona/RELATIONSHIPS', join(ws.dataDir, 'workspace', 'MEMORIES')]) {
      const denied = await find.handler({ pattern: '*.md', path: p }, ws.ctx);
      expectDenied(denied, p);
    }

    const all = await find.handler({ pattern: '*.md', max_results: 20 }, ws.ctx);
    assert.equal(all.isError, undefined, all.content);
    assert.match(all.content, /命中 3 个/u, all.content);
    for (const visible of ['notes.md', 'old-note.md', 'visible.md']) {
      assert.ok(all.content.includes(visible), `应列出可见项 ${visible}：\n${all.content}`);
    }
    for (const hidden of ['facts.md', 'ep1.md', '2026-12-23.md', 'owner.md']) {
      assert.ok(!all.content.includes(hidden), `find 泄漏了 ${hidden}：\n${all.content}`);
    }

    const count = await find.handler({ pattern: '*.md', max_results: 0 }, ws.ctx);
    assert.equal(count.isError, undefined, count.content);
    assert.match(count.content, /命中 3 个/u, count.content);
    assert.ok(!/命中 [4-9] 个/u.test(count.content), count.content);

    const wide = await find.handler({ pattern: '*.md', path: ws.dataDir, max_results: 20 }, ws.ctx);
    assert.equal(wide.isError, undefined, wide.content);
    assert.match(wide.content, /命中 1 个/u, wide.content);
    assert.match(wide.content, /visible\.md/u, wide.content);
    assert.ok(!wide.content.includes('facts.md'), wide.content);
    assert.ok(!wide.content.includes('owner.md'), wide.content);

    audience = 'owner';
    const owner = await find.handler({ pattern: '*.md', max_results: 20 }, ws.ctx);
    assert.equal(owner.isError, undefined, owner.content);
    assert.match(owner.content, /命中 7 个/u, owner.content);
    assert.match(owner.content, /facts\.md/u, owner.content);
    assert.match(owner.content, /2026-12-23\.md/u, owner.content);

    const legacy = createFindTool(createEnv({ dataDir: ws.dataDir }), null);
    const legacyRes = await legacy.handler({ pattern: '*.md', max_results: 20 }, ws.ctx);
    assert.equal(legacyRes.isError, undefined, legacyRes.content);
    assert.match(legacyRes.content, /命中 7 个/u, legacyRes.content);
    assert.match(legacyRes.content, /facts\.md/u, legacyRes.content);
  });

  it('Everything（假 es.exe）：默认/指定范围均过滤私人域，数量与 full 大小不计被过滤项', async (t) => {
    const ws = await makeFixture(t);
    const calls: string[][] = [];
    const paths = [
      join(ws.root, 'src', 'hello.ts'),
      join(ws.root, 'notes.md'),
      join(ws.root, 'MEMORIES', 'legacy.md'),
      join(ws.root, 'MEMORIES-old', 'old-note.md'),
      join(ws.dataDir, 'workspace', 'MEMORIES', 'facts.md'),
      join(ws.dataDir, 'workspace', 'MEMORIES', 'episodes', 'ep1.md'),
      join(ws.dataDir, 'workspace', 'diary', '2026-12-23.md'),
      join(ws.dataDir, 'persona', 'RELATIONSHIPS', 'owner.md'),
      join(ws.dataDir, 'workspace', 'notes', 'visible.md'),
    ];
    const sizes = [10, 20, 100, 100, 100, 100, 100, 100, 100];
    const fakeEs = async (command: string, args: string[]): Promise<ProcessResult> => {
      calls.push([command, ...args]);
      if (args.includes('-version')) return result('1.1.0.38');
      if (args.includes('-get-result-count')) return result(String(paths.length));
      if (args.includes('-csv')) {
        const rows = paths.map((p, i) =>
          `"${basename(p)}","${dirname(p)}",${sizes[i]},2026/12/23 10:00:00`);
        return result(['Name,Path,Size,Date Modified', ...rows].join('\r\n'));
      }
      return result(paths.join('\r\n'));
    };
    const gate = { available: true, command: 'C:\\fake\\es.exe', label: 'es fake', reason: '' };
    const find = createFindTool(
      createEnv({ dataDir: ws.dataDir, memoryAudience: () => 'external' }, { runProcess: fakeEs }),
      gate,
    );

    // boundaryRoot:null（full 档）下 external 不传 path 也必须限定到工作根，而不是全盘
    const fullCtx: ToolContext = { ...ws.ctx, boundaryRoot: null };
    const listed = await find.handler({ pattern: '*', max_results: 10 }, fullCtx);
    assert.equal(listed.isError, undefined, listed.content);
    assert.match(listed.content, /命中 4 个/u, listed.content);
    assert.match(listed.content, /src\/hello\.ts/u, listed.content);
    assert.match(listed.content, /notes\.md/u, listed.content);
    assert.match(listed.content, /old-note\.md/u, listed.content);
    assert.match(listed.content, /visible\.md/u, listed.content);
    for (const hidden of [
      SECRET_ROOT_MEMORY, SECRET_MEMORY, SECRET_DIARY, SECRET_RELATION,
      'legacy.md', 'facts.md', 'ep1.md', '2026-12-23.md', 'owner.md',
    ]) {
      assert.ok(!listed.content.includes(hidden), `Everything 列表泄漏了 ${hidden}：\n${listed.content}`);
    }
    const listArgs = calls.filter((c) => !c.includes('-version')).at(-1) ?? [];
    assert.ok(listArgs.includes('-path'), 'external 默认必须带 -path 限定范围');
    assert.equal(listArgs[listArgs.indexOf('-path') + 1], ws.root);

    // detail:full：过滤后计数与合计大小都不含私人项
    const full = await find.handler({ pattern: '*', detail: 'full', max_results: 10 }, fullCtx);
    assert.equal(full.isError, undefined, full.content);
    assert.match(full.content, /命中 4 个 · 共 230 B/u, full.content);
    for (const hidden of ['legacy.md', 'facts.md', 'ep1.md', '2026-12-23.md', 'owner.md']) {
      assert.ok(!full.content.includes(hidden), `full 列表泄漏了 ${hidden}：\n${full.content}`);
    }

    // max_results:0：不能直接用包含私人项的引擎计数器；取全部路径过滤后再数
    const beforeCountCalls = calls.length;
    const counted = await find.handler({ pattern: '*', max_results: 0 }, fullCtx);
    assert.equal(counted.isError, undefined, counted.content);
    assert.match(counted.content, /命中 4 个/u, counted.content);
    assert.ok(!/命中 [5-9] 个/u.test(counted.content), counted.content);
    const countCalls = calls.slice(beforeCountCalls);
    assert.ok(countCalls.length > 0);
    assert.ok(countCalls.every((c) => !c.includes('-get-result-count')), JSON.stringify(countCalls));
    assert.ok(countCalls.every((c) => !c.includes('-n')), JSON.stringify(countCalls));

    // owner / 未传 audience：full 档下保持旧默认（不给 -path），私人项照常可见
    for (const audience of [undefined, (() => 'owner') as () => Audience]) {
      const ownerCalls: string[][] = [];
      const ownerEnv = createEnv(
        { dataDir: ws.dataDir, ...(audience === undefined ? {} : { memoryAudience: audience }) },
        {
          runProcess: async (command, args) => {
            ownerCalls.push([command, ...args]);
            if (args.includes('-version')) return result('1.1.0.38');
            if (args.includes('-get-result-count')) return result(String(paths.length));
            return result(paths.join('\r\n'));
          },
        },
      );
      const ownerFind = createFindTool(ownerEnv, gate);
      const ownerRes = await ownerFind.handler({ pattern: '*', max_results: 10 }, fullCtx);
      assert.equal(ownerRes.isError, undefined, ownerRes.content);
      assert.match(ownerRes.content, /命中 9 个/u, ownerRes.content);
      assert.match(ownerRes.content, /facts\.md/u, ownerRes.content);
      const searchArgs = ownerCalls.filter((c) => !c.includes('-version')).at(-1) ?? [];
      assert.ok(!searchArgs.includes('-path'), `owner/未传 audience 不应被改成工作根范围：${JSON.stringify(searchArgs)}`);
    }
  });
});

// ──────────────────────────────── 私人记忆的历史副本（版本/备份/事件/日志/归档） ────────────────────────────────

describe('fs 受众门：私人记忆的历史副本', () => {
  it('external 读写版本快照、memory-history、备份、事件、日志与归档都 PATH_DENIED；owner 与未传 audience 照常', async (t) => {
    const ws = await makeFixture(t);
    const backupDir = join(ws.root, 'configured-backups');
    const copies = await seedMemoryCopies(ws, backupDir);
    const env = createEnv({ dataDir: ws.dataDir, backupDir, memoryAudience: () => 'external' });
    const read = createSafeReadTool(env);
    const write = createSafeWriteTool(env);
    const edit = createSafeEditTool(env);

    // 活记忆的拒绝作为对照
    expectDenied(await read.handler({ path: 'MEMORIES/facts.md' }, ws.ctx), 'live memory control');

    const denied = [
      // 绝对路径
      copies.versionFile,
      copies.historyFile,
      copies.backupFile,
      copies.fallbackBackupFile,
      copies.eventFile,
      copies.logFile,
      copies.archiveFile,
      copies.workspaceVersionFile,
      // 目录引用
      copies.dataVersionsDir,
      join(ws.dataDir, '.versions', 'workspace'),
      join(ws.dataDir, '.versions', 'memory-history'),
      join(ws.dataDir, 'backups'),
      join(ws.dataDir, 'events'),
      join(ws.dataDir, 'logs'),
      join(ws.dataDir, '_archive'),
      backupDir,
      copies.workspaceVersionsDir,
      // 不存在的目标：仍应是 PATH_DENIED
      join(ws.dataDir, '.versions', 'missing', 'not-there.md'),
      join(ws.dataDir, 'events', 'missing.jsonl'),
      // 工作根相对写法（夹具中 dataDir 位于工作根下）
      relative(ws.root, copies.versionFile).replaceAll('\\', '/'),
      relative(ws.root, copies.historyFile).replaceAll('\\', '/'),
      relative(ws.root, copies.backupFile).replaceAll('\\', '/'),
      relative(ws.root, copies.fallbackBackupFile).replaceAll('\\', '/'),
      relative(ws.root, copies.eventFile).replaceAll('\\', '/'),
      relative(ws.root, copies.logFile).replaceAll('\\', '/'),
      relative(ws.root, copies.archiveFile).replaceAll('\\', '/'),
      relative(ws.root, copies.workspaceVersionFile).replaceAll('\\', '/'),
    ];
    for (const p of denied) {
      expectDenied(await read.handler({ path: p }, ws.ctx), p);
    }

    // 普通工作区文件不受影响
    const ordinary = await read.handler({ path: 'notes.md' }, ws.ctx);
    assert.equal(ordinary.isError, undefined, ordinary.content);
    assert.match(ordinary.content, /public note/u);

    // 写/改同样不能落到版本库或事件日志
    const versionBefore = await readFile(copies.versionFile, 'utf8');
    expectDenied(
      await edit.handler({ path: copies.versionFile, old: SECRET_VERSION, new: 'hacked' }, ws.ctx),
      'edit version snapshot',
    );
    assert.equal(await readFile(copies.versionFile, 'utf8'), versionBefore);
    expectDenied(
      await write.handler({ path: join(ws.dataDir, '.versions', 'new.md'), content: 'x' }, ws.ctx),
      'write .versions',
    );
    expectDenied(
      await write.handler({ path: join(ws.dataDir, 'events', 'new.jsonl'), content: 'x' }, ws.ctx),
      'write events',
    );
    await assert.rejects(readFile(join(ws.dataDir, '.versions', 'new.md')));
    await assert.rejects(readFile(join(ws.dataDir, 'events', 'new.jsonl')));

    // owner 可以读版本、历史、备份、事件、日志与归档
    const ownerRead = createSafeReadTool(
      createEnv({ dataDir: ws.dataDir, backupDir, memoryAudience: () => 'owner' }),
    );
    for (const p of [
      copies.versionFile, copies.historyFile, copies.backupFile, copies.fallbackBackupFile,
      copies.eventFile, copies.logFile, copies.archiveFile, copies.workspaceVersionFile,
    ]) {
      const res = await ownerRead.handler({ path: p }, ws.ctx);
      assert.equal(res.isError, undefined, `owner 应能读 ${p}：${res.content}`);
      assert.match(res.content, /SECRET_/u, p);
    }

    // 未传 audience：旧行为，版本快照照常可读
    const legacyRead = createSafeReadTool(createEnv({ dataDir: ws.dataDir, backupDir }));
    const legacy = await legacyRead.handler({ path: copies.versionFile }, ws.ctx);
    assert.equal(legacy.isError, undefined, legacy.content);
    assert.match(legacy.content, new RegExp(SECRET_VERSION, 'u'));
  });

  it('external 拒绝 env.backupRoot(ctx) 推导出的 HOME 备份根；未传 audience 仍可读', async (t) => {
    const ws = await makeFixture(t);
    const fakeHome = join(ws.root, 'fake-home');
    const backupRoot = join(fakeHome, '.irmia', 'backups');
    const backupFile = join(backupRoot, 'MEMORIES', 'facts.md.home-backup.bak');
    await mkdir(dirname(backupFile), { recursive: true });
    await writeFile(backupFile, `- ${SECRET_BACKUP} ${NEEDLE}\n`, 'utf8');

    const externalEnv = createEnv(
      { dataDir: ws.dataDir, memoryAudience: () => 'external' },
      { homeDir: () => fakeHome },
    );
    assert.equal(externalEnv.backupRoot(ws.ctx), backupRoot);
    const read = createSafeReadTool(externalEnv);
    expectDenied(await read.handler({ path: backupFile }, ws.ctx), 'HOME backup absolute');
    expectDenied(
      await read.handler({ path: relative(ws.root, backupFile).replaceAll('\\', '/') }, ws.ctx),
      'HOME backup relative',
    );
    expectDenied(await read.handler({ path: backupRoot }, ws.ctx), 'HOME backup directory');
    expectDenied(await read.handler({ path: join(backupRoot, 'missing.bak') }, ws.ctx), 'HOME backup missing');

    const legacyRead = createSafeReadTool(createEnv({ dataDir: ws.dataDir }, { homeDir: () => fakeHome }));
    const legacy = await legacyRead.handler({ path: backupFile }, ws.ctx);
    assert.equal(legacy.isError, undefined, legacy.content);
    assert.match(legacy.content, new RegExp(SECRET_BACKUP, 'u'));
  });

  it('生产布局（workspaceRoot=<dataDir>/workspace）：../.versions、绝对路径、junction/symlink、Windows 大小写/反斜杠都拒绝', async (t) => {
    const p = await makeProductionFixture(t);
    const backupDir = join(p.base, 'backups');
    const env = createEnv({ dataDir: p.dataDir, backupDir, memoryAudience: () => 'external' });
    const read = createSafeReadTool(env);

    const denied = [
      'MEMORIES/facts.md',
      // 审查给出的绕过原形
      '../.versions/workspace/MEMORIES/facts.md/snap-version.md',
      '../.versions/memory-history/facts.jsonl',
      '../.versions',
      '../.versions/workspace',
      '../events',
      '../events/000000000001.jsonl',
      '../logs',
      '../logs/backend-test.log',
      '../backups',
      '../backups/MEMORIES/facts.md.backup.bak',
      '../_archive',
      '../_archive/relationship-books-2026-12-16/legacy-md/group.md',
      p.versionFile,
      p.historyFile,
      p.backupFile,
      p.eventFile,
      p.logFile,
      p.archiveFile,
    ];
    if (process.platform === 'win32') {
      denied.push(p.versionFile.toUpperCase());
      denied.push('..\\.versions\\workspace\\MEMORIES\\facts.md\\snap-version.md');
      denied.push('..\\EVENTS\\000000000001.jsonl');
    }
    for (const target of denied) {
      expectDenied(await read.handler({ path: target }, p.ctx), target);
    }

    // junction / 目录符号链接指向 .versions：realpath 之后仍在域内
    const link = join(p.ctx.workspaceRoot, 'versions-link');
    let linked = true;
    try {
      await symlink(join(p.base, '.versions'), link, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (err) {
      if (process.platform === 'win32' && (err as NodeJS.ErrnoException).code === 'EPERM') linked = false;
      else throw err;
    }
    if (linked) {
      expectDenied(
        await read.handler({ path: 'versions-link/workspace/MEMORIES/facts.md/snap-version.md' }, p.ctx),
        'junction version snapshot',
      );
      expectDenied(await read.handler({ path: 'versions-link' }, p.ctx), 'junction directory');
      expectDenied(
        await read.handler({ path: join(link, 'memory-history', 'facts.jsonl') }, p.ctx),
        'junction memory-history',
      );
    }

    // 父目录递归列举：副本目录与活记忆一起被隐藏，不能从名字/数量泄漏
    const parentListing = await read.handler({ path: '..', depth: 3 }, p.ctx);
    assert.equal(parentListing.isError, undefined, parentListing.content);
    assert.match(parentListing.content, /workspace\/notes\.md/u);
    assert.match(parentListing.content, /workspace\/src\/hello\.ts/u);
    for (const leak of [
      'events', 'logs', 'backups', '_archive', 'snap-version.md', 'facts.jsonl',
      'facts.md.backup.bak', 'group.md', '.versions',
    ]) {
      assert.ok(!parentListing.content.includes(leak), `listing leaked ${leak}:\n${parentListing.content}`);
    }
    for (const secret of [
      SECRET_MEMORY, SECRET_VERSION, SECRET_HISTORY, SECRET_BACKUP,
      SECRET_EVENT, SECRET_LOG, SECRET_ARCHIVE,
    ]) {
      assert.ok(!parentListing.content.includes(secret), parentListing.content);
    }

    // 普通文件照常可读
    const ordinary = await read.handler({ path: 'notes.md' }, p.ctx);
    assert.equal(ordinary.isError, undefined, ordinary.content);
    assert.match(ordinary.content, /public prod note/u);

    // owner 读版本快照与目录列表
    const ownerRead = createSafeReadTool(
      createEnv({ dataDir: p.dataDir, backupDir, memoryAudience: () => 'owner' }),
    );
    const ownerVersion = await ownerRead.handler({
      path: '../.versions/workspace/MEMORIES/facts.md/snap-version.md',
    }, p.ctx);
    assert.equal(ownerVersion.isError, undefined, ownerVersion.content);
    assert.match(ownerVersion.content, new RegExp(SECRET_VERSION, 'u'));
    const ownerListing = await ownerRead.handler({
      path: '../.versions/workspace/MEMORIES/facts.md',
    }, p.ctx);
    assert.equal(ownerListing.isError, undefined, ownerListing.content);
    assert.match(ownerListing.content, /snap-version\.md/u);

    // 未传 audience：旧行为，版本快照照常可读
    const legacyRead = createSafeReadTool(createEnv({ dataDir: p.dataDir, backupDir }));
    const legacy = await legacyRead.handler({
      path: '../.versions/workspace/MEMORIES/facts.md/snap-version.md',
    }, p.ctx);
    assert.equal(legacy.isError, undefined, legacy.content);
    assert.match(legacy.content, new RegExp(SECRET_VERSION, 'u'));
  });

  it('external 列 dataDir 递归目录时隐藏版本/备份/事件/日志/归档条目与数量', async (t) => {
    const ws = await makeFixture(t);
    const backupDir = join(ws.dataDir, 'backups');
    const copies = await seedMemoryCopies(ws, backupDir);
    const read = createSafeReadTool(
      createEnv({ dataDir: ws.dataDir, backupDir, memoryAudience: () => 'external' }),
    );
    const listing = await read.handler({ path: ws.dataDir, depth: 5 }, ws.ctx);
    assert.equal(listing.isError, undefined, listing.content);
    assert.match(listing.content, /workspace\/notes\/visible\.md/u);
    // 可见目录：persona/（RELATIONSHIPS 隐藏）、workspace/、workspace/notes/；文件只余 visible.md
    assert.match(listing.content, /目录 3 个 \/ 文件 1 个/u, listing.content);
    for (const leak of [
      'events', 'logs', 'backups', '_archive', '.versions', 'snap-version.md',
      'snap-ws-version.md', 'memory-history', 'facts.jsonl', '000000000001.jsonl',
      'backend-test.log', 'facts.md.backup.bak', 'group.md', 'legacy-md',
      copies.versionFile, copies.eventFile,
    ]) {
      assert.ok(!listing.content.includes(leak), `listing leaked ${leak}:\n${listing.content}`);
    }
    for (const secret of [
      SECRET_MEMORY, SECRET_VERSION, SECRET_HISTORY, SECRET_BACKUP,
      SECRET_BACKUP_FALLBACK, SECRET_EVENT, SECRET_LOG, SECRET_ARCHIVE, SECRET_WORKSPACE_VERSION,
    ]) {
      assert.ok(!listing.content.includes(secret), listing.content);
    }
  });

  it('external grep：新增根进入排除 glob 与路径兜底过滤、计数不计副本；owner/未传仍可见', async (t) => {
    const ws = await makeFixture(t);
    const backupDir = join(ws.dataDir, 'backups');
    const copies = await seedMemoryCopies(ws, backupDir);
    const hidden = [
      copies.versionFile, copies.historyFile, copies.backupFile, copies.fallbackBackupFile,
      copies.eventFile, copies.logFile, copies.archiveFile, copies.workspaceVersionFile,
    ];
    const visible = [
      join(ws.root, 'src', 'hello.ts'),
      join(ws.dataDir, 'workspace', 'notes', 'visible.md'),
    ];
    const stdout = [
      ...hidden.map((p, i) => `${p}\u00001:${NEEDLE} LEAK_COPY_${i}`),
      ...visible.map((p) => `${p}\u00001:${NEEDLE} public copy-check`),
    ].join('\n') + '\n';
    const calls: string[][] = [];
    const grep = createGrepTool(
      createEnv({ dataDir: ws.dataDir, backupDir, memoryAudience: () => 'external' }, {
        runProcess: fakeRipper(stdout, calls),
      }),
      FAKE_RG_GATE,
    );

    const res = await grep.handler({ pattern: NEEDLE, max_results: 20 }, ws.ctx);
    assert.equal(res.isError, undefined, res.content);
    assert.match(res.content, /命中 2 处 \/ 文件 2 个/u, res.content);
    assert.match(res.content, /public copy-check/u, res.content);
    assert.ok(!res.content.includes('LEAK_COPY_'), res.content);
    for (const leak of [
      'snap-version.md', 'facts.jsonl', 'backend-test.log', '000000000001.jsonl',
      'facts.md.backup.bak', 'facts.md.fallback.bak', 'group.md', 'snap-ws-version.md',
    ]) {
      assert.ok(!res.content.includes(leak), `grep leaked ${leak}:\n${res.content}`);
    }
    const args = calls.at(-1) ?? [];
    const globValues = args.filter((_, i) => args[i - 1] === '--glob');
    for (const rootName of ['.versions', 'events', 'logs', 'backups', '_archive']) {
      assert.ok(
        globValues.some((g) => g.startsWith('!') && g.toLowerCase().includes(rootName)),
        `排除 glob 缺 ${rootName}：${JSON.stringify(globValues)}`,
      );
    }

    // 指定宽目录 dataDir 作为搜索根：同样不泄漏（公共 2 条只来自假输出，重点是无 LEAK/副本名）
    const wide = await grep.handler({ pattern: NEEDLE, path: ws.dataDir, max_results: 20 }, ws.ctx);
    assert.equal(wide.isError, undefined, wide.content);
    assert.match(wide.content, /命中 2 处 \/ 文件 2 个/u, wide.content);
    assert.ok(!wide.content.includes('LEAK_COPY_'), wide.content);
    assert.equal((calls.at(-1) ?? []).at(-1), ws.dataDir);

    // 显式指定副本目录/文件由受众门先拒绝
    for (const p of [
      join(ws.dataDir, '.versions'), join(ws.dataDir, '.versions', 'workspace'),
      join(ws.dataDir, 'events'), join(ws.dataDir, 'logs'), join(ws.dataDir, 'backups'),
      join(ws.dataDir, '_archive'), copies.versionFile, copies.eventFile,
    ]) {
      expectDenied(await grep.handler({ pattern: NEEDLE, path: p }, ws.ctx), p);
    }

    // owner 与未传 audience：不排除、不隐藏
    for (const audience of [undefined, (() => 'owner') as () => Audience]) {
      const ownerGrep = createGrepTool(
        createEnv(
          { dataDir: ws.dataDir, backupDir, ...(audience === undefined ? {} : { memoryAudience: audience }) },
          { runProcess: fakeRipper(stdout) },
        ),
        FAKE_RG_GATE,
      );
      const ownerRes = await ownerGrep.handler({ pattern: NEEDLE, max_results: 20 }, ws.ctx);
      assert.equal(ownerRes.isError, undefined, ownerRes.content);
      assert.match(ownerRes.content, /命中 10 处 \/ 文件 10 个/u, ownerRes.content);
      assert.match(ownerRes.content, /LEAK_COPY_/u, ownerRes.content);
    }
  });

  it('external 真实 ripgrep：默认与宽目录不泄漏版本/备份/事件/日志/归档；指定副本目录被拒；owner 可搜到', async (t) => {
    const probe = await runProcessDefault('rg', ['--version'], { timeoutMs: 5000 });
    if (probe.code !== 0 || !/ripgrep/u.test(probe.stdout)) return;
    const ws = await makeFixture(t);
    const backupDir = join(ws.dataDir, 'backups');
    await seedMemoryCopies(ws, backupDir);
    const gate = { available: true, command: 'rg', label: 'test rg', reason: '' };
    const grep = createGrepTool(
      createEnv({ dataDir: ws.dataDir, backupDir, memoryAudience: () => 'external' }),
      gate,
    );

    const def = await grep.handler({ pattern: NEEDLE, max_results: 50 }, ws.ctx);
    assert.equal(def.isError, undefined, def.content);
    assert.match(def.content, /命中 4 处 \/ 文件 4 个/u, def.content);
    assert.match(def.content, /public/u, def.content);

    const wide = await grep.handler({ pattern: NEEDLE, path: ws.dataDir, max_results: 50 }, ws.ctx);
    assert.equal(wide.isError, undefined, wide.content);
    assert.match(wide.content, /命中 1 处 \/ 文件 1 个/u, wide.content);
    assert.match(wide.content, /public data note/u, wide.content);

    for (const res of [def, wide]) {
      for (const secret of [
        SECRET_VERSION, SECRET_HISTORY, SECRET_BACKUP, SECRET_BACKUP_FALLBACK,
        SECRET_EVENT, SECRET_LOG, SECRET_ARCHIVE, SECRET_WORKSPACE_VERSION,
      ]) {
        assert.ok(!res.content.includes(secret), `真实 rg 泄漏了 ${secret}：\n${res.content}`);
      }
      for (const leak of [
        'snap-version.md', 'facts.jsonl', 'backend-test.log', '000000000001.jsonl',
        'facts.md.backup.bak', 'facts.md.fallback.bak', 'group.md', 'snap-ws-version.md',
      ]) {
        assert.ok(!res.content.includes(leak), `真实 rg 泄漏了 ${leak}：\n${res.content}`);
      }
    }

    for (const p of [
      join(ws.dataDir, '.versions'), join(ws.dataDir, '.versions', 'workspace'),
      join(ws.dataDir, 'events'), join(ws.dataDir, 'logs'), join(ws.dataDir, 'backups'),
      join(ws.dataDir, '_archive'), join(ws.root, '.versions'),
    ]) {
      expectDenied(await grep.handler({ pattern: NEEDLE, path: p }, ws.ctx), p);
    }

    const ownerGrep = createGrepTool(
      createEnv({ dataDir: ws.dataDir, backupDir, memoryAudience: () => 'owner' }),
      gate,
    );
    const owner = await ownerGrep.handler({ pattern: SECRET_VERSION, max_results: 10 }, ws.ctx);
    assert.equal(owner.isError, undefined, owner.content);
    assert.match(owner.content, new RegExp(SECRET_VERSION, 'u'));
  });

  it('external 本机 find：默认/宽目录不列版本/备份/事件/日志/归档，数量只计可见；owner/未传可见', async (t) => {
    const ws = await makeFixture(t);
    const backupDir = join(ws.dataDir, 'backups');
    await seedMemoryCopies(ws, backupDir);
    let audience: Audience = 'external';
    const find = createFindTool(
      createEnv({ dataDir: ws.dataDir, backupDir, memoryAudience: () => audience }),
      null,
    );

    const def = await find.handler({ pattern: '*.md', max_results: 30 }, ws.ctx);
    assert.equal(def.isError, undefined, def.content);
    assert.match(def.content, /命中 3 个/u, def.content);
    for (const visible of ['notes.md', 'old-note.md', 'visible.md']) {
      assert.ok(def.content.includes(visible), def.content);
    }
    for (const hidden of [
      'snap-version.md', 'snap-ws-version.md', 'group.md', 'facts.md', 'ep1.md',
      '2026-12-23.md', 'owner.md', 'facts.jsonl', '000000000001.jsonl', 'backend-test.log',
    ]) {
      assert.ok(!def.content.includes(hidden), `find 泄漏了 ${hidden}：\n${def.content}`);
    }

    const count = await find.handler({ pattern: '*.md', max_results: 0 }, ws.ctx);
    assert.equal(count.isError, undefined, count.content);
    assert.match(count.content, /命中 3 个/u, count.content);

    const wide = await find.handler({ pattern: '*.md', path: ws.dataDir, max_results: 30 }, ws.ctx);
    assert.equal(wide.isError, undefined, wide.content);
    assert.match(wide.content, /命中 1 个/u, wide.content);
    assert.match(wide.content, /visible\.md/u, wide.content);
    for (const hidden of ['snap-version.md', 'group.md', 'facts.md', 'owner.md']) {
      assert.ok(!wide.content.includes(hidden), wide.content);
    }

    for (const p of [
      join(ws.dataDir, '.versions'), join(ws.dataDir, 'events'), join(ws.dataDir, 'logs'),
      join(ws.dataDir, 'backups'), join(ws.dataDir, '_archive'), join(ws.root, '.versions'),
    ]) {
      expectDenied(await find.handler({ pattern: '*', path: p }, ws.ctx), p);
    }

    audience = 'owner';
    const owner = await find.handler({ pattern: '*.md', max_results: 30 }, ws.ctx);
    assert.equal(owner.isError, undefined, owner.content);
    assert.match(owner.content, /命中 12 个/u, owner.content);
    assert.match(owner.content, /snap-version\.md/u, owner.content);
    assert.match(owner.content, /group\.md/u, owner.content);

    const legacy = createFindTool(createEnv({ dataDir: ws.dataDir, backupDir }), null);
    const legacyRes = await legacy.handler({ pattern: '*.md', max_results: 30 }, ws.ctx);
    assert.equal(legacyRes.isError, undefined, legacyRes.content);
    assert.match(legacyRes.content, /命中 12 个/u, legacyRes.content);
  });

  it('external Everything（假 es.exe）：版本/备份/事件/日志/归档路径与数量均被过滤', async (t) => {
    const ws = await makeFixture(t);
    const backupDir = join(ws.dataDir, 'backups');
    const copies = await seedMemoryCopies(ws, backupDir);
    const paths = [
      join(ws.root, 'src', 'hello.ts'),
      join(ws.root, 'notes.md'),
      join(ws.root, 'MEMORIES-old', 'old-note.md'),
      join(ws.dataDir, 'workspace', 'notes', 'visible.md'),
      copies.versionFile,
      copies.historyFile,
      copies.backupFile,
      copies.fallbackBackupFile,
      copies.eventFile,
      copies.logFile,
      copies.archiveFile,
      copies.workspaceVersionFile,
      join(ws.root, 'MEMORIES', 'legacy.md'),
      join(ws.dataDir, 'workspace', 'MEMORIES', 'facts.md'),
      join(ws.dataDir, 'workspace', 'diary', '2026-12-23.md'),
      join(ws.dataDir, 'persona', 'RELATIONSHIPS', 'owner.md'),
    ];
    const calls: string[][] = [];
    const fakeEs = async (command: string, args: string[]): Promise<ProcessResult> => {
      calls.push([command, ...args]);
      if (args.includes('-version')) return result('1.1.0.38');
      if (args.includes('-get-result-count')) return result(String(paths.length));
      return result(paths.join('\r\n'));
    };
    const gate = { available: true, command: 'C:\\fake\\es.exe', label: 'es fake', reason: '' };
    const find = createFindTool(
      createEnv({ dataDir: ws.dataDir, backupDir, memoryAudience: () => 'external' }, { runProcess: fakeEs }),
      gate,
    );

    const listed = await find.handler({ pattern: '*', max_results: 30 }, ws.ctx);
    assert.equal(listed.isError, undefined, listed.content);
    assert.match(listed.content, /命中 4 个/u, listed.content);
    for (const visible of ['hello.ts', 'notes.md', 'old-note.md', 'visible.md']) {
      assert.ok(listed.content.includes(visible), listed.content);
    }
    for (const hidden of [
      'snap-version.md', 'snap-ws-version.md', 'facts.jsonl', '000000000001.jsonl',
      'backend-test.log', 'facts.md.backup.bak', 'facts.md.fallback.bak', 'group.md',
      'legacy.md', 'facts.md', '2026-12-23.md', 'owner.md',
    ]) {
      assert.ok(!listed.content.includes(hidden), `Everything 泄漏了 ${hidden}：\n${listed.content}`);
    }

    const beforeCount = calls.length;
    const counted = await find.handler({ pattern: '*', max_results: 0 }, ws.ctx);
    assert.equal(counted.isError, undefined, counted.content);
    assert.match(counted.content, /命中 4 个/u, counted.content);
    const countCalls = calls.slice(beforeCount);
    assert.ok(countCalls.length > 0);
    assert.ok(countCalls.every((c) => !c.includes('-get-result-count')), JSON.stringify(countCalls));
    assert.ok(countCalls.every((c) => !c.includes('-n')), JSON.stringify(countCalls));
  });
});
