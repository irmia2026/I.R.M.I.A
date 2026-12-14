/**
 * Irmia Agent — AGY 宿主工具回流桥（Streamable HTTP MCP，仅监听 127.0.0.1 随机端口）
 *
 * 作用：
 * 把 L.i.N.R.E 宿主当前活着的 `ToolRegistry`（speak / report / send_media / read_channel /
 * memory_read / memory_write / update_state / todo / timer / plugin__* 等）实时暴露给
 * `agy.exe` 调用。所有副作用仍然走宿主自己的 `executeToolCalls`、`authzGate`、`planMode`、
 * 两阶段落库（`tool/call` → `tool/result`）与 OneBot 绑定，绝不绕过宿主硬读写磁盘。
 *
 * 安全纪律：
 * 1. 只绑定 `127.0.0.1` 临时随机端口（port 0）；
 * 2. 每次启动生成 32 字节随机 hex Bearer Token，使用常数时间比对校验 `Authorization` 头；
 * 3. 请求体上限 4 MiB；不接受任何跨域；
 * 4. 工具调用必须在活跃 Turn 期间进行（或走受限只读上下文），并自动把工具调用记入事件日志。
 *
 * 零外部运行时依赖：只使用 node: 标准库。
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import type { ListForModelOptions, ToolRegistry } from '../tools/registry.js';
import { AGENT_VERSION } from '../version.ts';

const SUPPORTED_PROTOCOL_VERSION = '2025-03-26';
const DEFAULT_SSE_KEEPALIVE_MS = 15_000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_BRIDGE_IMAGES_PER_CALL = 8;
const MAX_BRIDGE_IMAGE_BASE64_CHARS = 8 * 1024 * 1024;
const MAX_BRIDGE_IMAGES_TOTAL_BASE64_CHARS = 16 * 1024 * 1024;
const ALLOWED_BRIDGE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

/** 排除会引发子代理递归套娃的元工具（`mcp` 已支持启发式行为搜索，放行给 AGY 使用） */
const EXCLUDED_BRIDGE_TOOLS = new Set<string>(['task']);

const HOST_BRIDGE_SERVER_NAME = 'linre-host';

export interface HostBridgeImageContent {
  readonly data: string;
  readonly mimeType: string;
}

export interface HostBridgeToolResult {
  readonly content: string;
  readonly isError: boolean;
  /** 可选内联图片列表：按标准 MCP `ImageContent` 随 `tools/call` 返回，供 AGY 原生看图 */
  readonly images?: readonly HostBridgeImageContent[];
}

function sanitizeBridgeImages(images: readonly HostBridgeImageContent[] | undefined): HostBridgeImageContent[] {
  if (!Array.isArray(images) || images.length === 0) return [];
  const out: HostBridgeImageContent[] = [];
  const seen = new Set<string>();
  let totalChars = 0;
  for (const img of images) {
    if (out.length >= MAX_BRIDGE_IMAGES_PER_CALL) break;
    if (img === null || typeof img !== 'object') continue;
    const rawMime = typeof img.mimeType === 'string' ? img.mimeType.trim().toLowerCase().split(';')[0]?.trim() ?? '' : '';
    const mimeType = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
    if (!ALLOWED_BRIDGE_IMAGE_MIMES.has(mimeType)) continue;
    const data = typeof img.data === 'string' ? img.data.replace(/\s+/gu, '') : '';
    if (data.length === 0 || data.length > MAX_BRIDGE_IMAGE_BASE64_CHARS) continue;
    if (totalChars + data.length > MAX_BRIDGE_IMAGES_TOTAL_BASE64_CHARS) continue;
    const digest = createHash('sha256').update(mimeType).update('\u0000').update(data).digest('hex');
    if (seen.has(digest)) continue;
    seen.add(digest);
    totalChars += data.length;
    out.push({ data, mimeType });
  }
  return out;
}

export type HostBridgeToolExecutor = (
  name: string,
  args: Record<string, unknown>,
) => Promise<HostBridgeToolResult>;

export interface AgyHostMcpBridgeOptions {
  readonly getRegistry: () => ToolRegistry | null;
  /** 与 ToolRegistry.listForModel 同口径：false/undefined=全禁，true=全开，string[]=白名单 */
  readonly includeDestructive: () => boolean | readonly string[];
  /** SSE 心跳保活周期毫秒（默认 15_000；<= 0 时关闭） */
  readonly sseKeepaliveMs?: number;
  readonly onLog?: (line: string) => void;
}

function bearerMatches(authHeader: string | undefined, expectedToken: string): boolean {
  if (typeof authHeader !== 'string') return false;
  const prefix = 'Bearer ';
  if (!authHeader.startsWith(prefix)) return false;
  const provided = authHeader.slice(prefix.length).trim();
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const declaredLength = req.headers['content-length'];
  if (typeof declaredLength === 'string' && declaredLength.trim() !== '') {
    const parsedLen = Number(declaredLength);
    if (Number.isFinite(parsedLen) && parsedLen > MAX_BODY_BYTES) {
      req.pause();
      throw new PayloadTooLargeError('请求体超过 4 MiB 上限');
    }
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      req.pause();
      throw new PayloadTooLargeError('请求体超过 4 MiB 上限');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw === '') return null;
  return JSON.parse(raw) as unknown;
}

function writeJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload, 'utf8')),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

export class AgyHostMcpBridge {
  private readonly options: AgyHostMcpBridgeOptions;
  private readonly token: string;
  private server: Server | null = null;
  private listenUrl: string | null = null;
  private activeExecutor: HostBridgeToolExecutor | null = null;
  private activeModelVisibility: ListForModelOptions | null = null;
  private readonly sseClients = new Set<ServerResponse>();
  private sseKeepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private toolsRevision = 0;

  constructor(options: AgyHostMcpBridgeOptions) {
    this.options = options;
    this.token = randomBytes(32).toString('hex');
  }

  get url(): string | null {
    return this.listenUrl;
  }

  get running(): boolean {
    return this.server !== null && this.listenUrl !== null;
  }

  get bearerToken(): string {
    return this.token;
  }

  get revision(): number {
    return this.toolsRevision;
  }

  /**
   * 插件热重载或工具集合变动后调用：向所有订阅了 Streamable HTTP SSE 的客户端广播
   * `notifications/tools/list_changed`，客户端可立即重拉 `tools/list` 而无需重启进程。
   */
  notifyToolsChanged(): number {
    this.toolsRevision += 1;
    const frame = `data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n\n`;
    let delivered = 0;
    for (const client of [...this.sseClients]) {
      if (client.destroyed || client.writableEnded) {
        this.sseClients.delete(client);
        continue;
      }
      try {
        client.write(frame);
        delivered += 1;
      } catch {
        this.sseClients.delete(client);
      }
    }
    return delivered;
  }

  /**
   * 绑定当前活跃 Turn 的工具执行器（在 `AgyTurnEngine.runTurn` 的 `try/finally` 内使用）。
   */
  bindTurnExecutor(
    executor: HostBridgeToolExecutor | null,
    modelVisibility: ListForModelOptions | null = null,
  ): void {
    this.activeExecutor = executor;
    this.activeModelVisibility = executor === null ? null : modelVisibility;
  }

  private resolveVisibilityOptions(): ListForModelOptions {
    if (this.activeModelVisibility !== null) {
      return this.activeModelVisibility;
    }
    return { includeDestructive: this.options.includeDestructive() };
  }

  private checkToolAllowed(registry: ToolRegistry, name: string): string | null {
    const def = registry.get(name);
    if (def === null) {
      return `未知宿主工具：${name}`;
    }
    if (registry.isDisabled(name)) {
      return `宿主工具已被禁用：${name}`;
    }
    if (registry.isHidden(name)) {
      return `宿主工具已被隐藏，不可调用：${name}`;
    }
    const visOpts = this.resolveVisibilityOptions();
    if (visOpts.allowOnly !== undefined) {
      if (!visOpts.allowOnly.includes(name)) {
        return `当前轮次白名单未放行宿主工具：${name}`;
      }
      return null;
    }
    if (def.sideEffect === 'destructive') {
      const policy = visOpts.includeDestructive;
      const allowed = policy === true || (Array.isArray(policy) && policy.includes(name));
      if (!allowed) {
        return `高危宿主工具未被白名单允许：${name}`;
      }
    }
    return null;
  }

  async start(): Promise<{ url: string; token: string }> {
    if (this.server !== null && this.listenUrl !== null) {
      return { url: this.listenUrl, token: this.token };
    }
    const server = createServer((req, res) => {
      void this.handleHttp(req, res).catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        this.options.onLog?.(`[AGY] 宿主回流桥请求处理异常：${message}`);
        try {
          if (!res.headersSent && !res.destroyed) {
            writeJson(res, 500, {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32603, message: `内部错误：${message}` },
            });
          } else if (!res.writableEnded && !res.destroyed) {
            res.end();
          }
        } catch {
          try { req.destroy(); } catch { /* ignore */ }
        }
      });
    });
    await new Promise<void>((resolvePromise, rejectPromise) => {
      server.once('error', rejectPromise);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', rejectPromise);
        resolvePromise();
      });
    });
    const addr = server.address();
    if (addr === null || typeof addr === 'string') {
      server.close();
      throw new Error('AgyHostMcpBridge 无法解析监听端口');
    }
    this.server = server;
    this.listenUrl = `http://127.0.0.1:${addr.port}/mcp`;
    const keepaliveMs = this.options.sseKeepaliveMs ?? DEFAULT_SSE_KEEPALIVE_MS;
    if (keepaliveMs > 0) {
      this.sseKeepaliveTimer = setInterval(() => {
        if (this.sseClients.size === 0) return;
        for (const client of [...this.sseClients]) {
          if (client.destroyed || client.writableEnded) {
            this.sseClients.delete(client);
            continue;
          }
          try {
            client.write(': keepalive\n\n');
          } catch {
            this.sseClients.delete(client);
          }
        }
      }, keepaliveMs);
      this.sseKeepaliveTimer.unref?.();
    }
    this.options.onLog?.(`[AGY] 宿主工具回流桥已监听 ${this.listenUrl}`);
    return { url: this.listenUrl, token: this.token };
  }

  async stop(): Promise<void> {
    this.activeExecutor = null;
    this.activeModelVisibility = null;
    if (this.sseKeepaliveTimer !== null) {
      clearInterval(this.sseKeepaliveTimer);
      this.sseKeepaliveTimer = null;
    }
    for (const client of [...this.sseClients]) {
      try {
        if (!client.writableEnded) client.end();
        client.destroy();
      } catch {
        // ignore close error
      }
    }
    this.sseClients.clear();
    const server = this.server;
    this.server = null;
    this.listenUrl = null;
    if (server === null) return;
    await new Promise<void>((resolvePromise) => {
      server.close(() => { resolvePromise(); });
      server.closeIdleConnections?.();
    });
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '/').split('?')[0];
    if (path !== '/mcp' && path !== '/mcp/') {
      this.options.onLog?.(`[AGY] 宿主回流桥拒绝 404: ${req.method ?? '?'} ${path}`);
      writeJson(res, 404, { error: 'Not Found' });
      return;
    }
    // 拒绝所有携带 Origin 头的浏览器跨域请求（防 DNS Rebinding / 跨站探测）
    if (req.headers.origin !== undefined) {
      this.options.onLog?.(`[AGY] 宿主回流桥拒绝 403 (Origin): ${req.method ?? '?'} ${path}`);
      writeJson(res, 403, { error: 'Forbidden: cross-origin requests are not allowed' });
      return;
    }
    if (!bearerMatches(req.headers.authorization, this.token)) {
      this.options.onLog?.(`[AGY] 宿主回流桥拒绝 401 (Unauthorized): ${req.method ?? '?'} ${path}`);
      writeJson(res, 401, { error: 'Unauthorized' });
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      this.sseClients.add(res);
      const cleanup = (): void => { this.sseClients.delete(res); };
      req.on('close', cleanup);
      res.on('close', cleanup);
      return;
    }
    if (req.method !== 'POST') {
      this.options.onLog?.(`[AGY] 宿主回流桥拒绝 405: ${req.method ?? '?'} ${path}`);
      res.writeHead(405, { Allow: 'GET, POST, DELETE' });
      res.end();
      return;
    }

    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        this.options.onLog?.(`[AGY] 宿主回流桥拒绝 413: ${err.message}`);
        req.on('error', () => {});
        if (!res.headersSent && !res.destroyed) {
          let destroyTimer: ReturnType<typeof setTimeout> | undefined;
          const finishDestroy = (): void => {
            if (destroyTimer !== undefined) clearTimeout(destroyTimer);
            if (!req.destroyed) req.destroy();
          };
          destroyTimer = setTimeout(finishDestroy, 200);
          destroyTimer.unref?.();
          res.once('finish', finishDestroy);
          writeJson(
            res,
            413,
            {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32600, message: err.message },
            },
            { Connection: 'close' },
          );
        } else {
          req.destroy();
        }
        return;
      }
      const parseMsg = err instanceof Error ? err.message : String(err);
      this.options.onLog?.(`[AGY] 宿主回流桥拒绝 400 (JSON 解析失败): ${parseMsg}`);
      writeJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: parseMsg },
      });
      return;
    }

    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      this.options.onLog?.('[AGY] 宿主回流桥拒绝 400: 请求体不是 JSON-RPC 对象（可能是空体或非对象）');
      writeJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: '请求必须是 JSON-RPC 对象' },
      });
      return;
    }

    const msg = body as Record<string, unknown>;
    const method = typeof msg['method'] === 'string' ? msg['method'] : '';
    const id = msg['id'];
    const params = msg['params'] !== null && typeof msg['params'] === 'object' && !Array.isArray(msg['params'])
      ? (msg['params'] as Record<string, unknown>)
      : {};

    // Notification（无 id）：按 Streamable HTTP MCP 规范返回 202
    if (id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }

    if (method === 'initialize') {
      const requested = typeof params['protocolVersion'] === 'string' ? params['protocolVersion'] : SUPPORTED_PROTOCOL_VERSION;
      const protocolVersion = ['2025-06-18', '2025-03-26', '2024-11-05'].includes(requested)
        ? requested
        : SUPPORTED_PROTOCOL_VERSION;
      const sessionId = randomUUID();
      writeJson(
        res,
        200,
        {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: 'linre-host', version: AGENT_VERSION },
          },
        },
        { 'Mcp-Session-Id': sessionId },
      );
      return;
    }

    if (method === 'ping') {
      writeJson(res, 200, { jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      const registry = this.options.getRegistry();
      if (registry === null) {
        writeJson(res, 200, { jsonrpc: '2.0', id, result: { tools: [] } });
        return;
      }
      const defs = registry.listForModel(this.resolveVisibilityOptions());
      const tools = defs
        .filter((def) => !EXCLUDED_BRIDGE_TOOLS.has(def.name))
        .map((def) => ({
          name: def.name,
          // AGY 回流桥走动态 MCP 工具面、不进原生 RENDER_VERSION 冻结前缀，可附带 AGY 专属指路
          description: def.name === 'mcp'
            ? `${def.description}支持启发式行为搜索：tool="?关键词"（可省略 server 跨全部 server 搜 Top-8 并带精简入参签名），tool="*" 只看名字。`
            : def.name === 'vision_read'
              ? `${def.description}paths 也支持直接传 http(s):// 图片 URL（如 QQ 群图直链）；inline=true 时回流桥会直接随 MCP 返回原生图像块让你看见，无需先下载。`
              : def.description,
          inputSchema: def.parameters,
        }));
      writeJson(res, 200, { jsonrpc: '2.0', id, result: { tools } });
      return;
    }

    if (method === 'tools/call') {
      const name = typeof params['name'] === 'string' ? params['name'].trim() : '';
      const rawArgs = params['arguments'];
      const args = rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};
      if (name === '' || EXCLUDED_BRIDGE_TOOLS.has(name)) {
        const msgText = `宿主工具不可用或已被禁止：${name || '(空名)'}`;
        this.options.onLog?.(`[AGY] 宿主回流桥 tools/call 拒绝: ${msgText}`);
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: msgText }],
            isError: true,
          },
        });
        return;
      }
      if (
        name === 'mcp'
        && typeof args['server'] === 'string'
        && args['server'].trim().toLowerCase() === HOST_BRIDGE_SERVER_NAME
      ) {
        this.options.onLog?.('[AGY] 宿主回流桥 tools/call 拒绝: 禁止递归调用 linre-host');
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: '禁止通过宿主 mcp 工具递归调用 linre-host 自身。' }],
            isError: true,
          },
        });
        return;
      }
      const registry = this.options.getRegistry();
      if (registry === null) {
        this.options.onLog?.(`[AGY] 宿主回流桥 tools/call(${name}) 拒绝: registry 未就绪`);
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: '宿主工具注册表尚未就绪，拒绝执行宿主工具。' }],
            isError: true,
          },
        });
        return;
      }
      const deniedReason = this.checkToolAllowed(registry, name);
      if (deniedReason !== null) {
        this.options.onLog?.(`[AGY] 宿主回流桥 tools/call(${name}) 拒绝: ${deniedReason}`);
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: deniedReason }],
            isError: true,
          },
        });
        return;
      }
      const executor = this.activeExecutor;
      if (executor === null) {
        this.options.onLog?.(`[AGY] 宿主回流桥 tools/call(${name}) 拒绝: 无活跃宿主 Turn`);
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: '当前没有活跃的宿主 Turn 上下文，拒绝执行宿主工具。' }],
            isError: true,
          },
        });
        return;
      }
      try {
        const out = await executor(name, args);
        if (out.isError) {
          this.options.onLog?.(`[AGY] 宿主回流桥 tools/call(${name}) 返回 isError=true: ${out.content.slice(0, 200)}`);
        }
        const images = sanitizeBridgeImages(out.images);
        const contentParts: Array<Record<string, unknown>> = [{ type: 'text', text: out.content }];
        for (const img of images) {
          contentParts.push({
            type: 'image',
            data: img.data,
            mimeType: img.mimeType,
          });
        }
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            content: contentParts,
            ...(out.isError ? { isError: true } : {}),
          },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.options.onLog?.(`[AGY] 宿主回流桥 tools/call(${name}) 执行异常: ${message}`);
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `宿主工具执行失败：${message}` }],
            isError: true,
          },
        });
      }
      return;
    }

    this.options.onLog?.(`[AGY] 宿主回流桥收到未知方法: ${method || '(空)'}`);

    writeJson(res, 200, {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
}
