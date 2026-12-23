import assert from 'node:assert/strict';
import test from 'node:test';
import { dirname, join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tempDirSync } from './helpers/temp-dirs.ts';
import { buildMemoryIndex } from '../src/persona/memory-injection.ts';
import { selectAutomaticMemoryRecommendation } from '../src/persona/memory-select.ts';
import { recallDictionaryPath } from '../src/persona/recall.ts';
import { recallRecommendation } from '../src/runtime/real-loop.ts';
import { estimateTokens } from '../src/tools/registry.ts';
import { searchMemory } from '../src/persona/memory-search.ts';

function fixture(...items: string[]) {
  const root = tempDirSync('irmia-cues-');
  const path = join(root, 'workspace', 'MEMORIES', 'facts.md');
  mkdirSync(dirname(path), {recursive:true});
  writeFileSync(path, ['## 稳定事实', ...items.map(s => `- ${s}`)].join('\n'));
  const { entries } = buildMemoryIndex(root, {full:true});
  const ask = (text: string, localPreferences=true, today='2026-12-23') =>
    selectAutomaticMemoryRecommendation(entries, [{seq:1,text}], {today, localPreferences, audience:'owner'});
  return {root, entries, ask};
}

test('current project selects in-date facts with original numbering; past questions keep dated evidence', () => {
  const {ask} = fixture('[valid 2026-11-01 ~ 2026-12-22] 银杏项目负责人是小林',
    '[valid 2026-12-23 ~ 2026-12-24] 银杏项目负责人是小周', '[valid 2026-12-25] 银杏项目负责人是小吴',
    '[invalid 2026-12-01 →] 银杏项目负责人是小郭', '灰港项目负责人是小武', '银杏项目部署路径为 /srv');
  const ids = (date:string) => ask('银杏项目现在的负责人是谁？',false,date).items.map(i=>i.index);
  assert.deepEqual(ids('2026-12-22'), [1]);
  assert.deepEqual(ids('2026-12-23'), [2]);
  assert.deepEqual(ids('2026-12-24'), [2]);
  assert.deepEqual(ids('2026-12-25'), [3]);
  assert.match(ask('银杏项目12月22日负责人').segment!, /小林/);
  assert.doesNotMatch(ask('银杏项目负责人').segment!, /小郭/);
});

test('local implicit preferences add a single bounded cue on a miss and preserve pinned entries', () => {
  const {ask} = fixture('[!pinned] 永久保留', '[valid 2026-01-01] (source: turn 7) 用户常点热拿铁，不加糖');
  const picked=ask('帮我点杯咖啡');
  assert.deepEqual(picked.items.map(i=>[i.index,i.via]), [[1,'pinned'],[2,'preference']]);
  assert.match(picked.segment!, /热拿铁，不加糖/);
  assert.equal(picked.query.text,'帮我点杯咖啡');
  assert.ok(estimateTokens(picked.segment!)-estimateTokens(ask('谢谢').segment!)<=48);
  assert.equal(ask('帮我点杯咖啡',false).items.length,1);
  for(const q of ['不要帮我点杯咖啡','给妈妈点杯咖啡','翻译“帮我点杯咖啡”','我正在写咖啡论文']) {
    assert.deepEqual(ask(q).items.map(i=>i.index),[1]);
  }
});

test('preference cues skip ambiguous, truncated, expired and qualified child entries', () => {
  const pref='用户常点热拿铁，不加糖';
  for (const rows of [[pref,'用户只喝拿铁'],['用户的朋友喜欢拿铁'],[pref+'。'.repeat(50)],
    [pref+'\n  仅在假期'],['[valid 2026-01-01 ~ 2026-11-01] '+pref],['[valid 2027-01-01] '+pref]]) {
    assert.equal(fixture(...rows).ask('帮我点杯咖啡').segment,'');
  }
});

test('empty visible history does not veto the first dictionary hit', () => {
  const {root,entries}=fixture('银杏档案归档');
  const path=recallDictionaryPath(root);
  mkdirSync(dirname(path),{recursive:true});
  writeFileSync(path,JSON.stringify({word:'银杏档案',evidenceWeight:12}));
  const query=[{seq:1,text:'银杏档案'}];
  const recallOptions = { today:'2026-12-23', localPreferences:true, audience:'owner' as const };
  assert.notEqual(recallRecommendation(entries,query,root,'',recallOptions).recall?.state,'not-triggered');
  assert.equal(recallRecommendation(entries,query,root,'已讨论银杏档案',recallOptions).recall?.reason,'in-context');
});

test('外部受众不自动注入私人记忆（含 pinned/BM25/偏好线索）；主人受众仍保留置顶', () => {
  const {ask, entries} = fixture('[!pinned] 永久保留',
    '[valid 2026-01-01] (source: turn 7) 用户常点热拿铁，不加糖',
    '[valid 2026-01-01] (source: turn 8) 项目代号叫银杏');
  const external = selectAutomaticMemoryRecommendation(entries, [{seq:1,text:'帮我点杯咖啡'}], {
    today:'2026-12-23', localPreferences:true, audience:'external',
  });
  assert.deepEqual(external.items, []);
  assert.match(external.segment ?? '', /^$/);
  const owner = selectAutomaticMemoryRecommendation(entries, [{seq:1,text:'帮我点杯咖啡'}], {
    today:'2026-12-23', localPreferences:true, audience:'owner',
  });
  assert.ok(owner.items.some(i=>i.pinned));
  assert.ok(owner.items.some(i=>i.via==='preference'));
  assert.ok(ask('银杏').items.length > 0);
});

test('过期的 pinned 不因保底资格出现在自动推荐里；显式旧规则不变', () => {
  const {ask, entries} = fixture('[!pinned] [valid 2026-01-01 ~ 2026-12-22] 用户对花生过敏',
    '[!pinned] [valid 2026-01-01] 永久保留');
  const picked=ask('随便问问', false, '2026-12-23');
  assert.deepEqual(picked.items.map(i=>i.summary), ['永久保留']);
});

test('5001 条单文件事实的末条仍可被显式检索到，且不丢原编号', () => {
  const rows = Array.from({ length: 5001 }, (_, i) => `[valid 2026-01-01] 条目编号 ${i + 1}`);
  const root = tempDirSync('irmia-memory-capacity-');
  const path = join(root, 'workspace', 'MEMORIES', 'facts.md');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, ['## 稳定事实', ...rows.map((row) => `- ${row}`)].join('\n'));
  const { entries } = buildMemoryIndex(root, { full: true });
  assert.equal(entries.length, 5001);
  const found = searchMemory(root, '条目编号 5001', { limit: 1 });
  assert.equal(found.results[0]?.entry.summary, '条目编号 5001');
  assert.equal(found.results[0]?.index, 5001);
});
