import { CommandArgsError, type CommandContext, type CommandDefinition, type CommandResult } from './registry.ts';
import { externalKey, type ExternalConversations } from '../channel/external-conversations.ts';
import type { ShortRefs, ShortRefScope } from '../channel/short-refs.ts';

type Obj = Record<string, unknown>;
type Target = { kind: string; chatId: string };
export interface ActionContext {
  target?: Target;
  context: CommandContext;
  // Recheck after async lookups, immediately before a platform side effect.
  authorize: (target: Target) => void;
}

export interface ChannelActions {
  unavailable?: ReadonlyMap<string,string>;
  channel: string;
  writes: readonly string[];
  /** 当前登录账号（有则参与短引用作用域校验）。 */
  account?: () => string | undefined;
  supports(id: string, kind?: string): boolean;
  execute(id: string, args: Obj, context: ActionContext): Promise<CommandResult>;
}

const text = (maxLength: number, description = '') => ({ type: 'string', maxLength, description });
const bool = { type: 'boolean' };
const number = (min: number, max: number, description = '') =>
  ({ type: 'integer', minimum: min, maximum: max, description });
const id = { ...number(1, Number.MAX_SAFE_INTEGER), type: ['integer','string'], maxLength: 256,
  description: '传群成员短引用 uN（read_channel member_ids=true 或群查询回执里取）或兼容的原始 member_openid / QQ 号；OneBot 也接受整数，框架会还原短引用为平台整数。跨群/跨账号/错类型会拒绝。' };
const sid = text(1200, '目标会话短引用 sN（取自会话清单/read_channel）；原始 sid 仍兼容');
const group = { sid };
const member = { ...group, user_id: id };
const message = { sid, message_id: {...id,minimum:-Number.MAX_SAFE_INTEGER,maxLength:1024,
  description:'传 read_channel 行尾 ·m 后的短消息引用 mN（原始 ID 仍兼容）；OneBot 也接受非零整数和短引用还原出的数字串'} };
const cursor = text(2048,'官机分页，续页传 next_cursor，首屏省略');
const file = { file: text(512, 'file 和 file_id 二选一'), file_id: text(512) };
const page = { offset: number(0, Number.MAX_SAFE_INTEGER, '从 0 开始'), limit: number(1, 50, '默认 20') };
const groupPage = {...group,cursor,limit:page.limit};
const request = { request: text(1024, '官机 group.review 传 group.requests 回执里的短申请引用 rN（原始编号仍兼容）；OneBot 从 contact.requests 取编号'), approve: bool };
interface Spec {
  name: string; scope: 'group' | 'c2c' | 'any' | 'channel'; label: string; fields: Obj; required: string[]; write: boolean;
}
const spec = (name: string, scope: Spec['scope'], write: boolean, label: string, fields: Obj = {}, required = Object.keys(fields)): Spec =>
  ({ name, scope, label, fields, required, write });
const catalog = [
  spec('channel.account', 'channel', false, '当前适配器账号'),
  spec('channel.status', 'channel', false, '在线状态'),
  spec('channel.version', 'channel', false, '协议端版本'),
  spec('contact.friends', 'channel', false, '好友列表',page,[]),
  spec('contact.groups', 'channel', false, '群列表',page,[]),
  spec('session.group', 'group', false, '群资料',{...group,no_cache:{...bool,description:'仅 OneBot'}},['sid']),
  spec('session.members', 'group', false, '群成员列表（官机内邀，仅用 cursor，OneBot 用 offset 和 limit）',{...group,...page,cursor},['sid']),
  spec('group.state', 'group', false, '机器人群角色、权限及消息开关',group),
  spec('group.announcements', 'group', false, '群公告与入群须知',groupPage,['sid']),
  spec('group.mutes', 'group', false, '群禁言规则和被禁言成员',{...group,...page},['sid']),
  spec('group.blacklist', 'group', false, '官机群黑名单（内邀）',groupPage,['sid']),
  spec('group.blacklistset', 'group', true, '增删群黑名单（加入时须已离群）',{...member,enable:bool}),
  spec('group.requests', 'group', false, '待审批的入群申请',groupPage,['sid']),
  spec('group.review', 'group', true, '审批入群申请（从 group.requests 同一条取短成员 uN 和短申请 rN）',{...member,request,approve:bool,reason:text(200,'仅拒绝时')},['sid','user_id','request','approve']),
  spec('session.member', 'group', false, '群成员资料',{...member,no_cache:{...bool,description:'仅 OneBot'}},Object.keys(member)),
  spec('message.get', 'any', false, '消息原文',message),
  spec('message.forward', 'channel', false, '合并转发',{id:text(512,'转发资源 ID'),...page},['id']),
  spec('message.image', 'channel', false, '图片信息',file,[]),
  spec('message.record', 'channel', false, '语音信息',{...file,out_format:{type:'string',enum:['mp3','amr','wma','m4a','spx','ogg','wav','flac']}},[]),
  spec('contact.requests', 'channel', false, '本次运行收到的申请（最近 100 条）',{...page},[]),
  spec('message.recall', 'any', true, '撤回消息',message),
  spec('group.kick', 'group', true, '移出群聊',{...member,reject_add_request:{...bool,description:"仅 OneBot"}},Object.keys(member)),
  spec('group.mute', 'group', true, '禁言或解禁',{...member,duration:number(0,2592000,'秒，0 解禁')}),
  spec('group.muteall', 'group', true, '全员禁言开关',{...group,enable:bool}),
  spec('group.admin', 'group', true, '授予或撤销管理员',{...member,enable:bool}),
  spec('group.card', 'group', true, '修改群名片',{...member,card:{...text(60,'空串清除'),minLength:0}}),
  spec('group.rename', 'group', true, '修改群名',{...group,group_name:text(60)}),
  spec('group.leave', 'group', true, '退出群聊',group),
  spec('group.title', 'group', true, '修改专属头衔',{...member,special_title:{...text(18,'空串清除'),minLength:0}}),
  spec('contact.friendrequest', 'channel', true, '处理好友申请',request),
  spec('contact.grouprequest', 'channel', true, '处理加群或邀请',{...request,reason:text(200)},Object.keys(request)),
  spec('qq.like', 'c2c', true, '好友点赞',{sid,times:number(1,10)},['sid']),
  spec('qq.sign', 'group', true, '群签到',group),
];

function invalid(message: string): never { throw new CommandArgsError(message); }
function check(def: Spec, args: Obj) {
  for (const [key, value] of Object.entries(args)) {
    const field = def.fields[key] as Obj;
    if (typeof value === 'number' && (!Number.isSafeInteger(value) ||
        value < Number(field['minimum']) || value > Number(field['maximum']))) invalid(key+' 超出范围');
    if (typeof value === 'string' && !value.trim() && key !== 'card' && key !== 'special_title') invalid(key+' 不能为空');
  }
  if (args['message_id'] === 0) invalid('message_id 不能为 0');
  if ('file' in def.fields && !!args['file'] === !!args['file_id']) invalid('file 和 file_id 必须且只能传一个');
}

function enabled(adapter: ChannelActions, spec: Spec) {
  return adapter.supports(spec.name) && (!spec.write || adapter.writes.includes(spec.name));
}

function proactiveAction(id: string) {
  return id === 'qq.like' || id === 'qq.sign';
}

export function sessionActions(
  providers: readonly ChannelActions[], channel: string, kind: string,
  policy: {blocked:boolean; proactive:boolean},
) {
  const adapter = providers.find(p => p.channel === channel);
  if (!adapter || policy.blocked) return [];
  return catalog.filter(spec => (spec.scope === 'any' || spec.scope === kind) && adapter.supports(spec.name,kind)
    && enabled(adapter,spec) && (policy.proactive || !proactiveAction(spec.name))).map(spec => spec.name);
}

export function channelCommands(
  providers: readonly ChannelActions[],
  store: Pick<ExternalConversations, 'policy'>,
  resolve: (sid: string) => Promise<Target & {channel: string}>,
  shortRefs: ShortRefs | null = null,
): CommandDefinition[] {
  const commands: CommandDefinition[] = [];
  for (const spec of catalog) {
    const id = spec.name;
    const available = providers.filter(p => enabled(p,spec));
    if (!available.length) continue;
    const names = available.map(p => p.channel);
    const scoped = spec.scope !== 'channel';
    const fields = scoped ? spec.fields : {
      ...spec.fields, channel: { type: 'string', enum: names, description: '仅一个适配器时可省略' },
    };
    const required = !scoped && available.length > 1 ? [...spec.required, 'channel'] : spec.required;
    const group = id.split('.')[0]!;
    commands.push({
      id, group, slash: '/' + id.replace('.', ' '), summary: spec.label,
      usage: id + ' ' + required.join(' ') + '（支持 ' + names.join('、') + '）',
      timing:'immediate', agent:'allow', effect: spec.write ? 'destructive' : 'read',
      args:{type:'object', properties:fields, required, additionalProperties:false},
      async handler(args, context) {
        context.signal?.throwIfAborted();
        const started = Date.now();
        const {channel, sid, ...params} = args;
        check(spec,params);
        const target = scoped ? await resolve(String(sid)) : undefined;
        context.signal?.throwIfAborted();
        if (target && target.kind !== 'group' && target.kind !== 'c2c') invalid('不支持此会话类型');
        if (target && spec.scope !== 'any' && target.kind !== spec.scope)
          invalid('会话类型不匹配，需要 ' + spec.scope);
        const name = target?.channel ?? channel ?? names[0];
        const adapter = available.find(p => p.channel === name);
        const reason = providers.find(p => p.channel === name)?.unavailable?.get(id);
        if (!adapter && reason) return {ok:false,summary:reason,errorCode:'command-disabled'};
        if (!adapter || !adapter.supports(id,target?.kind)) invalid('该会话的适配器不支持或未授权 ' + id);
        const authorize = (t: Target) => {
          context.signal?.throwIfAborted();
          if (Date.now() - started >= 19_000) invalid('群操作准备超时，已停止发起请求');
          const policy = store.policy(externalKey(adapter.channel,t.kind,t.chatId));
          if (policy.blocked) invalid('目标会话已拉黑，操作已拒绝');
          if (!policy.proactive && proactiveAction(id))
            invalid('该会话禁止主动联系');
        };
        if (target) authorize(target);
        let rawParams = params;
        if (shortRefs !== null && target) {
          const account = adapter.account?.();
          const scope: ShortRefScope = {
            channel: adapter.channel, chatType: target.kind, chatId: target.chatId,
            ...(account === undefined || account === '' ? {} : { account }),
          };
          rawParams = { ...params };
          if (typeof params['user_id'] === 'string') {
            const member = shortRefs.resolveMember(params['user_id'], scope);
            if (!member.ok) invalid(member.reason);
            rawParams['user_id'] = member.raw;
          }
          if (typeof params['message_id'] === 'string') {
            const message = shortRefs.resolveMessage(params['message_id'], scope);
            if (!message.ok) invalid(message.reason);
            rawParams['message_id'] = message.raw;
          }
          if (typeof params['request'] === 'string') {
            const request = shortRefs.resolveRequest(params['request'], scope);
            if (!request.ok) invalid(request.reason);
            if (id === 'group.review' && request.record?.memberRaw !== undefined
              && rawParams['user_id'] !== undefined
              && rawParams['user_id'] !== request.record.memberRaw) {
              invalid(`短申请引用 ${params['request']} 不属于成员 ${String(params['user_id'])}，已拒绝审批。`);
            }
            rawParams['request'] = request.raw;
          }
        }
        return adapter.execute(id,rawParams,{context,authorize,...(target ? {target} : {})});
      },
    });
  }
  return commands;
}
