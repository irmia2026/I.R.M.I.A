/**
 * 人打的斜杠指令：`/compact`（可带交接内容）与 `/stop`。
 *
 * 2026-12-15 起 `/handoff` 不再单独存在，已并入 `/compact [交接内容]`；旧输入只回一句提示。
 * 钉的是"什么算指令、什么不算"——认宽了会把随口一句话当成压缩，认窄了人打了半天没反应。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  COMPACT_HANDOFF_RECEIPT,
  COMPACT_RECEIPT,
  parseSlashCommand,
  unknownCommandReply,
} from '../src/runtime/slash-commands.ts';

test('compact 照旧认，/handoff 不再是指令（只作为 unknown 提示已并入）', () => {
  assert.deepEqual(parseSlashCommand('/compact'), { kind: 'compact', name: 'compact', argument: '' });
  assert.equal(parseSlashCommand('/Compact')?.kind, 'compact');
  const retired = parseSlashCommand('/handoff');
  assert.equal(retired?.kind, 'unknown');
  assert.equal(retired?.name, 'handoff');
  assert.match(unknownCommandReply('handoff'), /已并入.*compact/u);
});

test('compact 后面跟的是交接内容（不再是理由）', () => {
  assert.equal(parseSlashCommand('  /compact  ')?.kind, 'compact');
  const withHandoff = parseSlashCommand('/compact 明天从候选池排序继续；旧日志不用重读');
  assert.equal(withHandoff?.kind, 'compact');
  assert.equal(withHandoff?.argument, '明天从候选池排序继续；旧日志不用重读');
});

test('全角斜杠也认（中文输入法下打出全角是常事）', () => {
  assert.equal(parseSlashCommand('／compact')?.kind, 'compact');
  assert.equal(parseSlashCommand('／compact 换班')?.argument, '换班');
});

test('一句话中间出现的不算——那是在谈论这个功能，不是在用它', () => {
  assert.equal(parseSlashCommand('我说的是 /compact 那个功能'), null);
  assert.equal(parseSlashCommand('这个 /handoff 是干嘛的？'), null);
  assert.equal(parseSlashCommand('先 /compact 一下'), null);
});

test('认不出来的斜杠词明确报回去，不当普通消息', () => {
  const unknown = parseSlashCommand('/clear');
  assert.equal(unknown?.kind, 'unknown');
  assert.equal(unknown?.name, 'clear', '要点名回话：让用户知道哪个词不认');
  assert.equal(parseSlashCommand('/compcat')?.kind, 'unknown');
  assert.equal(parseSlashCommand('/'), null);
  assert.equal(parseSlashCommand(''), null);
  assert.equal(parseSlashCommand('   '), null);
});

test('普通消息一律不认（别把她的日常输入吃掉）', () => {
  assert.equal(parseSlashCommand('今天几号'), null);
  assert.equal(parseSlashCommand('/home/user 这个路径'), null);
  assert.equal(parseSlashCommand('/tmp/a.txt'), null);
  assert.equal(parseSlashCommand('http://example.com'), null);
  assert.equal(parseSlashCommand('/compact.md'), null, '带点的也不是指令词');
});

test('收据文案必须说清"不可逆"与"原文还在"，且不出现价格字样', () => {
  assert.match(COMPACT_RECEIPT, /不可逆/u);
  assert.match(COMPACT_RECEIPT, /日志/u, '要说清原文还在日志里（否则人以为被删了）');
  assert.match(COMPACT_HANDOFF_RECEIPT, /交接内容/u);
  assert.match(COMPACT_HANDOFF_RECEIPT, /下一个 turn/u);
  for (const text of [COMPACT_RECEIPT, COMPACT_HANDOFF_RECEIPT]) {
    assert.equal(/[元$€£]|价格|费用|花费|计费|美元|人民币/u.test(text), false, '用户明确不要计价');
  }
});
