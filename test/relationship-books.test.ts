/**
 * 文件化关系本（2026-12-15）：schema 校验、identities/sessions 索引、自动建绑与注入。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  RelationshipBookStore, formatGroupInjection, formatPrivateInjection,
  relationshipBookConflicts, validateRelationshipBookText,
} from '../src/persona/relationship-book.ts';
import { makeRealWakeRig } from './fixtures/real-wake-rig.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

const PERSON_BOOK = `---
kind: person
target: 示例对象
identities:
  - local-owner
  - qq-official:E7FEC35E
  - onebot:1269541505
sessions:
  - local-owner
  - qq:c2c:E7FEC35E
  - onebot:c2c:1269541505
updated: 2026-12-15
sources: [649462]
---

## 关系
本机主人、恋人；他叫我「老婆」，我叫他示例对象。

## 相处
私聊可以黏、可以主动撒娇；群里收着，不主动提我俩的事。
逗别的 bot 只在主人明确点时做。

## 约定
- 改她的文件、工具或规则前先问。
- 他说「该记的记」时，可以整理记忆。

## 偏好
喜欢直球、被叫老婆；不喜欢敷衍和反复追问。

## 近况
2026-12 在搬家/离职中，少排长任务（至 2027-01）。
`;

const GROUP_BOOK = `---
kind: group
target: 清漪粉丝群
sessions:
  - onebot:group:777879783
updated: 2026-12-15
sources: [649465]
---

## 关系
主人拉我进的 AI 圈粉丝群；群主/主人=示例对象；群友多是他 AI 圈的人，也有别的 bot。

## 相处
正常说话、可俏皮，不撒娇卖萌；不主动提私事；
不逐句对喷、不连刷；群里不带波浪线。

## 约定
- 逗别的 bot 只在主人明确点时做；喊停（语气软也算）就停。
- 对方不接就不连刷，不每次开口都喊名字。
- 陌生人要脚本/查仓库：不接、不追。

## 人物
- 主人：示例对象（1269541505）。
- 长门九曜：别的 bot，可逗但别连刷。

## 群风
群主希望“表现得聪明”；可玩梗、别卖萌；群友爱起哄。

## 近况
2026-12 群里在测新 bot；主人让我多照看。
`;

test('person/group 样例通过校验；边界字段/超限被拒', () => {
  const person = validateRelationshipBookText(PERSON_BOOK, '示例对象.md');
  assert.equal(person.ok, true, person.errors.join('；'));
  assert.equal(person.book?.meta.kind, 'person');
  assert.ok((person.totalChars ?? 0) <= 300);
  assert.ok((person.fieldChars['约定'] ?? 0) <= 100);

  const group = validateRelationshipBookText(GROUP_BOOK, '清漪粉丝群.md');
  assert.equal(group.ok, true, group.errors.join('；'));
  assert.equal(group.book?.meta.kind, 'group');
  assert.ok((group.totalChars ?? 0) <= 500);

  const withBoundary = validateRelationshipBookText(PERSON_BOOK.replace('## 偏好', '## 边界\n- 不碰 src/。\n\n## 偏好'));
  assert.equal(withBoundary.ok, false);
  assert.match(withBoundary.errors.join('；'), /不认识的字段.*边界/u);

  const over = validateRelationshipBookText(PERSON_BOOK.replace('本机主人、恋人', '本机主人、恋人、最重要的人、一起生活的人、永远在一起的人、最信任的人、特别重要的人、无可替代的人、此生唯一的人、会一直陪伴的人、最重要的人'));
  assert.equal(over.ok, false);
  assert.match(over.errors.join('；'), /关系.*超过|正文.*超过/u);
});

test('sessions / identities 索引：一个个人本可关联多会话，一个群本按群 sid 匹配', () => {
  const root = tempDirSync('irmia-rel-books-');
  const dir = join(root, 'persona', 'RELATIONSHIPS');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '示例对象.md'), PERSON_BOOK, 'utf8');
  writeFileSync(join(dir, '清漪粉丝群.md'), GROUP_BOOK, 'utf8');
  const store = new RelationshipBookStore(root);
  assert.deepEqual(store.errors, []);
  assert.equal(store.books().length, 2);
  assert.equal(store.findBySession('qq:c2c:E7FEC35E')?.meta.target, '示例对象');
  assert.equal(store.findBySession('local-owner')?.meta.target, '示例对象');
  assert.equal(store.findBySession('onebot:c2c:1269541505')?.meta.target, '示例对象');
  assert.equal(store.findPersonByIdentity('onebot:1269541505')?.meta.target, '示例对象');
  assert.equal(store.findGroupBySession('onebot:group:777879783')?.meta.target, '清漪粉丝群');
  assert.equal(store.findPersonByIdentity('qq-official:E7FEC35E')?.meta.kind, 'person');
  assert.equal(store.findPersonByIdentity('onebot:999') , null);
});

test('新会话自动建绑：新私聊新建/命中 identity，新群新建群本，多群成员建空白个人本', () => {
  const root = tempDirSync('irmia-rel-bind-');
  const dir = join(root, 'persona', 'RELATIONSHIPS');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '示例对象.md'), PERSON_BOOK, 'utf8');
  const store = new RelationshipBookStore(root);

  // 新群 → 空白群本
  const groupBook = store.ensureGroupSession({ channel: 'onebot', chatId: '777879783', sid: 'onebot:group:777879783', targetName: '清漪粉丝群' });
  assert.equal(groupBook?.meta.kind, 'group');
  assert.deepEqual(groupBook?.meta.sessions, ['onebot:group:777879783']);
  assert.equal(groupBook?.body, '');
  assert.equal(existsSync(join(dir, '清漪粉丝群.md')), true);

  // 已知 identity 的新私聊 → 绑老本（追加 session）
  const bound = store.ensurePrivateSession({ channel: 'qq-official', person: 'E7FEC35E', sid: 'qq:c2c:E7FEC35E' });
  assert.equal(bound?.file, '示例对象.md');
  assert.equal(bound?.meta.sessions.includes('qq:c2c:E7FEC35E'), true);

  // 全新私聊 → 空白个人本
  const fresh = store.ensurePrivateSession({ channel: 'onebot', person: '555555', sid: 'onebot:c2c:555555', targetName: '新朋友' });
  assert.equal(fresh?.meta.kind, 'person');
  assert.deepEqual(fresh?.meta.identities, ['onebot:555555']);
  assert.deepEqual(fresh?.meta.sessions, ['onebot:c2c:555555']);
  assert.equal(fresh?.body, '');

  // 多群成员：第一次只见群、第二次在别群 → 空白个人本（sessions 为空）
  assert.equal(store.observeGroupMember({ channel: 'onebot', person: '2384303423', groupSid: 'onebot:group:777879783', name: '长门九曜' }), null);
  const multi = store.observeGroupMember({ channel: 'onebot', person: '2384303423', groupSid: 'onebot:group:AAA', name: '长门九曜' });
  assert.equal(multi?.meta.kind, 'person');
  assert.deepEqual(multi?.meta.identities, ['onebot:2384303423']);
  assert.deepEqual(multi?.meta.sessions, []);
  assert.equal(multi?.body, '');

  // 之后来私聊 → identity 命中，补 sessions
  const dm = store.ensurePrivateSession({ channel: 'onebot', person: '2384303423', sid: 'onebot:c2c:2384303423', targetName: '长门九曜' });
  assert.equal(dm?.file, multi?.file);
  assert.deepEqual(dm?.meta.sessions, ['onebot:c2c:2384303423']);

  // 跨群提醒：当前群 777... 里，长门九曜还在 AAA
  const cross = store.crossGroupMembers('onebot:group:777879783');
  assert.deepEqual(cross.map((item) => [item.identity, item.otherGroups]), [['onebot:2384303423', ['onebot:group:AAA']]]);
  assert.equal(store.groupTitle('onebot:group:AAA'), 'onebot:group:AAA');
});

test('v111 绑定关系本：把另一本的账号/会话迁进来并清掉旧本；IRMIA 那次重复声明的冲突可修复', () => {
  const root = tempDirSync('irmia-rel-bind-move-');
  const dir = join(root, 'persona', 'RELATIONSHIPS');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '示例对象.md'), PERSON_BOOK, 'utf8');
  const oldBook = `---\nkind: person\ntarget: 老公\nidentities:\n  - qq-official:FCDE7EFC\nsessions:\n  - qq:c2c:FCDE7EFC\nupdated: 2026-12-16\nsources: []\n---\n`;
  writeFileSync(join(dir, '老公.md'), oldBook, 'utf8');
  const store = new RelationshipBookStore(root);
  assert.equal(store.findBySession('qq:c2c:FCDE7EFC')?.file, '老公.md');

  const moved = store.bindConversation({
    sid: 'qq:c2c:FCDE7EFC', identity: 'qq-official:FCDE7EFC',
    targetFile: '示例对象.md', conversationKind: 'c2c',
  });
  assert.equal(moved.ok, true, moved.message);
  assert.deepEqual(moved.movedFrom, ['老公.md']);
  assert.deepEqual(moved.removedFiles, ['老公.md']);
  assert.equal(existsSync(join(dir, '老公.md')), false, '被移空的旧本自动删掉');
  assert.equal(store.findBySession('qq:c2c:FCDE7EFC')?.file, '示例对象.md');
  assert.equal(store.findPersonByIdentity('qq-official:FCDE7EFC')?.file, '示例对象.md');
  assert.deepEqual(store.errors, []);

  // 复现 IRMIA 那次：旧本还在、目标本已手工加了一遍（两本都声明同一 sid/identity）
  writeFileSync(join(dir, '老公.md'), oldBook, 'utf8');
  writeFileSync(join(dir, '示例对象.md'), readFileSync(join(dir, '示例对象.md'), 'utf8'), 'utf8');
  const conflicted = new RelationshipBookStore(root);
  assert.ok(conflicted.errors.some((line) => /冲突/u.test(line)), '重复声明按设计报冲突');
  assert.equal(conflicted.findBySession('qq:c2c:FCDE7EFC'), null, '冲突时 /session show 显示无关系本');
  const repaired = conflicted.bindConversation({
    sid: 'qq:c2c:FCDE7EFC', identity: 'qq-official:FCDE7EFC',
    targetFile: '示例对象.md', conversationKind: 'c2c',
  });
  assert.equal(repaired.ok, true, repaired.message);
  assert.equal(existsSync(join(dir, '老公.md')), false);
  assert.deepEqual(new RelationshipBookStore(root).errors, []);
  assert.equal(new RelationshipBookStore(root).findBySession('qq:c2c:FCDE7EFC')?.file, '示例对象.md');
});

test('v111 绑定关系本：旧本还有正文时不擅自删，拒绝并说明；目标类型不符也拒绝', () => {
  const root = tempDirSync('irmia-rel-bind-refuse-');
  const dir = join(root, 'persona', 'RELATIONSHIPS');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '示例对象.md'), PERSON_BOOK, 'utf8');
  const withBody = `---\nkind: person\ntarget: 老公\nidentities:\n  - qq-official:FCDE7EFC\nsessions:\n  - qq:c2c:FCDE7EFC\nupdated: 2026-12-16\nsources: []\n---\n\n## 关系\n旧本还有正文。\n`;
  writeFileSync(join(dir, '老公.md'), withBody, 'utf8');
  writeFileSync(join(dir, '清漪粉丝群.md'), GROUP_BOOK, 'utf8');
  const store = new RelationshipBookStore(root);
  const refused = store.bindConversation({
    sid: 'qq:c2c:FCDE7EFC', identity: 'qq-official:FCDE7EFC',
    targetFile: '示例对象.md', conversationKind: 'c2c',
  });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /还有正文/u);
  assert.equal(readFileSync(join(dir, '老公.md'), 'utf8'), withBody, '被拒绝时原书一个字节不能动');
  assert.equal(store.findBySession('qq:c2c:FCDE7EFC')?.file, '老公.md');

  const wrongKind = store.bindConversation({
    sid: 'qq:c2c:FCDE7EFC', identity: 'qq-official:FCDE7EFC',
    targetFile: '清漪粉丝群.md', conversationKind: 'c2c',
  });
  assert.equal(wrongKind.ok, false);
  assert.match(wrongKind.message, /不能绑定/u);
});

test('v111 写前冲突检查：把另一本的会话手工追加进来会被拒，并点名原书', () => {
  const root = tempDirSync('irmia-rel-conflict-check-');
  const dir = join(root, 'persona', 'RELATIONSHIPS');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '示例对象.md'), PERSON_BOOK, 'utf8');
  const oldBook = '---\nkind: person\ntarget: 老公\nidentities:\n  - qq-official:FCDE7EFC\nsessions:\n  - qq:c2c:FCDE7EFC\nupdated: 2026-12-16\nsources: []\n---\n';
  writeFileSync(join(dir, '老公.md'), oldBook, 'utf8');
  const dup = PERSON_BOOK.replace('  - onebot:1269541505\n', '  - onebot:1269541505\n  - qq-official:FCDE7EFC\n');
  const conflicts = relationshipBookConflicts(dir, '示例对象.md', dup);
  assert.ok(conflicts.some((line) => /FCDE7EFC/.test(line) && /老公\.md/.test(line)), conflicts.join('\n'));
  assert.ok(conflicts.some((line) => /绑定关系本/.test(line)), '错误要告诉她怎么迁');
  assert.deepEqual(relationshipBookConflicts(dir, '示例对象.md', PERSON_BOOK), [], '不重复声明就不报冲突');
});

test('v113 关系本按用户设计：窗口内 A/B 卡各自首次出现时注入并冻结；compact 后重新注入', async (t) => {
  const rig = await makeRealWakeRig({ externalConversations: true, stream: [{}, {}, {}, {}, {}, {}, {}, {}] });
  t.after(() => rig.dispose());
  const dir = join(rig.dir, 'data', 'persona', 'RELATIONSHIPS');
  mkdirSync(dir, { recursive: true });
  const book = (target: string, id: string, text: string): string => `---
kind: person
target: ${target}
identities:
  - onebot:${id}
sessions:
  - onebot:c2c:${id}
updated: 2026-12-16
sources: []
---

## 关系
${text}
`;
  writeFileSync(join(dir, 'A.md'), book('A', '111', 'A旧卡：只在A会话里用。'), 'utf8');
  writeFileSync(join(dir, 'B.md'), book('B', '222', 'B旧卡：只在B会话里用。'), 'utf8');
  const wake = (id: string, text: string, idx: number) => ({
    channel: 'onebot', chatType: 'c2c', chatId: id, person: id, text,
    messageId: `m-${id}-${idx}`, msgSeq: idx,
  });
  const lastText = (): string => {
    const req = rig.requests.filter(item => item.lane === 'heavy').at(-1)?.request;
    return JSON.stringify(req?.input ?? []);
  };

  // 窗口开端：A 先说话 → 只注入 A 卡。
  rig.append('wake/channel', wake('111', 'A 第一次说话', 1));
  await rig.tick();
  let text = lastText();
  assert.match(text, /【关系本 · A】/u);
  assert.match(text, /A旧卡：只在A会话里用/u);
  assert.equal(text.includes('B旧卡'), false);

  // 之后 B 说话 → 追加 B 卡；A 卡必须还留在原位，不能被隐藏。
  rig.append('wake/channel', wake('222', 'B 第一次说话', 2));
  await rig.tick();
  text = lastText();
  assert.match(text, /【关系本 · A】/u, '切到 B 后 A 卡必须还留着');
  assert.match(text, /A旧卡：只在A会话里用/u);
  assert.match(text, /【关系本 · B】/u);
  assert.match(text, /B旧卡：只在B会话里用/u);

  // A 再说话 → 两张卡都冻结，位置/内容不变；A 不会重复注入。
  rig.append('wake/channel', wake('111', 'A 第二次说话', 3));
  await rig.tick();
  text = lastText();
  assert.equal(text.split('【关系本 · A】').length - 1, 1, '同一窗口内 A 卡只注入一次');
  assert.equal(text.split('【关系本 · B】').length - 1, 1, '同一窗口内 B 卡只注入一次');
  assert.match(text, /B旧卡：只在B会话里用/u, '回到 A 后 B 卡也必须还留着');

  // 窗口内改 A 文件：已冻结卡不换字；IRMIA 只能通过自己的编辑记录知道变更。
  writeFileSync(join(dir, 'A.md'), book('A', '111', 'A新卡：压缩后才刷新。'), 'utf8');
  rig.append('wake/channel', wake('111', 'A 第三次说话', 4));
  await rig.tick();
  text = lastText();
  assert.match(text, /A旧卡：只在A会话里用/u, '窗口内冻结：旧卡内容不变');
  assert.equal(text.includes('A新卡：压缩后才刷新'), false);

  // compact 开启新窗口：旧 A/B 卡遮蔽；A 先说话 → 重新读文件注入新 A 卡，B 尚未说话所以不注入。
  rig.append('compaction/summary', { coveredUpToSeq: rig.log.latestSeq(), summary: '新窗口。' });
  rig.append('wake/channel', wake('111', 'A 新窗口第一次', 5));
  await rig.tick();
  text = lastText();
  assert.match(text, /【关系本 · A】/u);
  assert.match(text, /A新卡：压缩后才刷新/u, '新窗口重新读文件，注入改动后的 A 卡');
  assert.equal(text.includes('A旧卡：只在A会话里用'), false, '旧窗口的 A 卡已被遮蔽');
  assert.equal(text.includes('B旧卡：只在B会话里用'), false, 'B 还没在新窗口说话，不应注入旧 B 卡');

  rig.append('wake/channel', wake('222', 'B 新窗口第一次', 6));
  await rig.tick();
  text = lastText();
  assert.match(text, /A新卡：压缩后才刷新/u, 'B 说话后 A 新卡仍保留');
  assert.match(text, /B旧卡：只在B会话里用/u, 'B 在新窗口首次说话，重新注入 B 卡');
});

test('旧事件关系本不再注入：没有文件卡时自动建新卡，旧事件本内容不进请求', async (t) => {
  const rig = await makeRealWakeRig({ externalConversations: true, stream: [{}] });
  t.after(() => rig.dispose());
  const key = JSON.stringify(['onebot', 'c2c', '444']);
  rig.append('external/updated', {
    kind: 'relationship', key, agreements: '旧事件关系本内容：不该再出现', observations: '旧观察',
    sourceSeqs: [], actor: 'local',
  });
  rig.append('wake/channel', {
    channel: 'onebot', chatType: 'c2c', chatId: '444', person: '444', text: '在吗',
    messageId: 'legacy-1', msgSeq: 1,
  });
  await rig.tick();
  const text = JSON.stringify(rig.requests.filter(item => item.lane === 'heavy').at(-1)?.request.input ?? []);
  assert.equal(text.includes('旧事件关系本内容'), false, '旧事件本 fallback 已摘除，不能再注入旧正文');
  assert.equal(text.includes('旧观察'), false);
  const relDir = join(rig.dir, 'data', 'persona', 'RELATIONSHIPS');
  const files = existsSync(relDir) ? readdirSync(relDir).filter(file => file.endsWith('.md')) : [];
  assert.equal(files.length, 1, '没有文件卡时由新文件路径自动建一张空白新卡');
});

test('注入格式：私聊/群（群卡 + 当前发言人个人卡 + 跨群提醒），不截断且标清会话', () => {
  const root = tempDirSync('irmia-rel-inject-');
  const dir = join(root, 'persona', 'RELATIONSHIPS');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '示例对象.md'), PERSON_BOOK, 'utf8');
  writeFileSync(join(dir, '清漪粉丝群.md'), GROUP_BOOK, 'utf8');
  const store = new RelationshipBookStore(root);
  const person = store.findPersonByIdentity('onebot:1269541505')!;
  const group = store.findGroupBySession('onebot:group:777879783')!;

  const privateText = formatPrivateInjection(person, 'onebot:c2c:1269541505');
  assert.match(privateText, /【关系本 · 示例对象】/u);
  assert.match(privateText, /当前会话：onebot:c2c:1269541505/u);
  assert.match(privateText, /约定：/u);
  assert.match(privateText, /2026-12 在搬家/u);
  assert.equal(privateText.includes('slice'), false);

  const groupText = formatGroupInjection({
    sid: 'onebot:group:777879783', groupBook: group, speakerBook: person,
    identity: 'onebot:1269541505',
    crossMembers: [{ identity: 'onebot:1269541505', name: '示例对象', otherGroups: ['onebot:group:OTHER'] }],
    groupTitleOf: (sid) => (sid === 'onebot:group:OTHER' ? '别的群' : sid),
  });
  assert.match(groupText, /【关系本 · 群：清漪粉丝群】/u);
  assert.match(groupText, /关联会话：onebot:group:777879783/u);
  assert.match(groupText, /当前会话：onebot:group:777879783/u);
  assert.match(groupText, /【个人关系本 · 当前发言人：示例对象】/u);
  assert.match(groupText, /当前群会话：onebot:group:777879783/u);
  assert.match(groupText, /私聊语境的内容，不要带到群里/u);
  assert.match(groupText, /【跨群成员提醒 · 自动】/u);
  assert.match(groupText, /还在「别的群」出现过/u);

  const readBack = readFileSync(join(dir, '示例对象.md'), 'utf8');
  assert.equal(readBack, PERSON_BOOK);
});

test('真循环：私聊注入个人本；群聊注入群卡+当前发言人个人卡', async (t) => {
  const rig = await makeRealWakeRig({ externalConversations: true, stream: [{}, {}, {}] });
  t.after(() => rig.dispose());
  const dir = join(rig.dir, 'data', 'persona', 'RELATIONSHIPS');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '示例对象.md'), PERSON_BOOK, 'utf8');

  rig.append('wake/channel', {
    channel: 'onebot', chatType: 'c2c', chatId: '1269541505', person: '1269541505',
    text: '在吗', messageId: 'dm-1', msgSeq: 1,
  });
  await rig.tick();
  let last = rig.requests.filter((item) => item.lane === 'heavy').at(-1)?.request;
  let text = JSON.stringify(last?.input ?? []);
  assert.match(text, /【关系本 · 示例对象】/u);
  assert.match(text, /当前会话：onebot:c2c:1269541505/u);
  assert.match(text, /改她的文件、工具或规则前先问/u);

  writeFileSync(join(dir, '清漪粉丝群.md'), GROUP_BOOK, 'utf8');
  writeFileSync(join(dir, '长门九曜.md'), `---
kind: person
target: 长门九曜
identities:
  - onebot:2384303423
sessions: []
updated: 2026-12-15
sources: []
---

## 关系
群里的另一只 bot；不是主人。

## 相处
可逗，但别连刷；对方不接就收。
`, 'utf8');
  rig.append('wake/channel', {
    channel: 'onebot', chatType: 'group', chatId: '777879783', person: '2384303423',
    nickname: 'ai 长门九曜', text: '在吗', messageId: 'g-1', msgSeq: 2, mentionsMe: true,
  });
  await rig.tick();
  last = rig.requests.filter((item) => item.lane === 'heavy').at(-1)?.request;
  text = JSON.stringify(last?.input ?? []);
  assert.match(text, /【关系本 · 群：清漪粉丝群】/u);
  assert.match(text, /【个人关系本 · 当前发言人：长门九曜】/u);
  assert.match(text, /群里的另一只 bot；不是主人/u);
});

test('真循环：群聊多发言人同批仍注入群本；卡片修改后下一轮立即生效', async (t) => {
  const rig = await makeRealWakeRig({ externalConversations: true, stream: [{}, {}, {}, {}, {}, {}, {}, {}] });
  t.after(() => rig.dispose());
  const dir = join(rig.dir, 'data', 'persona', 'RELATIONSHIPS');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '清漪粉丝群.md'), GROUP_BOOK, 'utf8');
  const speakerBook = (line: string) => `---
kind: person
target: 长门九曜
identities:
  - onebot:2384303423
sessions: []
updated: 2026-12-16
sources: []
---

## 关系
${line}
`;
  writeFileSync(join(dir, '长门九曜.md'), speakerBook('旧描述：嘴硬爱碎念。'), 'utf8');
  rig.append('wake/channel', {
    channel: 'onebot', chatType: 'group', chatId: '777879783', person: '2384303423',
    nickname: 'ai 长门九曜', text: '@我 在吗', messageId: 'mix-1', msgSeq: 1, mentionsMe: true,
  });
  rig.append('wake/channel', {
    channel: 'onebot', chatType: 'group', chatId: '777879783', person: '1269541505',
    nickname: '示例对象', text: '还有我', messageId: 'mix-2', msgSeq: 2, mentionsMe: true,
  });
  await rig.tick();
  let last = rig.requests.filter((item) => item.lane === 'heavy').at(-1)?.request;
  let text = JSON.stringify(last?.input ?? []);
  assert.match(text, /【关系本 · 群：清漪粉丝群】/u, '多发言人同批不能把群本整个丢掉');
  assert.match(text, /【个人关系本 · 当前发言人：长门九曜】/u, '优先带首条 pinned wake 的发言人卡');
  assert.match(text, /旧描述：嘴硬爱碎念/u);

  // 同一进程里改卡，不重启：下一轮必须读到新内容（旧实现按缓存返回旧卡）。
  writeFileSync(join(dir, '长门九曜.md'), speakerBook('新描述：已经刷新。'), 'utf8');
  // 文件关系本在当前上下文窗口内冻结；压缩结束一个 cycle 后、下个窗口首次唤醒才会重新注入。
  rig.append('compaction/summary', { coveredUpToSeq: rig.log.latestSeq(), summary: '上一轮已压过。' });
  rig.append('wake/channel', {
    channel: 'onebot', chatType: 'group', chatId: '777879783', person: '2384303423',
    nickname: 'ai 长门九曜', text: '再来', messageId: 'mix-3', msgSeq: 3, mentionsMe: true,
  });
  await rig.tick();
  last = rig.requests.filter((item) => item.lane === 'heavy').at(-1)?.request;
  text = JSON.stringify(last?.input ?? []);
  assert.match(text, /新描述：已经刷新/u);
  assert.equal(text.includes('旧描述：嘴硬爱碎念'), false, '已加载的卡修改后不能继续注入旧内容和旧缓存');
});
