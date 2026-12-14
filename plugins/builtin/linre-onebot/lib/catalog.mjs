import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const BUILTIN_ACTIONS = [
  {
    name: 'get_login_info',
    category: '账号',
    summary: '获取当前登录 QQ 号和昵称',
    readOnly: true,
    params: [],
  },
  {
    name: 'get_status',
    category: '系统',
    summary: '获取 OneBot 协议端运行状态与在线状态',
    readOnly: true,
    params: [],
  },
  {
    name: 'get_version_info',
    category: '系统',
    summary: '获取 OneBot / SnowLuma 版本与协议信息',
    readOnly: true,
    params: [],
  },
  {
    name: 'get_stranger_info',
    category: '好友',
    summary: '获取指定 QQ 号的资料卡信息（昵称、性别、年龄、QID、等级、个性签名等）',
    readOnly: true,
    params: [
      { name: 'user_id', type: 'integer', required: true, desc: '目标 QQ 号' },
      { name: 'no_cache', type: 'boolean', required: false, desc: '是否不使用缓存，默认 false' },
    ],
  },
  {
    name: 'get_friend_list',
    category: '好友',
    summary: '获取好友列表',
    readOnly: true,
    params: [
      { name: 'no_cache', type: 'boolean', required: false, desc: '是否不使用缓存' },
    ],
  },
  {
    name: 'get_friends_with_category',
    category: '好友',
    summary: '按分组获取好友列表',
    readOnly: true,
    params: [],
  },
  {
    name: 'send_like',
    category: '好友',
    summary: '给指定 QQ 号资料卡点赞',
    readOnly: false,
    params: [
      { name: 'user_id', type: 'integer', required: true, desc: '目标 QQ 号' },
      { name: 'times', type: 'integer', required: false, desc: '点赞次数，默认 1' },
    ],
  },
  {
    name: 'get_group_info',
    category: '群聊',
    summary: '获取指定群的详细信息（群名、成员数、上限等）',
    readOnly: true,
    params: [
      { name: 'group_id', type: 'integer', required: true, desc: '群号' },
      { name: 'no_cache', type: 'boolean', required: false, desc: '是否不使用缓存' },
    ],
  },
  {
    name: 'get_group_list',
    category: '群聊',
    summary: '获取已加入的群列表',
    readOnly: true,
    params: [
      { name: 'no_cache', type: 'boolean', required: false, desc: '是否不使用缓存' },
    ],
  },
  {
    name: 'get_group_member_info',
    category: '群聊',
    summary: '获取群成员资料信息（群名片、昵称、性别、年龄、身份、头衔、入群/最后发言时间）',
    readOnly: true,
    params: [
      { name: 'group_id', type: 'integer', required: true, desc: '群号' },
      { name: 'user_id', type: 'integer', required: true, desc: '群成员 QQ 号' },
      { name: 'no_cache', type: 'boolean', required: false, desc: '是否不使用缓存' },
    ],
  },
  {
    name: 'get_group_member_list',
    category: '群聊',
    summary: '获取群成员列表',
    readOnly: true,
    params: [
      { name: 'group_id', type: 'integer', required: true, desc: '群号' },
      { name: 'no_cache', type: 'boolean', required: false, desc: '是否不使用缓存' },
    ],
  },
  {
    name: 'get_group_honor_info',
    category: '群聊',
    summary: '获取群荣誉信息（龙王、群聊之火、快乐源泉等）',
    readOnly: true,
    params: [
      { name: 'group_id', type: 'integer', required: true, desc: '群号' },
      { name: 'type', type: 'string', required: true, desc: '荣誉类型：talkative/performer/legend/strong_newbie/emotion/all' },
    ],
  },
  {
    name: 'get_essence_msg_list',
    category: '群聊',
    summary: '获取群精华消息列表',
    readOnly: true,
    params: [
      { name: 'group_id', type: 'integer', required: true, desc: '群号' },
    ],
  },
  {
    name: 'get_group_shut_list',
    category: '群聊',
    summary: '获取群内当前被禁言成员列表',
    readOnly: true,
    params: [
      { name: 'group_id', type: 'integer', required: true, desc: '群号' },
    ],
  },
  {
    name: 'get_msg',
    category: '消息',
    summary: '按 message_id 查询单条消息详情',
    readOnly: true,
    params: [
      { name: 'message_id', type: 'integer', required: true, desc: '消息 ID' },
    ],
  },
  {
    name: 'get_forward_msg',
    category: '消息',
    summary: '获取合并转发消息内容',
    readOnly: true,
    params: [
      { name: 'id', type: 'string', required: false, desc: '合并转发 ID' },
      { name: 'message_id', type: 'string', required: false, desc: '消息 ID（兼容字段）' },
    ],
  },
  {
    name: 'get_group_msg_history',
    category: '消息',
    summary: '获取群聊历史消息记录',
    readOnly: true,
    params: [
      { name: 'group_id', type: 'integer', required: true, desc: '群号' },
      { name: 'message_seq', type: 'integer', required: false, desc: '起始消息序号，不传取最新' },
      { name: 'count', type: 'integer', required: false, desc: '获取条数，默认 20' },
      { name: 'reverseOrder', type: 'boolean', required: false, desc: '是否倒序返回' },
    ],
  },
  {
    name: 'get_friend_msg_history',
    category: '消息',
    summary: '获取好友私聊历史消息记录',
    readOnly: true,
    params: [
      { name: 'user_id', type: 'integer', required: true, desc: '好友 QQ 号' },
      { name: 'message_seq', type: 'integer', required: false, desc: '起始消息序号' },
      { name: 'count', type: 'integer', required: false, desc: '获取条数' },
    ],
  },
  {
    name: 'get_image',
    category: '媒体',
    summary: '获取图片缓存文件信息或下载链接',
    readOnly: true,
    params: [
      { name: 'file', type: 'string', required: true, desc: '图片文件名或 file_id' },
    ],
  },
  {
    name: 'get_file',
    category: '媒体',
    summary: '获取文件详情或下载链接',
    readOnly: true,
    params: [
      { name: 'file_id', type: 'string', required: true, desc: '文件 ID' },
    ],
  },
  {
    name: 'send_poke',
    category: '互动',
    summary: '戳一戳好友或群成员（传 group_id 为群戳，不传为私聊戳）',
    readOnly: false,
    params: [
      { name: 'user_id', type: 'integer', required: true, desc: '被戳人的 QQ 号' },
      { name: 'group_id', type: 'integer', required: false, desc: '群号（群聊戳一戳必填）' },
    ],
  },
  {
    name: 'group_poke',
    category: '互动',
    summary: '在群里戳一戳指定成员',
    readOnly: false,
    params: [
      { name: 'group_id', type: 'integer', required: true, desc: '群号' },
      { name: 'user_id', type: 'integer', required: true, desc: '被戳人的 QQ 号' },
    ],
  },
  {
    name: 'friend_poke',
    category: '互动',
    summary: '私聊戳一戳好友',
    readOnly: false,
    params: [
      { name: 'user_id', type: 'integer', required: true, desc: '好友 QQ 号' },
    ],
  },
  {
    name: 'set_msg_emoji_like',
    category: '互动',
    summary: '给消息贴表情回应或取消贴表情（常用 emoji_id：76赞/66爱心/424续火/319比心/277汪汪/181戳一戳/128077👍/128514😂）',
    readOnly: false,
    params: [
      { name: 'message_id', type: 'integer', required: true, desc: '消息 ID' },
      { name: 'emoji_id', type: 'string', required: true, desc: 'QQ 表情 ID（如 76赞、66爱心、319比心、128077👍）' },
      { name: 'set', type: 'boolean', required: false, desc: 'true 贴表情，false 取消，默认 true' },
    ],
  },
  {
    name: 'fetch_emoji_like',
    category: '互动',
    summary: '查询消息上某个表情回应的点赞成员列表',
    readOnly: true,
    params: [
      { name: 'message_id', type: 'integer', required: true, desc: '消息 ID' },
      { name: 'emojiId', type: 'string', required: true, desc: '表情 ID' },
      { name: 'emojiType', type: 'string', required: false, desc: '表情类型' },
    ],
  },
  {
    name: 'delete_msg',
    category: '消息',
    summary: '撤回指定消息',
    readOnly: false,
    params: [
      { name: 'message_id', type: 'integer', required: true, desc: '要撤回的消息 ID' },
    ],
  },
  {
    name: 'send_private_msg',
    category: '消息',
    summary: '发送私聊消息',
    readOnly: false,
    params: [
      { name: 'user_id', type: 'integer', required: true, desc: '目标 QQ 号' },
      { name: 'message', type: 'array|string', required: true, desc: '消息内容或消息段数组' },
    ],
  },
  {
    name: 'send_group_msg',
    category: '消息',
    summary: '发送群聊消息',
    readOnly: false,
    params: [
      { name: 'group_id', type: 'integer', required: true, desc: '群号' },
      { name: 'message', type: 'array|string', required: true, desc: '消息内容或消息段数组' },
    ],
  },
  {
    name: 'set_group_card',
    category: '群管理',
    summary: '设置群成员的群名片',
    readOnly: false,
    params: [
      { name: 'group_id', type: 'integer', required: true, desc: '群号' },
      { name: 'user_id', type: 'integer', required: true, desc: '目标 QQ 号' },
      { name: 'card', type: 'string', required: false, desc: '新群名片，留空取消' },
    ],
  },
  {
    name: 'set_group_name',
    category: '群管理',
    summary: '修改群名称',
    readOnly: false,
    params: [
      { name: 'group_id', type: 'integer', required: true, desc: '群号' },
      { name: 'group_name', type: 'string', required: true, desc: '新群名称' },
    ],
  },
  {
    name: 'set_group_ban',
    category: '群管理',
    summary: '禁言或解除禁言单个群成员',
    readOnly: false,
    params: [
      { name: 'group_id', type: 'integer', required: true, desc: '群号' },
      { name: 'user_id', type: 'integer', required: true, desc: '目标 QQ 号' },
      { name: 'duration', type: 'integer', required: false, desc: '禁言秒数，0 表示解除禁言' },
    ],
  },
  {
    name: 'set_group_whole_ban',
    category: '群管理',
    summary: '开启或关闭全员禁言',
    readOnly: false,
    params: [
      { name: 'group_id', type: 'integer', required: true, desc: '群号' },
      { name: 'enable', type: 'boolean', required: false, desc: 'true 开启，false 关闭' },
    ],
  },
  {
    name: 'set_group_kick',
    category: '群管理',
    summary: '将成员移出群聊',
    readOnly: false,
    params: [
      { name: 'group_id', type: 'integer', required: true, desc: '群号' },
      { name: 'user_id', type: 'integer', required: true, desc: '目标 QQ 号' },
      { name: 'reject_add_request', type: 'boolean', required: false, desc: '是否拒绝再次加群' },
    ],
  },
  {
    name: 'set_group_admin',
    category: '群管理',
    summary: '设置或取消群管理员',
    readOnly: false,
    params: [
      { name: 'group_id', type: 'integer', required: true, desc: '群号' },
      { name: 'user_id', type: 'integer', required: true, desc: '目标 QQ 号' },
      { name: 'enable', type: 'boolean', required: false, desc: 'true 设为管理，false 取消' },
    ],
  },
  {
    name: 'set_group_special_title',
    category: '群管理',
    summary: '设置群成员专属头衔',
    readOnly: false,
    params: [
      { name: 'group_id', type: 'integer', required: true, desc: '群号' },
      { name: 'user_id', type: 'integer', required: true, desc: '目标 QQ 号' },
      { name: 'special_title', type: 'string', required: false, desc: '专属头衔，留空取消' },
    ],
  },
  {
    name: 'set_essence_msg',
    category: '群管理',
    summary: '将群消息设为精华消息',
    readOnly: false,
    params: [
      { name: 'message_id', type: 'integer', required: true, desc: '消息 ID' },
    ],
  },
  {
    name: 'delete_essence_msg',
    category: '群管理',
    summary: '移除群精华消息',
    readOnly: false,
    params: [
      { name: 'message_id', type: 'integer', required: true, desc: '消息 ID' },
    ],
  },
  {
    name: '_get_group_notice',
    category: '群管理',
    summary: '获取群公告列表',
    readOnly: true,
    params: [
      { name: 'group_id', type: 'integer', required: true, desc: '群号' },
    ],
  },
  {
    name: '_send_group_notice',
    category: '群管理',
    summary: '发布群公告',
    readOnly: false,
    params: [
      { name: 'group_id', type: 'integer', required: true, desc: '群号' },
      { name: 'content', type: 'string', required: true, desc: '公告正文' },
      { name: 'image', type: 'string', required: false, desc: '可选图片路径或 URL' },
    ],
  },
  {
    name: 'can_send_image',
    category: '系统',
    summary: '检查当前是否支持发送图片',
    readOnly: true,
    params: [],
  },
  {
    name: 'can_send_record',
    category: '系统',
    summary: '检查当前是否支持发送语音',
    readOnly: true,
    params: [],
  },
];

const QUERY_SYNONYMS = new Map([
  ['资料卡', ['stranger', 'info', 'member', '资料', '年龄', '昵称']],
  ['名片', ['stranger', 'card', 'member', '资料']],
  ['年龄', ['stranger', 'member', 'info', '资料卡']],
  ['陌生人', ['stranger', 'get_stranger_info']],
  ['群成员', ['group_member', 'member', '群聊']],
  ['群历史', ['group_msg_history', 'history', '历史']],
  ['聊天记录', ['msg_history', 'history', '消息']],
  ['戳一戳', ['poke', 'send_poke', 'group_poke', 'friend_poke']],
  ['贴表情', ['emoji_like', 'emoji', 'set_msg_emoji_like']],
  ['表情回应', ['emoji_like', 'emoji', 'set_msg_emoji_like']],
  ['精华', ['essence', 'get_essence_msg_list', 'set_essence_msg']],
  ['禁言', ['ban', 'shut', 'set_group_ban']],
  ['撤回', ['delete_msg', 'recall']],
  ['点赞', ['send_like', 'like']],
  ['群公告', ['group_notice', 'notice']],
  ['群荣誉', ['group_honor', 'honor', '龙王']],
  ['合并转发', ['forward_msg', 'forward']],
  ['装扮', ['dress', '_get_friend_dress']],
]);

function normalizeExternalAction(item) {
  if (!item || typeof item.name !== 'string') return null;
  const params = Array.isArray(item.params)
    ? item.params.map((p) => ({
        name: String(p.name ?? ''),
        type: String(p.type ?? p.schema?.type ?? 'any'),
        required: Boolean(p.required),
        desc: typeof p.desc === 'string' ? p.desc : '',
      }))
    : [];
  return {
    name: item.name,
    aliases: Array.isArray(item.aliases) ? item.aliases.map(String) : [],
    category: typeof item.category === 'string' && item.category ? item.category : '扩展',
    summary: typeof item.summary === 'string' ? item.summary : '',
    returns: typeof item.returns === 'string' ? item.returns : undefined,
    readOnly: Boolean(item.readOnly),
    params,
  };
}

export async function loadActionCatalog(repoRoot) {
  const byName = new Map();
  for (const item of BUILTIN_ACTIONS) {
    byName.set(item.name, { ...item, aliases: item.aliases ?? [] });
  }

  let externalCount = 0;
  if (repoRoot) {
    const candidate = join(
      repoRoot,
      'data',
      'mcp-servers',
      'snowluma-mcp',
      'node_modules',
      '@snowluma',
      'mcp',
      'dist',
      'generated',
      'catalog.js',
    );
    if (existsSync(candidate)) {
      try {
        const mod = await import(pathToFileURL(candidate).href);
        if (Array.isArray(mod.ACTIONS)) {
          for (const raw of mod.ACTIONS) {
            const normalized = normalizeExternalAction(raw);
            if (!normalized) continue;
            externalCount += 1;
            const prev = byName.get(normalized.name);
            byName.set(normalized.name, prev
              ? {
                  ...prev,
                  ...normalized,
                  summary: prev.summary || normalized.summary,
                  params: normalized.params.length > 0 ? normalized.params : prev.params,
                }
              : normalized);
          }
        }
      } catch {
        // Optional enrichment failed; stay on built-in catalog silently.
      }
    }
  }

  const actions = Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
  const aliasIndex = new Map();
  for (const action of actions) {
    aliasIndex.set(action.name.toLowerCase(), action);
    for (const alias of action.aliases ?? []) {
      aliasIndex.set(alias.toLowerCase(), action);
    }
  }

  return {
    actions,
    byName,
    aliasIndex,
    externalLoaded: externalCount > 0,
    totalCount: actions.length,
  };
}

export function getActionEntry(catalog, actionName) {
  if (typeof actionName !== 'string') return null;
  const key = actionName.trim().toLowerCase();
  if (!key) return null;
  return catalog.aliasIndex.get(key) ?? null;
}

export function isReadOnlyAction(actionName, catalog) {
  const entry = getActionEntry(catalog, actionName);
  if (entry) return Boolean(entry.readOnly);
  return /^(?:_?get_|can_|fetch_)/i.test(String(actionName).trim());
}

function expandTerms(query) {
  const cleaned = String(query ?? '').trim().toLowerCase();
  if (!cleaned) return [];
  const baseTerms = cleaned.split(/[\s,，、/|]+/).filter(Boolean);
  const expanded = new Set(baseTerms);
  for (const [key, synonyms] of QUERY_SYNONYMS.entries()) {
    if (cleaned.includes(key)) {
      for (const syn of synonyms) expanded.add(syn.toLowerCase());
    }
  }
  return Array.from(expanded);
}

export function searchActions(catalog, { query = '', category = '', readOnly, limit = 15 } = {}) {
  const maxResults = Math.min(Math.max(Number(limit) || 15, 1), 50);
  const catFilter = String(category ?? '').trim().toLowerCase();
  const terms = expandTerms(query);
  const rawQuery = String(query ?? '').trim().toLowerCase();

  const scored = [];
  for (const action of catalog.actions) {
    if (catFilter && !action.category.toLowerCase().includes(catFilter)) continue;
    if (typeof readOnly === 'boolean' && Boolean(action.readOnly) !== readOnly) continue;

    if (terms.length === 0) {
      scored.push({ action, score: 1 });
      continue;
    }

    const nameLower = action.name.toLowerCase();
    const aliasText = (action.aliases ?? []).join(' ').toLowerCase();
    const summaryLower = (action.summary ?? '').toLowerCase();
    const categoryLower = (action.category ?? '').toLowerCase();
    const paramText = (action.params ?? []).map((p) => `${p.name} ${p.desc ?? ''}`).join(' ').toLowerCase();

    let score = 0;
    if (rawQuery && nameLower === rawQuery) score += 20;
    else if (rawQuery && nameLower.includes(rawQuery)) score += 10;

    for (const term of terms) {
      if (nameLower === term) score += 12;
      else if (nameLower.includes(term)) score += 6;
      if (aliasText.includes(term)) score += 5;
      if (summaryLower.includes(term)) score += 4;
      if (categoryLower.includes(term)) score += 2;
      if (paramText.includes(term)) score += 1.5;
    }

    if (score > 0) scored.push({ action, score });
  }

  scored.sort((a, b) => b.score - a.score || a.action.name.localeCompare(b.action.name));
  return scored.slice(0, maxResults).map(({ action }) => ({
    name: action.name,
    category: action.category,
    readOnly: Boolean(action.readOnly),
    summary: action.summary,
    params: (action.params ?? []).map((p) => `${p.name}${p.required ? '*' : ''}(${p.type})`).join(', '),
  }));
}
