import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { buildMemoryIndex, applyIndexBudget, renderMemoryIndex } from '../src/persona/memory-injection.ts';
import { listMemoryRevisions, recordMemoryChanges, readMemoryRevision, memoryHistoryPath } from '../src/persona/memory-history.ts';
import { memoryReference, memoryView, pinMemoryTurn } from '../src/persona/memory-references.ts';
import { selectAutomaticMemoryRecommendation } from '../src/persona/memory-select.ts';
import { memoryHash, readMemoryDocument, memorySourceCacheStats, MEMORY_SOURCE_CACHE_BYTES } from '../src/persona/memory-source.ts';
import { createMemoryReadTool } from '../src/tools/memory-tools.ts';
import { fsTools, type ToolContext, type ToolDefinition } from '../src/tools/fs/index.ts';
import { fileVersionPathOf, VERSION_SCOPE_WORKSPACE } from '../src/persona/versions.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

function fixture(files: Record<string, string>) {
  const dataDir = tempDirSync('irmia-memory-upgrade-');
  const root = join(dataDir, 'workspace');
  const put = (path: string, text: string) => {
    const file = join(root, path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); return file;
  };
  for (const [path, text] of Object.entries(files)) put(path, text);
  const ctx: ToolContext = { callId: 'upgrade', turn: 10, step: 1, workspaceRoot: root, signal: new AbortController().signal };
  const tool = createMemoryReadTool({ dataDir });
  return { dataDir, root, put, ctx, tool, read: (args: unknown) => tool.handler(args, ctx) };
}

const facts = (...entries: string[]) => `# Facts\n\n## 稳定事实\n${entries.map(text => `- ${text}`).join('\n')}\n`;

test('full text covers long facts, child lines, nested notes, later episode bullets and diary', async () => {
  const h = fixture({
    'MEMORIES/facts.md': facts(`${'摘要'.repeat(30)} secret-orchid`, '办公室\n  - 网络代号 copperfox'),
    'MEMORIES/projects/atlas.md': '# Atlas\n\n路径规划使用 helioroute\n',
    'MEMORIES/episodes/2026-11-18.md': '# 2026-11-18\n\n- 普通开场\n- 下午测试 zephyrcode\n',
    'diary/2026-11-18.md': '# 日记\n\n晚上整理 lunarharbor\n',
  });
  for (const query of ['secret-orchid', 'copperfox', 'helioroute', 'zephyrcode', 'lunarharbor']) {
    const result = await h.read({ query });
    assert.match(result.content, /id=[a-f0-9]{20}/u, result.content);
    const id = result.content.match(/id=([a-f0-9]{20})/u)![1];
    const line = Number(result.content.match(/命中行=(\d+)/u)![1]);
    const body = await h.read({ id, line });
    assert.equal(body.isError, undefined, body.content);
    assert.ok(body.content.includes(query), body.content);
  }
});

test('a dated diary result can be read by path and by id when the archive overflows', async () => {
  const h = fixture({
    'MEMORIES/episodes/archive/2026-11-17.md': Array.from({ length: 5100 }, (_, i) => `Archived entry ${i}`).join('\n'),
    'diary/2026-11-18.md': '# 日记\n\n晚上整理 lunarharbor\n',
  });
  const { content } = await h.read({ query: 'lunarharbor' });
  const id = content.match(/id=([a-f0-9]{20})/u)![1];
  for (const args of [{ id }, { path: 'diary/2026-11-18.md', line: 3 }]) {
    const result = await h.read(args);
    assert.equal(result.isError, undefined, result.content);
    assert.match(result.content, /lunarharbor/u);
  }
  assert.equal(buildMemoryIndex(h.dataDir, { full: true, includeArchive: true }).entries
    .some(entry => entry.path === 'diary/2026-11-18.md'), true);
});

test('automatic recommendations supply matching evidence, deduplicate it and skip weak overlap', async () => {
  const h = fixture({
    'MEMORIES/episodes/2026-11-18.md': '# 2026-11-18\n\n- 开始例会。\n- 星图计划的回滚负责人是海棠。\n',
    'diary/2026-11-18.md': '# 日记\n\n- 星图计划的回滚负责人是海棠。\n',
    'MEMORIES/notes.md': '拼图盒子放在门边。\n',
  });
  const index = buildMemoryIndex(h.dataDir, { full: true });
  const automaticOptions = { today: '2026-12-23', localPreferences: false, audience: 'owner' as const };
  const weak = selectAutomaticMemoryRecommendation(index.entries, [{ seq: 1, text: '图' }], automaticOptions);
  assert.equal(weak.segment, '');
  const match = selectAutomaticMemoryRecommendation(index.entries, [{ seq: 2, text: '星图计划回滚负责人' }], automaticOptions);
  assert.equal(match.counts.bm25, 1);
  assert.match(match.segment ?? '', /回滚负责人是海棠/u);
  const episode = index.entries.findIndex(entry => entry.path.startsWith('MEMORIES/episodes/')) + 1;
  const passage = await h.read({ index: episode, line: 4 });
  assert.equal(passage.isError, undefined);
  assert.match(passage.content, /回滚负责人是海棠/u);
});

test('stable content id relocates an unchanged note after line insertion, then rejects edited content', async () => {
  const original = facts('喜欢 jasmine', '工作在 tundralab');
  const h = fixture({ 'MEMORIES/facts.md': original });
  const query = await h.read({ query: 'jasmine' });
  const id = query.content.match(/id=([a-f0-9]{20})/u)![1];
  h.put('MEMORIES/facts.md', original.replace('## 稳定事实', '\n\n## 稳定事实'));
  const moved = await h.read({ id });
  assert.equal(moved.isError, undefined, moved.content);
  assert.match(moved.content, /facts\.md:6/u);
  assert.match(moved.content, /喜欢 jasmine/u);
  h.put('MEMORIES/facts.md', original.replace('喜欢 jasmine', '喜欢 oolong'));
  const edited = await h.read({ id });
  assert.equal(edited.isError, true);
  assert.ok(!edited.content.includes('oolong'), edited.content);
});

test('a stale path and line cannot silently return a different valid bullet', async () => {
  const h = fixture({ 'MEMORIES/facts.md': facts('原始条目 violet', '下一条 tangerine') });
  buildMemoryIndex(h.dataDir, { full: true });
  pinMemoryTurn(h.dataDir, h.ctx.turn, memoryView(h.dataDir)!);
  h.put('MEMORIES/facts.md', facts('新插入条目', '原始条目 violet', '下一条 tangerine'));
  const result = await h.read({ path: 'MEMORIES/facts.md', line: 4 });
  assert.equal(result.isError, true);
  assert.ok(!result.content.includes('新插入条目'), result.content);
  const backslash = await h.read({ path: 'MEMORIES\\facts.md', line: 4 });
  assert.equal(backslash.isError, true, 'Windows separators must not bypass stale-reference checks');
  const byNumber = await h.read({ index: 1 });
  assert.equal(byNumber.isError, undefined, byNumber.content);
  assert.match(byNumber.content, /原始条目 violet/u);
});

test('numeric slots shown to a turn stay fixed after new files and queries', async () => {
  const h = fixture({ 'MEMORIES/zebra.md': '- old-zebra\n' });
  buildMemoryIndex(h.dataDir, { full: true });
  pinMemoryTurn(h.dataDir, 10, memoryView(h.dataDir)!);
  h.put('MEMORIES/alpha.md', '- new-alpha\n');
  const queried = await h.read({ query: 'new-alpha' });
  assert.match(queried.content, /^2\. /u);
  assert.match((await h.read({ index: 1 })).content, /old-zebra/u);
  assert.match((await h.read({ index: 2 })).content, /new-alpha/u);
});

test('archived sections and directories are opt-in, visibly marked and readable by query number', async () => {
  const h = fixture({
    'MEMORIES/facts.md': `${facts('当前有效')}\n## 归档（已失效）\n- archived-azure\n`,
    'MEMORIES/episodes/archive/2026-10-01.md': '# 旧事\n\n- archived-saffron\n',
  });
  assert.ok(buildMemoryIndex(h.dataDir, { full: true }).entries.every(entry => !entry.summary.includes('archived')));
  for (const query of ['archived-azure', 'archived-saffron']) {
    assert.ok(!(await h.read({ query })).content.includes('id='));
    const found = await h.read({ query, archived: true });
    const id = found.content.match(/id=([a-f0-9]{20})/u)![1];
    const index = Number(found.content.match(/^(\d+)\./u)![1]);
    for (const args of [{ id }, { index }]) {
      const read = await h.read(args);
      assert.equal(read.isError, undefined, read.content);
      assert.match(read.content, /归档记忆/u);
    }
  }
});

test('unchanged files reuse documents and parsed entries; same-size replacement invalidates them', () => {
  const h = fixture({ 'MEMORIES/facts.md': facts('silverfox') });
  const first = buildMemoryIndex(h.dataDir, { full: true });
  const before = memorySourceCacheStats();
  const second = buildMemoryIndex(h.dataDir, { full: true });
  assert.equal(memorySourceCacheStats().reads, before.reads);
  assert.equal(second.entries[0], first.entries[0]);
  h.put('MEMORIES/facts.md', facts('copperfox'));
  const third = buildMemoryIndex(h.dataDir, { full: true });
  assert.notEqual(third.entries[0], first.entries[0]);
  assert.equal(third.entries[0]!.summary, 'copperfox');
});

test('source cache has byte and file limits instead of retaining every note', () => {
  const h = fixture({});
  for (let i = 0; i < 280; i++) {
    const file = h.put(`MEMORIES/${i}.md`, 'x'.repeat(20_000));
    assert.ok(readMemoryDocument(file, h.root));
  }
  const stats = memorySourceCacheStats();
  assert.ok(stats.files <= 256);
  assert.ok(stats.bytes <= MEMORY_SOURCE_CACHE_BYTES);
});

test('live indexes and search keep only bounded source bodies, including long-line summaries', (t) => {
  const script = `
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { performance } from 'node:perf_hooks';
    import { tempDirSync } from './test/helpers/temp-dirs.ts';
    import { buildMemoryIndex } from './src/persona/memory-injection.ts';
    import { createMemoryReadTool } from './src/tools/memory-tools.ts';
    import { memorySourceCacheStats } from './src/persona/memory-source.ts';
    const root = tempDirSync('irmia-memory-heap-');
    const mem = join(root, 'workspace', 'MEMORIES'); mkdirSync(mem, { recursive: true });
    for (let i = 0; i < 40; i++) writeFileSync(join(mem, i + '.md'), '- ' + 'x'.repeat(1024 * 1024) + ' needle' + i + '\\n');
    global.gc(); const baseline = process.memoryUsage().heapUsed;
    const start = performance.now();
    const index = buildMemoryIndex(root, { full: true });
    const tool = createMemoryReadTool({ dataDir: root });
    const found = await tool.handler({ query: 'needle17' }, { callId: 'heap', turn: 1, step: 1, workspaceRoot: join(root, 'workspace'), signal: new AbortController().signal });
    for (let i = 0; i < 3; i++) { await new Promise(setImmediate); global.gc(); }
    console.log(JSON.stringify({ entries: index.entries.length, found: found.content.includes('id='),
      retainedMiB: (process.memoryUsage().heapUsed - baseline) / 1048576,
      elapsedMs: performance.now() - start, cache: memorySourceCacheStats() }));
  `;
  const probe = spawnSync(process.execPath, ['--expose-gc', '--experimental-strip-types', '--input-type=module', '-e', script],
    { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 60_000 });
  assert.equal(probe.status, 0, probe.stderr);
  const result = JSON.parse(probe.stdout.trim());
  assert.equal(result.entries, 40);
  assert.equal(result.found, true);
  assert.ok(result.retainedMiB < 16, `40 MiB of notes must not remain in the index: ${JSON.stringify(result)}`);
  assert.ok(result.cache.bytes <= MEMORY_SOURCE_CACHE_BYTES);
  t.diagnostic(JSON.stringify(result));
});

test('oversized documents report partial index coverage; output and number of entries stay bounded', async () => {
  const h = fixture({ 'MEMORIES/huge.md': 'x'.repeat(8 * 1024 * 1024 + 1), 'MEMORIES/small.md': '- findable\n' });
  assert.equal(buildMemoryIndex(h.dataDir, { full: true }).incomplete, true);
  assert.match((await h.read({ query: 'findable' })).content, /容量上限/u);
  h.put('MEMORIES/many.md', Array.from({ length: 5100 }, (_, i) => `- entry${i}`).join('\n'));
  const index = buildMemoryIndex(h.dataDir, { full: true });
  assert.equal(index.entries.length, 5101, 'capacity raised to 20000 keeps the 5001st entry reachable');
  assert.equal(index.incomplete, true);
});

test('a single-note cold start can retrieve its only entry, while pronoun-only queries do not invent relevance', async () => {
  const h = fixture({ 'MEMORIES/facts.md': facts('喜欢喝茶') });
  assert.match((await h.read({ query: '喝什么茶' })).content, /id=/u);
  assert.ok(!(await h.read({ query: '他的事' })).content.includes('id='));
});

test('index entries and reference views contain no hidden full-text body', () => {
  const h = fixture({ 'MEMORIES/facts.md': facts(`${'长摘要'.repeat(20)} BODY_SENTINEL`) });
  const index = buildMemoryIndex(h.dataDir, { full: true });
  assert.ok(!JSON.stringify(index).includes('BODY_SENTINEL'));
  assert.ok(!JSON.stringify(memoryView(h.dataDir)).includes('BODY_SENTINEL'));
  assert.ok(memoryReference(index.entries[0]!)?.id);
});

test('source and memory tools reject directory links that escape the memory root', async (t) => {
  const h = fixture({ 'MEMORIES/ok.md': '- allowed\n' });
  const outside = tempDirSync('irmia-memory-outside-');
  writeFileSync(join(outside, 'private.md'), '- PRIVATE_SENTINEL');
  try { symlinkSync(outside, join(h.root, 'MEMORIES', 'link'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { t.skip(`Cannot create test link: ${error}`); return; }
  assert.equal(readMemoryDocument(join(h.root, 'MEMORIES/link/private.md'), join(h.root, 'MEMORIES')), null);
  const read = await h.read({ path: 'MEMORIES/link/private.md', line: 1 });
  assert.equal(read.isError, true);
  assert.ok(!read.content.includes('PRIVATE_SENTINEL'));
});

test('budget selection matches tail removal while preserving pinned entries and episodes', () => {
  const entries = Array.from({ length: 600 }, (_, i) => ({ path: 'MEMORIES/facts.md', line: i + 1, summary: `条目${i} ${'文字'.repeat(20)}`, pinned: i % 180 === 0 }));
  entries.push({ path: 'MEMORIES/episodes/2026-11-18.md', line: 1, summary: '一天', pinned: false });
  const selected = applyIndexBudget(entries);
  assert.ok(selected.dropped > 500);
  assert.equal(selected.entries.filter(entry => entry.pinned).length, 4);
  assert.ok(selected.entries.some(entry => entry.path.includes('/episodes/')));
  assert.ok(renderMemoryIndex(selected).length < 20_000);
});

test('history reuses native workspace snapshots, preserves before/after, deduplicates no-ops and verifies hashes', async () => {
  const h = fixture({});
  const path = 'MEMORIES/project.md';
  await recordMemoryChanges(h.dataDir, [{ path, before: 'v1', after: 'v2' }], 'test');
  const versions = listMemoryRevisions(h.dataDir, path);
  assert.equal(versions.length, 2);
  assert.equal(versions[0]!.hash, memoryHash('v2'));
  assert.equal(readMemoryRevision(h.dataDir, path, memoryHash('v1')), 'v1');
  assert.equal(readFileSync(fileVersionPathOf(h.dataDir, VERSION_SCOPE_WORKSPACE, path, memoryHash('v2')), 'utf8'), 'v2');
  await recordMemoryChanges(h.dataDir, [{ path, before: 'v2', after: 'v2' }], 'noop');
  assert.equal(listMemoryRevisions(h.dataDir, path).length, 2);
  writeFileSync(fileVersionPathOf(h.dataDir, VERSION_SCOPE_WORKSPACE, path, memoryHash('v1')), 'tampered');
  assert.throws(() => readMemoryRevision(h.dataDir, path, memoryHash('v1')), /指纹/u);
});

test('history accepts managed Markdown only and concurrent journal writes remain complete', async () => {
  const h = fixture({});
  for (const path of ['../../config.json', 'MEMORIES/../secret.md', 'elsewhere/private.md', 'diary/.hidden.md', 'MEMORIES/INDEX.md']) {
    assert.equal(memoryHistoryPath(h.dataDir, path), null);
    assert.throws(() => listMemoryRevisions(h.dataDir, path));
  }
  await Promise.all(Array.from({ length: 30 }, (_, i) => recordMemoryChanges(h.dataDir,
    [{ path: 'diary/project.md', before: null, after: `revision${i}` }], `test${i}`)));
  assert.equal(listMemoryRevisions(h.dataDir, 'diary/project.md').length, 30);
  assert.equal(listMemoryRevisions(h.dataDir, 'diary/project.md', 3).length, 3);
  assert.equal((await h.read({ path: 'diary/project.md', history: true, n: 3 })).isError, undefined);
  assert.match((await h.read({ path: 'diary/project.md', revision: memoryHash('revision0') })).content, /历史版本.*\nrevision0/u);
});

test('safe file writes, edits and rollbacks all contribute before/after memory history', async () => {
  const h = fixture({ 'MEMORIES/project.md': '- first\n' });
  const table = new Map<string, ToolDefinition>();
  await fsTools({ register: tool => table.set(tool.name, tool) },
    { dataDir: h.dataDir, backupDir: join(h.dataDir, '.backups'), ripgrepPath: null, everythingPath: null });
  const write = await table.get('safe_write')!.handler({ path: 'MEMORIES/project.md', content: '- second\n', overwrite: true }, h.ctx);
  assert.equal(write.isError, undefined, write.content);
  const edit = await table.get('safe_edit')!.handler({ path: 'MEMORIES/project.md', old: 'second', new: 'third' }, h.ctx);
  assert.equal(edit.isError, undefined, edit.content);
  const rollback = await table.get('safe_rollback')!.handler({ path: 'MEMORIES/project.md' }, h.ctx);
  assert.equal(rollback.isError, undefined, rollback.content);
  const versions = listMemoryRevisions(h.dataDir, 'MEMORIES/project.md');
  assert.deepEqual(new Set(versions.map(version => readMemoryRevision(h.dataDir, 'MEMORIES/project.md', version.hash))), new Set(['- first\n', '- second\n', '- third\n']));
  assert.ok(versions.some(version => version.source.startsWith('rollback:')));
});

test('aborted queries and history reads stop before accessing files', async () => {
  const h = fixture({ 'MEMORIES/facts.md': facts('do-not-read') });
  const abort = new AbortController(); abort.abort();
  const ctx = { ...h.ctx, signal: abort.signal };
  for (const args of [{ query: 'read' }, { path: 'MEMORIES/facts.md', history: true }]) {
    const before = memorySourceCacheStats().reads;
    const result = await h.tool.handler(args, ctx);
    assert.equal(result.isError, true);
    assert.equal(memorySourceCacheStats().reads, before);
  }
});
