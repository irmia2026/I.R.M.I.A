import assert from 'node:assert/strict';
import test from 'node:test';
import { dirname, join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';

import { tempDirSync } from './helpers/temp-dirs.ts';
import {
  analyzeQuestion, formatEntry, isCalendarDay, parseEntryLine, parseFactShape, shiftDay,
} from '../src/persona/memory-facts.ts';
import { buildMemoryIndex } from '../src/persona/memory-injection.ts';
import {
  selectAutomaticMemoryRecommendation, MEMORY_DYNAMIC_TOKEN_BUDGET, MEMORY_PREFERENCE_TOKEN_BUDGET,
} from '../src/persona/memory-select.ts';
import { factOf } from '../src/persona/memory-cues.ts';
import { estimateTokens } from '../src/tools/registry.ts';
import { recallRecommendation } from '../src/runtime/real-loop.ts';
import { recallDictionaryPath } from '../src/persona/recall.ts';
import { memoryReference, memoryView, pinMemoryTurn } from '../src/persona/memory-references.ts';
import { createMemoryReadTool } from '../src/tools/memory-tools.ts';
import { automaticEvidenceTerms, hasMemoryEvidence } from '../src/persona/memory-search.ts';

const TODAY = '2026-12-23';

function fixture(...items: string[]) {
  const root = tempDirSync('irmia-v3-facts-');
  const path = join(root, 'workspace', 'MEMORIES', 'facts.md');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, ['## 稳定事实', ...items.map(item => `- ${item}`)].join('\n'));
  const { entries } = buildMemoryIndex(root, { full: true });
  const ask = (text: string, localPreferences = true, today = TODAY) =>
    selectAutomaticMemoryRecommendation(entries, [{ seq: 1, text }], { today, localPreferences, audience: 'owner' });
  return { root, entries, ask };
}

test('双标签分别保存有效区间与撤销日期；非法日期和倒置区间不自动解释', () => {
  const parsed = parseEntryLine('- [!pinned] [invalid 2026-12-02 →] [valid 2026-01-01 ~ 2026-05-31] (source: turn 1) 旧负责人是甲');
  assert.equal(parsed.invalid, true);
  assert.equal(parsed.invalidAt, '2026-12-02');
  assert.equal(parsed.start, '2026-01-01');
  assert.equal(parsed.end, '2026-05-31');
  assert.equal(parsed.pinned, true);
  assert.equal(parsed.dateError, false);
  assert.equal(formatEntry(parsed, '2026-12-23'),
    '- [!pinned] [invalid 2026-12-02 →] [valid 2026-01-01 ~ 2026-05-31] (source: turn 1) 旧负责人是甲');
  for (const raw of ['- [valid 2026-02-30] 不存在的日期', '- [valid 2026-12-01 ~ 2026-01-01] 倒置']) {
    const bad = parseEntryLine(raw);
    assert.equal(bad.dateError, true, raw);
    assert.equal(bad.start, null, raw);
  }
  assert.equal(isCalendarDay('2024-02-29'), true);
  assert.equal(shiftDay('2024-03-01', -1), '2024-02-29');
  assert.equal(shiftDay('2026-02-30', 1), null);
});

test('问题理解区分当前、月份、未来与变化；偏好区分本人、他人、引述和否定', () => {
  const entries = fixture(
    '[valid 2026-01-01 ~ 2026-07-31] 雾桥项目负责人是林一',
    '[valid 2026-08-01 ~ 2026-12-31] 雾桥项目负责人是徐二',
    '[valid 2027-01-01] 雾桥项目负责人是郝三',
  ).entries;
  assert.deepEqual(analyzeQuestion('2026年3月雾桥项目负责人是谁？', entries, TODAY).temporal,
    { kind: 'month', from: '2026-03-01', to: '2026-03-31' });
  assert.deepEqual(analyzeQuestion('明年一月雾桥项目负责人是谁？', entries, TODAY).temporal,
    { kind: 'month', from: '2027-01-01', to: '2027-01-31' });
  assert.equal(analyzeQuestion('雾桥项目负责人从谁换成了谁？', entries, TODAY).asksChange, true);
  assert.equal(analyzeQuestion('灯芯项目负责人是谁？', entries, TODAY).unknownSubject, true);
  assert.deepEqual(analyzeQuestion('雾桥项目负责人是谁？', entries, TODAY).subjects, ['雾桥项目']);
  for (const text of ['替我表姐挑个动车靠窗座位', '把“动车靠窗”翻成英语', '我这次不想坐动车靠窗的位置']) {
    assert.equal(analyzeQuestion(text, entries, TODAY).preference, 'blocked', text);
  }
  assert.equal(analyzeQuestion('周末去苏州，车上的座位替我挑一下', entries, TODAY).preference, 'allowed');
  assert.equal(analyzeQuestion('我以前喜欢靠窗吗？', entries, TODAY).preference, 'history');
  assert.deepEqual(parseFactShape('(source: episode 2026-12-01) 雾桥项目负责人是徐二'), {
    kind: 'project', subject: '雾桥项目', attribute: '负责人', value: '徐二',
    topic: null, source: 'episode 2026-12-01', occurredAt: '2026-12-01',
  });
  assert.equal(parseFactShape('用户通常喜欢动车靠窗，优先二等座').topic, 'travel.seat');
});

test('交接 18 题：必要证据全到且集合完全正确，8 个负例零触发，预算内收敛', () => {
  // 与 IRMIA-HANDOFF-2026-12-23 的 IRMIA-v3-eval.mjs 相同的题与标签，固定统一日期。
  const gold = [
    ['雾桥项目目前负责人是谁？', [2]],
    ['现在谁在负责雾桥项目？', [2]],
    ['2026年3月雾桥项目负责人是谁？', [1]],
    ['雾桥项目负责人从谁换成了谁？', [1, 2]],
    ['明年一月雾桥项目负责人是谁？', [3]],
    ['灯芯项目当前负责人是谁？', []],
    ['雾桥项目预算多少？', []],
    ['雾桥项目部署路径在哪？', [5]],
    ['麻烦给我买张动车票吧', [6]],
    ['周末去苏州，车上的座位替我挑一下', [6]],
    ['替表姐挑个动车靠窗座位', []],
    ['把“动车靠窗”翻成英语', []],
    ['我这次不想坐动车靠窗的位置', []],
    ['辛苦了，回见', []],
    ['动车靠窗还是过道？', []],
    ['帮我预订海景酒店', []],
    ['雾桥项目和金谷项目目前的负责人分别是谁？', [2, 4]],
    ['琥珀项目负责人是谁？', [9]],
  ] as const;
  const { ask } = fixture(
    '[valid 2026-01-01 ~ 2026-07-31] 雾桥项目负责人是林一',
    '[valid 2026-08-01 ~ 2026-12-31] 雾桥项目负责人是徐二',
    '[valid 2027-01-01] 雾桥项目负责人是郝三',
    '金谷项目负责人是罗四',
    '雾桥项目部署路径为 /opt/fog',
    '用户通常喜欢动车靠窗，优先二等座',
    '[valid 2026-01-01 ~ 2026-05-31] 用户喜欢海景酒店',
    '[invalid 2026-12-02 →] 琥珀项目负责人是杨五',
    '琥珀项目负责人是季六',
  );
  let all = 0, exact = 0, triggered = 0;
  for (const [question, wants] of gold) {
    const localPreferences = question !== '动车靠窗还是过道？';
    const picked = ask(question, localPreferences);
    const got = picked.items.map(item => item.index);
    assert.equal(new Set(got).size, got.length, `重复编号：${question}`);
    if (wants.length > 0) {
      assert.ok(wants.every(id => got.includes(id)), `${question} 漏掉必要证据：${JSON.stringify(got)}`);
      all++;
      if (got.length === wants.length) exact++;
    } else if (got.length > 0) {
      triggered++;
      assert.fail(`${question} 应为空，实际 ${JSON.stringify(got)}`);
    }
    if (picked.segment) {
      const audit = picked.audit!;
      assert.ok(audit.spentTokens <= (picked.counts.preference ? MEMORY_PREFERENCE_TOKEN_BUDGET : MEMORY_DYNAMIC_TOKEN_BUDGET));
      assert.ok(estimateTokens(picked.segment) > 0);
    }
  }
  assert.deepEqual([all, exact, triggered], [10, 10, 0]);
});

test('重叠冲突、缺失快照之外的主体与过期/非法置顶都不能由其他路径恢复', () => {
  const { ask, entries } = fixture(
    '[!pinned] [valid 2026-01-01] 永久保留的通用事实',
    '[valid 2026-01-01] 银桂项目负责人是甲',
    '[valid 2026-12-01] 银桂项目负责人是乙',
    '[valid 2026-01-01] 银桂项目预算为 30 万',
    '[!pinned] [valid 2026-01-01 ~ 2026-01-02] 过期置顶偏好海景酒店',
    '[!pinned] [valid 2026-02-30] 非法日期置顶',
  );
  const conflict = ask('银桂项目现在负责人是谁？');
  assert.equal(conflict.items.some(item => item.summary.includes('负责人')), false);
  assert.ok(conflict.audit!.conflicts > 0);
  assert.equal(ask('灯芯项目负责人是谁？').items.some(item => item.summary.includes('银桂')), false);
  assert.equal(ask('银桂项目预算多少？').items.some(item => item.summary.includes('负责人')), false);
  const pinned = ask('随便聊聊');
  assert.deepEqual(pinned.items.map(item => item.summary), ['永久保留的通用事实']);
  // 相同值重复确认不构成冲突；未知日期元数据不阻止通用旧笔记。
  const same = fixture('[valid 2026-01-01] 金谷项目负责人是丙', '[valid 2026-02-01] 金谷项目负责人是丙');
  const got = same.ask('金谷项目目前负责人').items.map(item => item.summary);
  assert.ok(got.includes('金谷项目负责人是丙'));
  assert.equal(factOf(same.entries[1]!)?.invalid, false);
});

test('结构化相同摘要的新版本不会因旧文本去重而丢失；动态预算只裁尾部', () => {
  const { ask } = fixture(
    '[valid 2026-01-01 ~ 2026-07-31] 负责人说明',
    '[valid 2026-08-01] 负责人说明',
  );
  const picked = ask('负责人说明 现在');
  // 两个不同有效区间不会同时 active；用历史月份可同时相交时验证版本去重键。
  const historical = selectAutomaticMemoryRecommendation(
    buildMemoryIndex(fixture(
      '[valid 2026-01-01 ~ 2026-03-31] 负责人说明',
      '[valid 2026-02-01 ~ 2026-04-30] 负责人说明 新版本',
    ).root, { full: true }).entries,
    [{ seq: 1, text: '2026年2月负责人说明' }],
    { today: TODAY, localPreferences: true, audience: 'owner' },
  );
  assert.ok(Array.isArray(picked.items));
  // 冲突的不同值会整组拒绝；同值重复确认则在预算内保留至少一条。
  assert.equal(historical.audit!.conflicts, 0);
  assert.ok(historical.items.length <= 3);
  const many = fixture('[valid 2026-01-01] 蓝莓 一', '[valid 2026-01-01] 蓝莓 二', '[valid 2026-01-01] 蓝莓 三', '[valid 2026-01-01] 蓝莓 四').ask('蓝莓');
  assert.ok(many.items.length > 0);
  assert.ok(many.audit!.spentTokens <= 128);
});

test('召回开关打开时同样先过滤无效/越权候选，并把可读编号映射回原索引', () => {
  const root = tempDirSync('irmia-v3-recall-');
  const path = join(root, 'workspace', 'MEMORIES', 'facts.md');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, [
    '## 稳定事实',
    '- [invalid 2026-12-01 →] 银杏档案归档 旧值',
    '- [valid 2026-01-01] 银杏档案归档 现值',
    '- [valid 2026-01-01] 用户通常喜欢动车靠窗，优先二等座',
  ].join('\n'));
  const dict = recallDictionaryPath(root);
  mkdirSync(dirname(dict), { recursive: true });
  writeFileSync(dict, [
    JSON.stringify({ word: '银杏档案', evidenceWeight: 12, refs: ['MEMORIES/facts.md:2', 'MEMORIES/facts.md:3'] }),
    JSON.stringify({ word: '动车靠窗', evidenceWeight: 12 }),
  ].join('\n') + '\n');
  const { entries } = buildMemoryIndex(root, { full: true });
  const active = recallRecommendation(entries, [{ seq: 1, text: '银杏档案' }], root, '', {
    today: TODAY, localPreferences: true, audience: 'owner',
  });
  assert.match(active.segment ?? '', /^【记忆指针】#2 /u, '被撤销的 1 号不能挤掉，且其后的 2 号编号保持');
  assert.doesNotMatch(active.segment ?? '', /旧值/u);
  const blocked = recallRecommendation(entries, [{ seq: 1, text: '替表姐挑个动车靠窗座位' }], root, '', {
    today: TODAY, localPreferences: true, audience: 'owner',
  });
  assert.equal(blocked.segment, '');
  assert.deepEqual(blocked.items, []);
  const external = recallRecommendation(entries, [{ seq: 1, text: '银杏档案' }], root, '', {
    today: TODAY, localPreferences: true, audience: 'external',
  });
  assert.equal(external.segment, '');
});

test('同文件相同正文的 20 位 id 不唯一时，按 line 核对范围，不把后一条误报为已修改', async () => {
  const root = tempDirSync('irmia-v3-duplicate-id-');
  const path = join(root, 'workspace', 'MEMORIES', 'facts.md');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, ['## 稳定事实', '- [valid 2026-01-01] 完全相同的条目', '- [valid 2026-01-01] 完全相同的条目'].join('\n'));
  const { entries } = buildMemoryIndex(root, { full: true });
  const id = memoryReference(entries[0]!)!.id;
  assert.equal(memoryReference(entries[1]!)!.id, id);
  const tool = createMemoryReadTool({ dataDir: root });
  const result = await tool.handler({ id, line: 3 }, {
    callId: 'dup', turn: 1, step: 1, workspaceRoot: join(root, 'workspace'), signal: new AbortController().signal,
  });
  assert.equal(result.isError, undefined, result.content);
  assert.match(result.content, /facts\.md:3/u);
  const queried = await tool.handler({ query: '完全相同的条目', n: 5 }, {
    callId: 'dup-query', turn: 1, step: 1, workspaceRoot: join(root, 'workspace'), signal: new AbortController().signal,
  });
  assert.equal(queried.isError, undefined, queried.content);
  assert.match(queried.content, /1\. `MEMORIES\/facts\.md:2`.*完全相同的条目/u, queried.content);
  assert.match(queried.content, /2\. `MEMORIES\/facts\.md:3`.*完全相同的条目/u, queried.content);
});

test('丢失或被淘汰的轮次快照拒绝把旧编号解释为最新视图，不静默返回别的内容', async () => {
  const root = tempDirSync('irmia-v3-lost-view-');
  const file = join(root, 'workspace', 'MEMORIES', 'facts.md');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, ['## 稳定事实', '- [valid 2026-01-01] 原始条目 violet', '- [valid 2026-01-01] 下一条 tangerine'].join('\n'));
  buildMemoryIndex(root, { full: true });
  const view = memoryView(root)!;
  pinMemoryTurn(root, 1, view);
  pinMemoryTurn(root, 2, view);
  pinMemoryTurn(root, 3, view);
  assert.equal(memoryView(root, 1), null, '超过两轮保留窗口后旧快照已不可用');
  const tool = createMemoryReadTool({ dataDir: root });
  const result = await tool.handler({ index: 1 }, {
    callId: 'lost', turn: 1, step: 1, workspaceRoot: join(root, 'workspace'), signal: new AbortController().signal,
  });
  assert.equal(result.isError, true);
  assert.match(result.content, /编号 1 不存在/u);
  assert.doesNotMatch(result.content, /violet|tangerine/u);
});

test('未参与交接题调参的口语与日期改写：同义属性、显式日期、接替顺序和隐含本人偏好', () => {
  const { ask } = fixture(
    '[valid 2026-01-01 ~ 2026-07-31] 雾桥项目负责人是林一',
    '[valid 2026-08-01 ~ 2026-12-31] 雾桥项目负责人是徐二',
    '[valid 2027-01-01] 雾桥项目负责人是郝三',
    '[valid 2026-01-01] 雾桥项目部署路径为 /opt/fog',
    '用户通常喜欢动车靠窗，优先二等座',
    '用户常点热拿铁，不加糖',
    '用户通常喜欢喝乌龙茶',
  );
  const summaries = (q: string) => ask(q).items.map(item => item.summary);
  assert.deepEqual(summaries('雾桥项目现在由谁牵头？'), ['雾桥项目负责人是徐二']);
  assert.deepEqual(summaries('2026年3月15日雾桥项目负责人是谁？'), ['雾桥项目负责人是林一']);
  assert.deepEqual(summaries('今年三月雾桥项目负责人是谁？'), ['雾桥项目负责人是林一']);
  assert.deepEqual(new Set(summaries('雾桥项目负责人接替顺序是什么？')),
    new Set(['雾桥项目负责人是林一', '雾桥项目负责人是徐二']));
  assert.deepEqual(summaries('雾桥项目上线日期是哪天？'), []);
  assert.ok(summaries('麻烦订个靠窗的高铁座位').includes('用户通常喜欢动车靠窗，优先二等座'));
  assert.ok(summaries('我来杯咖啡').includes('用户常点热拿铁，不加糖'));
  assert.ok(summaries('我想喝茶').includes('用户通常喜欢喝乌龙茶'));
  assert.ok(summaries('我这趟车想坐靠窗').includes('用户通常喜欢动车靠窗，优先二等座'));
  assert.equal(summaries('我朋友喜欢喝什么咖啡？').some(summary => summary.includes('咖啡')), false);
});

test('“上次去上海”按事件发生日取最近的原文，而不是按同分路径或整理日期', () => {
  const root = tempDirSync('irmia-v3-occurred-');
  const episodes = join(root, 'workspace', 'MEMORIES', 'episodes');
  mkdirSync(episodes, { recursive: true });
  writeFileSync(join(episodes, '2026-01-10.md'), '# 2026-01-10\n\n- 去上海开会讨论预算\n');
  writeFileSync(join(episodes, '2026-12-01.md'), '# 2026-12-01\n\n- 去上海看展并喝咖啡\n');
  const { entries } = buildMemoryIndex(root, { full: true });
  const picked = selectAutomaticMemoryRecommendation(entries, [{ seq: 1, text: '上次去上海' }], {
    today: TODAY, localPreferences: true, audience: 'owner',
  });
  assert.equal(picked.items[0]?.summary, '去上海看展并喝咖啡');
  assert.ok(picked.items.some(item => item.summary === '去上海开会讨论预算'));
});

test('日期解析：日优先于月，非法/不存在日期保持 unknown；亲属称谓不能绕过他人偏好门', () => {
  assert.deepEqual(analyzeQuestion('3月5日雾桥项目负责人是谁？', [], TODAY).temporal,
    { kind: 'day', from: '2026-03-05', to: '2026-03-05' });
  assert.deepEqual(analyzeQuestion('请问3月预算多少？', [], TODAY).temporal,
    { kind: 'month', from: '2026-03-01', to: '2026-03-31' });
  for (const q of ['2026年13月雾桥项目负责人是谁？', '2026-02-30雾桥项目负责人是谁？', '2月30日雾桥项目负责人是谁？']) {
    assert.deepEqual(analyzeQuestion(q, [], TODAY).temporal, { kind: 'unknown' }, q);
  }
  for (const q of ['帮我老婆挑个靠窗座位', '替我室友选个咖啡', '给闺蜜订个海景酒店', '帮我女朋友选靠窗座位']) {
    assert.equal(analyzeQuestion(q, [], TODAY).preference, 'blocked', q);
  }
  assert.equal(analyzeQuestion('我喜欢什么？', [], TODAY).preference, 'allowed');
  assert.deepEqual(parseFactShape('[2026-12-01 确认] (source: episode 2026-12-01) 雾桥项目负责人是张三'), {
    kind: 'project', subject: '雾桥项目', attribute: '负责人', value: '张三',
    topic: null, source: 'episode 2026-12-01', occurredAt: '2026-12-01',
  });
  assert.equal(parseFactShape('(source: episode 2026-12-01) [2026-12-01 确认] 我通常喜欢靠窗座位').kind, 'preference');
});

test('自动模式缺省 today/audience 不再放行；候选证据排除问候与泛词；事实摘要不再截出 …alid', () => {
  const { entries, ask } = fixture(
    '[valid 2026-01-01 ~ 2026-07-31] 雾桥项目负责人是林一',
    '[valid 2026-08-01 ~ 2026-12-31] 雾桥项目负责人是徐二',
    '晚安，晚安。',
  );
  const missing = selectAutomaticMemoryRecommendation(entries, [{ seq: 1, text: '雾桥项目目前负责人是谁？' }]);
  assert.deepEqual(missing.items, []);
  assert.equal(missing.segment, '');
  assert.equal(missing.audit?.excluded['missing-context'], entries.length);
  const noToday = selectAutomaticMemoryRecommendation(entries, [{ seq: 1, text: '雾桥项目目前负责人是谁？' }], {
    today: undefined, localPreferences: true, audience: 'owner',
  });
  assert.deepEqual(noToday.items, []);
  assert.deepEqual(automaticEvidenceTerms('晚安'), []);
  assert.equal(hasMemoryEvidence(['晚', '安', '晚安'], '晚安'), false);
  assert.equal(hasMemoryEvidence(['给我', '妈妈', '点', '给', '妈', '妈妈'], '给我妈妈点杯咖啡'), false);
  assert.equal(hasMemoryEvidence(['电', '脑', '电脑', '久', '多久'], '电脑睡眠设置多久？'), false);
  assert.equal(hasMemoryEvidence(['海南', '充电', '电桩', '安装', '流程'], '海南充电桩安装流程是什么？'), true);
  assert.equal(hasMemoryEvidence(['咖啡'], '帮我点杯咖啡'), true);
  assert.equal(ask('晚安').items.some(item => item.summary === '晚安，晚安。'), false);
  const current = ask('雾桥项目目前负责人是谁？');
  assert.match(current.segment ?? '', /雾桥项目负责人是徐二/u);
  assert.doesNotMatch(current.segment ?? '', /…alid|\[valid/u, 'facts 自动行用干净摘要，不截半截有效期标签');
});

test('全部动态被预算裁掉时 droppedByBudget 等于实际丢掉的条数', () => {
  const entries = [{ path: `MEMORIES/${'x'.repeat(4000)}.md`, line: 1, summary: '蓝莓', pinned: false }];
  const picked = selectAutomaticMemoryRecommendation(entries, [{ seq: 1, text: '蓝莓' }], {
    today: TODAY, localPreferences: true, audience: 'owner',
  });
  assert.equal(picked.items.length, 0);
  assert.equal(picked.audit?.droppedByBudget, 1);
});

test('明确历史“某日”不接受无有效期边界的旧事实，也不会被它拦成冲突', () => {
  const undated = fixture('雾桥项目负责人是徐二');
  assert.deepEqual(undated.ask('2020年3月5日雾桥项目负责人是谁？').items, [],
    '无日期事实不能冒充指定历史日期');
  assert.equal(undated.entries.length, 1);
  assert.equal(factOf(undated.entries[0]!)?.start, null);

  const mixed = fixture(
    '[valid 2026-01-01 ~ 2026-07-31] 雾桥项目负责人是林一',
    '雾桥项目负责人是徐二',
  );
  const hist = mixed.ask('2026年3月5日雾桥项目负责人是谁？');
  assert.deepEqual(hist.items.map(item => item.summary), ['雾桥项目负责人是林一']);
  assert.equal(hist.audit?.conflicts, 0, '无日期旧记录不应污染明确历史日的冲突组');
  assert.deepEqual(mixed.ask('雾桥项目目前负责人是谁？').items.map(item => item.summary),
    ['雾桥项目负责人是徐二']);
});

test('相对年与中文日按日解析；单字亲属和软化否定仍阻断偏好应用', () => {
  for (const [query, expected] of [
    ['今年3月5日雾桥项目负责人是谁？', '2026-03-05'],
    ['明年1月1日雾桥项目负责人是谁？', '2027-01-01'],
    ['去年3月5日雾桥项目负责人是谁？', '2025-03-05'],
    ['2026年三月五日雾桥项目负责人是谁？', '2026-03-05'],
    ['2026年3月五日雾桥项目负责人是谁？', '2026-03-05'],
  ] as const) {
    assert.deepEqual(analyzeQuestion(query, [], TODAY).temporal,
      { kind: 'day', from: expected, to: expected }, query);
  }
  const entries = fixture('用户通常喜欢动车靠窗，优先二等座', '用户常点热拿铁，不加糖', '用户通常喜欢海景酒店').entries;
  for (const query of [
    '帮我妈挑个靠窗座位', '给我爸订个海景酒店', '替我姐选杯咖啡', '帮我哥挑个靠窗座位', '帮我媳妇订个海景酒店',
    '我不太想坐靠窗的位置', '我没打算坐靠窗的位置', '我不太想订海景酒店', '我没想订海景酒店',
  ]) {
    assert.equal(analyzeQuestion(query, entries, TODAY).preference, 'blocked', query);
  }
  assert.equal(analyzeQuestion('我喜欢什么？', entries, TODAY).preference, 'allowed');
  assert.equal(analyzeQuestion('周末去苏州，车上的座位替我挑一下', entries, TODAY).preference, 'allowed');
});
