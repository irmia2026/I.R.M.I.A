import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  ensureInstallCheck, INSTALL_CHECK_TASK_PREFIX, RELATIONSHIP_MIGRATION_FILE,
} from '../src/runtime/install-check.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

test('安装自检：生成 CHECK.md 并幂等写入一条 Todo', async () => {
  const root = tempDirSync('irmia-install-check-');
  mkdirSync(join(root, 'persona'), { recursive: true });
  writeFileSync(join(root, 'config.json'), '{"schemaVersion":1}\n', 'utf8');
  writeFileSync(join(root, 'install-profile.json'), JSON.stringify({
    schema: 1, product: 'irmia-agent',
    components: ['core', 'deps', 'office'],
    office: { installOnFirstRun: true },
    bootstrap: { office: 'failed', deskhand: 'skipped', errors: ['openpyxl import failed'] },
  }), 'utf8');
  writeFileSync(join(root, 'persona', 'STATE.md'), [
    '# 当前状态', '', '## 当前任务', '- [~] 在忙', '', '## 接着干', '- [ ] 旧任务', '',
  ].join('\n'), 'utf8');
  const report = {
    needsAttention: true,
    toolsDir: join(root, 'tools'),
    entries: [{
      name: 'python', label: 'Python', status: 'missing', ok: false,
      version: '', path: '', source: null, dir: null,
      reason: 'not found', pipVersion: null, pipReason: '',
    }],
  };
  const calls: string[] = [];
  const options = {
    dataDir: root,
    configPath: join(root, 'config.json'),
    deps: { report: async () => report },
    now: () => new Date('2026-11-15T00:00:00.000Z'),
    write: (line: string) => calls.push(line),
  } as never;

  const first = await ensureInstallCheck(options);
  assert.equal(first.found, true);
  assert.equal(first.needsAttention, true);
  assert.equal(first.todoAdded, true);
  const check = readFileSync(join(root, 'workspace', 'CHECK.md'), 'utf8');
  assert.match(check, /office：failed/u);
  assert.match(check, /Python.*missing/u);
  assert.match(check, /影响：python 工具/u);
  assert.match(check, /先问是否允许执行修复/u);
  assert.match(check, /关系本迁移（本次更新）/u);
  assert.match(check, /无需迁移/u, '没有旧关系本数据时迁移项应为空操作');
  assert.equal(existsSync(join(root, 'workspace', RELATIONSHIP_MIGRATION_FILE)), false);

  const state = readFileSync(join(root, 'persona', 'STATE.md'), 'utf8');
  assert.equal(state.split(INSTALL_CHECK_TASK_PREFIX).length - 1, 1);
  assert.match(state, /## 当前任务\n- \[~\] 在忙/u, '现有任务必须保留');
  assert.match(state, /## 接着干\n- \[ \] 旧任务/u, '旧清单必须保留');

  const second = await ensureInstallCheck(options);
  assert.equal(second.todoAdded, false, '重启不能重复加自检 Todo');
  assert.equal(
    readFileSync(join(root, 'persona', 'STATE.md'), 'utf8').split(INSTALL_CHECK_TASK_PREFIX).length - 1,
    1,
  );
});

test('没有 install-profile 的开发/测试装配不生成检查单', async () => {
  const root = tempDirSync('irmia-install-check-none-');
  const result = await ensureInstallCheck({
    dataDir: root,
    configPath: join(root, 'config.json'),
    deps: { report: async () => ({ needsAttention: false, toolsDir: root, entries: [] }) },
    now: () => new Date(),
  } as never);
  assert.equal(result.found, false);
  assert.equal(result.checkPath, null);
});

test('重装自检：发现旧关系本时导出迁移包，交 agent 自己迁；迁完复查通过', async () => {
  const root = tempDirSync('irmia-install-check-migration-');
  const relDir = join(root, 'persona', 'RELATIONSHIPS');
  mkdirSync(relDir, { recursive: true });
  mkdirSync(join(root, 'events'), { recursive: true });
  writeFileSync(join(root, 'config.json'), '{"schemaVersion":1}\n', 'utf8');
  writeFileSync(join(root, 'install-profile.json'), JSON.stringify({
    schema: 1, product: 'irmia-agent', components: ['core'], bootstrap: {},
  }), 'utf8');
  writeFileSync(join(root, 'persona', 'STATE.md'), '# 当前状态\n\n## 当前任务\n\n## 接着干\n', 'utf8');
  // 旧 md：没有新 front matter，写不进新关系本；旧事件本在事件日志里。
  writeFileSync(join(relDir, '老友.md'), '## 相处\n很早就认识的朋友，说话随意。\n', 'utf8');
  writeFileSync(join(relDir, '已有卡.md'), `---
kind: person
target: 已有卡
identities:
  - onebot:999
sessions:
  - onebot:c2c:999
updated: 2026-12-16
sources: []
---

## 关系
已经迁好的卡，不能被动。
`, 'utf8');
  writeFileSync(join(root, 'events', '000001.jsonl'), [
    JSON.stringify({
      seq: 1, ts: '2026-12-14T00:00:00.000Z', type: 'external/updated',
      data: {
        kind: 'relationship', key: JSON.stringify(['qq-official', 'c2c', 'legacy-openid']),
        agreements: '旧约定：先看预览', observations: '旧观察：喜欢安静', actor: 'local', sourceSeqs: [],
      },
    }),
    '',
  ].join('\n'), 'utf8');
  const report = { needsAttention: false, toolsDir: join(root, 'tools'), entries: [] };
  const options = {
    dataDir: root,
    configPath: join(root, 'config.json'),
    deps: { report: async () => report },
    now: () => new Date('2026-12-16T00:00:00.000Z'),
  } as never;

  const first = await ensureInstallCheck(options);
  assert.equal(first.relationshipMigration?.pending, true);
  assert.equal(first.relationshipMigration?.legacyMd, 1);
  assert.equal(first.relationshipMigration?.legacyEventBooks, 1);
  assert.equal(first.relationshipMigration?.uncoveredEventBooks, 1);
  assert.equal(first.needsAttention, true, '有旧关系本待迁移时自检要显示需要处理');
  const checkPath = join(root, 'workspace', 'CHECK.md');
  const check = readFileSync(checkPath, 'utf8');
  assert.match(check, /关系本迁移（本次更新）/u);
  assert.match(check, /有待迁移/u);
  assert.match(check, /请 agent 自己迁/u);
  assert.match(check, /write_persona/u);
  const migrationPath = join(root, 'workspace', RELATIONSHIP_MIGRATION_FILE);
  assert.equal(existsSync(migrationPath), true);
  const packet = JSON.parse(readFileSync(migrationPath, 'utf8')) as {
    existingBooks: Array<{ file: string }>;
    legacyMd: Array<{ file: string; text: string }>;
    legacyEventBooks: Array<{ sid: string; agreements: string; observations: string }>;
  };
  assert.deepEqual(packet.existingBooks.map((book) => book.file), ['已有卡.md']);
  assert.equal(packet.legacyMd[0]?.file, '老友.md');
  assert.match(packet.legacyMd[0]?.text ?? '', /很早就认识的朋友/u);
  assert.equal(packet.legacyEventBooks[0]?.sid, 'qq:c2c:legacy-openid');
  assert.equal(packet.legacyEventBooks[0]?.agreements, '旧约定：先看预览');
  assert.equal(packet.legacyEventBooks[0]?.observations, '旧观察：喜欢安静');
  const state = readFileSync(join(root, 'persona', 'STATE.md'), 'utf8');
  assert.match(state, /安装自检：读取 workspace\/CHECK\.md 逐项核对（含关系本迁移）/u);

  // 模拟 agent 自己迁移：写出一张合法新卡（不机械照搬旧长文）；不碰已有卡。
  writeFileSync(join(relDir, '老友.md'), `---
kind: person
target: 老友
identities:
  - qq-official:legacy-openid
sessions:
  - qq:c2c:legacy-openid
updated: 2026-12-16
sources: []
---

## 关系
老朋友，说话随意。

## 约定
- 先看预览。
`, 'utf8');
  const second = await ensureInstallCheck(options);
  assert.equal(second.relationshipMigration?.pending, false, '旧 md 已迁成新卡、旧事件本覆盖后不再 pending');
  assert.equal(second.relationshipMigration?.legacyMd, 0);
  assert.equal(second.needsAttention, false);
  assert.match(readFileSync(checkPath, 'utf8'), /无需迁移/u);
});

test('自检提醒按数据目录只写一次，销项、删报告、覆盖安装都不复活', async () => {
  const root = tempDirSync('irmia-install-once-');
  const profile = join(root, 'install-profile.json');
  const state = join(root, 'persona', 'STATE.md');
  const report = join(root, 'workspace', 'CHECK.md');
  const logs: string[] = [];
  let time = 0;
  const options = {
    dataDir: root, configPath: join(root, 'config.json'),
    deps: { report: async () => ({ needsAttention: false, entries: [] }) },
    now: () => new Date(++time * 1000), write: (line: string) => logs.push(line),
  } as never;
  writeFileSync(profile, '{"components":["core"]}');
  assert.equal((await ensureInstallCheck(options)).todoAdded, true);
  assert.ok(logs.some(line => line.includes('persona/STATE.md') && line.includes('当前状态')));
  const original = readFileSync(report, 'utf8');
  const done = '# 当前状态\n\n## 当前任务\n\n## 接着干\n- [ ] 保留我的任务\n';
  writeFileSync(state, done);
  assert.equal((await ensureInstallCheck(options)).todoAdded, false);
  assert.equal(readFileSync(report, 'utf8'), original);
  unlinkSync(report);
  writeFileSync(profile, '{"version":"new","components":["office"],"bootstrap":{"office":"failed"}}');
  const upgrade = await ensureInstallCheck(options);
  assert.equal(upgrade.needsAttention, true);
  assert.equal(upgrade.todoAdded, false);
  assert.match(readFileSync(report, 'utf8'), /office：failed/u);
  assert.equal(readFileSync(state, 'utf8'), done);
});

test('旧版已有检查单时升级不复活已销项的 Todo', async () => {
  const root = tempDirSync('irmia-install-legacy-');
  mkdirSync(join(root, 'workspace'));
  writeFileSync(join(root, 'install-profile.json'), '{}');
  writeFileSync(join(root, 'workspace', 'CHECK.md'), '# 安装自检\n\n检查单路径：旧版\n');
  const result = await ensureInstallCheck({
    dataDir: root, configPath: join(root, 'config.json'),
    deps: { report: async () => ({ needsAttention: false, entries: [] }) },
    now: () => new Date(),
  } as never);
  assert.equal(result.todoAdded, false);
  assert.equal(existsSync(join(root, 'persona', 'STATE.md')), false);
});
