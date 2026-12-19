import test from 'node:test';
import assert from 'node:assert/strict';
import { CommandRegistry } from '../src/commands/registry.ts';
import { oneBotActions } from '../src/channel/onebot-actions.ts';
import { channelCommands } from '../src/commands/channel-actions.ts';

test('统一命令只注册白名单写操作、分页脱敏、申请按账号一次性处理', async () => {
  const reg = new CommandRegistry();
  let account='12345';
  const calls: unknown[] = [];
  const port: Parameters<typeof oneBotActions>[0] = {
    name:'onebot',
    selfIds:()=>[account],
    async callAction(action,params) {
      calls.push([action,params]);
      return {ok:true,retcode:0,data:null,rows:[{nickname:'A',token:'SECRET'},{nickname:'B'}]};
    },
  };
  const adapter = oneBotActions(port,['*','qq.friendrequest','group.mute'],()=>{});
  let blocked = false;
  for (const def of channelCommands([adapter],{policy:()=>({
    blocked,blockedBy:null,proactive:true,reply:'legacy',relationship:true,overrides:{},adapter:{},
  })},async()=>assert.fail())) reg.register(def);
  const run = (id:string,args={}) => reg.run(id,args,{actor:'agent',origin:'test'});
  assert.equal(reg.get('group.kick'),null);
  assert.equal(reg.get('qq.mute'),null);
  assert.ok(reg.get('group.mute'));
  assert.equal(reg.get('qq.cookies'),null);
  assert.equal((await run('group.mute',{sid:'onebot:group:10',user_id:3,duration:-1})).ok,false);
  assert.equal((await run('contact.friends',{limit:51})).ok,false);
  const list = await run('/contact friends',{limit:1});
  assert.match(list.summary,/offset=1/);
  assert.doesNotMatch(list.summary,/SECRET|nickname":"B/);
  assert.deepEqual(calls,[['get_friend_list',{}]]);
  const event = {request_type:'friend',user_id:44,flag:'SECRET',self_id:12345};
  port.onRequest!(event);
  port.onRequest!(event);
  const inbox = (await run('contact.requests')).summary;
  assert.doesNotMatch(inbox,/SECRET/);
  assert.match(inbox,/共 1 条/);
  const request = JSON.parse(inbox.split('\n')[1]!).request;
  const approve=()=>run('contact.friendrequest',{request,approve:true});
  account='67890';
  assert.equal((await approve()).ok,false);
  account='12345';
  blocked=true;
  assert.equal((await approve()).ok,false);
  blocked=false;
  assert.equal((await approve()).ok,true);
  port.onRequest!(event);
  assert.match((await run('contact.requests')).summary,/共 0 条/);
  assert.equal((await approve()).ok,false);
  assert.deepEqual(calls.slice(1),[['set_friend_add_request',{flag:'SECRET',approve:true}]]);
});
