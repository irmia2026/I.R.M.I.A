/**
 * MCP 启发式行为搜索工具测试（`src/tools/mcp-search.ts` + `src/tools/mcp-entry.ts`）
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import type { McpServerStatus, McpToolInfo } from '../src/mcp/client.js';
import {
  MCP_ENTRY_ERROR_CODES,
  createMcpEntryTool,
  type McpEntryClient,
} from '../src/tools/mcp-entry.ts';
import {
  compactInputSchemaSummary,
  expandBehaviorQuery,
  searchMcpTools,
  type SearchableMcpTool,
} from '../src/tools/mcp-search.ts';
import type { ToolContext } from '../src/tools/types.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

function toolCtx(): ToolContext {
  return {
    callId: 'call_mcp_search',
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
    workspaceRoot: process.cwd(),
  };
}

function makeStatus(name: string, overrides: Partial<McpServerStatus> = {}): McpServerStatus {
  return {
    name,
    disabled: false,
    running: true,
    pid: null,
    ready: true,
    protocolVersion: '2025-06-18',
    tools: [],
    inFlight: 0,
    listCount: 1,
    protocolErrors: 0,
    starts: 1,
    lastUsedAtMs: null,
    lastStartMs: null,
    rssMb: null,
    rssSource: 'unavailable',
    rssProcesses: null,
    inFlightPeak: 0,
    lastReclaimedAtMs: null,
    lastStopReason: null,
    consecutiveFailures: 0,
    backoffUntilMs: null,
    ...overrides,
  };
}

const SNOWLUMA_TOOLS: McpToolInfo[] = [
  {
    name: 'get_group_member_list',
    description: '获取群成员列表',
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'integer', description: '群号' },
        no_cache: { type: 'boolean', description: '是否绕过缓存' },
      },
      required: ['group_id'],
    },
  },
  {
    name: 'send_group_poke',
    description: '向群成员发送戳一戳',
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'integer' },
        user_id: { type: 'integer' },
      },
      required: ['group_id', 'user_id'],
    },
  },
  {
    name: 'set_group_ban',
    description: '群组单人禁言',
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'integer' },
        user_id: { type: 'integer' },
        duration: { type: 'integer' },
      },
      required: ['group_id', 'user_id'],
    },
  },
  {
    name: 'delete_msg',
    description: '撤回指定消息',
    inputSchema: {
      type: 'object',
      properties: {
        message_id: { type: 'integer' },
      },
      required: ['message_id'],
    },
  },
  {
    name: 'get_login_info',
    description: '获取登录号信息',
    inputSchema: { type: 'object', properties: {} },
  },
];

const GITHUB_TOOLS: McpToolInfo[] = [
  {
    name: 'search_repositories',
    description: 'Search GitHub repositories by keyword',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        per_page: { type: 'integer' },
      },
      required: ['query'],
    },
  },
  {
    name: 'create_pull_request',
    description: 'Open a new pull request in a repository',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        title: { type: 'string' },
        head: { type: 'string' },
        base: { type: 'string' },
        body: { type: 'string' },
        draft: { type: 'boolean' },
      },
      required: ['owner', 'repo', 'title', 'head', 'base'],
    },
  },
];

test('compactInputSchemaSummary：必填参数带 * 且排前、超出 maxParams 附 ...+N', () => {
  const summary = compactInputSchemaSummary(GITHUB_TOOLS[1]!.inputSchema, 6);
  assert.equal(
    summary,
    'owner*(string), repo*(string), title*(string), head*(string), base*(string), body(string) ...+1',
  );
  assert.equal(compactInputSchemaSummary({ type: 'object', properties: {} }), '');
  assert.equal(compactInputSchemaSummary(undefined), '');
});

test('searchMcpTools：中文自然语言意图经行为词扩展可命中英文工具，精确工具名排第一', () => {
  const candidates: SearchableMcpTool[] = [
    ...SNOWLUMA_TOOLS.map((info) => ({ server: 'snowluma', info })),
    ...GITHUB_TOOLS.map((info) => ({ server: 'github', info })),
  ];

  // 中文“查群成员”应把 get_group_member_list 排在最前
  const memberHits = searchMcpTools(candidates, '查群成员');
  assert.ok(memberHits.length >= 1);
  assert.equal(memberHits[0]!.info.name, 'get_group_member_list');
  assert.equal(memberHits[0]!.paramSummary, 'group_id*(integer), no_cache(boolean)');

  // 中文“戳一戳”命中 send_group_poke
  const pokeHits = searchMcpTools(candidates, '戳一戳');
  assert.equal(pokeHits[0]!.info.name, 'send_group_poke');

  // 英文精确工具名排第一
  const exactHits = searchMcpTools(candidates, 'set_group_ban');
  assert.equal(exactHits[0]!.info.name, 'set_group_ban');

  // 确定性：同查询两次结果逐项相同
  const again = searchMcpTools(candidates, '查群成员');
  assert.deepEqual(
    again.map((h) => `${h.server}:${h.info.name}`),
    memberHits.map((h) => `${h.server}:${h.info.name}`),
  );

  // 同义词扩展验证
  const expanded = expandBehaviorQuery('撤回消息');
  assert.ok(expanded.expandedTerms.includes('recall'));
});

test('mcp 入口工具：tool="?关键词" 支持跨全量 server 启发式搜索、单 server 搜索与停用 server 跳过', async () => {
  const dataDir = tempDirSync('irmia-mcp-search-');
  const listedServers: string[] = [];

  const client: McpEntryClient = {
    status: () => [
      makeStatus('snowluma', { tools: SNOWLUMA_TOOLS.map((t) => t.name) }),
      makeStatus('github', { tools: GITHUB_TOOLS.map((t) => t.name) }),
      makeStatus('disabled_srv', { disabled: true, ready: false, running: false }),
    ],
    listTools: async (server, opts) => {
      listedServers.push(server);
      opts?.onSource?.({
        source: 'live',
        fetchedAtMs: Date.now(),
        ageMs: 0,
        cachePath: null,
        mayBeStale: false,
        backoff: null,
      });
      if (server === 'snowluma') return SNOWLUMA_TOOLS;
      if (server === 'github') return GITHUB_TOOLS;
      throw new Error(`不应拉取已停用的 ${server}`);
    },
    callTool: async () => ({ content: 'ok' }),
    resolveAttributes: () => ({ sideEffect: 'none' }),
  };

  const mcp = createMcpEntryTool({
    client,
    destructiveEnabled: () => true,
    blobOffload: { dataDir, thresholdTokens: 4000, previewChars: 500 },
  });

  // 1. 省略 server 跨全部可用 server 搜索（绝不碰 disabled_srv）
  const cross = await mcp.handler({ tool: '?戳一戳' }, toolCtx());
  assert.equal(cross.isError, undefined, cross.content);
  assert.match(cross.content, /\[snowluma\] send_group_poke/u);
  assert.match(cross.content, /参数: group_id\*\(integer\), user_id\*\(integer\)/u);
  assert.match(cross.content, /已跳过：disabled_srv（已停用）/u);
  assert.equal(listedServers.includes('disabled_srv'), false);

  // 2. 指定 server + limit 控制条数
  const single = await mcp.handler({ server: 'snowluma', tool: '?群', args: { limit: 2 } }, toolCtx());
  assert.equal(single.isError, undefined, single.content);
  assert.match(single.content, /命中 2 \/ 5 件/u);

  // 3. 空关键词 `?` 报错指路
  const empty = await mcp.handler({ tool: '?' }, toolCtx());
  assert.equal(empty.isError, true);
  assert.equal(empty.error?.code, MCP_ENTRY_ERROR_CODES.invalidArgs);

  // 4. 未命中如实说明
  const miss = await mcp.handler({ tool: '?quantum_flux_capacitor_xyz' }, toolCtx());
  assert.equal(miss.isError, undefined);
  assert.match(miss.content, /未命中相关工具/u);

  // 5. 未知 server 搜索照常报 serverUnknown
  const unknown = await mcp.handler({ server: 'no_such_server', tool: '?poke' }, toolCtx());
  assert.equal(unknown.isError, true);
  assert.equal(unknown.error?.code, MCP_ENTRY_ERROR_CODES.serverUnknown);
});

test('mcp 入口工具：大工具集启发式搜索只返回 Top-8，避免上下文臃肿', async () => {
  const dataDir = tempDirSync('irmia-mcp-search-big-');
  const bigTools: McpToolInfo[] = Array.from({ length: 60 }, (_, i) => ({
    name: i === 42 ? 'get_group_member_list' : `group_action_${i}`,
    description: i === 42 ? '获取群成员完整名单' : `群聊辅助动作编号 ${i}`,
    inputSchema: {
      type: 'object',
      properties: { group_id: { type: 'integer' } },
      required: ['group_id'],
    },
  }));

  const client: McpEntryClient = {
    status: () => [makeStatus('big', { tools: bigTools.map((t) => t.name) })],
    listTools: async (_server, opts) => {
      opts?.onSource?.({
        source: 'cache',
        fetchedAtMs: Date.now() - 60_000,
        ageMs: 60_000,
        cachePath: null,
        mayBeStale: true,
        backoff: null,
      });
      return bigTools;
    },
    callTool: async () => ({ content: 'ok' }),
  };

  const mcp = createMcpEntryTool({
    client,
    destructiveEnabled: () => true,
    blobOffload: { dataDir, thresholdTokens: 4000, previewChars: 500 },
  });

  const res = await mcp.handler({ server: 'big', tool: '?群成员名单' }, toolCtx());
  assert.equal(res.isError, undefined, res.content);
  assert.match(res.content, /命中 8 \/ 60 件/u);
  assert.match(res.content, /1\. \[big\] get_group_member_list/u);
  assert.match(res.content, /来自落盘缓存/u);
});
