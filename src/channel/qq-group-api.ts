import type { QqOfficialChannel } from './qq-official.ts';
import type { ActionContext } from '../commands/channel-actions.ts';
import type { CommandResult } from '../commands/registry.ts';
import { recordSelfAction } from './self-action.ts';
import type { ShortRefs } from './short-refs.ts';

type Obj = Record<string,unknown>;
type Request = QqOfficialChannel['requestGroup'];
type Emit = Parameters<typeof recordSelfAction>[1];

const reads: Record<string,string> = {
  'session.group':'info', 'session.members':'members', 'session.member':'members/',
  'group.state':'bot_state', 'group.announcements':'announces', 'group.mutes':'restrict_chat_setting',
  'group.blacklist':'member_blacklist', 'group.requests':'join_request_list',
};
const writes: Record<string,string> = {
  'group.mute':'set_group_ban', 'group.kick':'set_group_kick', 'message.recall':'delete_msg',
  'group.blacklistset':'group_blacklist', 'group.review':'group_review',
};
const errors: Record<string,string> = {
  '11253':'应用未获该接口白名单权限', '40103011':'机器人管理端未开启移除成员',
  '40103012':'群主未授权移除成员', '40062003':'无撤回权限，请检查群角色和群主授权',
  '40064004':'已超出两分钟撤回时限', '40064009':'其他成员已撤回', '40064010':'机器人已撤回',
  '401':'凭证失效', '403':'平台拒绝，请检查接口权限和群角色', '429':'触发平台限频',
};
const failure = (summary:string,errorCode='qq-group'): CommandResult => ({ok:false,summary,errorCode});
const object = (v:unknown): Obj => v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {};
const pathId = (v:unknown): v is string =>
  typeof v === 'string' && v !== '.' && v !== '..' && /^[a-zA-Z0-9._~+/=-]+$/.test(v);

export function disabledGroupActions(grants: readonly string[]) {
  const labels: Record<keyof typeof writes, string> = {
    'group.mute':'禁言与解禁', 'group.kick':'移除成员', 'group.review':'审批入群申请',
    'group.blacklistset':'修改 QQ 群黑名单', 'message.recall':'撤回群消息',
  };
  const reasons = new Map<string,string>();
  for (const id of Object.keys(writes)) {
    if (!grants.includes(id)) reasons.set(id,
      `QQ 官机的 ${id} 未获本地授权。请用户在「消息适配器 → QQ 官方 → 通道配置 → 群管理」勾选「${labels[id]}」，保存并重启。平台权限另查 group.state。请勿自行改配置或改用脚本绕过授权。`);
  }
  return reasons;
}

export function hasGroupAction(id:string, grants:readonly string[]) {
  return Object.hasOwn(reads,id) || (Object.hasOwn(writes,id) && grants.includes(id));
}

/** 只改写给模型看的查询数据；真实平台请求、内部判断和审计参数都保留原值。 */
function shortGroupData(value: unknown, refs: ShortRefs, channel: string, account: string | undefined,
  chatId: string): unknown {
  const base = { channel, chatType: 'group', chatId, ...(account === undefined || account === '' ? {} : { account }) };
  if (Array.isArray(value)) return value.map(item => shortGroupData(item, refs, channel, account, chatId));
  if (value === null || typeof value !== 'object') return value;
  const input = value as Obj;
  const memberRaw = [input['member_openid'], input['user_openid']]
    .find((v): v is string => typeof v === 'string' && v !== '');
  const out: Obj = {};
  for (const [key, rawValue] of Object.entries(input)) {
    if ((key === 'member_openid' || key === 'user_openid') && typeof rawValue === 'string' && rawValue !== '') {
      out[key] = refs.registerMember({ ...base, raw: rawValue });
    } else if (key === 'join_request_id' && (typeof rawValue === 'string' || typeof rawValue === 'number')
      && String(rawValue) !== '') {
      out[key] = refs.registerRequest({
        ...base, raw: String(rawValue),
        ...(memberRaw === undefined ? {} : { memberRaw }),
      });
    } else if (key === 'message_id' && typeof rawValue === 'string' && rawValue !== '') {
      out[key] = refs.registerMessage({ ...base, raw: rawValue });
    } else if (key === 'group_openid' && rawValue === chatId) {
      out[key] = refs.registerSession(base);
    } else if (key === 'fail_openids' && Array.isArray(rawValue)) {
      out[key] = rawValue.map(item => typeof item === 'string' && item !== ''
        ? refs.registerMember({ ...base, raw: item }) : item);
    } else {
      out[key] = shortGroupData(rawValue, refs, channel, account, chatId);
    }
  }
  return out;
}

// Only group-scoped APIs. Keep raw HTTP responses and auth errors out of tool history.
export async function runGroupAction(
  request:Request, id:string, args:Obj, ctx:ActionContext, emit:Emit,
  shortRefs: ShortRefs | null = null, channel: string | undefined = undefined,
  account: string | undefined = undefined,
): Promise<CommandResult> {
  const {target,authorize,context} = ctx;
  if (!target || target.kind !== 'group' || !pathId(target.chatId))
    return failure('需要有效的官机群会话');
  const member = args['user_id'];
  if (member !== undefined && !pathId(member)) return failure('请传群成员 member_openid 字符串');
  if ((args['offset'] !== undefined && id !== 'group.mutes') || args['no_cache'] !== undefined || args['reject_add_request'] !== undefined)
    return failure('官机不接受 offset、no_cache 或 reject_add_request。翻页用 cursor，拉黑须单独操作。');
  const deadline = Date.now()+17_000;
  const check = () => {
    authorize(target);
    if (Date.now() > deadline-6000) throw new Error('timeout');
  };
  async function call(path:string, method:'GET'|'POST'|'DELETE'='GET', body?:Obj) {
    const response = await request(target!.chatId,path,method,body,check);
    const data = object(response.body);
    const code = String(data['code'] ?? 0);
    if (response.status < 200 || response.status >= 300 || code !== '0') {
      const key = code !== '0' && /^\d{1,10}$/.test(code) ? code : String(response.status);
      return {error:failure((errors[key] ?? errors[String(response.status)] ?? '平台拒绝请求')+'（'+key+'）','qq-'+key)};
    }
    if (response.text.trim() && (response.body === null || typeof response.body !== 'object' || Array.isArray(response.body)))
      return {error:failure('平台响应异常，请先核实结果')};
    return {data};
  }

  let attempted = false;
  const audit = (ok:boolean,detail:string) => {
    recordSelfAction({
      server:'qq-official-command', tool:writes[id]!, status:ok?'ok':'error',
      args:{group_id:target.chatId,user_id:member,duration:args['duration'],enable:args['enable'],approve:args['approve']},
      isError:!ok,content:detail,
      ...(context.turn===undefined?{}:{turn:context.turn}),...(context.callId?{callId:context.callId}:{}),
    },emit);
  };
  try {
    if (Object.hasOwn(reads,id)) {
      let path = reads[id]!;
      if (id==='session.member') path += encodeURIComponent(String(member));
      const query = new URLSearchParams();
      if (args['cursor']) query.set('cursor',String(args['cursor']));
      if (id==='session.members' && args['limit'] !== undefined) return failure('官机成员列表固定每页最多 30 人，仅传 cursor');
      if (args['limit'] && id!=='group.mutes') query.set('limit',String(args['limit']));
      const res = await call(path+(query.size?'?'+query.toString():''));
      if (res.error) return res.error;
      authorize(target);
      let data = res.data;
      if (!Object.keys(data).length) return failure('平台未返回查询数据');
      if (id==='group.mutes' && Array.isArray(data['members'])) {
        const start = Number(args['offset'] ?? 0), end = start + Number(args['limit'] ?? 20);
        if (end < data['members'].length) data['next_offset'] = end;
        data['members'] = data['members'].slice(start,end);
      }
      if (shortRefs !== null && channel !== undefined) {
        data = shortGroupData(data, shortRefs, channel, account, target!.chatId) as Obj;
      }
      // Never truncate a page silently, especially the cursor or application IDs.
      const summary = JSON.stringify(data);
      if (summary.length > 14000) return failure('本页内容过长，请减小 limit 后重试');
      return {ok:true,summary};
    }

    let path:string, body:Obj|undefined;
    switch(id) {
      case 'group.mute': {
        path='restrict_chat_setting';
        const seconds = Number(args['duration']);
        let op='del';
        if (seconds>0) {
          const current = await call(path);
          if (current.error) return current.error;
          const list = current.data['members'];
          if (!Array.isArray(list)) return failure('无法确认当前禁言状态');
          op=list.some(row=>object(row)['member_openid']===member)?'update':'add';
        }
        body={members:[{op,member_openid:member,mute_expire_at:seconds?new Date(Date.now()+seconds*1000).toISOString():''}]};
        break;
      }
      case 'group.kick':
        path='batch_remove_members';
        body={member_openids:[member]};
        break;
      case 'group.blacklistset':
        path='member_blacklist';
        body={op:args['enable']?'add':'del',member_openids:[member]};
        break;
      case 'group.review':
        if (args['approve'] && args['reason']) return failure('仅拒绝申请时可给 reason');
        path='approval_join_request/'+encodeURIComponent(String(member));
        body={op:args['approve']?'approve':'decline',join_request_id:args['request'],
          ...(args['reason']?{reject_reason:args['reason']}:{})};
        break;
      case 'message.recall':
        if (!pathId(args['message_id'])) return failure('请传原始官机消息 ID 字符串');
        path='messages/'+encodeURIComponent(args['message_id']);
        break;
      default: return failure('未知群管理动作');
    }
    check();
    attempted=true;
    const result = await call(path,id==='message.recall'?'DELETE':'POST',body);
    let error = result.error;
    if (!error && id==='group.kick' && result.data?.['remove_members_result'] !== 'success')
      error=failure('平台未确认移除成功，请核实成员列表');
    if (!error && id==='group.blacklistset') {
      const failed = result.data?.['fail_openids'];
      if (!Array.isArray(failed) || failed.length) error=failure('平台未确认黑名单操作成功，请核实');
    }
    attempted=false;
    audit(!error,error?.summary ?? '');
    return error ?? {ok:true,summary:id+' 成功'};
  } catch {
    if (attempted) audit(false,'未获成功确认');
    return failure(attempted?'操作未获确认，请核查权限、会话状态和结果，勿重复执行':'请求未完成，请检查连接、凭证及会话策略');
  }
}
