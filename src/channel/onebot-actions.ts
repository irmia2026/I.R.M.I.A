import { randomUUID } from 'node:crypto';
import type { ChannelActions } from '../commands/channel-actions.ts';
import { CommandArgsError } from '../commands/registry.ts';
import type { OneBotChannel } from './onebot.ts';
import { recordSelfAction } from './self-action.ts';

type Obj = Record<string, unknown>;
type Port = Pick<OneBotChannel, 'name' | 'callAction' | 'selfIds' | 'onRequest'>;
type Emit = Parameters<typeof recordSelfAction>[1];

const actions: Record<string,string> = {
  'channel.account': 'get_login_info',
  'channel.status': 'get_status',
  'channel.version': 'get_version_info',
  'contact.friends': 'get_friend_list',
  'contact.groups': 'get_group_list',
  'session.group': 'get_group_info',
  'session.members': 'get_group_member_list',
  'session.member': 'get_group_member_info',
  'message.get': 'get_msg',
  'message.forward': 'get_forward_msg',
  'message.image': 'get_image',
  'message.record': 'get_record',
  'contact.requests': 'get_requests',
  'message.recall': 'delete_msg',
  'group.kick': 'set_group_kick',
  'group.mute': 'set_group_ban',
  'group.muteall': 'set_group_whole_ban',
  'group.admin': 'set_group_admin',
  'group.card': 'set_group_card',
  'group.rename': 'set_group_name',
  'group.leave': 'set_group_leave',
  'group.title': 'set_group_special_title',
  'contact.friendrequest': 'set_friend_add_request',
  'contact.grouprequest': 'set_group_add_request',
  'qq.like': 'send_like',
  'qq.sign': 'set_group_sign',
};

function invalid(message: string): never { throw new CommandArgsError(message); }

// 列表在本机分页。媒体字节、协议端凭据和原始申请句柄不进模型回执。
function format(value: unknown, offset: number, limit: number): string {
  const clean = (v: unknown) => JSON.stringify(v,(key,item:unknown)=>{
    if (/cookie|token|secret|password|base64|^flag$/i.test(key)) return undefined;
    if (typeof item === 'string') return /base64:\/\/|^data:.*;base64,/i.test(item) ? '[媒体]' : item.slice(0,3000);
    return item;
  });
  if (!Array.isArray(value)) return clean(value).slice(0,6000);
  const lines: string[] = [];
  let next = offset;
  for (const row of value.slice(offset,offset+limit)) {
    const line = clean(row);
    if (lines.length && lines.join('\n').length + line.length > 5700) break;
    lines.push(line.length > 5700 ? line.slice(0,5700)+'…' : line);
    next++;
  }
  return ['共 '+value.length+' 条'+(next<value.length?'，继续用 offset='+next:''),...lines].join('\n');
}


function numeric(value: unknown): number {
  if (!/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) invalid('无效的 OneBot 会话号');
  return Number(value);
}

function messagePeer(data: Obj, account: string): string {
  if (data['message_type'] === 'group') return 'group:' + numeric(data['group_id']);
  if (data['message_type'] !== 'private') invalid('无法核实消息类型');
  const sender = String(numeric(data['user_id']));
  return 'c2c:' + (sender === account ? numeric(data['target_id']) : sender);
}

export function oneBotActions(channel: Port, writes: readonly string[], emit: Emit): ChannelActions {
  const inbox = new Map<string,{flag:string; account:string; type:string; sub:string; info:Obj}>();
  const consumed = new Set<string>();
  channel.onRequest = event => {
    const type = String(event['request_type']);
    const sub = String(event['sub_type'] ?? '');
    const account = String(event['self_id'] ?? '');
    const flag = event['flag'];
    if (!account || typeof flag !== 'string' || !flag || (type!=='friend' && type!=='group') ||
        (type==='group' && !['invite','add'].includes(sub))) return;
    if (consumed.has(JSON.stringify([account,type,flag]))) return;
    for (const r of inbox.values()) if (r.account===account && r.type===type && r.flag===flag) return;
    if (inbox.size>=100) inbox.delete(inbox.keys().next().value!);
    const request = randomUUID();
    inbox.set(request,{account,flag,type,sub,info:{request,type,sub,user_id:event['user_id'],group_id:event['group_id'],comment:event['comment']}});
  };

  // Only migrate the explicit names from the experimental qq.* allowlist.
  const allowed = Object.keys(actions).filter(id => writes.includes(id) || writes.includes('qq.' + id.split('.')[1]));
  return {
    channel: channel.name,
    account: () => channel.selfIds()[0],
    writes: allowed,
    supports: id => Object.hasOwn(actions,id),
    async execute(id,args,{target,authorize,context}) {
      if (!Object.hasOwn(actions,id)) invalid('未知指令');
      const api = actions[id]!;
      const write = !api.startsWith('get_');
      if (write && !allowed.includes(id)) invalid('未授权指令');
      const {offset=0,limit=20,request,...params} = args;
      if ('cursor' in params) invalid('OneBot 翻页请用 offset');
      for (const key of ['user_id','message_id']) {
        // 短引用在命令层解析回的是原始标识的字符串形态（uN / mN）；OneBot 动作要求 JSON 整数。
        if (typeof params[key] === 'string' && /^-?\d+$/u.test(params[key].trim())) {
          const numericValue = Number(params[key].trim());
          if (Number.isSafeInteger(numericValue)) params[key] = numericValue;
        }
        if (key in params && typeof params[key] !== 'number') invalid('OneBot 的 '+key+' 必须是整数');
      }
      const account = channel.selfIds()[0];
      if (write && !account) invalid('尚未确认当前账号');
      if (id === 'contact.requests') {
        const list = [...inbox.values()].filter(r=>r.account===account).map(r=>r.info);
        return {ok:true,summary:format(list,Number(offset),Number(limit))};
      }
      if (typeof request === 'string') {
        const r = inbox.get(request);
        if (!r || r.account!==account || id!=='contact.'+r.type+'request') invalid('申请无效或账号已变化，请重新查 contact.requests');
        authorize({kind:'c2c',chatId:String(numeric(r.info['user_id']))});
        if (r.type === 'group') {
          authorize({kind:'group',chatId:String(numeric(r.info['group_id']))});
          params['sub_type'] = r.sub;
        }
        params['flag'] = r.flag;
        inbox.delete(request);
        if (consumed.size >= 100) consumed.delete(consumed.values().next().value!);
        consumed.add(JSON.stringify([r.account,r.type,r.flag]));
      }
      const lookup = id === 'message.get' || id === 'message.recall';
      if (lookup) {
        if (!target || !account) invalid('无法确认消息所属会话');
        const result = await channel.callAction('get_msg',params);
        if (!result.ok || result.retcode !== 0 || !result.data ||
            String(result.data['message_id']) !== String(params['message_id']) ||
            messagePeer(result.data,account) !== target.kind+':'+target.chatId ||
            channel.selfIds()[0] !== account) invalid('无法核实消息属于当前账号和会话');
        authorize(target);
        if (!write) return {ok:true,summary:format(result.data,0,1)};
      } else if (target) {
        params[target.kind === 'group' ? 'group_id' : 'user_id'] = numeric(target.chatId);
      }
      const result = await channel.callAction(api,params);
      if (result.ok && result.retcode!==0) return {ok:true,summary:'协议端已受理，结果待确认，请勿重复执行'};
      if (write) recordSelfAction({
        server:'onebot-command',tool:api,
        args:lookup && target?.kind === 'group' ? {...params,group_id:target.chatId} : params,
        status:result.ok?'ok':'error',
        content:result.ok?'':('retcode='+result.retcode),isError:!result.ok,
        ...(context.turn===undefined?{}:{turn:context.turn}),...(context.callId?{callId:context.callId}:{})
      },emit);
      if (!result.ok) return {ok:false,errorCode:'onebot-'+result.klass,summary:id+' '+(result.retcode===null?
        (result.klass==='offline'?'未连接':'结果未知，请先核实再操作'):'失败，retcode='+result.retcode)};
      if (write) return {ok:true,summary:id+' 成功'};
      const value=result.rows ?? (id==='message.forward'?result.data?.['messages']??result.data:result.data);
      if (value==null) return {ok:false,summary:'协议端未返回数据',errorCode:'onebot-empty'};
      return {ok:true,summary:format(value,Number(offset),Number(limit))};
    },
  };
}
