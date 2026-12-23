/**
 * 第一批统一框架指令（2026-12-15）。
 *
 * 只做“她已经能用通用工具做到、但人类操作只有 Web/slash 入口”的那批；
 * 已有工具覆盖的 speak/timer/todo/文件/记忆读取不在这里重复。
 *
 * 开放权限（agent=allow）：compact / reset / dream / status /
 * session.list / session.show / session.bind / session.block / session.unblock / session.setting。
 * identity / delete / warn-exempt / stop / 配置类不在第一批。
 */
import type { CommandDefinition, CommandResult } from './registry.ts';
import { CommandRegistry } from './registry.ts';
import { channelCommands, sessionActions, type ChannelActions } from './channel-actions.ts';
import {
  externalAddress, externalKey, type ExternalConversations,
} from '../channel/external-conversations.ts';
import { channelForNamespace, normalizeSid, parseSid, sidOf } from '../channel/sessions.ts';
import { identityOf, type RelationshipBook, type RelationshipBookStore } from '../persona/relationship-book.ts';
import type { ShortRefs } from '../channel/short-refs.ts';

export const MAX_AGENT_HANDOFF_CHARS = 4000;

/** RealLoop 为这批命令提供的那几个最小接口（避免 commands 包反向依赖 runtime 大模块） */
export interface AgentCommandLoop {
  enqueueAgentCompact(input: { handoff?: string; reason?: string }): void;
  enqueueAgentReset(input: { reason?: string }): void;
  enqueueAgentDream(): { seq: number; queued: boolean };
}

export interface UnifiedCommandOptions {
  stopJob?: (jobId: string) => boolean;
  adapters?: readonly ChannelActions[];
  shortRefs?: ShortRefs;
  shortRefAccount?: (channel: string) => string | undefined;
  getLoop: () => AgentCommandLoop | null;
  getStatus: () => Promise<string> | string;
  external?: ExternalConversations;
  relationshipBooks?: RelationshipBookStore;
  /** `/restart` 的执行口（main 注入；只重启后端，走与人类按钮同一份 performRestart）。 */
  restart?: (input: { reason?: string }) => Promise<CommandResult>;
  /** 拉黑成功后的会话级通知（只发往被拉黑会话本身；失败不回滚拉黑）。 */
  notifyBlocked?: (input: {
    sid: string; actor: 'owner' | 'agent'; channel?: string; chatType?: string; chatId?: string;
  }) => Promise<unknown>;
}

const STRING = { type: 'string' } as const;

function bookSummary(book: RelationshipBook | null, legacy = false): string {
  if (book === null) return legacy ? '关系本：旧事件本（待迁移）' : '无关系本';
  const limit = book.meta.kind === 'person' ? 300 : 500;
  return `关系本：${book.meta.target}（${book.meta.kind === 'person' ? '个人' : '群'}，${book.totalChars}/${limit} 字；${book.file}）`;
}

async function resolveSession(
  store: ExternalConversations, rawSid: string,
  refs: ShortRefs | null = null,
  accountOf: ((channel: string) => string | undefined) | null = null,
): Promise<{
  key: string;
  sid: string;
  displaySid: string;
  entry: Awaited<ReturnType<ExternalConversations['directory']>>[number];
  name: string;
}> {
  const raw = rawSid.trim();
  if (raw === '') throw new Error('缺少 sid（外部会话的 sid，形如 qq:c2c:<id>；先用 session.list 看）');
  if (refs !== null && /^s[1-9]\d*$/u.test(raw)) {
    const found = refs.resolveSession(raw);
    if (!found.ok) throw new Error(found.reason);
    const directory = await store.directory();
    const key = externalKey(found.channel, found.chatType, found.chatId);
    const entry = directory.find((item) => item.key === key);
    if (entry === undefined) throw new Error(`会话引用 ${raw} 已失效（会话不存在或被删除），请重新 session.list。`);
    const sid = sidOf(entry.channel, entry.kind, entry.chatId);
    const resolvedName = (store.binding(key)?.name ?? entry.name ?? '').trim();
    return { key, sid, displaySid: raw, entry, name: resolvedName === '' ? raw : resolvedName };
  }
  let key: string | null = null;
  if (externalAddress(raw) !== null) key = raw;
  else {
    const parsed = parseSid(raw);
    if (parsed !== null && (parsed.namespace === 'qq' || parsed.namespace === 'onebot')) {
      key = externalKey(channelForNamespace(parsed.namespace), parsed.chatType, parsed.chatId);
    }
  }
  if (key === null) throw new Error(`无效的会话 sid：${rawSid}。先用 session.list 看可用的 sid。`);
  const directory = await store.directory();
  if (externalAddress(raw) === null) {
    const normalized = normalizeSid(raw);
    const matches = directory.filter(item => sidOf(item.channel,item.kind,item.chatId) === normalized);
    if (matches.length > 1) throw new Error('多个通道共用此 sid，无法唯一确定会话，请用 session.list 中的完整标识');
    if (matches[0] && matches[0].key !== key) throw new Error('此通道需要使用 session.list 中的完整标识');
  }
  const entry = directory.find((item) => item.key === key);
  if (entry === undefined) throw new Error(`找不到会话 ${rawSid}（可能已删除或还没有入站记录）。先用 session.list 看可用项。`);
  const sid = sidOf(entry.channel, entry.kind, entry.chatId);
  const shortSid = refs === null ? undefined : refs.registerSession({
    channel: entry.channel, chatType: entry.kind, chatId: entry.chatId,
    ...(accountOf?.(entry.channel) === undefined ? {} : { account: accountOf(entry.channel)! }),
  });
  const resolvedName = (store.binding(key)?.name ?? entry.name ?? '').trim();
  const displaySid = shortSid ?? sid;
  return {
    key, sid, displaySid, entry,
    name: resolvedName === '' ? displaySid : resolvedName,
  };
}

export function createUnifiedCommands(options: UnifiedCommandOptions): CommandDefinition[] {
  const store = options.external;
  const needStore = (): ExternalConversations => {
    if (store === undefined) throw new Error('当前没有外部会话服务可用。');
    return store;
  };
  const loopOrError = (): AgentCommandLoop => {
    const loop = options.getLoop();
    if (loop === null) throw new Error('当前主循环未就绪（可能未配置模型密钥、运行在假循环）——先不能执行上下文/记忆类指令。');
    return loop;
  };
  const resolveConfigured = (rawSid: string) =>
    resolveSession(needStore(), rawSid, options.shortRefs ?? null, options.shortRefAccount ?? null);

  const compact: CommandDefinition = {
    id: 'compact',
    slash: '/compact',
    group: 'context',
    summary: '主动交接：写一段给下一个自己的交接内容（留空用默认交接笔记），然后压缩截至此刻的历史；本轮结束后生效。',
    usage: '/compact [交接内容]',
    args: {
      type: 'object',
      properties: {
        handoff: { ...STRING, maxLength: MAX_AGENT_HANDOFF_CHARS, description: '主动写下的交接内容；留空=框架默认交接笔记' },
        reason: { ...STRING, maxLength: 300, description: '可选的审计理由（不进入摘要正文）' },
      },
      additionalProperties: false,
    },
    examples: [
      '/compact',
      '/compact 我要去睡了。明天从「把候选池排序改完」继续；不要重读旧日志，先看我写的文件。',
    ],
    effect: 'context-mask',
    timing: 'turn-boundary',
    agent: 'allow',
    handler: (args): CommandResult => {
      const loop = loopOrError();
      const handoff = typeof args['handoff'] === 'string' ? args['handoff'].trim() : '';
      const reason = typeof args['reason'] === 'string' ? args['reason'].trim() : undefined;
      loop.enqueueAgentCompact({ ...(handoff === '' ? {} : { handoff }), ...(reason === undefined || reason === '' ? {} : { reason }) });
      return {
        ok: true,
        summary: handoff === ''
          ? '已排队：本轮结束后执行默认 compact（由框架生成交接笔记）并压缩截至此刻的历史。摘要会跟着下一轮。'
          : '已排队：本轮结束后用你写的交接内容作为摘要，并压缩截至此刻的历史；下一个 turn 从这里接着走。',
      };
    },
  };

  const reset: CommandDefinition = {
    id: 'reset',
    slash: '/reset',
    group: 'context',
    summary: '清空当前上下文：此前往来不再进入上下文（日志保留）；本轮结束后生效。',
    usage: '/reset [reason]',
    args: {
      type: 'object',
      properties: { reason: { ...STRING, maxLength: 300, description: '可选的审计理由' } },
      additionalProperties: false,
    },
    examples: ['/reset', '/reset 这一轮跑偏了，清掉上下文重新来'],
    effect: 'context-mask',
    timing: 'turn-boundary',
    agent: 'allow',
    handler: (args): CommandResult => {
      const loop = loopOrError();
      const reason = typeof args['reason'] === 'string' ? args['reason'].trim() : '';
      loop.enqueueAgentReset(reason === '' ? {} : { reason });
      return { ok: true, summary: '已排队：本轮结束后清空当前上下文（此前往来不再进入上下文，原文仍在事件日志里）。' };
    },
  };

  const dream: CommandDefinition = {
    id: 'dream',
    slash: '/dream',
    group: 'memory',
    summary: '立刻安排一次记忆整理（她自己主动做一次；下一拍作为普通 turn 开始）。',
    usage: '/dream',
    effect: 'read',
    timing: 'background',
    agent: 'allow',
    handler: (): CommandResult => {
      const loop = loopOrError();
      const queued = loop.enqueueAgentDream();
      return {
        ok: true,
        summary: queued.queued
          ? '已排队：下一拍她会醒来做一次记忆整理（读今天的素材、写流水账/日记）。'
          : '5 秒内已有一条同样的整理在排队，没有重复入队。',
        data: { seq: queued.seq },
      };
    },
  };

  const status: CommandDefinition = {
    id: 'status',
    slash: '/status',
    group: 'status',
    summary: '只读：当前运行状态、预算/待处理输入、模型与工具概况。',
    usage: '/status',
    effect: 'read',
    timing: 'immediate',
    agent: 'allow',
    handler: async (): Promise<CommandResult> => ({ ok: true, summary: await options.getStatus() }),
  };

  const restart: CommandDefinition = {
    id: 'restart',
    slash: '/restart',
    group: 'runtime',
    summary: '重启她所在的实例：只重启后端（界面自动重连）；会中断当前回复/工具/子代理，重启后她带着一条进程重启通报回来。',
    usage: '/restart [reason]',
    args: {
      type: 'object',
      properties: { reason: { ...STRING, maxLength: 300, description: '可选：为什么需要重启（写进日志与重启后的通报）' } },
      additionalProperties: false,
    },
    examples: ['/restart', '/restart 改了配置需要重启才生效'],
    effect: 'destructive',
    timing: 'immediate',
    agent: 'allow',
    handler: async (args, ctx): Promise<CommandResult> => {
      if (options.restart === undefined) return { ok: false, summary: '当前运行环境没有装配重启服务，无法重启。', errorCode: 'restart-unavailable' };
      const reason = typeof args['reason'] === 'string' ? args['reason'].trim() : '';
      return options.restart(reason === '' ? {} : { reason });
    },
  };

  const sessionList: CommandDefinition = {
    id: 'session.list',
    slash: '/session list',
    group: 'session',
    summary: '只读：列出外部会话（名称、sid、通道、拉黑、身份/关系本、未读）。',
    usage: '/session list [query]',
    args: {
      type: 'object',
      properties: { query: { ...STRING, maxLength: 120, description: '按名称/sid/通道过滤（可选）' } },
      additionalProperties: false,
    },
    examples: ['/session list', '/session list 清漪'],
    effect: 'read',
    timing: 'immediate',
    agent: 'allow',
    handler: async (args): Promise<CommandResult> => {
      const ext = needStore();
      const query = (typeof args['query'] === 'string' ? args['query'] : '').trim().toLowerCase();
      const directory = await ext.directory();
      const counts = new Map<string,number>();
      for (const item of directory) {
        const sid = sidOf(item.channel,item.kind,item.chatId);
        counts.set(sid,(counts.get(sid) ?? 0)+1);
      }
      const rows = directory.map((entry) => {
        const sid = sidOf(entry.channel, entry.kind, entry.chatId);
        const account = options.shortRefAccount?.(entry.channel);
        const shortSid = options.shortRefs?.registerSession({
          channel: entry.channel, chatType: entry.kind, chatId: entry.chatId,
          ...(account === undefined || account === '' ? {} : { account }),
        });
        const binding = ext.binding(entry.key);
        const policy = ext.policy(entry.key);
        const book = options.relationshipBooks?.findBySessionRefreshed(sid) ?? null;
        const legacy = book === null && ext.notebookForConversation(entry.key) !== null;
        const resolvedName = (binding?.name ?? entry.name ?? '').trim();
        const name = resolvedName === '' && shortSid !== undefined ? shortSid : (resolvedName || entry.chatId);
        return { entry, sid, shortSid, binding, policy, book, legacy, name };
      }).filter((row) => query === ''
        || `${row.name} ${row.sid} ${row.shortSid ?? ''} ${row.entry.channel} ${row.entry.chatId}`.toLowerCase().includes(query));
      if (rows.length === 0) {
        return { ok: true, summary: query === '' ? '目前没有外部会话。' : `没有匹配「${args['query']}」的外部会话。` };
      }
      const shown = rows.slice(0, 40);
      const lines = shown.map((row) => {
        const bits: string[] = [`${row.name}`, `sid=${row.shortSid ?? row.sid}`, `${row.entry.channel}·${row.entry.kind}`];
        if (options.shortRefs === undefined
          && (counts.get(row.sid)! > 1 || !['onebot','qq-official'].includes(row.entry.channel)))
          bits.push('请传完整 sid=' + row.entry.key);
        if (row.policy.blocked) bits.push('已拉黑');
        if (row.binding !== null) bits.push(`人物=${row.binding.name ?? row.binding.personId}(${row.binding.role})`);
        bits.push(bookSummary(row.book, row.legacy));
        if (row.entry.lastIncomingSeq > ext.readPosition(row.entry.key)) bits.push('有未读');
        return `- ${bits.join(' | ')}`;
      });
      if (rows.length > shown.length) lines.push(`…另有 ${rows.length - shown.length} 个未列出（用 query 过滤）。`);
      return { ok: true, summary: `外部会话 ${rows.length} 个：\n${lines.join('\n')}` };
    },
  };

  const sessionShow: CommandDefinition = {
    id: 'session.show',
    slash: '/session show',
    group: 'session',
    summary: '只读：看会话策略、身份、未读、关系本与可用平台操作。',
    usage: '/session show <sid>',
    args: {
      type: 'object',
      properties: { sid: { ...STRING, maxLength: 1200, description: '外部会话短引用 sN（如 s12；用 session.list / read_channel({}) 看；原始 sid 仍兼容）' } },
      required: ['sid'],
      additionalProperties: false,
    },
    examples: ['/session show s12'],
    effect: 'read',
    timing: 'immediate',
    agent: 'allow',
    handler: async (args): Promise<CommandResult> => {
      const ext = needStore();
      const resolved = await resolveConfigured(String(args['sid'] ?? ''));
      const policy = ext.policy(resolved.key);
      const binding = ext.binding(resolved.key);
      const book = options.relationshipBooks?.findBySessionRefreshed(resolved.sid) ?? null;
      const legacy = book === null && ext.notebookForConversation(resolved.key) !== null;
      const unread = resolved.entry.lastIncomingSeq > ext.readPosition(resolved.key);
      const available = sessionActions(options.adapters ?? [], resolved.entry.channel, resolved.entry.kind, policy);
      const lines = [
        `${resolved.name} | sid=${resolved.displaySid}`,
        `通道/类型：${resolved.entry.channel}·${resolved.entry.kind}；拉黑：${policy.blocked ? '是' : '否'}；reply=${policy.reply}；proactive=${policy.proactive ? 'on' : 'off'}；relationship=${policy.relationship ? 'on' : 'off'}`,
        `身份：${binding === null ? '未绑定' : `${binding.name ?? binding.personId}（${binding.role}，personId=${binding.personId}）`}`,
        bookSummary(book, legacy),
        ...(available.length ? ['可用平台操作：'+available.join('、')] : []),
        ...(available.includes('group.state') ? ['官机先查 group.state 核对群权限。未列出的管理写操作请用户在消息适配器 → QQ 官方 → 群管理授权后重启。'] : []),
        `未读：${unread ? '有' : '无'}（lastIncomingSeq=${resolved.entry.lastIncomingSeq}，readThrough=${ext.readPosition(resolved.key)}，lastAt=${resolved.entry.lastAt}）`,
      ];
      return { ok: true, summary: lines.join('\n') };
    },
  };

  const sessionBlock: CommandDefinition = {
    id: 'session.block',
    slash: '/session block',
    group: 'session',
    summary: '拉黑一个外部会话：入站不再唤醒，框架自动回拉黑提示（正常出站回复仍被拒），历史保留；可 /session unblock 解除。',
    usage: '/session block <sid> [reason]',
    args: {
      type: 'object',
      properties: {
        sid: { ...STRING, maxLength: 1200, description: '外部会话短引用 sN（如 s12；原始 sid 仍兼容）' },
        reason: { ...STRING, maxLength: 200, description: '可选：为什么拉黑（只进回执/审计，不写日志正文）' },
      },
      required: ['sid'],
      additionalProperties: false,
    },
    examples: ['/session block s12 反复骚扰'],
    effect: 'reversible',
    timing: 'immediate',
    agent: 'allow',
    handler: async (args, ctx): Promise<CommandResult> => {
      const ext = needStore();
      const resolved = await resolveConfigured(String(args['sid'] ?? ''));
      if (ext.policy(resolved.key).blocked) return { ok: true, summary: `${resolved.name}（${resolved.displaySid}）本来就在拉黑状态；未重复写入。` };
      const seq = ext.change({ kind: 'policy', key: resolved.key, values: {
        blocked: true, blockedBy: ctx.actor === 'agent' ? 'agent' : 'owner',
      } });
      try {
        await options.notifyBlocked?.({
          sid: resolved.sid, actor: ctx.actor === 'agent' ? 'agent' : 'owner',
          channel: resolved.entry.channel, chatType: resolved.entry.kind, chatId: resolved.entry.chatId,
        });
      } catch { /* 拉黑已经生效；通知失败不回滚，也不阻断回执 */ }
      const reason = typeof args['reason'] === 'string' ? args['reason'].trim() : '';
      return { ok: true, summary: `已拉黑 ${resolved.name}（${resolved.displaySid}）：入站不再唤醒，之后对方每发一条，框架自动回同一条拉黑提示；正常出站回复仍被拒，历史保留；可用 /session unblock 解除。${reason === '' ? '' : `原因：${reason}`} (seq ${seq})` };
    },
  };

  const sessionBind: CommandDefinition = {
    id: 'session.bind',
    slash: '/session bind',
    group: 'session',
    summary: '把一个会话绑定/迁移到关系本：同一 sid/identity 自动从旧本移出，旧本空且无正文时删除。',
    usage: '/session bind <sid> <关系本文件>',
    args: {
      type: 'object',
      properties: {
        sid: { ...STRING, maxLength: 1200, description: '外部会话短引用 sN（如 s12；原始 sid 仍兼容）' },
        file: { ...STRING, maxLength: 200, description: '目标关系本文件名（如 目标.md；也认 target 名字）' },
      },
      required: ['sid', 'file'],
      additionalProperties: false,
    },
    examples: ['/session bind s12 目标.md'],
    effect: 'reversible',
    timing: 'immediate',
    agent: 'allow',
    handler: async (args): Promise<CommandResult> => {
      const ext = needStore();
      const books = options.relationshipBooks;
      if (books === undefined) throw new Error('关系本存储没有接线。');
      const resolved = await resolveConfigured(String(args['sid'] ?? ''));
      const wanted = String(args['file'] ?? '').trim();
      if (wanted === '') throw new Error('缺少目标关系本文件名（用 /session show 看当前关系本文件名）。');
      const wantedFile = wanted.endsWith('.md') ? wanted : `${wanted}.md`;
      books.refresh();
      const target = books.books().find((book) => book.file === wantedFile || book.meta.target === wanted);
      if (target === undefined) throw new Error(`找不到关系本 ${wanted}；用 /session show 或桌面「关系本」页看可用文件。`);
      const conversationKind = resolved.entry.kind === 'c2c' ? 'c2c' : 'group';
      const identity = conversationKind === 'c2c'
        ? identityOf(resolved.entry.channel, resolved.entry.chatId) : undefined;
      const result = books.bindConversation({
        sid: resolved.sid, ...(identity === undefined ? {} : { identity }),
        targetFile: target.file, conversationKind,
      });
      return { ok: result.ok, summary: result.message };
    },
  };


  const sessionUnblock: CommandDefinition = {
    id: 'session.unblock',
    slash: '/session unblock',
    group: 'session',
    summary: '释放会话：解除拉黑，恢复正常收发与唤醒（即“释放”）。',
    usage: '/session unblock <sid>',
    args: {
      type: 'object',
      properties: { sid: { ...STRING, maxLength: 1200, description: '外部会话短引用 sN（如 s12；原始 sid 仍兼容）' } },
      required: ['sid'],
      additionalProperties: false,
    },
    examples: ['/session unblock s12'],
    effect: 'reversible',
    timing: 'immediate',
    agent: 'allow',
    handler: async (args): Promise<CommandResult> => {
      const ext = needStore();
      const resolved = await resolveConfigured(String(args['sid'] ?? ''));
      if (!ext.policy(resolved.key).blocked) return { ok: true, summary: `${resolved.name}（${resolved.displaySid}）当前没有被拉黑，无需解除。` };
      const seq = ext.change({ kind: 'policy', key: resolved.key, values: { blocked: false, blockedBy: null } });
      return { ok: true, summary: `已释放 ${resolved.name}（${resolved.displaySid}）：解除拉黑，按原会话设置继续运行。 (seq ${seq})` };
    },
  };

  const sessionSetting: CommandDefinition = {
    id: 'session.setting',
    slash: '/session setting',
    group: 'session',
    summary: '改外部会话设置：reply / proactive / relationship（可逆；预警豁免不在这里）。',
    usage: '/session setting <sid> <field> <value>',
    args: {
      type: 'object',
      properties: {
        sid: { ...STRING, maxLength: 1200, description: '外部会话短引用 sN（如 s12；原始 sid 仍兼容）' },
        field: { ...STRING, enum: ['reply', 'proactive', 'relationship'], description: '要改的设置' },
        value: { ...STRING, enum: ['normal', 'mention', 'record', 'on', 'off', 'inherit'], description: '新值；inherit=恢复继承' },
      },
      required: ['sid', 'field', 'value'],
      additionalProperties: false,
    },
    examples: ['/session setting s12 relationship off', '/session setting s12 reply mention'],
    effect: 'reversible',
    timing: 'immediate',
    agent: 'allow',
    handler: async (args): Promise<CommandResult> => {
      const ext = needStore();
      const resolved = await resolveConfigured(String(args['sid'] ?? ''));
      const field = String(args['field'] ?? '');
      const rawValue = String(args['value'] ?? '');
      let next: string | boolean | null;
      if (field === 'reply') {
        if (!['normal', 'mention', 'record', 'inherit'].includes(rawValue)) throw new Error('reply 只能是 normal / mention / record / inherit');
        next = rawValue === 'inherit' ? null : rawValue;
      } else if (field === 'proactive' || field === 'relationship') {
        if (!['on', 'off', 'inherit'].includes(rawValue)) throw new Error(`${field} 只能是 on / off / inherit`);
        next = rawValue === 'inherit' ? null : rawValue === 'on';
      } else {
        throw new Error('field 只能是 reply / proactive / relationship（warn-exempt 不对她开放，请主人操作）');
      }
      const seq = ext.change({ kind: 'policy', key: resolved.key, values: { [field]: next } });
      return { ok: true, summary: `已把 ${resolved.name}（${resolved.displaySid}）的 ${field} 设为 ${rawValue}${rawValue === 'inherit' ? '（继承）' : ''}。 (seq ${seq})` };
    },
  };

  const actions = store && options.adapters?.length
    ? channelCommands(options.adapters, store,
      async sid => (await resolveSession(store, sid, options.shortRefs ?? null, options.shortRefAccount ?? null)).entry,
      options.shortRefs ?? null)
    : [];
  const stop: CommandDefinition = {
    id: 'job.stop', slash: '/job stop', group: 'runtime',
    summary: '停止指定后台命令及其子进程。已产生的改动不会撤销。',
    usage: '/job stop <jobId>',
    args: { type: 'object', properties: { jobId: { ...STRING, maxLength: 128 } },
      required: ['jobId'], additionalProperties: false },
    effect: 'destructive', timing: 'immediate', agent: 'allow',
    handler: async args => {
      const id = String(args['jobId']).trim();
      return options.stopJob?.(id)
        ? { ok: true, summary: `已请求停止 ${id}，请等任务收尾通知。` }
        : { ok: false, errorCode: 'job-not-running', summary: '任务不存在、已结束或已请求停止。' };
    },
  };
  return [compact, reset, dream, status, restart, ...(options.stopJob ? [stop] : []), sessionList, sessionShow, sessionBind, sessionBlock, sessionUnblock, sessionSetting, ...actions];
}

export function createUnifiedCommandRegistry(options: UnifiedCommandOptions): CommandRegistry {
  const registry = new CommandRegistry();
  for (const def of createUnifiedCommands(options)) registry.register(def);
  if (options.external) {
    for (const adapter of options.adapters ?? []) {
      for (const [id, reason] of adapter.unavailable ?? []) registry.explainUnavailable(id, reason);
    }
  }
  return registry;
}
