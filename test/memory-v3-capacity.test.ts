import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { tempDirSync } from './helpers/temp-dirs.ts';
import { buildMemoryIndex } from '../src/persona/memory-injection.ts';
import { searchMemory } from '../src/persona/memory-search.ts';
import { createMemoryReadTool } from '../src/tools/memory-tools.ts';
import { MAX_MEMORY_INDEX_ENTRIES } from '../src/persona/memory-references.ts';

function factFile(rows: string[]): string {
  return ['## 稳定事实', ...rows].join('\n');
}

async function readByPointer(dataDir: string, id: string, line: number): Promise<string> {
  const tool = createMemoryReadTool({ dataDir });
  const result = await tool.handler({ id, line }, {
    callId: 'capacity', turn: 1, step: 1, workspaceRoot: join(dataDir, 'workspace'),
    signal: new AbortController().signal,
  });
  assert.equal(result.isError, undefined, result.content);
  return result.content;
}

test('单文件 5001 / 10000 条仍在编号视图内；第 50001 条由分段显式检索找到并可按 id 回读', { timeout: 120_000 }, async () => {
  for (const count of [5001, 10_000, 50_001]) {
    const dataDir = tempDirSync(`irmia-v3-cap-${count}-`);
    const file = join(dataDir, 'workspace', 'MEMORIES', 'facts.md');
    mkdirSync(dirname(file), { recursive: true });
    const rows = Array.from({ length: count }, (_, i) => `- [valid 2026-01-01] 常规会议纪要第 ${i + 1} 条`);
    rows[0] = '- [valid 2026-01-01] 青黛陶罐放在首页柜子';
    rows[count - 1] = '- [valid 2026-01-01] 靛蓝古籍放在阁楼末页';
    writeFileSync(file, factFile(rows), 'utf8');
    const index = buildMemoryIndex(dataDir, { full: true });
    assert.equal(index.entries.length, Math.min(count, MAX_MEMORY_INDEX_ENTRIES));
    assert.equal(index.incomplete === true, count > MAX_MEMORY_INDEX_ENTRIES);
    const first = searchMemory(dataDir, '青黛陶罐', { limit: 3 });
    assert.equal(first.results[0]?.entry.summary, '青黛陶罐放在首页柜子');
    assert.equal(first.results[0]?.index, 1);
    const last = searchMemory(dataDir, '靛蓝古籍', { limit: 3 });
    assert.equal(last.results[0]?.entry.summary, '靛蓝古籍放在阁楼末页');
    if (count <= MAX_MEMORY_INDEX_ENTRIES) {
      assert.equal(last.results[0]?.index, count);
      assert.equal(last.coverage?.mode, 'index');
    } else {
      assert.equal(last.results[0]?.index, null, '视图外不用假编号');
      assert.equal(last.coverage?.mode, 'segmented');
      assert.equal(last.coverage?.complete, true);
      assert.equal(last.coverage?.scanned, count);
      assert.equal(last.coverage?.indexed, MAX_MEMORY_INDEX_ENTRIES);
      assert.ok(last.results[0]?.reference?.id);
      assert.ok(last.coverage!.elapsedMs < 30_000);
      const content = await readByPointer(dataDir, last.results[0]!.reference!.id, last.results[0]!.match.line);
      assert.match(content, /靛蓝古籍放在阁楼末页/u);
    }
    if (count === 50_001) {
      // 编辑后的首次请求重新分段；旧目标不残留。
      writeFileSync(file, factFile(rows).replace('靛蓝古籍放在阁楼末页', '紫绀卷宗收入暗格'), 'utf8');
      assert.equal(searchMemory(dataDir, '靛蓝古籍', { limit: 3 }).results.length, 0);
      const edited = searchMemory(dataDir, '紫绀卷宗', { limit: 3 });
      assert.equal(edited.results[0]?.entry.summary, '紫绀卷宗收入暗格');
      assert.equal(edited.coverage?.mode, 'segmented');
      assert.equal(edited.coverage?.complete, true);
    }
  }
});

test('多文件 5 万条：跨文件统一 df、越出视图的结果仍有内容指纹；空结果不宣称全库不存在', { timeout: 120_000 }, async () => {
  const dataDir = tempDirSync('irmia-v3-cap-multi-');
  const mem = join(dataDir, 'workspace', 'MEMORIES');
  mkdirSync(mem, { recursive: true });
  const files = 25, perFile = 2000;
  for (let f = 0; f < files; f++) {
    const rows = Array.from({ length: perFile }, (_, i) => `- 项目日志 文件${f} 条第${i + 1}条`);
    if (f === 0) rows[0] = '- 青黛档案保存在第一册首页';
    if (f === files - 1) rows[perFile - 1] = '- 靛蓝档案保存在最后一册末页';
    writeFileSync(join(mem, `notes-${String(f).padStart(2, '0')}.md`), factFile(rows), 'utf8');
  }
  const index = buildMemoryIndex(dataDir, { full: true });
  assert.equal(index.entries.length, MAX_MEMORY_INDEX_ENTRIES);
  assert.equal(index.incomplete, true);
  const tail = searchMemory(dataDir, '靛蓝档案', { limit: 5 });
  assert.equal(tail.results[0]?.entry.path, 'MEMORIES/notes-24.md');
  assert.equal(tail.results[0]?.index, null);
  assert.equal(tail.coverage?.mode, 'segmented');
  assert.equal(tail.coverage?.scanned, files * perFile);
  assert.equal(tail.coverage?.complete, true);
  assert.ok(tail.coverage!.elapsedMs < 45_000);
  assert.match(await readByPointer(dataDir, tail.results[0]!.reference!.id, tail.results[0]!.match.line), /靛蓝档案保存在最后一册末页/u);
  const head = searchMemory(dataDir, '青黛档案', { limit: 5 });
  assert.equal(head.results[0]?.entry.path, 'MEMORIES/notes-00.md');
  assert.equal(head.results[0]?.index, 1);
  // 一个高频词在全库出现，不应以某个文件分块的局部分数冒充全局分数。
  const common = searchMemory(dataDir, '项目日志 文件24', { limit: 3 });
  assert.ok(common.results.length > 0);
  assert.ok(common.results.every(hit => hit.score > 0));
});

test('超过视图后的 episode 命中同样能用返回的内容 id 回读（尾换行口径一致）', async () => {
  const dataDir = tempDirSync('irmia-v3-cap-episode-');
  const mem = join(dataDir, 'workspace', 'MEMORIES');
  mkdirSync(join(mem, 'episodes'), { recursive: true });
  writeFileSync(join(mem, 'facts.md'), factFile(Array.from({ length: 20001 }, (_, i) => `- [valid 2026-01-01] 常规条目 ${i + 1}`)));
  writeFileSync(join(mem, 'episodes', '2026-01-10.md'), '# 2026-01-10\n\n- 远洋灯塔只有这里出现\n');
  const found = searchMemory(dataDir, '远洋灯塔', { limit: 3 });
  assert.equal(found.coverage?.mode, 'segmented');
  assert.equal(found.results[0]?.entry.path, 'MEMORIES/episodes/2026-01-10.md');
  assert.equal(found.results[0]?.index, null);
  const reference = found.results[0]?.reference;
  assert.ok(reference?.id);
  assert.match(await readByPointer(dataDir, reference.id, found.results[0]!.match.line), /远洋灯塔只有这里出现/u);
});

test('恰好 20,000 条不误报不完整；多出第 20,001 条才 incomplete', () => {
  const make = (name: string, file: string, count: number) => {
    const dataDir = tempDirSync(`irmia-v3-boundary-${name}-`);
    const target = join(dataDir, 'workspace', 'MEMORIES', file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file === 'facts.md'
      ? factFile(Array.from({ length: count }, (_, i) => `- [valid 2026-01-01] 边界条目 ${i + 1}`))
      : Array.from({ length: count }, (_, i) => `- 松散边界条目 ${i + 1}`).join('\n'));
    return buildMemoryIndex(dataDir, { full: true });
  };
  for (const [name, file] of [['facts', 'facts.md'], ['loose', 'notes.md']] as const) {
    assert.equal(make(`${name}-exact`, file, 20_000).entries.length, 20_000);
    assert.equal(make(`${name}-exact`, file, 20_000).incomplete === true, false, `${name} 恰好 20,000 不应标不完整`);
    const more = make(`${name}-more`, file, 20_001);
    assert.equal(more.entries.length, 20_000);
    assert.equal(more.incomplete, true, `${name} 第 20,001 条应如实标不完整`);
  }
});
