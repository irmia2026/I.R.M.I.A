// Run: node --expose-gc --experimental-strip-types scripts/memory-v3-bench.mjs
// Measures explicit retrieval coverage/time on synthetic data only; no real memory is read.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { buildMemoryIndex } from '../src/persona/memory-injection.ts';
import { searchMemory } from '../src/persona/memory-search.ts';

const root = join(tmpdir(), `irmia-memory-v3-bench-${process.pid}-${Date.now()}`);
const rowsFor = (count, prefix, tail) => {
  const rows = Array.from({ length: count }, (_, i) => `- [valid 2026-01-01] ${prefix}第 ${i + 1} 条常规纪要`);
  rows[0] = '- [valid 2026-01-01] 青黛陶罐放在首页柜子';
  rows[count - 1] = `- [valid 2026-01-01] ${tail}`;
  return ['## 稳定事实', ...rows].join('\n');
};

function caseOf(name, build) {
  const dataDir = join(root, name);
  const mem = join(dataDir, 'workspace', 'MEMORIES');
  mkdirSync(mem, { recursive: true });
  const files = build(mem);
  if (global.gc) global.gc();
  const before = process.memoryUsage().heapUsed;
  const builtStart = performance.now();
  const index = buildMemoryIndex(dataDir, { full: true });
  const indexMs = performance.now() - builtStart;
  const memory = searchMemory(dataDir, '靛蓝古籍', { limit: 3 });
  const times = [memory.coverage?.elapsedMs ?? 0];
  for (let i = 0; i < 4; i++) times.push(searchMemory(dataDir, '靛蓝古籍', { limit: 3 }).coverage?.elapsedMs ?? 0);
  if (global.gc) global.gc();
  const after = process.memoryUsage().heapUsed;
  const sorted = [...times].sort((a, b) => a - b);
  return {
    name, files: files.length, lines: index.entries.length, indexIncomplete: index.incomplete === true,
    indexMs: Number(indexMs.toFixed(1)),
    searchFirstMs: Number(times[0].toFixed(1)),
    searchMedianMs: Number(sorted[Math.floor(sorted.length / 2)].toFixed(1)),
    searchMaxMs: Number(Math.max(...times).toFixed(1)),
    scanned: memory.coverage?.scanned ?? 0, complete: memory.coverage?.complete ?? false,
    mode: memory.coverage?.mode, found: memory.results[0]?.entry.summary === '靛蓝古籍放在阁楼末页',
    hitIndex: memory.results[0]?.index ?? null, hasContentId: /^[a-f0-9]{20}$/u.test(memory.results[0]?.reference?.id ?? ''),
    retainedHeapMiB: Number(((after - before) / 1048576).toFixed(1)),
  };
}

const definitions = [
  ['single-5001', mem => {
      writeFileSync(join(mem, 'facts.md'), rowsFor(5001, '单册', '靛蓝古籍放在阁楼末页'));
      return ['facts.md'];
  }],
  ['single-10000', mem => {
      writeFileSync(join(mem, 'facts.md'), rowsFor(10000, '单册', '靛蓝古籍放在阁楼末页'));
      return ['facts.md'];
  }],
  ['single-50000', mem => {
      writeFileSync(join(mem, 'facts.md'), rowsFor(50000, '单册', '靛蓝古籍放在阁楼末页'));
      return ['facts.md'];
  }],
  ['multi-50000', mem => {
      const files = [];
      for (let f = 0; f < 25; f++) {
        const rows = Array.from({ length: 2000 }, (_, i) => `- 项目日志 文件${f} 条 ${i + 1}`);
        if (f === 0) rows[0] = '- 青黛陶罐放在第一册首页';
        if (f === 24) rows[1999] = '- 靛蓝古籍放在阁楼末页';
        writeFileSync(join(mem, `notes-${String(f).padStart(2, '0')}.md`), ['## 记录', ...rows].join('\n'));
        files.push(`notes-${String(f).padStart(2, '0')}.md`);
      }
      return files;
  }],
];
const requested = process.argv[2];
try {
  if (requested !== undefined) {
    const entry = definitions.find(([name]) => name === requested);
    if (!entry) throw new Error(`unknown case: ${requested}`);
    console.log(JSON.stringify(caseOf(entry[0], entry[1])));
  } else {
    const cases = definitions.map(([name]) => {
      // 每个规模在独立进程里生成并测量，避免前一规模缓存污染堆增量。
      const child = spawnSync(process.execPath, ['--expose-gc', '--experimental-strip-types', fileURLToPath(import.meta.url), name], {
        encoding: 'utf8', timeout: 120_000,
      });
      if (child.status !== 0) throw new Error(child.stderr || `benchmark child failed: ${name}`);
      return JSON.parse(child.stdout.trim());
    });
    console.log(JSON.stringify({
    generatedAt: new Date().toISOString(), node: process.version, platform: process.platform,
    note: '合成数据；时间为本机单次运行，内存为各规模独立进程内 GC 后堆增量，不等于真实部署常驻内存。',
    cases,
    }, null, 2));
  }
} finally {
  if (requested !== undefined) rmSync(root, { recursive: true, force: true });
}
