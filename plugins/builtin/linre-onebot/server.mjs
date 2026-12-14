import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getActionEntry, isReadOnlyAction, loadActionCatalog, searchActions } from './lib/catalog.mjs';
import { OneBotWsClient, maskWsUrl } from './lib/ws-client.mjs';

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'linre-onebot', version: '0.1.0' };

const TOOLS = [
  {
    name: 'search_actions',
    description: '按关键词或分类搜索 OneBot 11 / SnowLuma 可用动作（如资料卡、年龄、群成员、群历史、戳一戳、贴表情、群管理等）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '中英文搜索关键词，留空可按分类浏览' },
        category: { type: 'string', description: '可选分类过滤（如 好友 / 群聊 / 消息 / 互动 / 群管理）' },
        readOnly: { type: 'boolean', description: '可选：true 只看只读动作，false 只看写动作' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回条数上限，默认 15' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_action',
    description: '查看指定 OneBot 11 / SnowLuma 动作的详细参数说明、必填项与只读属性。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: '动作名，例如 get_stranger_info / get_group_member_info / send_poke' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'query_action',
    description: '通过 OneBot 11 正向 WebSocket 执行只读查询动作（例如 get_stranger_info 查 QQ 资料卡/年龄、get_group_member_info 查群成员资料、get_group_msg_history 查群历史、get_login_info 等）。会自动拒绝写动作。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: '只读动作名，例如 get_stranger_info' },
        params: { type: 'object', description: '传给 OneBot 动作的 JSON 参数对象', additionalProperties: true },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 30000, description: '可选超时毫秒数，默认 12000' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'invoke_action',
    description: '通过 OneBot 11 正向 WebSocket 执行任意 OneBot / SnowLuma 动作（包含写操作，如 send_poke、set_msg_emoji_like、set_group_card、set_group_ban、delete_msg、send_like 等）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'OneBot 动作名，例如 send_poke / set_msg_emoji_like' },
        params: { type: 'object', description: '传给 OneBot 动作的 JSON 参数对象', additionalProperties: true },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 30000, description: '可选超时毫秒数，默认 12000' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
];

function textResult(text, isError = false) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

function jsonResult(value, isError = false) {
  return textResult(JSON.stringify(value, null, 2), isError);
}

export function createOneBotMcpHandler(options = {}) {
  const client = options.client ?? new OneBotWsClient(options.wsOptions);
  let catalogPromise = null;

  async function ensureCatalog() {
    if (!catalogPromise) {
      const endpoint = client.getEndpoint();
      catalogPromise = loadActionCatalog(options.repoRoot ?? endpoint.repoRoot);
    }
    return catalogPromise;
  }

  async function callTool(name, rawArgs) {
    if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
      return textResult('参数必须是 JSON 对象', true);
    }
    const args = rawArgs ?? {};
    const catalog = await ensureCatalog();

    if (name === 'search_actions') {
      const results = searchActions(catalog, {
        query: args.query,
        category: args.category,
        readOnly: typeof args.readOnly === 'boolean' ? args.readOnly : undefined,
        limit: args.limit,
      });
      return jsonResult({
        totalCatalogActions: catalog.totalCount,
        extendedCatalogLoaded: catalog.externalLoaded,
        matched: results.length,
        actions: results,
      });
    }

    if (name === 'get_action') {
      if (typeof args.action !== 'string' || !args.action.trim()) {
        return textResult('action 必须是非空字符串', true);
      }
      const entry = getActionEntry(catalog, args.action);
      if (!entry) {
        return textResult(`目录中未找到动作 ${args.action.trim()}（仍可直接用 query_action / invoke_action 调用协议端支持的动作）`, true);
      }
      return jsonResult(entry);
    }

    if (name === 'query_action' || name === 'invoke_action') {
      if (typeof args.action !== 'string' || !args.action.trim()) {
        return textResult('action 必须是非空字符串', true);
      }
      const actionName = args.action.trim();
      if (name === 'query_action' && !isReadOnlyAction(actionName, catalog)) {
        return textResult(`动作 ${actionName} 不是只读查询动作，已拒绝通过 query_action 执行；如确认需要写操作请改用 invoke_action。`, true);
      }
      const params = args.params ?? {};
      if (params === null || typeof params !== 'object' || Array.isArray(params)) {
        return textResult('params 必须是 JSON 对象', true);
      }
      const timeoutMs = typeof args.timeoutMs === 'number'
        ? Math.min(Math.max(Math.trunc(args.timeoutMs), 1000), 30000)
        : undefined;
      const result = await client.callAction(actionName, params, timeoutMs);
      const endpoint = client.lastEndpoint;
      return jsonResult(
        {
          ...result,
          endpoint: endpoint ? maskWsUrl(endpoint.wsUrl) : undefined,
        },
        !result.ok,
      );
    }

    return textResult(`未知工具：${String(name)}`, true);
  }

  async function handleMessage(message) {
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return null;

    if (message.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        },
      };
    }

    if (message.method === 'notifications/initialized' || message.method === 'notifications/cancelled') {
      return null;
    }

    if (message.method === 'ping') {
      return { jsonrpc: '2.0', id: message.id, result: {} };
    }

    if (message.method === 'tools/list') {
      return { jsonrpc: '2.0', id: message.id, result: { tools: TOOLS } };
    }

    if (message.method === 'tools/call') {
      const params = message.params ?? {};
      try {
        const result = await callTool(params.name, params.arguments ?? {});
        return { jsonrpc: '2.0', id: message.id, result };
      } catch (error) {
        return {
          jsonrpc: '2.0',
          id: message.id,
          result: textResult(`linre-onebot: ${error instanceof Error ? error.message : String(error)}`, true),
        };
      }
    }

    if (message.id !== undefined) {
      return {
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: `Method not found: ${message.method}` },
      };
    }
    return null;
  }

  return {
    tools: TOOLS,
    handleMessage,
    close: () => client.close(),
  };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url.toLowerCase() === pathToFileURL(resolve(process.argv[1])).href.toLowerCase();
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const handler = createOneBotMcpHandler();
  const send = (message) => {
    if (message) process.stdout.write(`${JSON.stringify(message)}\n`);
  };

  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    input += chunk;
    let newline;
    while ((newline = input.indexOf('\n')) >= 0) {
      const line = input.slice(0, newline).trim();
      input = input.slice(newline + 1);
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        void handler.handleMessage(parsed).then(send).catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          process.stderr.write(`linre-onebot handleMessage error: ${message}\n`);
          if (parsed && typeof parsed === 'object' && parsed.id !== undefined) {
            try {
              send({
                jsonrpc: '2.0',
                id: parsed.id,
                error: { code: -32603, message },
              });
            } catch { /* ignore */ }
          }
        });
      } catch (error) {
        process.stderr.write(`invalid MCP message: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
  });

  const shutdown = () => {
    handler.close();
    process.exit(0);
  };
  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
