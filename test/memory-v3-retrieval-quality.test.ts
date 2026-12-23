import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { tempDirSync } from './helpers/temp-dirs.ts';
import { buildMemoryIndex } from '../src/persona/memory-injection.ts';
import { selectAutomaticMemoryRecommendation } from '../src/persona/memory-select.ts';

/**
 * 真实库风格的合成回归（不含私人内容）：长期旧格式、自由格式日记与 episode、
 * 无结构旧事实、问候/否定/替亲属询问等。验证新证据门槛不会为凑命中用泛词触发。
 */
test('真实库风格自动召回：主题正例仍命中，问候/泛词/否定/亲属偏好零触发', () => {
  const root = tempDirSync('irmia-v3-quality-');
  const put = (rel: string, text: string) => {
    const file = join(root, 'workspace', rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text, 'utf8');
  };
  put('MEMORIES/facts.md', [
    '# Facts',
    '## 稳定事实',
    '- [valid 2026-01-01 ~ 2026-07-31] (source: episode 2026-01-01) 青禾项目负责人是周岚',
    '- [valid 2026-08-01] (source: episode 2026-08-01) 青禾项目负责人是秦川',
    '- (source: episode 2026-11-01) 用户喜欢喝乌龙茶',
    '- (source: episode 2026-11-02) 用户通常喜欢靠窗座位',
    '- [2026-10-06 确认] (source: episode 2026-10-06) 琥珀项目负责人是沈舟',
    '## 观察',
    '## 归档（已失效/已过期，不注入）',
  ].join('\n'));
  put('MEMORIES/notes-solar.md', [
    '# 屋顶太阳能板',
    '- 屋顶太阳能板安装流程：先确认承重，再办并网申请，最后安排安装队。',
    '- 安装后一个月内做一次验收检查。',
  ].join('\n'));
  put('MEMORIES/notes-pref-hist.md', [
    '# 闲聊',
    '- 今天看了一份靠窗座位的装饰参考，颜色不错。',
  ].join('\n'));
  put('MEMORIES/episodes/2026-12-16.md', [
    '# 2026-12-16',
    '下周末，对方周五晚上来接你，第二天一起坐游艇出海，顺路买杯咖啡。',
  ].join('\n'));
  put('diary/2026-10-05.md', [
    '# 2026-10-05',
    '晚安，一号。晚安，他。',
    '晚安，明天见。',
  ].join('\n'));
  put('diary/2026-11-25.md', [
    '# 2026-11-25',
    '他一点二十多还没睡，突然丢来一句「查一下 C 盘怎么那么满」。',
  ].join('\n'));
  const entries = buildMemoryIndex(root, { full: true }).entries;
  const ask = (text: string, localPreferences = true) => selectAutomaticMemoryRecommendation(
    entries, [{ seq: 1, text }], { today: '2026-12-23', localPreferences, audience: 'owner' },
  );
  const summaries = (text: string) => ask(text).items.map(item => item.summary);

  assert.deepEqual(summaries('青禾项目目前负责人是谁？'), ['青禾项目负责人是秦川']);
  assert.deepEqual(summaries('2026年3月青禾项目负责人是谁？'), ['青禾项目负责人是周岚']);
  const solar = summaries('屋顶太阳能板安装流程是什么？');
  assert.ok(solar[0]?.includes('屋顶太阳能板安装流程'), JSON.stringify(solar));
  assert.ok(summaries('帮我挑个靠窗座位').includes('用户通常喜欢靠窗座位'));
  assert.ok(summaries('我想喝茶').includes('用户喜欢喝乌龙茶'));

  for (const q of [
    '晚安', '辛苦了，回见', '电脑睡眠设置多久？', '给我妈妈点杯咖啡',
    '替我表姐挑个动车靠窗座位', '帮我老婆挑个靠窗座位', '我这次不想坐动车靠窗的位置',
  ]) {
    assert.deepEqual(ask(q).items.filter(item => !item.pinned), [], `${q} 不应触发动态记忆`);
  }
});
