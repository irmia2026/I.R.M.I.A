/**
 * Irmia Agent — MCP 工具启发式行为检索（纯函数 · 零外部依赖）
 *
 * 定位：在 `mcp` 入口的「看全部工具（太臃肿）」与「屏蔽 MCP（太少）」之间搭一座桥。
 * 复用仓库既有的零依赖 BM25（`src/persona/bm25.ts`），叠加中英行为词同义扩展与
 * 工具名 / 参数名 / 描述的结构加权，按自然语言意图从跨 server 的工具池中挑出 Top-K，
 * 并附带极简单行入参签名（`param*(type)`），避免把完整 JSON Schema 全量灌进上下文。
 *
 * 确定性保证：纯函数（无时钟、无随机），同分按 `server\0toolName` 字典序兜底。
 */

import type { McpToolInfo } from '../mcp/client.js';
import { buildBm25Corpus, scoreBm25, tokenizeBm25 } from '../persona/bm25.ts';

/** 触发启发式搜索的 `tool` 前缀（合法 MCP 工具名仅允许 `[A-Za-z0-9_-]`，绝不撞车） */
export const MCP_SEARCH_PREFIX = '?';

/** 默认返回条数：不多不少，既覆盖候选又不至于把上下文灌臃肿 */
export const DEFAULT_MCP_SEARCH_LIMIT = 8;

/** 单次搜索最大返回条数 */
export const MAX_MCP_SEARCH_LIMIT = 20;

/** 挂在 `mcp` 回执里的用法指路（不占常驻 `tools` 段） */
export const MCP_SEARCH_HINT =
  '（工具多时直接启发式搜索：`tool="?想做的事或关键词"`，可省略 server 跨全部 server 搜；默认返前 8 件并带精简入参签名。）';

export interface SearchableMcpTool {
  readonly server: string;
  readonly info: McpToolInfo;
}

export interface McpSearchHit {
  readonly server: string;
  readonly info: McpToolInfo;
  readonly score: number;
  readonly paramSummary: string;
}

/**
 * 轻量中英行为词同义扩展表（按子串/词触发，向检索侧补充常见英文动作/实体词）。
 *
 * 为什么只做单向轻量扩展而不是庞大词典：
 * 外部 MCP 工具名与参数名几乎都是英文 snake_case（如 `get_group_member_list`、`send_poke`），
 * 而自然语言意图常是中文（如"查群成员""戳一戳""禁言""撤回"）。把高频行为词桥接过去即可显著
 * 提升召回；扩展词的打分权重低于原始查询词，确保显式输入英文工具名时精确命中永远排第一。
 */
const BEHAVIOR_SYNONYMS: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/戳|拍一拍|poke|nudge/u, ['poke', 'nudge', 'send_poke', 'group_poke']],
  [/成员|群员|群成员|名单|谁在群|member/u, ['member', 'members', 'group_member']],
  [/入群|进群|加群|退群|踢|移出|join|kick|leave|increase|decrease/u, ['join', 'kick', 'leave', 'increase', 'decrease', 'request', 'approve']],
  [/禁言|闭嘴|解禁|全员禁言|ban|mute/u, ['ban', 'mute', 'whole_ban', 'set_group_ban']],
  [/撤回|删消息|删除消息|recall|delete_msg|revoke/u, ['recall', 'delete_msg', 'revoke']],
  [/群公告|群名片|名片|昵称|精华|头衔|card|essence|notice/u, ['card', 'notice', 'essence', 'title']],
  [/群聊|群信息|group/u, ['group', 'group_info']],
  [/好友|私聊|联系人|friend|private|c2c/u, ['friend', 'private', 'stranger', 'c2c']],
  [/历史|记录|聊天记录|消息|history|msg|message|record/u, ['history', 'msg', 'message', 'record', 'get_msg', 'forward']],
  [/发图|图片|媒体|语音|视频|文件|上传|下载|image|media|file|voice|upload|download/u, ['image', 'media', 'file', 'voice', 'video', 'upload', 'download']],
  [/搜索|查找|查询|检索|搜|search|find|query|lookup/u, ['search', 'find', 'query', 'lookup']],
  [/发送|发消息|回复|转发|send|post|reply|forward/u, ['send', 'post', 'reply', 'forward']],
  [/管理员|权限|设置|配置|admin|role|config|setting/u, ['admin', 'role', 'config', 'setting']],
  [/点赞|赞|表情|回应|贴表情|like|emoji|reaction/u, ['like', 'emoji', 'reaction', 'thumb']],
  [/网页|浏览器|抓取|访问|链接|web|browser|page|fetch|http|url/u, ['web', 'browser', 'page', 'fetch', 'http', 'url', 'navigate']],
  [/数据库|表|sql|db|database|table/u, ['sql', 'db', 'database', 'table', 'schema']],
  [/仓库|代码|提交|分支|git|repo|commit|branch|issue|pr/u, ['git', 'repo', 'commit', 'branch', 'issue', 'pull']],
  [/状态|在线|版本|心跳|status|health|version/u, ['status', 'health', 'version', 'login']],
];

/** 把蛇形/驼峰/符号串拆成小写英文词元 + 中文 bigram */
function splitHeuristicTerms(text: string): string[] {
  // 先在 camelCase 边界插空格，再复用 tokenizeBm25
  const decamel = String(text ?? '').replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  const raw = tokenizeBm25(decamel);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const term of raw) {
    if (term === '' || seen.has(term)) continue;
    seen.add(term);
    out.push(term);
  }
  return out;
}

export interface ExpandedBehaviorQuery {
  readonly normalizedQuery: string;
  readonly rawTerms: readonly string[];
  readonly expandedTerms: readonly string[];
  readonly expandedText: string;
}

/** 将自然语言意图扩展为「原始词 + 行为同义词」两层词集 */
export function expandBehaviorQuery(rawQuery: string): ExpandedBehaviorQuery {
  const normalizedQuery = String(rawQuery ?? '').trim().toLowerCase();
  const rawTerms = splitHeuristicTerms(normalizedQuery);
  const rawSet = new Set(rawTerms);
  const expandedSet = new Set<string>();

  for (const [pattern, extras] of BEHAVIOR_SYNONYMS) {
    if (!pattern.test(normalizedQuery)) continue;
    for (const extra of extras) {
      for (const token of splitHeuristicTerms(extra)) {
        if (!rawSet.has(token)) expandedSet.add(token);
      }
    }
  }

  const expandedTerms = [...expandedSet];
  const expandedText = expandedTerms.length === 0
    ? normalizedQuery
    : `${normalizedQuery} ${expandedTerms.join(' ')}`;

  return {
    normalizedQuery,
    rawTerms,
    expandedTerms,
    expandedText,
  };
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function cleanSingleLine(raw: string, maxChars: number): string {
  const flat = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ')
    .replace(/`/gu, '')
    .replace(/[\s\u3000\u00a0]+/gu, ' ')
    .trim();
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, maxChars)}…`;
}

/** 从 MCP 工具的 `inputSchema` 中提取参数名与简短参数描述，供检索建语料 */
export function extractSchemaParamText(inputSchema: unknown): string {
  const schema = asObject(inputSchema);
  const props = schema === null ? null : asObject(schema['properties']);
  if (props === null) return '';
  const parts: string[] = [];
  for (const [key, rawDef] of Object.entries(props)) {
    parts.push(key);
    const def = asObject(rawDef);
    if (def !== null && typeof def['description'] === 'string' && def['description'].trim() !== '') {
      parts.push(cleanSingleLine(def['description'], 60));
    }
  }
  return parts.join(' ');
}

function formatParamType(def: Record<string, unknown> | null): string {
  if (def === null) return '';
  if (typeof def['type'] === 'string' && def['type'].trim() !== '') {
    return cleanSingleLine(def['type'], 20);
  }
  if (Array.isArray(def['type'])) {
    const types = def['type'].filter((t): t is string => typeof t === 'string' && t.trim() !== '');
    if (types.length > 0) return cleanSingleLine(types.join('|'), 24);
  }
  if (Array.isArray(def['enum']) && def['enum'].length > 0) {
    return 'enum';
  }
  return '';
}

/**
 * 把 MCP `inputSchema` 压成极简单行参数签名：`group_id*(integer), user_id(integer)`。
 * 无 properties 时返回空串；超出 `maxParams` 时末尾附 `...+N`。
 */
export function compactInputSchemaSummary(inputSchema: unknown, maxParams = 6): string {
  const schema = asObject(inputSchema);
  const props = schema === null ? null : asObject(schema['properties']);
  if (props === null) return '';
  const entries = Object.entries(props);
  if (entries.length === 0) return '';

  const requiredSet = new Set<string>(
    Array.isArray(schema?.['required'])
      ? schema['required'].filter((x): x is string => typeof x === 'string')
      : [],
  );

  // 必填参数排前面，同档保持声明序
  const ordered = [
    ...entries.filter(([k]) => requiredSet.has(k)),
    ...entries.filter(([k]) => !requiredSet.has(k)),
  ];

  const shown = ordered.slice(0, Math.max(1, maxParams)).map(([key, rawDef]) => {
    const cleanKey = cleanSingleLine(key, 40);
    const star = requiredSet.has(key) ? '*' : '';
    const typeLabel = formatParamType(asObject(rawDef));
    return typeLabel === '' ? `${cleanKey}${star}` : `${cleanKey}${star}(${typeLabel})`;
  });

  const rest = ordered.length - shown.length;
  const line = rest > 0 ? `${shown.join(', ')} ...+${rest}` : shown.join(', ');
  return cleanSingleLine(line, 180);
}

/** 限制返回条数在 [1, MAX_MCP_SEARCH_LIMIT] 区间 */
export function clampSearchLimit(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_MCP_SEARCH_LIMIT;
  const n = Math.floor(raw);
  if (n < 1) return 1;
  if (n > MAX_MCP_SEARCH_LIMIT) return MAX_MCP_SEARCH_LIMIT;
  return n;
}

/**
 * 启发式行为检索：BM25 + 结构/词法启发式加权，返回 Top-K 命中。
 *
 * 为什么不只用纯 BM25：
 * `buildBm25Corpus` 会丢掉 `df > N * 0.5` 的词元；当某台 server 只有 1~3 件工具或工具名
 * 共享前缀（如全是 `group_*`）时，纯 BM25 可能把有效词滤成 0 分。叠加结构/词法加权后，
 * 小语料、大语料、中英混输、精确工具名都能稳健排在最前面。
 */
export function searchMcpTools(
  candidates: readonly SearchableMcpTool[],
  rawQuery: string,
  limit = DEFAULT_MCP_SEARCH_LIMIT,
): McpSearchHit[] {
  const expanded = expandBehaviorQuery(rawQuery);
  if (expanded.normalizedQuery === '' || candidates.length === 0) return [];

  const cappedLimit = clampSearchLimit(limit);
  const docs = candidates.map((item) => {
    const paramText = extractSchemaParamText(item.info.inputSchema);
    const decamelName = item.info.name.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
    return `${item.server} ${item.info.name} ${decamelName} ${item.info.description ?? ''} ${paramText}`;
  });

  const corpus = buildBm25Corpus(docs);
  const bm25ByIndex = new Map<number, number>(
    scoreBm25(corpus, expanded.expandedText).map((doc) => [doc.index, doc.score]),
  );

  const hits: McpSearchHit[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const item = candidates[i] as SearchableMcpTool;
    const lowerName = item.info.name.toLowerCase();
    const lowerServer = item.server.toLowerCase();
    const lowerDesc = (item.info.description ?? '').toLowerCase();
    const paramText = extractSchemaParamText(item.info.inputSchema).toLowerCase();

    const nameTokens = new Set(splitHeuristicTerms(item.info.name));
    const paramTokens = new Set(splitHeuristicTerms(paramText));
    const descTokens = new Set(splitHeuristicTerms(`${item.server} ${item.info.description ?? ''}`));

    let score = (bm25ByIndex.get(i) ?? 0) * 1.2;

    // 1. 完整名称精确命中 / 子串命中（最高优先级）
    if (lowerName === expanded.normalizedQuery || `${lowerServer}.${lowerName}` === expanded.normalizedQuery) {
      score += 12;
    } else if (expanded.normalizedQuery.length >= 2 && lowerName.includes(expanded.normalizedQuery)) {
      score += 5;
    }

    // 2. 原始查询词结构打分
    for (const term of expanded.rawTerms) {
      if (nameTokens.has(term)) {
        score += 3.5;
      } else if (term.length >= 2 && lowerName.includes(term)) {
        score += 2.2;
      }
      if (paramTokens.has(term)) {
        score += 2.0;
      }
      if (descTokens.has(term) || (term.length >= 2 && (lowerDesc.includes(term) || lowerServer.includes(term)))) {
        score += 1.5;
      }
    }

    // 3. 行为同义扩展词加分（权重低于原始词）
    for (const term of expanded.expandedTerms) {
      if (nameTokens.has(term)) {
        score += 1.8;
      } else if (term.length >= 3 && lowerName.includes(term)) {
        score += 1.1;
      }
      if (paramTokens.has(term)) {
        score += 0.9;
      }
      if (descTokens.has(term) || (term.length >= 3 && lowerDesc.includes(term))) {
        score += 0.6;
      }
    }

    if (score > 0) {
      hits.push({
        server: item.server,
        info: item.info,
        score,
        paramSummary: compactInputSchemaSummary(item.info.inputSchema),
      });
    }
  }

  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const ka = `${a.server}\0${a.info.name}`;
    const kb = `${b.server}\0${b.info.name}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  return hits.slice(0, cappedLimit);
}
