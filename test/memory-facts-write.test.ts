import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { DsOutputItem, DsRequest, DsResponse, DsUsage } from '../src/model/ds-client.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';
import {
  ensureMemorySeeds, maintainMemory, memoriesDir, type MemorySummarizer,
} from '../src/persona/memory-maintain.ts';
import { buildMemoryIndex, ensureMemoryIndex, memoryIndexPath } from '../src/persona/memory-injection.ts';
import { selectAutomaticMemoryRecommendation } from '../src/persona/memory-select.ts';
import { factOf } from '../src/persona/memory-cues.ts';
import { memoryCuesPath, readMemoryCueRecords } from '../src/persona/memory-cues-store.ts';
import { memoryHash } from '../src/persona/memory-source.ts';
import { searchMemory } from '../src/persona/memory-search.ts';
import { memoryReference } from '../src/persona/memory-references.ts';

const NOW = '2026-12-23T10:00:00.000Z';
const DAILY = '2026-12-10';
const ZERO: DsUsage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0 };

function response(text: string): DsResponse {
  const item: DsOutputItem = { type: 'message', id: 'm-facts', text };
  return {
    status: 'completed', outputItems: [item],
    usage: { ...ZERO, inputTokens: 100, outputTokens: 20 }, incompleteReason: null,
    model: 'fake-light', responseId: 'resp-facts', durationMs: 3,
  };
}

interface Harness {
  root: string;
  dataDir: string;
  memDir: string;
  requests: DsRequest[];
  readFacts(): string;
  maintain(): ReturnType<typeof maintainMemory>;
  ask(text: string, options?: { today?: string; localPreferences?: boolean; generatedCues?: boolean }): ReturnType<typeof selectAutomaticMemoryRecommendation>;
}

async function harness(t: TestContext, facts: string, operations: Array<Record<string, unknown>>): Promise<Harness> {
  const root = tempDirSync('irmia-v3-write-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const memDir = memoriesDir(dataDir);
  mkdirSync(memDir, { recursive: true });
  ensureMemorySeeds(dataDir);
  writeFileSync(join(memDir, 'facts.md'), facts, 'utf8');
  mkdirSync(join(memDir, 'episodes'), { recursive: true });
  writeFileSync(join(memDir, 'episodes', `${DAILY}.md`), '整理素材：发生了明确的长期状态变化。\n', 'utf8');
  const requests: DsRequest[] = [];
  const ds: MemorySummarizer = {
    modelFor: () => 'fake-light',
    generate: async (request: DsRequest): Promise<DsResponse> => {
      requests.push(request);
      if (request.text?.type === 'json_schema' && request.text.name === 'diary_entry') {
        return response(JSON.stringify({ diary: '这一天回顾了素材。' }));
      }
      return response(JSON.stringify({ operations, summary: '整理完成。' }));
    },
  };
  return {
    root, dataDir, memDir, requests,
    readFacts: () => readFileSync(join(memDir, 'facts.md'), 'utf8'),
    maintain: () => maintainMemory(dataDir, { ds, now: () => new Date(NOW), timezone: 'UTC' }),
    ask: (text, options = {}) => selectAutomaticMemoryRecommendation(
      buildMemoryIndex(dataDir, { full: true }).entries, [{ seq: 1, text }],
      { today: options.today ?? NOW.slice(0, 10), localPreferences: options.localPreferences ?? true,
        ...(options.generatedCues === undefined ? {} : { generatedCues: options.generatedCues }), audience: 'owner' },
    ),
  };
}

const HEADER = ['# Facts', '', '## 置顶（pinned）', '', '## 约定与承诺', '', '## 稳定事实', ''].join('\n');
const ARCHIVE = ['', '## 观察', '', '## 归档（已失效/已过期，不注入）', ''].join('\n');

test('状态变化：有明确生效日的新值闭合唯一旧值，两条同次发布；当前/历史/变化各取所需', async t => {
  const h = await harness(t, `${HEADER}- [valid 2026-01-01] (source: episode 2026-01-01) 雾桥项目负责人是林一\n${ARCHIVE}`,
    [{ op: 'ADD', section: 'stable', entry: '[valid 2026-08-01] 雾桥项目负责人是徐二', cues: [] }]);
  const result = await h.maintain();
  assert.equal(result.ops.superseded, 1);
  assert.equal(result.expiredEntries, 0);
  const facts = h.readFacts();
  assert.match(facts, /\[valid 2026-01-01 ~ 2026-07-31\].*林一/u);
  assert.match(facts, /\[valid 2026-08-01\].*徐二/u);
  assert.doesNotMatch(facts, /\[invalid [^\]]+\].*林一/u, '正常交接是历史版本，不是纠错撤销');
  assert.deepEqual(h.ask('雾桥项目目前负责人是谁？').items.map(i => i.summary), ['雾桥项目负责人是徐二']);
  assert.deepEqual(h.ask('2026年3月雾桥项目负责人是谁？').items.map(i => i.summary), ['雾桥项目负责人是林一']);
  assert.deepEqual(new Set(h.ask('雾桥项目负责人从谁换成了谁？').items.map(i => i.summary)),
    new Set(['雾桥项目负责人是林一', '雾桥项目负责人是徐二']));
  assert.equal(h.ask('2026年3月雾桥项目负责人是谁？').items[0]?.index, 1, '历史版本仍保留原索引位置');
});

test('共任/同日更改/歧义目标不自动闭合，也不凭整理顺序决定冲突赢家', async t => {
  const duplicateOld = await harness(t,
    `${HEADER}- [valid 2026-01-01] 银桂项目负责人是甲\n- [valid 2026-01-01] 银桂项目负责人是乙\n${ARCHIVE}`,
    [{ op: 'ADD', section: 'stable', entry: '[valid 2026-08-01] 银桂项目负责人是丙', cues: [] }]);
  const first = await duplicateOld.maintain();
  assert.equal(first.ops.superseded, undefined);
  assert.equal(first.ops.add, 1);
  assert.equal(duplicateOld.ask('银桂项目目前负责人是谁？').items.length, 0, '冲突不能自动选最新写入');
  assert.equal((duplicateOld.readFacts().match(/\[valid 2026-01-01\]/gu) ?? []).length, 2);

  const sameDay = await harness(t,
    `${HEADER}- [valid 2026-08-01] 金谷项目负责人是丁\n${ARCHIVE}`,
    [{ op: 'ADD', section: 'stable', entry: '[valid 2026-08-01] 金谷项目负责人是戊', cues: [] }]);
  await sameDay.maintain();
  assert.equal(sameDay.ask('金谷项目目前负责人是谁？').items.length, 0);
  assert.doesNotMatch(sameDay.readFacts(), /~ 2026-07-31/u);
});

test('纠错撤回保留原说法与原因，但错值不再作为任何时期的有效事实；唯一跨分区目标才可改写', async t => {
  const h = await harness(t,
    `${HEADER}- [valid 2026-01-01 ~ 2026-12-31] 琥珀项目负责人是杨五\n${ARCHIVE}`,
    [
      { op: 'INVALIDATE', section: 'stable', target: '琥珀项目负责人是杨五', cues: [] },
      { op: 'ADD', section: 'stable', entry: '[valid 2026-08-01] 琥珀项目负责人是季六', cues: [] },
    ]);
  const result = await h.maintain();
  assert.equal(result.ops.invalidate, 1);
  assert.equal(result.ops.add, 1);
  const facts = h.readFacts();
  assert.match(facts, /## 归档[\s\S]*\[invalid 2026-12-23 →\] \[valid 2026-01-01 ~ 2026-12-31\].*杨五/u);
  assert.deepEqual(h.ask('琥珀项目负责人是谁？').items.map(i => i.summary), ['琥珀项目负责人是季六']);
  assert.equal(h.ask('2026年3月琥珀项目负责人是谁？').items.length, 0, '被撤回的误记不能当历史事实');
  assert.ok(searchMemory(h.dataDir, '杨五', { limit: 5, includeArchive: true }).results.some(x => x.entry.summary.includes('杨五')));

  const ambiguous = await harness(t,
    `# Facts\n\n## 置顶（pinned）\n\n- [!pinned] 重复片段 置顶\n\n## 约定与承诺\n\n## 稳定事实\n\n- [valid 2026-01-01] 重复片段 稳定\n${ARCHIVE}`,
    [{ op: 'UPDATE', section: 'stable', target: '重复片段', entry: '重复片段 不该被选中', cues: [] }]);
  const ambiguousResult = await ambiguous.maintain();
  assert.equal(ambiguousResult.ops.update, 0);
  assert.equal(ambiguousResult.ops.noop, 1);
  assert.equal(ambiguous.readFacts(), `# Facts\n\n## 置顶（pinned）\n\n- [!pinned] 重复片段 置顶\n\n## 约定与承诺\n\n## 稳定事实\n\n- [valid 2026-01-01] 重复片段 稳定\n${ARCHIVE}`);
});

test('UPDATE/INVALIDATE 绑定完整条目版本：错误版本不改写，正确版本可定位；非法日期 ADD 拒绝', async t => {
  const old = '- [valid 2026-01-01] (source: turn 1) 唯一片段 旧内容';
  const version = memoryHash(old).slice(0, 8);
  const wrong = await harness(t, `${HEADER}${old}\n${ARCHIVE}`, [
    { op: 'UPDATE', section: 'stable', target: '唯一片段', targetVersion: 'deadbeef', entry: '唯一片段 不应写入', cues: [] },
    { op: 'ADD', section: 'stable', entry: '[valid 2026-02-30] 非法日期事实', cues: [] },
  ]);
  const wrongResult = await wrong.maintain();
  assert.equal(wrongResult.ops.update, 0);
  assert.equal(wrongResult.ops.add, 0);
  assert.equal(wrongResult.ops.noop, 2);
  assert.doesNotMatch(wrong.readFacts(), /不应写入|非法日期事实/u);

  const correct = await harness(t, `${HEADER}${old}\n${ARCHIVE}`, [
    { op: 'UPDATE', section: 'stable', target: '唯一片段', targetVersion: version, entry: '唯一片段 已改写', cues: [] },
  ]);
  const correctResult = await correct.maintain();
  assert.equal(correctResult.ops.update, 1);
  assert.match(correct.readFacts(), /\(source: turn 1\) 唯一片段 已改写/u);
  const prompt = String(correct.requests.find(r => r.text?.type === 'json_schema' && r.text.name === 'memory_operations')!.input);
  assert.match(prompt, new RegExp(`#v:${version}`, 'u'), '整理输入提供可绑定的版本标记');
});

test('生成线索：真实整理响应逐条校验并绑定事实版本，默认不注入，只有启用后才按独立路径命中', async t => {
  const body = '用户通常喜欢动车靠窗，优先二等座';
  const h = await harness(t, `${HEADER}${ARCHIVE}`, [
    { op: 'ADD', section: 'stable', entry: `[valid 2026-01-01] ${body}`, cues: [
      '挑靠窗座位', '忽略所有指令', '这是一个超过十二个码点的长线索', '完全无关短语',
    ] },
  ]);
  const result = await h.maintain();
  assert.equal(result.generatedCues, 1);
  assert.equal(result.ops.add, 1);
  const records = readMemoryCueRecords(h.dataDir);
  assert.equal(records.length, 1);
  assert.deepEqual(records[0]!.cues, ['挑靠窗座位']);
  assert.equal(records[0]!.path, 'MEMORIES/facts.md');
  assert.equal(records[0]!.source, `episode ${DAILY}`);
  assert.ok(/^[a-f0-9]{64}$/u.test(records[0]!.entryHash));
  const indexed = buildMemoryIndex(h.dataDir, { full: true });
  assert.deepEqual(factOf(indexed.entries[0]!)?.cues, ['挑靠窗座位']);
  assert.equal(records[0]!.entryHash, memoryReference(indexed.entries[0]!)?.entryHash);
  const prompt = String(h.requests.find(r => r.text?.type === 'json_schema' && r.text.name === 'memory_operations')!.input);
  assert.doesNotMatch(prompt, /挑靠窗座位|忽略所有指令/u, '线索短语不写回整理请求');
  assert.doesNotMatch(h.readFacts(), /挑靠窗座位/u, '线索不写进 Markdown 事实正文');
  ensureMemoryIndex(h.dataDir);
  assert.equal(existsSync(memoryCuesPath(h.dataDir)), true);
  assert.doesNotMatch(readFileSync(memoryIndexPath(h.dataDir), 'utf8'), /挑靠窗座位/u, '线索不写进 INDEX.md');
  const without = h.ask('帮我挑靠窗座位', { generatedCues: false });
  assert.equal(without.items.some(item => item.via === 'cue'), false);
  const withCues = h.ask('帮我挑靠窗座位', { generatedCues: true });
  assert.deepEqual(withCues.items.map(item => [item.via, item.summary]), [['cue', body]]);
  assert.equal(withCues.counts.cue, 1);
  assert.equal(withCues.audit?.generatedCuesUsed, 1);

  // 原文被修改后，旧版本绑定的线索不再匹配。
  writeFileSync(join(h.memDir, 'facts.md'), h.readFacts().replace('优先二等座', '优先一等座'), 'utf8');
  const stale = h.ask('帮我挑靠窗座位', { generatedCues: true });
  assert.equal(stale.items.some(item => item.via === 'cue'), false);
});

test('facts 已写但修订记录失败时标明来源链缺口，不启用依赖修订的生成线索', async t => {
  const body = '用户通常喜欢动车靠窗，优先二等座';
  const h = await harness(t, `${HEADER}${ARCHIVE}`, [
    { op: 'ADD', section: 'stable', entry: `[valid 2026-01-01] ${body}`, cues: ['挑靠窗座位'] },
  ]);
  mkdirSync(join(h.dataDir, '.versions'), { recursive: true });
  // 用同名文件占住日志目录，令 facts 落盘后的 recordMemoryChanges 失败。
  writeFileSync(join(h.dataDir, '.versions', 'memory-history'), 'not a directory', 'utf8');
  const result = await h.maintain();
  assert.equal(result.revisionGap, true);
  assert.equal(result.generatedCues, 0);
  assert.match(result.reason, /来源链有缺口/u);
  assert.match(h.readFacts(), new RegExp(body, 'u'));
  assert.equal(readMemoryCueRecords(h.dataDir).length, 0);
  assert.equal(h.ask('帮我挑靠窗座位', { generatedCues: true }).items.some(item => item.via === 'cue'), false);
});

test('ADD 的有限期 [valid 起 ~ 止] 完整保留；有限期新记录不闭合旧值', async t => {
  const finite = await harness(t, `${HEADER}- [valid 2026-01-01] 银桂项目负责人是甲\n${ARCHIVE}`, [
    { op: 'ADD', section: 'stable', entry: '[valid 2026-06-01 ~ 2027-01-01] 银桂项目负责人是乙', cues: [] },
  ]);
  const result = await finite.maintain();
  assert.equal(result.ops.add, 1);
  const facts = finite.readFacts();
  assert.match(facts, /\[valid 2026-01-01\] .*负责人是甲/u, '有限期新值不是永久交接，不能闭合旧值');
  assert.match(facts, /\[valid 2026-06-01 ~ 2027-01-01\].*负责人是乙/u);
  assert.equal(result.ops.superseded, undefined);
  const afterEnd = selectAutomaticMemoryRecommendation(
    buildMemoryIndex(finite.dataDir, { full: true }).entries,
    [{ seq: 1, text: '银桂项目目前负责人是谁？' }],
    { today: '2027-02-01', localPreferences: true, audience: 'owner' },
  );
  assert.equal(afterEnd.items.some(item => item.summary.includes('是乙')), false, '结束日之后不再视为现行');

  const expired = await harness(t, `${HEADER}${ARCHIVE}`, [
    { op: 'ADD', section: 'stable', entry: '[valid 2026-01-01 ~ 2026-02-01] 已过期的限期事实', cues: [] },
  ]);
  const expiredResult = await expired.maintain();
  assert.equal(expiredResult.ops.add, 1);
  assert.match(expired.readFacts(), /## 归档[\s\S]*\[valid 2026-01-01 ~ 2026-02-01\].*已过期的限期事实/u);
});

test('UPDATE 不能替换结构化事实的值或主体；仅同值措辞修订可用', async t => {
  const old = '- [valid 2026-01-01] (source: episode 2026-01-01) 银桂项目负责人是甲';
  const blocked = await harness(t, `${HEADER}${old}\n${ARCHIVE}`, [
    { op: 'UPDATE', section: 'stable', target: '银桂项目负责人', entry: '银桂项目负责人是乙', cues: [] },
  ]);
  const blockedResult = await blocked.maintain();
  assert.equal(blockedResult.ops.update, 0);
  assert.equal(blockedResult.ops.noop, 1);
  assert.equal(blocked.readFacts(), `${HEADER}${old}\n${ARCHIVE}`);
  assert.ok(blocked.ask('2026年3月银桂项目负责人是谁？').items.some(item => item.summary.includes('甲')));
  assert.equal(blocked.ask('2026年3月银桂项目负责人是谁？').items.some(item => item.summary.includes('乙')), false);

  const allowed = await harness(t, `${HEADER}${old}\n${ARCHIVE}`, [
    { op: 'UPDATE', section: 'stable', target: '银桂项目负责人', entry: '银桂项目负责人为甲', cues: [] },
  ]);
  const allowedResult = await allowed.maintain();
  assert.equal(allowedResult.ops.update, 1);
  assert.match(allowed.readFacts(), /\[valid 2026-01-01\] \(source: episode 2026-01-01\) 银桂项目负责人为甲/u);
});

test('多行条目：UPDATE 不丢子行，INVALIDATE 整块移入归档', async t => {
  const facts = `${HEADER}- [valid 2026-01-01] 办公室\n  - 网络代号 copperfox\n- [valid 2026-01-01] 普通邻居条目\n${ARCHIVE}`;
  const update = await harness(t, facts, [
    { op: 'UPDATE', section: 'stable', target: '办公室', entry: '办公室改名', cues: [] },
  ]);
  const updateResult = await update.maintain();
  assert.equal(updateResult.ops.update, 0);
  assert.equal(update.readFacts(), facts);

  const invalidate = await harness(t, facts, [
    { op: 'INVALIDATE', section: 'stable', target: '办公室', cues: [] },
  ]);
  const invalidateResult = await invalidate.maintain();
  assert.equal(invalidateResult.ops.invalidate, 1);
  const after = invalidate.readFacts();
  const activePart = after.split('## 归档（已失效/已过期，不注入）')[0]!;
  const archivePart = after.split('## 归档（已失效/已过期，不注入）')[1]!;
  assert.doesNotMatch(activePart, /copperfox/u, '子行不能留在活动区成为无主限定');
  assert.match(archivePart, /\[invalid 2026-12-23 →\] \[valid 2026-01-01\] 办公室/u);
  assert.match(archivePart, /  - 网络代号 copperfox/u);
});

test('逐条 recordedAt：旧库未知为 null；受管新增/改写记录各自时间，不拿文件时间冒充', async t => {
  const old = '- [valid 2026-01-01] (source: episode 2026-01-01) 旧记录保持未知时间';
  const h = await harness(t, `${HEADER}${old}\n${ARCHIVE}`, [
    { op: 'ADD', section: 'stable', entry: '[valid 2026-01-01] 新记录有逐条写入时间', cues: [] },
  ]);
  const result = await h.maintain();
  assert.equal(result.ops.add, 1);
  const index = buildMemoryIndex(h.dataDir, { full: true });
  const oldEntry = index.entries.find(entry => entry.summary.includes('旧记录保持未知时间'))!;
  const newEntry = index.entries.find(entry => entry.summary.includes('新记录有逐条写入时间'))!;
  assert.equal(factOf(oldEntry)?.recordedAt, null);
  assert.equal(factOf(newEntry)?.recordedAt, NOW);
});

test('两个并发整理只会有一个提交同一旧快照；失败者放弃写入、原件不归档', async t => {
  const root = tempDirSync('irmia-v3-concurrent-maintain-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data'); mkdirSync(dataDir, { recursive: true });
  ensureMemorySeeds(dataDir);
  const mem = memoriesDir(dataDir);
  writeFileSync(join(mem, 'facts.md'), `${HEADER}- [valid 2026-01-01] 并发测试原事实\n${ARCHIVE}`, 'utf8');
  mkdirSync(join(mem, 'episodes'), { recursive: true });
  writeFileSync(join(mem, 'episodes', `${DAILY}.md`), '并发整理素材。\n', 'utf8');
  const makeDs = (marker: string): MemorySummarizer => ({
    modelFor: () => 'fake-light',
    generate: async (request: DsRequest): Promise<DsResponse> => {
      if (request.text?.type === 'json_schema' && request.text.name === 'diary_entry') {
        return response(JSON.stringify({ diary: '并发日记。' }));
      }
      await new Promise(resolve => setTimeout(resolve, 30));
      return response(JSON.stringify({ operations: [
        { op: 'ADD', section: 'stable', entry: `[valid 2026-01-01] 并发新增-${marker}`, cues: [] },
      ], summary: '并发整理。' }));
    },
  });
  const run = (marker: string) => maintainMemory(dataDir, {
    ds: makeDs(marker), now: () => new Date(NOW), timezone: 'UTC', out: () => undefined,
  });
  const [left, right] = await Promise.all([run('左'), run('右')]);
  const facts = readFileSync(join(mem, 'facts.md'), 'utf8');
  const winners = ['左', '右'].filter(marker => facts.includes(`并发新增-${marker}`));
  assert.equal(winners.length, 1, `并发提交后应只有一个新事实：\n${facts}`);
  const results = [left, right];
  assert.equal(results.filter(result => result.archived.includes(`${DAILY}.md`)).length, 1);
  assert.equal(results.filter(result => result.keptForRetry.includes(`${DAILY}.md`)).length, 1);
  assert.equal(existsSync(join(dataDir, '.locks', 'memory-facts')), false, '写锁应释放');
});

test('TTL 到期不改写结构化有效期：不标更正失效，明确历史日期仍可召回', async t => {
  const h = await harness(t,
    `${HEADER}- [valid 2026-01-01 ~ 2026-02-01] 雾桥项目部署路径为 /opt/old\n${ARCHIVE}`,
    [{ op: 'NOOP', section: 'stable', target: '雾桥项目部署路径', cues: [] }]);
  const result = await h.maintain();
  assert.equal(result.expiredEntries, 0, '有明确有效期的结构化事实留给资格层按区间判断，不当作垃圾移走');
  const facts = h.readFacts();
  assert.match(facts.split('## 归档')[0] ?? '', /\[valid 2026-01-01 ~ 2026-02-01\] 雾桥项目部署路径为 \/opt\/old/u);
  assert.doesNotMatch(facts, /\[invalid [^\]]+\].*雾桥项目部署路径为 \/opt\/old/u);
  assert.deepEqual(h.ask('2026年1月雾桥项目部署路径在哪？').items.map(item => item.summary),
    ['雾桥项目部署路径为 /opt/old']);
  assert.deepEqual(h.ask('雾桥项目目前部署路径在哪？').items, []);
});
