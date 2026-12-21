/**
 * 统一框架指令（2026-12-15）：注册表 / command 工具 / 会话指令。
 * 与 slash-wiring 分工：这里验清单、权限、参数与 session.* 的真实落库；compact 的边界执行
 * 在 slash-wiring 的 agent 队列用例里验。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { externalKey } from '../src/channel/external-conversations.ts';
import { ExternalConversations } from '../src/channel/external-conversations.ts';
import { CommandRegistry } from '../src/commands/registry.ts';
import { oneBotActions } from '../src/channel/onebot-actions.ts';
import { officialActions } from '../src/channel/qq-official-actions.ts';

test('官机禁言未授权时 list、help、run 说明入口，授权后沿统一指令实际发出查询和禁言', async t => {
  const {log,store} = await sessionFixture(t);
  append(log,'wake/channel',{channel:'qq-official',chatType:'group',chatId:'GROUP',person:'A',text:'hi',messageId:'1',msgSeq:1});
  const calls:string[] = [];
  const make = (writes:string[]) => createUnifiedCommandRegistry({
    getLoop:()=>null,getStatus:()=>'',external:store,
    adapters:[officialActions({
      name:'qq-official',selfIds:()=>['self'],
      snapshot:()=>({gateway:{connected:true,reconnectAttempts:0}}),
      async requestGroup(group,path,method,body,authorize) {
        authorize();
        calls.push([group,path,method].join('/'));
        return {status:200,text:'{}',body:method==='GET'?{members:[]}:{}};
      },
    },writes)],
  });
  const args={sid:'qq:group:GROUP',user_id:'A',duration:60};
  const ctx={actor:'agent' as const,origin:'test'};
  const disabled=make([]);
  assert.equal(disabled.get('group.mute'),null);
  assert.match(disabled.formatList(),/未授权.*group\.mute/);
  for (const r of [disabled.formatHelp('/group mute'),disabled.formatHelp('group.review'),await disabled.run('group.mute',args,ctx)]) {
    assert.equal(r.errorCode,'command-disabled');
    assert.match(r.summary,/消息适配器.*保存并重启/);
  }
  assert.equal(disabled.formatHelp('group.typo').errorCode,'unknown-command');
  assert.equal(calls.length,0);
  const enabled=make(['group.mute']);
  assert.ok(enabled.formatHelp('group.mute').ok);
  const abort=new AbortController();
  const request=enabled.run('group.mute',args,{...ctx,signal:abort.signal});
  abort.abort();
  assert.equal((await request).ok,false);
  assert.equal(calls.length,0);
  const result=await enabled.run('group.mute',args,ctx);
  assert.ok(result.ok,result.summary);
  assert.deepEqual(calls,['GROUP/restrict_chat_setting/GET','GROUP/restrict_chat_setting/POST']);
});

test('适配器操作复用会话目录和策略，同号跨平台、群私聊、错号与撤回期间策略变化', async t => {
  const {log,store} = await sessionFixture(t);
  for (const [channel,chatType] of [['onebot','group-at'],['qq-official','group'],['onebot','c2c']]) {
    append(log,'wake/channel',{channel,chatType,chatId:'123',person:'456',text:'hi',messageId:'1',msgSeq:1});
  }
  const calls: unknown[] = [], events: unknown[] = [];
  const sid = 'onebot:group:123';
  const key = externalKey('onebot','group','123');
  let duringLookup = () => {};
  let account = '42';
  let peer = 456;
  const adapter = oneBotActions({
    name:'onebot',selfIds:()=>[account],
    async callAction(action,params) {
      calls.push([action,params]);
      if (action === 'get_msg') {
        duringLookup();
        return {ok:true,retcode:0,data:{group_id:peer,message_type:'group',message_id:1}};
      }
      return {ok:true,retcode:0,data:{}};
    },
  },['group.mute','message.recall','qq.sign'],(type,data)=>events.push([type,data]));
  const official = officialActions({
    name:'qq-official',selfIds:()=>['openid'],
    snapshot:()=>({gateway:{connected:true,reconnectAttempts:0,sessionId:'SECRET'}}),
  });
  const reg = createUnifiedCommandRegistry({getLoop:()=>null,getStatus:()=>'',external:store,adapters:[adapter,official]});
  const run = (id:string,args:Record<string,unknown>) => reg.run(id,args,{actor:'agent',origin:'test'});
  const mute = (sid:string) => run('group.mute',{sid,user_id:456,duration:10});
  assert.equal((await run('channel.status',{})).ok,false);
  assert.equal((await run('channel.status',{channel:'qq-official'})).summary,'网关已连接');
  assert.match((await run('channel.account',{channel:'qq-official'})).summary,/openid/);
  assert.equal((await run('contact.friends',{channel:'qq-official'})).ok,false);
  for (const id of ['qq:group:123','onebot:c2c:123','onebot:group:999','other:group:123']) {
    assert.equal((await mute(id)).ok,false);
  }
  assert.equal((await run('group.leave',{sid})).ok,false);
  const shown = (await run('session.show',{sid})).summary;
  assert.match(shown,/group\.mute/);
  assert.doesNotMatch(shown,/group\.leave/);
  assert.equal((await run('session.block',{sid})).ok,true);
  assert.doesNotMatch((await run('session.show',{sid})).summary,/group\.mute/);
  assert.equal((await mute(sid)).ok,false);
  assert.equal((await run('session.members',{sid})).ok,false);
  assert.deepEqual(calls,[]);
  assert.equal((await run('session.unblock',{sid})).ok,true);
  assert.equal((await mute('onebot:group-at:123')).ok,true);
  assert.deepEqual(calls,[['set_group_ban',{group_id:123,user_id:456,duration:10}]]);
  assert.equal(events.length,1);
  store.change({kind:'policy',key,values:{proactive:false}});
  assert.equal((await run('qq.sign',{sid})).ok,false);
  const recall = () => run('message.recall',{sid,message_id:1});
  assert.equal((await recall()).ok,false);
  peer = 123;
  duringLookup = () => { account = '43'; };
  assert.equal((await recall()).ok,false);
  duringLookup = () => { store.change({kind:'policy',key,values:{blocked:true}}); };
  assert.equal((await recall()).ok,false);
  store.change({kind:'policy',key,values:{blocked:false}});
  duringLookup = () => {};
  assert.equal((await recall()).ok,true);
  assert.equal(events.length,2);
  assert.deepEqual(calls.slice(1),[...Array(4).fill(['get_msg',{message_id:1}]),['delete_msg',{message_id:1}]]);
});
import { createCommandTool, COMMAND_TOOL_DESCRIPTION } from '../src/commands/tool.ts';
import { createUnifiedCommandRegistry, type AgentCommandLoop } from '../src/commands/unified.ts';
import { RelationshipBookStore } from '../src/persona/relationship-book.ts';
import { EventLog } from '../src/log/event-log.ts';
import { defaultVisibility, type AppEvent } from '../src/log/types.ts';
import { estimateTokens } from '../src/tools/registry.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

const NOW = () => new Date('2026-12-15T12:00:00+08:00');

interface LoopCalls {
  compact: Array<{ handoff?: string; reason?: string }>;
  reset: Array<{ reason?: string }>;
  dream: number;
}

function fakeLoop(calls: LoopCalls): AgentCommandLoop {
  return {
    enqueueAgentCompact: (input) => { calls.compact.push(input); },
    enqueueAgentReset: (input) => { calls.reset.push(input); },
    enqueueAgentDream: () => { calls.dream += 1; return { seq: 1, queued: true }; },
  };
}

function append(log: EventLog, type: AppEvent['type'], data: unknown): number {
  const seq = log.nextSeq();
  log.append({ seq, ts: NOW().toISOString(), type, data, visibility: defaultVisibility(type) } as AppEvent, { sync: true });
  return seq;
}

async function sessionFixture(t: TestContext): Promise<{ log: EventLog; store: ExternalConversations; key: string; sid: string }> {
  const root = tempDirSync('irmia-unified-command-');
  const log = await EventLog.open(join(root, 'events'));
  const store = new ExternalConversations(log, NOW);
  await store.start();
  t.after(() => { log.close(); rmSync(root, { recursive: true, force: true }); });
  append(log, 'wake/channel', {
    channel: 'qq-official', chatType: 'c2c', chatId: 'sample-account', person: 'sample-account',
    text: '在吗', messageId: 'm1', msgSeq: 1,
  });
  const key = externalKey('qq-official', 'c2c', 'sample-account');
  return { log, store, key, sid: 'qq:c2c:sample-account' };
}

function makeRegistry(
  loop: AgentCommandLoop | null,
  status = '状态：测试',
  external?: ExternalConversations,
  restart?: (input: { reason?: string }) => Promise<{ ok: boolean; summary: string }>,
  notifyBlocked?: (input: { sid: string; actor: 'owner' | 'agent' }) => Promise<unknown>,
  relationshipBooks?: RelationshipBookStore,
): CommandRegistry {
  return createUnifiedCommandRegistry({
    getLoop: () => loop, getStatus: () => status,
    ...(external === undefined ? {} : { external }),
    ...(restart === undefined ? {} : { restart }),
    ...(notifyBlocked === undefined ? {} : { notifyBlocked }),
    ...(relationshipBooks === undefined ? {} : { relationshipBooks }),
  });
}

test('command 工具只暴露 allow 指令；list/help/run 都走同一份注册表', async () => {
  const calls: LoopCalls = { compact: [], reset: [], dream: 0 };
  const registry = makeRegistry(fakeLoop(calls), '状态：空闲；待处理 0 条');
  // 人类专属只登记、不进她的清单。
  registry.register({
    id: 'session.delete', slash: '/session delete', group: 'session', summary: '删除会话（人类专属）',
    usage: '/session delete <sid>', effect: 'destructive', timing: 'immediate', agent: 'deny',
    handler: () => ({ ok: true, summary: '不可能执行' }),
  });
  const tool = createCommandTool(registry);
  const ctx = { callId: 'c1', turn: 1, step: 1, signal: new AbortController().signal, workspaceRoot: '/' };
  const list = await tool.handler({ action: 'list' }, ctx as never);
  assert.equal(list.isError, undefined);
  assert.match(list.content, /\/compact/u);
  assert.match(list.content, /\/session block/u);
  assert.match(list.content, /\/session unblock/u);
  assert.match(list.content, /\/restart/u);
  assert.equal(list.content.includes('/session delete'), false, 'deny 指令不出现在她的清单里');

  const help = await tool.handler({ action: 'help', name: 'compact' }, ctx as never);
  assert.match(help.content, /交接内容/u);
  assert.match(help.content, /本轮结束后/u);
  assert.match(help.content, /\/compact \[交接内容\]/u);

  const run = await tool.handler({ action: 'run', name: 'compact', args: { handoff: '明天从排序继续' } }, ctx as never);
  assert.equal(run.isError, undefined);
  assert.deepEqual(calls.compact, [{ handoff: '明天从排序继续' }]);

  const denied = await tool.handler({ action: 'run', name: 'session.delete', args: { sid: 'x' } }, ctx as never);
  assert.equal(denied.isError, true);
  assert.match(denied.content, /不对她开放|人类专属/u);
  const unknown = await tool.handler({ action: 'run', name: 'nope' }, ctx as never);
  assert.equal(unknown.isError, true);
  assert.match(unknown.content, /command.*list|没有这个指令/u);

  assert.ok(estimateTokens(COMMAND_TOOL_DESCRIPTION) <= 100, 'command 工具描述必须 ≤100 token');
});

test('restart 是她可自主执行的指令：run 直接调重启服务，reason 原样带上', async () => {
  const calls: Array<{ reason?: string }> = [];
  const registry = makeRegistry(fakeLoop({ compact: [], reset: [], dream: 0 }), '状态', undefined, async (input) => {
    calls.push(input);
    return { ok: true, summary: '已发出重启（只重启后端）' };
  });
  const ctx = { actor: 'agent' as const, origin: 'test', turn: 5, callId: 'c4' };
  const listed = registry.formatList();
  assert.match(listed, /运行：\n  \/restart/u);
  const help = registry.formatHelp('restart');
  assert.match(help.summary, /只重启后端/u);
  assert.match(help.summary, /中断/u);
  const result = await registry.run('restart', { reason: '配置需要重启' }, ctx);
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [{ reason: '配置需要重启' }]);
  const bare = await registry.run('restart', {}, ctx);
  assert.equal(bare.ok, true);
  assert.deepEqual(calls[1], {});
  const noService = await makeRegistry(fakeLoop({ compact: [], reset: [], dream: 0 })).run('restart', {}, ctx);
  assert.equal(noService.ok, false);
  assert.match(noService.summary, /没有装配重启服务/u);
});

test('compact 留空=默认；填内容=她的交接；reset 带 reason；dream 排一次', async () => {
  const calls: LoopCalls = { compact: [], reset: [], dream: 0 };
  const registry = makeRegistry(fakeLoop(calls));
  const ctx = { actor: 'agent' as const, origin: 'test', turn: 3, callId: 'c2' };
  const empty = await registry.run('compact', {}, ctx);
  assert.equal(empty.ok, true);
  assert.deepEqual(calls.compact[0], {}, '留空 → 默认 compact');
  const bare = await registry.run('/session', {}, ctx);
  assert.equal(bare.ok, false, '不存在的裸 /session 应报未知');
  await registry.run('compact', { handoff: ' 交接正文 ', reason: '长活' }, ctx);
  assert.deepEqual(calls.compact[1], { handoff: '交接正文', reason: '长活' });
  await registry.run('reset', { reason: '跑偏' }, ctx);
  assert.deepEqual(calls.reset, [{ reason: '跑偏' }]);
  await registry.run('dream', {}, ctx);
  assert.equal(calls.dream, 1);
  const tooLong = await registry.run('compact', { handoff: 'x'.repeat(4001) }, ctx);
  assert.equal(tooLong.ok, false);
  assert.match(tooLong.summary, /太长|4000/u);
});

test('session.list/show/block/unblock/setting 真正写进外部会话状态，且 block/unblock 幂等', async (t) => {
  const { store, key, sid } = await sessionFixture(t);
  const blockedNotices: Array<{ sid: string; actor: 'owner' | 'agent'; channel?: string; chatType?: string; chatId?: string }> = [];
  const registry = makeRegistry(fakeLoop({ compact: [], reset: [], dream: 0 }), '', store,
    undefined, async (input) => { blockedNotices.push(input); });
  const ctx = { actor: 'agent' as const, origin: 'test', turn: 1, callId: 'c3' };

  const listed = await registry.run('session.list', {}, ctx);
  assert.equal(listed.ok, true, listed.summary);
  assert.match(listed.summary, /qq:c2c:sample-account/u);
  assert.match(listed.summary, /sample-account/u);

  const shown = await registry.run('session.show', { sid }, ctx);
  assert.match(shown.summary, /拉黑：否/u);
  assert.match(shown.summary, /reply=legacy/u);

  const blocked = await registry.run('session.block', { sid, reason: '骚扰' }, ctx);
  assert.equal(blocked.ok, true);
  assert.match(blocked.summary, /已拉黑/u);
  assert.match(blocked.summary, /骚扰/u);
  assert.equal(store.policy(key).blocked, true);
  assert.equal(store.policy(key).blockedBy, 'agent', '命令入口要记下是 agent 拉黑的（自动反射文案靠它）');
  assert.deepEqual(blockedNotices, [{
    sid, actor: 'agent', channel: 'qq-official', chatType: 'c2c', chatId: 'sample-account',
  }], '拉黑成功时通知被拉黑会话本身（agent 发起，带真实通道）');
  const blockedAgain = await registry.run('session.block', { sid }, ctx);
  assert.match(blockedAgain.summary, /本来就在拉黑状态/u);
  assert.equal(blockedNotices.length, 1, '重复拉黑不再通知');

  const unblocked = await registry.run('session.unblock', { sid }, ctx);
  assert.equal(unblocked.ok, true);
  assert.match(unblocked.summary, /已释放/u);
  assert.equal(store.policy(key).blocked, false);
  assert.equal(store.policy(key).blockedBy, null, '解除拉黑要清掉 blockedBy');
  assert.equal(blockedNotices.length, 1, '解除拉黑不通知');
  const unblockedAgain = await registry.run('session.unblock', { sid }, ctx);
  assert.match(unblockedAgain.summary, /没有被拉黑/u);

  const setting = await registry.run('session.setting', { sid, field: 'reply', value: 'mention' }, ctx);
  assert.equal(setting.ok, true);
  assert.equal(store.policy(key).reply, 'mention');
  const inherit = await registry.run('session.setting', { sid, field: 'proactive', value: 'inherit' }, ctx);
  assert.equal(inherit.ok, true);
  assert.equal(store.policy(key).proactive, true, 'inherit 回到默认（true）');
  const bad = await registry.run('session.setting', { sid, field: 'warn-exempt', value: 'on' }, ctx);
  assert.equal(bad.ok, false);
  assert.match(bad.summary, /只能是|不对她开放/u);

  const missing = await registry.run('session.show', { sid: 'qq:c2c:nobody' }, ctx);
  assert.equal(missing.ok, false);
  assert.match(missing.summary, /找不到会话/u);
});

test('session.bind：把会话迁到目标关系本，旧本空且无正文 ⇒ 删除；冲突写前会被挡', async (t) => {
  const { store, key, sid } = await sessionFixture(t);
  const root = tempDirSync('irmia-unified-bind-');
  const dir = join(root, 'persona', 'RELATIONSHIPS');
  mkdirSync(dir, { recursive: true });
  t.after(() => { rmSync(root, { recursive: true, force: true }); });
  writeFileSync(join(dir, '示例对象.md'), '---\nkind: person\ntarget: 示例对象\nidentities:\n  - qq-official:owner-account\nsessions:\n  - qq:c2c:owner-account\nupdated: 2026-12-15\nsources: []\n---\n', 'utf8');
  writeFileSync(join(dir, '老公.md'), '---\nkind: person\ntarget: 老公\nidentities:\n  - qq-official:sample-account\nsessions:\n  - qq:c2c:sample-account\nupdated: 2026-12-15\nsources: []\n---\n', 'utf8');
  const books = new RelationshipBookStore(root);
  const registry = makeRegistry(fakeLoop({ compact: [], reset: [], dream: 0 }), '', store, undefined, undefined, books);
  const ctx = { actor: 'agent' as const, origin: 'test', turn: 1, callId: 'c-bind' };
  assert.equal(books.findBySession(sid)?.file, '老公.md');

  const bound = await registry.run('session.bind', { sid, file: '示例对象.md' }, ctx);
  assert.equal(bound.ok, true, bound.summary);
  assert.match(bound.summary, /已把会话/u);
  assert.equal(books.findBySession(sid)?.file, '示例对象.md');
  assert.equal(existsSync(join(dir, '老公.md')), false, '被移空的旧本删掉');
  assert.equal(key, JSON.stringify(['qq-official', 'c2c', 'sample-account']));

  // 手工写回冲突内容：session.bind 的写入路径自己会清旧本，但下一次绑定/冲突校验按设计可修复
  writeFileSync(join(dir, '老公.md'), '---\nkind: person\ntarget: 老公\nidentities:\n  - qq-official:sample-account\nsessions:\n  - qq:c2c:sample-account\nupdated: 2026-12-15\nsources: []\n---\n', 'utf8');
  books.refresh();
  assert.ok(books.errors.some((line) => /冲突/u.test(line)));
  const repaired = await registry.run('session.bind', { sid, file: '示例对象' }, ctx);
  assert.equal(repaired.ok, true, repaired.summary);
  assert.equal(books.findBySession(sid)?.file, '示例对象.md');
  assert.equal(existsSync(join(dir, '老公.md')), false);

  const missing = await registry.run('session.bind', { sid, file: '不存在的本.md' }, ctx);
  assert.equal(missing.ok, false);
  assert.match(missing.summary, /找不到关系本/u);
});
