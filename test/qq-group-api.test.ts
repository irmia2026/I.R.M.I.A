import test from 'node:test';
import assert from 'node:assert/strict';
import { QqOfficialChannel, officialGroupNotice, type HttpJsonRequest } from '../src/channel/qq-official.ts';
import { officialActions } from '../src/channel/qq-official-actions.ts';
import { channelCommands } from '../src/commands/channel-actions.ts';
import { CommandRegistry } from '../src/commands/registry.ts';
import { noticeLineText } from '../src/channel/self-identity.ts';

const grants = ['group.kick','group.mute','message.recall','group.blacklistset','group.review'];
function fixture(writes?: string[]) {
  let blocked = false;
  const calls:HttpJsonRequest[] = [];
  const events:unknown[] = [];
  const replies:unknown[] = [];
  let onToken = () => {};
  const channel = new QqOfficialChannel({
    appId:'APP',clientSecret:'TEST',apiBase:'https://example.invalid/',
    http:async req => {
      if (req.url.endsWith('getAppAccessToken')) {
        onToken();
        return {status:200,text:'',body:{access_token:'abc',expires_in:'7200'}};
      }
      assert.equal(req.headers?.['authorization'],'QQBot abc');
      calls.push(req);
      const body=replies.shift() ?? null;
      return {status:200,text:body===null?'':JSON.stringify(body),body};
    },
  });
  const adapter=officialActions(channel,writes,(type,data)=>events.push({type,data}));
  const registry=new CommandRegistry();
  for (const def of channelCommands([adapter],{policy:()=>({blocked,blockedBy:null,proactive:true,
    reply:'legacy',relationship:true,overrides:{},adapter:{}})},async sid=>({
      channel:'qq-official',kind:sid.includes(':group:')?'group':'c2c',chatId:'GROUP',
    }))) registry.register(def);
  const run=(id:string,args={})=>registry.run(id,{sid:'qq:group:GROUP',...args},{actor:'agent',origin:'test'});
  return {registry,calls,events,replies,run,blockOnToken(){onToken=()=>{blocked=true;};}};
}

test('官机默认开放五项管理操作，显式列表保留用户选择',()=>{
  const defaults=fixture().registry;
  const limited=fixture(['group.mute']).registry;
  for (const id of grants) {
    assert.ok(defaults.get(id),id);
    assert.equal(!!limited.get(id),id==='group.mute',id);
  }
});

test('官机查询和翻页：仅转发适用的参数，OpenID 保留字符串',async()=>{
  const {run,replies,calls,registry}=fixture([]);
  assert.equal(registry.get('group.kick'),null);
  assert.equal(registry.get('group.muteall'),null);
  for(const [id,path,args] of [
    ['group.state','bot_state',{}],['session.group','info',{}],
    ['session.members','members?cursor=a%2Bb',{cursor:'a+b'}],
    ['session.member','members/001A',{user_id:'001A'}],
    ['group.blacklist','member_blacklist',{}],['group.requests','join_request_list?limit=3',{limit:3}],
    ['group.announcements','announces',{}],['group.mutes','restrict_chat_setting',{offset:1}],
  ] as const) {
    replies.push({members:[1,2],next_cursor:'next'});
    const result=await run(id,args);
    assert.ok(result.ok,result.summary);
    assert.equal(calls.at(-1)?.url,'https://example.invalid/v2/groups/GROUP/'+path);
    assert.equal(calls.at(-1)?.method,'GET');
    assert.match(result.summary,/next_cursor/);
  }
  assert.equal((await run('session.member',{user_id:123})).ok,false);
  assert.equal((await run('session.member',{user_id:'..'})).ok,false);
  assert.equal(calls.length,8);
});

test('官机禁言增改解，群操作回执进入 qq 命名空间',async()=>{
  const {run,calls,replies,events}=fixture();
  for(const op of ['add','update','del']) {
    const duration=op==='del'?0:60;
    if(duration) replies.push({members:op==='add'?[]:[{member_openid:'ABC'}]});
    const result=await run('group.mute',{user_id:'ABC',duration});
    assert.ok(result.ok,result.summary);
    const req=calls.at(-1)!;
    assert.equal(req.method,'POST');
    const row=(req.jsonBody as any).members[0];
    assert.equal(row.op,op);
    assert.equal(row.member_openid,'ABC');
    if(duration) assert.ok(Date.parse(row.mute_expire_at)>Date.now());
    else assert.equal(row.mute_expire_at,'');
  }
  assert.equal(calls.length,5);
  assert.equal(events.length,3);
  assert.match(JSON.stringify(events),/qq:group:GROUP/);
  assert.equal((await run('group.mute',{user_id:'ABC',duration:2592001})).ok,false);
});

test('群移除、审批、黑名单与撤回，错误码和部分失败不报成功',async()=>{
  const {run,calls,replies,events}=fixture();
  replies.push({remove_members_result:'success'},{code:40103012},{fail_openids:['A']},{fail_openids:[]});
  assert.ok((await run('group.kick',{user_id:'A'})).ok);
  assert.deepEqual(calls[0]?.jsonBody,{member_openids:['A']});
  assert.match((await run('group.kick',{user_id:'A'})).summary,/群主未授权/);
  assert.equal((await run('group.blacklistset',{user_id:'A',enable:true})).ok,false);
  assert.ok((await run('group.blacklistset',{user_id:'A',enable:false})).ok);
  assert.ok((await run('group.review',{user_id:'B',request:'opaque',approve:false,reason:'no'})).ok);
  assert.deepEqual(calls.at(-1)?.jsonBody,{op:'decline',join_request_id:'opaque',reject_reason:'no'});
  assert.doesNotMatch(JSON.stringify(events),/opaque/);
  assert.ok((await run('message.recall',{message_id:'ROBOT1.0_+/='})).ok);
  assert.equal(calls.at(-1)?.method,'DELETE');
  assert.equal(calls.at(-1)?.url,'https://example.invalid/v2/groups/GROUP/messages/ROBOT1.0_%2B%2F%3D');
  replies.push({code:40064004});
  assert.match((await run('message.recall',{message_id:'MSG'})).summary,/两分钟/);
  assert.equal((await run('message.recall',{sid:'qq:c2c:A',message_id:'MSG'})).ok,false);
  assert.equal(calls.length,7);
});

test('获取凭证期间被拉黑不再执行群操作',async()=>{
  const f=fixture();
  f.blockOnToken();
  assert.equal((await f.run('group.kick',{user_id:'ABC'})).ok,false);
  assert.equal(f.calls.length,0);
});

test('群事件归一并省略申请凭据',()=>{
  const data={group_openid:'G',member_openid:'A',join_request_id:'SECRET',changes:[{permission:'remove_member',enabled:true}]};
  const notice=officialGroupNotice('GROUP_BOT_PERMISSION_CHANGE',data)!;
  assert.match(noticeLineText(notice,id=>id,new Set())!,/移除成员已开启/);
  assert.doesNotMatch(JSON.stringify(officialGroupNotice('GROUP_JOIN_REQUEST',data)),/SECRET/);
  assert.equal(officialGroupNotice('GROUP_MESSAGE_CREATE',data),null);
});
