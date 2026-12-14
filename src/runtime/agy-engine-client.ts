/**
 * Irmia Agent — AGY Python 引擎插件常驻客户端与 DsClient 适配器
 *
 * 职责：
 * 1. 拉起并守护 `plugins/builtin/linre-agy-engine/engine_worker.py`（JSON-RPC 2.0 over stdio）；
 * 2. 提供 `runTurn`（heavy 常驻双向流 + 实时事件流）、`generate`（light 独立常驻流）、
 *    `resetSession`、`status`、`stop`（含整棵进程树清理）；
 * 3. 提供 `AgyDsClientAdapter`，满足 L.i.N.R.E 中所有 `ds.generate(...)` 调用点
 *    （九维心绪、注入守卫、话痨话题摘要、每日记忆整理、插件 model/generate、看图）及
 *    `modelFor` / `protocolFor` / `subscribeRetry` / `subscribeProtocol` 契约，
 *    使 heavy 与 light 两条车道可全量切到 AGY 引擎运行。
 *
 * 零外部运行时依赖：只使用 node: 标准库。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

import type { ModelLane } from '../log/types.js';
import type {
  DsFunctionCallOutput,
  DsMessageOutput,
  DsOutputItem,
  DsRequest,
  DsResponse,
  DsStreamCallbacks,
  DsStreamResult,
  DsTool,
  DsUsage,
  RetryInfo,
} from '../model/ds-client.js';
import { DsClientError } from '../model/ds-client.ts';
import type { SwitchDecision } from '../model/transport/registry.js';
import type { ModelProtocol } from '../model/transport/types.js';
import { killProcessTree } from '../process/kill-tree.ts';
import {
  extractAndMaterializeDsInputImages,
  type AgyImageAttachment,
} from './agy-multimodal.ts';

export type AgyDriverKind = 'agy-cli' | 'agy-sdk';
export type AgyPermissionMode = 'default' | 'auto' | 'accept-edits' | 'plan' | 'dangerously-skip-permissions';

export interface AgyEngineClientOptions {
  /** Python 解释器可执行路径或命令名（默认按托管 python → python → py 探测） */
  readonly pythonCommand?: string;
  /** `engine_worker.py` 绝对路径 */
  readonly workerScript: string;
  /** 驱动类型：默认 `agy-cli`（复用本机 Antigravity 个人订阅）；可选 `agy-sdk` */
  readonly driver: AgyDriverKind;
  /** 可选 `agy.exe` 绝对路径（省略时由 worker 自动探测） */
  readonly binaryPath?: string;
  readonly dataDir: string;
  readonly workspaceRoot: string;
  readonly heavyModel: string;
  readonly lightModel: string;
  readonly effort?: string;
  readonly permissionMode?: AgyPermissionMode;
  readonly trustFull?: boolean;
  readonly lightRotateTurns?: number;
  readonly lightRotateTokens?: number;
  /** 宿主回流 MCP 桥地址（`http://127.0.0.1:<port>/mcp`） */
  readonly hostMcpUrl?: string;
  /** 宿主回流 MCP 桥一次性 Bearer Token */
  readonly hostMcpToken?: string;
  /** 可选初始化 RPC 超时毫秒（默认 20_000） */
  readonly initTimeoutMs?: number;
  /** 日志输出回调 */
  readonly onLog?: (line: string) => void;
}

export interface AgyUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly reasoningTokens: number;
}

export interface AgyToolEvent {
  readonly stepIndex?: number;
  readonly toolName: string;
  readonly state?: string;
  readonly parameters?: unknown;
  readonly output?: unknown;
  readonly error?: unknown;
  readonly durationSeconds?: number;
}

export interface AgyStreamEvent {
  readonly requestId?: string;
  readonly lane?: string;
  readonly kind: 'init' | 'text_delta' | 'tool_active' | 'tool_done' | 'step_progress';
  readonly conversationId?: string | null;
  readonly delta?: string;
  readonly stepIndex?: number;
  readonly stepType?: string;
  readonly state?: string;
  readonly toolName?: string;
  readonly tool?: AgyToolEvent;
  readonly init?: Record<string, unknown>;
}

export interface AgyTurnRunResult {
  readonly text: string;
  readonly status: string;
  readonly model: string;
  readonly conversationId: string | null;
  readonly reasoning: string;
  readonly usage: AgyUsage;
  readonly durationMs: number;
  readonly error?: string;
  readonly sessionReset: boolean;
  readonly toolEvents: readonly AgyToolEvent[];
  /** AGY 本轮单次请求观测到的真实上下文输入 token 水位（供宿主框架自动压缩与压力预警使用） */
  readonly contextInputTokens?: number;
}

export interface AgyGenerateResult {
  readonly text: string;
  readonly model: string;
  readonly usage: AgyUsage;
  readonly durationMs: number;
  readonly structuredOutput?: unknown;
}

export interface AgyInitResult {
  readonly driver: string;
  readonly binaryPath?: string;
  readonly heavyModel: string;
  readonly lightModel: string;
  readonly conversationId: string | null;
  readonly hasSavedSession: boolean;
}

interface PendingCall {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
  readonly onEvent?: (event: AgyStreamEvent) => void;
  readonly timer?: ReturnType<typeof setTimeout>;
}

const DEFAULT_INIT_TIMEOUT_MS = 20_000;
const DEFAULT_STOP_GRACE_MS = 3_000;

export function resolvePythonCommand(configured?: string, dataDir?: string): string {
  if (configured !== undefined && configured.trim() !== '') return configured.trim();
  if (dataDir !== undefined) {
    const managedWin = join(dataDir, 'tools', 'python', 'python.exe');
    if (existsSync(managedWin)) return managedWin;
    const managedPosix = join(dataDir, 'tools', 'python', 'bin', 'python3');
    if (existsSync(managedPosix)) return managedPosix;
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

function asUsage(raw: unknown): AgyUsage {
  const rec = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0);
  return {
    inputTokens: num(rec['inputTokens']),
    outputTokens: num(rec['outputTokens']),
    cachedTokens: num(rec['cachedTokens']),
    reasoningTokens: num(rec['reasoningTokens']),
  };
}

export class AgyEngineClient {
  private readonly options: AgyEngineClientOptions;
  private child: ChildProcessWithoutNullStreams | null = null;
  private stdoutBuf = '';
  private nextSeq = 1;
  private readonly pending = new Map<string, PendingCall>();
  private initInfo: AgyInitResult | null = null;
  private startPromise: Promise<AgyInitResult> | null = null;
  private stopped = false;

  constructor(options: AgyEngineClientOptions) {
    this.options = options;
  }

  get heavyModel(): string {
    return this.options.heavyModel;
  }

  get lightModel(): string {
    return this.options.lightModel;
  }

  get dataDir(): string {
    return this.options.dataDir;
  }

  get initializedInfo(): AgyInitResult | null {
    return this.initInfo;
  }

  isRunning(): boolean {
    return this.child !== null && !this.child.killed && this.child.exitCode === null;
  }

  async start(): Promise<AgyInitResult> {
    if (this.initInfo !== null && this.isRunning()) return this.initInfo;
    if (this.startPromise !== null) return await this.startPromise;
    this.stopped = false;
    this.startPromise = this.launchAndInit();
    try {
      const info = await this.startPromise;
      return info;
    } finally {
      this.startPromise = null;
    }
  }

  private async launchAndInit(): Promise<AgyInitResult> {
    const workerAbs = resolve(this.options.workerScript);
    if (!existsSync(workerAbs)) {
      throw new Error(`AGY Python 引擎脚本不存在：${workerAbs}`);
    }
    const pythonCmd = resolvePythonCommand(this.options.pythonCommand, this.options.dataDir);
    const child = spawn(pythonCmd, ['-B', '-u', workerAbs], {
      cwd: dirname(workerAbs),
      env: {
        ...process.env,
        PYTHONDONTWRITEBYTECODE: '1',
        PYTHONUTF8: '1',
        PYTHONIOENCODING: 'utf-8',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    this.stdoutBuf = '';

    child.stdin.on('error', () => {
      // 写入已关闭或启动失败的 stdin 管道时避免未捕获 EPIPE，由 child error/exit 统一收尾
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { this.onStdout(chunk); });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      for (const rawLine of chunk.split(/\r?\n/u)) {
        const line = rawLine.trim();
        if (line !== '') this.options.onLog?.(line);
      }
    });
    child.once('error', (err) => {
      if (this.child === child) {
        this.child = null;
        this.initInfo = null;
      }
      this.failAllPending(new Error(`AGY Python worker 启动失败（${pythonCmd}）：${err.message}`));
    });
    child.once('exit', (code, signal) => {
      const wasExpected = this.stopped;
      if (this.child === child) {
        this.child = null;
        this.initInfo = null;
      }
      if (!wasExpected) {
        const reason = `AGY Python worker 意外退出（code=${code ?? 'null'}, signal=${signal ?? 'none'}）`;
        this.options.onLog?.(`[AGY] ${reason}`);
        this.failAllPending(new Error(reason));
      }
    });

    const initTimeoutMs = this.options.initTimeoutMs !== undefined && this.options.initTimeoutMs > 0
      ? this.options.initTimeoutMs
      : DEFAULT_INIT_TIMEOUT_MS;
    let rawInit: unknown;
    try {
      rawInit = await this.rpc('initialize', {
        driver: this.options.driver,
        ...(this.options.binaryPath === undefined ? {} : { binaryPath: this.options.binaryPath }),
        dataDir: this.options.dataDir,
        workspaceRoot: this.options.workspaceRoot,
        heavyModel: this.options.heavyModel,
        lightModel: this.options.lightModel,
        ...(this.options.effort === undefined ? {} : { effort: this.options.effort }),
        ...(this.options.permissionMode === undefined ? {} : { permissionMode: this.options.permissionMode }),
        trustFull: this.options.trustFull ?? true,
        ...(this.options.lightRotateTurns === undefined ? {} : { lightRotateTurns: this.options.lightRotateTurns }),
        ...(this.options.lightRotateTokens === undefined ? {} : { lightRotateTokens: this.options.lightRotateTokens }),
        ...(this.options.hostMcpUrl === undefined ? {} : { hostMcpUrl: this.options.hostMcpUrl }),
        ...(this.options.hostMcpToken === undefined ? {} : { hostMcpToken: this.options.hostMcpToken }),
      }, { timeoutMs: initTimeoutMs });
    } catch (err) {
      if (this.child === child) {
        this.child = null;
        this.initInfo = null;
      }
      try { child.stdin.end(); } catch { /* ignore */ }
      if (child.pid !== undefined && child.exitCode === null) {
        try {
          killProcessTree(child, { forceTree: true });
        } catch {
          try { child.kill(); } catch { /* ignore */ }
        }
      }
      throw err;
    }

    const rec = rawInit !== null && typeof rawInit === 'object' ? (rawInit as Record<string, unknown>) : {};
    const info: AgyInitResult = {
      driver: typeof rec['driver'] === 'string' ? rec['driver'] : this.options.driver,
      ...(typeof rec['binaryPath'] === 'string' ? { binaryPath: rec['binaryPath'] } : {}),
      heavyModel: typeof rec['heavyModel'] === 'string' ? rec['heavyModel'] : this.options.heavyModel,
      lightModel: typeof rec['lightModel'] === 'string' ? rec['lightModel'] : this.options.lightModel,
      conversationId: typeof rec['conversationId'] === 'string' ? rec['conversationId'] : null,
      hasSavedSession: rec['hasSavedSession'] === true,
    };
    this.initInfo = info;
    return info;
  }

  async runTurn(
    params: {
      prompt: string;
      images?: readonly AgyImageAttachment[];
      model?: string;
      timeoutMs?: number;
    },
    options: {
      onEvent?: (event: AgyStreamEvent) => void;
      signal?: AbortSignal;
    } = {},
  ): Promise<AgyTurnRunResult> {
    await this.start();
    const requestId = `turn:${this.nextSeq++}:${randomUUID()}`;

    const onAbort = (): void => {
      void this.rpc('turn/cancel', { requestId }, { timeoutMs: 5_000 }).catch(() => undefined);
    };
    if (options.signal?.aborted) {
      return {
        text: '',
        status: 'CANCELED',
        model: params.model ?? this.options.heavyModel,
        conversationId: this.initInfo?.conversationId ?? null,
        reasoning: '',
        usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0 },
        durationMs: 0,
        error: '请求在发起前已被取消',
        sessionReset: false,
        toolEvents: [],
      };
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const raw = await this.rpcWithId(
        requestId,
        'turn/run',
        {
          prompt: params.prompt,
          ...(params.images !== undefined && params.images.length > 0 ? { images: params.images } : {}),
          ...(params.model === undefined ? {} : { model: params.model }),
          ...(params.timeoutMs === undefined ? {} : { timeoutMs: params.timeoutMs }),
        },
        {
          ...(options.onEvent === undefined ? {} : { onEvent: options.onEvent }),
          // 外层给比 worker 更宽的兜底超时，避免过早掐断长思考
          ...(params.timeoutMs !== undefined && params.timeoutMs > 0
            ? { timeoutMs: params.timeoutMs + 15_000 }
            : {}),
        },
      );
      const rec = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const cid = typeof rec['conversationId'] === 'string' ? rec['conversationId'] : null;
      if (cid !== null && this.initInfo !== null) {
        this.initInfo = { ...this.initInfo, conversationId: cid, hasSavedSession: true };
      }
      return {
        text: typeof rec['text'] === 'string' ? rec['text'] : '',
        status: typeof rec['status'] === 'string' ? rec['status'] : 'ERROR',
        model: typeof rec['model'] === 'string' ? rec['model'] : (params.model ?? this.options.heavyModel),
        conversationId: cid,
        reasoning: typeof rec['reasoning'] === 'string' ? rec['reasoning'] : '',
        usage: asUsage(rec['usage']),
        durationMs: typeof rec['durationMs'] === 'number' && Number.isFinite(rec['durationMs']) ? Math.trunc(rec['durationMs']) : 0,
        ...(typeof rec['error'] === 'string' ? { error: rec['error'] } : {}),
        sessionReset: rec['sessionReset'] === true,
        toolEvents: Array.isArray(rec['toolEvents']) ? (rec['toolEvents'] as AgyToolEvent[]) : [],
        ...(typeof rec['contextInputTokens'] === 'number' && Number.isFinite(rec['contextInputTokens']) && rec['contextInputTokens'] > 0
          ? { contextInputTokens: Math.trunc(rec['contextInputTokens']) }
          : {}),
      };
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  async generate(
    params: {
      lane: ModelLane;
      input: string;
      images?: readonly AgyImageAttachment[];
      instructions?: string;
      jsonSchema?: Record<string, unknown>;
      model?: string;
      timeoutMs?: number;
    },
    signal?: AbortSignal,
  ): Promise<AgyGenerateResult> {
    await this.start();
    const requestId = `gen:${this.nextSeq++}:${randomUUID()}`;
    const timeoutMs = Math.max(25_000, params.timeoutMs ?? 60_000);

    const onAbort = (): void => {
      void this.rpc('turn/cancel', { requestId }, { timeoutMs: 5_000 }).catch(() => undefined);
    };
    if (signal?.aborted) {
      throw new DsClientError({ kind: 'aborted', code: 'aborted', message: '请求已取消', status: null, retryAfterMs: null, attempts: 1 });
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const raw = await this.rpcWithId(
        requestId,
        'model/generate',
        {
          lane: params.lane,
          input: params.input,
          ...(params.images !== undefined && params.images.length > 0 ? { images: params.images } : {}),
          ...(params.instructions === undefined ? {} : { instructions: params.instructions }),
          ...(params.jsonSchema === undefined ? {} : { jsonSchema: params.jsonSchema }),
          ...(params.model === undefined ? {} : { model: params.model }),
          timeoutMs,
        },
        { timeoutMs: timeoutMs + 15_000 },
      );
      const rec = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      return {
        text: typeof rec['text'] === 'string' ? rec['text'] : '',
        model: typeof rec['model'] === 'string'
          ? rec['model']
          : (params.model ?? (params.lane === 'heavy' ? this.options.heavyModel : this.options.lightModel)),
        usage: asUsage(rec['usage']),
        durationMs: typeof rec['durationMs'] === 'number' && Number.isFinite(rec['durationMs']) ? Math.trunc(rec['durationMs']) : 0,
        ...(rec['structuredOutput'] !== undefined ? { structuredOutput: rec['structuredOutput'] } : {}),
      };
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async resetSession(reason = 'manual'): Promise<void> {
    if (!this.isRunning()) return;
    await this.rpc('session/reset', { reason }, { timeoutMs: 10_000 });
    if (this.initInfo !== null) {
      this.initInfo = { ...this.initInfo, conversationId: null, hasSavedSession: false };
    }
  }

  async status(): Promise<Record<string, unknown>> {
    if (!this.isRunning()) return { initialized: false, running: false };
    const raw = await this.rpc('engine/status', {}, { timeoutMs: 5_000 });
    return raw !== null && typeof raw === 'object'
      ? { running: true, ...(raw as Record<string, unknown>) }
      : { running: true };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const child = this.child;
    if (child === null) return;
    try {
      if (child.exitCode === null && !child.killed) {
        let stopTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            this.rpc('shutdown', {}, { timeoutMs: DEFAULT_STOP_GRACE_MS }).catch(() => undefined),
            new Promise<void>((r) => {
              stopTimer = setTimeout(r, DEFAULT_STOP_GRACE_MS);
              stopTimer.unref?.();
            }),
          ]);
        } finally {
          if (stopTimer !== undefined) clearTimeout(stopTimer);
        }
      }
    } finally {
      try { child.stdin.end(); } catch { /* ignore */ }
      if (child.exitCode === null) {
        try {
          killProcessTree(child, { forceTree: true });
        } catch {
          try { child.kill(); } catch { /* ignore */ }
        }
      }
      this.child = null;
      this.initInfo = null;
      this.failAllPending(new Error('AGY 引擎已关闭'));
    }
  }

  private async rpc(
    method: string,
    params: Record<string, unknown>,
    opts: { timeoutMs?: number; onEvent?: (event: AgyStreamEvent) => void } = {},
  ): Promise<unknown> {
    const id = `${method}:${this.nextSeq++}:${randomUUID()}`;
    return await this.rpcWithId(id, method, params, opts);
  }

  private async rpcWithId(
    id: string,
    method: string,
    params: Record<string, unknown>,
    opts: { timeoutMs?: number; onEvent?: (event: AgyStreamEvent) => void } = {},
  ): Promise<unknown> {
    const child = this.child;
    if (child === null || !child.stdin.writable) {
      throw new Error('AGY Python worker 未就绪');
    }
    return await new Promise<unknown>((resolvePromise, rejectPromise) => {
      const timer = opts.timeoutMs !== undefined && opts.timeoutMs > 0
        ? setTimeout(() => {
            this.pending.delete(id);
            if ((method === 'turn/run' || method === 'model/generate') && this.isRunning()) {
              void this.rpc('turn/cancel', { requestId: id }, { timeoutMs: 5_000 }).catch(() => undefined);
            }
            rejectPromise(new Error(`AGY RPC 超时：${method} (${opts.timeoutMs}ms)`));
          }, opts.timeoutMs)
        : undefined;
      timer?.unref?.();
      this.pending.set(id, {
        resolve: resolvePromise,
        reject: rejectPromise,
        ...(opts.onEvent === undefined ? {} : { onEvent: opts.onEvent }),
        ...(timer === undefined ? {} : { timer }),
      });
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
      try {
        child.stdin.write(`${payload}\n`);
      } catch (err) {
        if (timer !== undefined) clearTimeout(timer);
        this.pending.delete(id);
        rejectPromise(err);
      }
    });
  }

  private onStdout(chunk: string): void {
    this.stdoutBuf += chunk;
    let idx = this.stdoutBuf.indexOf('\n');
    while (idx >= 0) {
      const line = this.stdoutBuf.slice(0, idx).trim();
      this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
      if (line !== '') this.handleLine(line);
      idx = this.stdoutBuf.indexOf('\n');
    }
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      this.options.onLog?.(`[AGY] 忽略非 JSON 输出行：${line.slice(0, 160)}`);
      return;
    }

    // 服务端主动推送的流式事件通知
    if (msg['method'] === 'engine/event' && msg['id'] === undefined) {
      const ev = msg['params'];
      if (ev !== null && typeof ev === 'object' && !Array.isArray(ev)) {
        const typed = ev as AgyStreamEvent;
        const reqId = typeof typed.requestId === 'string' ? typed.requestId : null;
        if (reqId !== null) {
          this.pending.get(reqId)?.onEvent?.(typed);
        }
      }
      return;
    }

    const id = typeof msg['id'] === 'string' ? msg['id'] : null;
    if (id === null) return;
    const call = this.pending.get(id);
    if (call === undefined) return;
    this.pending.delete(id);
    if (call.timer !== undefined) clearTimeout(call.timer);

    if (msg['error'] !== undefined && msg['error'] !== null) {
      const errObj = msg['error'] as Record<string, unknown>;
      const message = typeof errObj['message'] === 'string' ? errObj['message'] : JSON.stringify(msg['error']);
      call.reject(new Error(message));
    } else {
      call.resolve(msg['result']);
    }
  }

  private failAllPending(error: Error): void {
    for (const call of this.pending.values()) {
      if (call.timer !== undefined) clearTimeout(call.timer);
      call.reject(error);
    }
    this.pending.clear();
  }
}

// ──────────────────── DsClient 接口适配层（覆盖 light 车道及辅助调用） ────────────────────

function extractJsonSchema(textFormat: DsRequest['text']): Record<string, unknown> | undefined {
  if (textFormat === undefined) return undefined;
  if (textFormat.type === 'json_schema') return textFormat.schema;
  if (textFormat.type === 'json_object') return { type: 'object' };
  return undefined;
}

const TOOL_BRIDGE_FENCE_RE = /^\s*```(?:json)?\s*\n?([\s\S]*?)\n?\s*```\s*$/iu;

function buildToolBridgeInstructions(baseInstructions: string | undefined, tools: readonly DsTool[]): string {
  const catalog = tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));
  const protocolBlock = [
    '[宿主工具调用桥接协议]',
    '本轮运行在隔离函数调用模式下：禁止调用任何底层本地/终端/MCP 工具。',
    '你必须只输出一个严格合法的 JSON 对象，结构为：',
    '{"text": "给调用方的文本（如先调工具可为空串）", "tool_calls": [{"name": "工具名", "arguments_json": "{\\"参数\\": 值}"}]}',
    '规则：',
    '1. 仅可调用下方清单中声明的工具；不需要调用工具时输出 "tool_calls": [] 并在 "text" 给出最终回答。',
    '2. 每个工具调用的 "arguments_json" 必须是合法的 JSON 对象字符串，字段符合对应 parameters schema。',
    '3. 宿主执行工具后会在后续轮次以 [tool_result <callId>] 回喂结果。',
    `可用工具清单：${JSON.stringify(catalog)}`,
  ].join('\n');
  return baseInstructions && baseInstructions.trim() !== ''
    ? `${baseInstructions.trim()}\n\n${protocolBlock}`
    : protocolBlock;
}

function buildToolBridgeJsonSchema(tools: readonly DsTool[]): Record<string, unknown> {
  const toolNames = tools.map((tool) => tool.name);
  return {
    type: 'object',
    additionalProperties: false,
    required: ['text', 'tool_calls'],
    properties: {
      text: { type: 'string' },
      tool_calls: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['name', 'arguments_json'],
          properties: {
            name: { type: 'string', enum: toolNames },
            arguments_json: { type: 'string' },
          },
        },
      },
    },
  };
}

function normalizeToolArgumentsJson(raw: unknown): string {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '') return '{}';
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return JSON.stringify(parsed);
    } catch {
      return trimmed;
    }
  }
  if (raw !== undefined && raw !== null && typeof raw === 'object') {
    try {
      return JSON.stringify(raw);
    } catch {
      return '{}';
    }
  }
  return '{}';
}

function parseBridgedToolCallResponse(
  structuredOutput: unknown,
  rawText: string,
  allowedToolNames: ReadonlySet<string>,
): { text: string; toolCalls: Array<{ callId: string; name: string; arguments: string }> } {
  let obj: Record<string, unknown> | null = null;
  if (structuredOutput !== null && structuredOutput !== undefined && typeof structuredOutput === 'object' && !Array.isArray(structuredOutput)) {
    obj = structuredOutput as Record<string, unknown>;
  } else {
    const trimmed = rawText.trim();
    const fence = TOOL_BRIDGE_FENCE_RE.exec(trimmed);
    const candidate = fence ? fence[1]!.trim() : trimmed;
    if (candidate.startsWith('{') && candidate.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(candidate);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>;
        }
      } catch {
        obj = null;
      }
    }
  }
  if (obj === null) {
    return { text: rawText, toolCalls: [] };
  }
  const hasToolCallsKey = Object.hasOwn(obj, 'tool_calls') || Object.hasOwn(obj, 'toolCalls');
  const hasTextKey = Object.hasOwn(obj, 'text');
  if (!hasToolCallsKey && !hasTextKey) {
    return { text: rawText, toolCalls: [] };
  }
  const text = typeof obj['text'] === 'string' ? obj['text'] : '';
  const rawCalls = Array.isArray(obj['tool_calls'])
    ? obj['tool_calls']
    : (Array.isArray(obj['toolCalls']) ? obj['toolCalls'] : []);
  const toolCalls: Array<{ callId: string; name: string; arguments: string }> = [];
  for (const item of rawCalls) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec['name'] === 'string' ? rec['name'].trim() : '';
    if (name === '' || !allowedToolNames.has(name)) continue;
    const argsRaw = Object.hasOwn(rec, 'arguments_json')
      ? rec['arguments_json']
      : (Object.hasOwn(rec, 'argumentsJson') ? rec['argumentsJson'] : rec['arguments']);
    toolCalls.push({
      callId: `agy-call-${randomUUID()}`,
      name,
      arguments: normalizeToolArgumentsJson(argsRaw),
    });
  }
  return { text, toolCalls };
}

/**
 * 将 `AgyEngineClient` 包装为与 `DsClient` 兼容的最小表面，供 `RealLoop`、
 * `injection-judge`、`topic`、`memory-maintain`、`vision` 与插件 `model/generate` 使用。
 */
export class AgyDsClientAdapter {
  private readonly engine: AgyEngineClient;
  private streak = 0;
  private lastSentProtocol: ModelProtocol | null = null;

  constructor(engine: AgyEngineClient) {
    this.engine = engine;
  }

  modelFor(lane: ModelLane): string {
    return lane === 'heavy' ? this.engine.heavyModel : this.engine.lightModel;
  }

  protocolFor(_lane: ModelLane): ModelProtocol {
    return 'responses';
  }

  get lastProtocol(): ModelProtocol | null {
    return this.lastSentProtocol;
  }

  get failStreak(): number {
    return this.streak;
  }

  resetFailStreak(): void {
    this.streak = 0;
  }

  subscribeRetry(_listener: (info: RetryInfo) => void): () => void {
    return () => {};
  }

  subscribeProtocol(_listener: (decision: SwitchDecision) => void): () => void {
    return () => {};
  }

  private toDsClientError(err: unknown, signal: AbortSignal | undefined, fallbackCode: string): DsClientError {
    if (err instanceof DsClientError) {
      if (err.kind !== 'aborted') this.streak += 1;
      return err;
    }
    const message = err instanceof Error ? err.message : String(err);
    const aborted = signal?.aborted === true || /取消|aborted|canceled/iu.test(message);
    const timedOut = /超时|timeout/iu.test(message);
    if (!aborted) this.streak += 1;
    return new DsClientError({
      kind: aborted ? 'aborted' : (timedOut ? 'timeout' : 'server'),
      code: aborted ? 'aborted' : (timedOut ? 'timeout' : fallbackCode),
      message,
      status: null,
      retryAfterMs: null,
      attempts: 1,
    });
  }

  async generate(request: DsRequest & { timeoutMs?: number }): Promise<DsResponse> {
    const { text: inputText, images } = extractAndMaterializeDsInputImages(request.input, this.engine.dataDir);
    const jsonSchema = extractJsonSchema(request.text);
    this.lastSentProtocol = 'responses';
    try {
      const res = await this.engine.generate(
        {
          lane: request.lane,
          input: inputText,
          ...(images.length > 0 ? { images } : {}),
          ...(request.instructions === undefined ? {} : { instructions: request.instructions }),
          ...(jsonSchema === undefined ? {} : { jsonSchema }),
          ...(request.model === undefined ? {} : { model: request.model }),
          ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
        },
        request.signal,
      );
      this.streak = 0;
      const usage: DsUsage = {
        inputTokens: res.usage.inputTokens,
        outputTokens: res.usage.outputTokens,
        cachedTokens: res.usage.cachedTokens,
        reasoningTokens: res.usage.reasoningTokens,
      };
      return {
        status: 'completed',
        outputItems: [{ type: 'message', id: `agy-${randomUUID()}`, text: res.text }],
        usage,
        incompleteReason: null,
        model: res.model,
        responseId: null,
        durationMs: res.durationMs,
      };
    } catch (err) {
      throw this.toDsClientError(err, request.signal, 'agy_generate_error');
    }
  }

  async stream(request: DsRequest, callbacks: DsStreamCallbacks = {}): Promise<DsStreamResult> {
    const { text: inputText, images } = extractAndMaterializeDsInputImages(request.input, this.engine.dataDir);
    this.lastSentProtocol = 'responses';
    const tools = request.tools ?? [];

    // 带 tools 声明（如 AGY 模式下的 task 子代理）必须走隔离 generate 车道并透传工具协议，
    // 绝不可塞进主会话 runTurn 或静默丢弃 request.tools。
    if (tools.length > 0) {
      const allowedToolNames = new Set(tools.map((tool) => tool.name));
      const bridgedInstructions = buildToolBridgeInstructions(request.instructions, tools);
      const bridgedSchema = buildToolBridgeJsonSchema(tools);
      try {
        const res = await this.engine.generate(
          {
            lane: request.lane,
            input: inputText,
            ...(images.length > 0 ? { images } : {}),
            instructions: bridgedInstructions,
            jsonSchema: bridgedSchema,
            ...(request.model === undefined ? {} : { model: request.model }),
          },
          request.signal,
        );
        this.streak = 0;
        const parsed = parseBridgedToolCallResponse(res.structuredOutput, res.text, allowedToolNames);
        if (parsed.text !== '') {
          callbacks.onTextDelta?.(parsed.text);
        }
        const outputItems: DsOutputItem[] = [];
        if (parsed.text !== '') {
          const msgItem: DsMessageOutput = {
            type: 'message',
            id: `agy-${randomUUID()}`,
            text: parsed.text,
          };
          outputItems.push(msgItem);
        }
        for (const call of parsed.toolCalls) {
          callbacks.onFunctionCallDelta?.({
            callId: call.callId,
            name: call.name,
            argumentsDelta: call.arguments,
          });
          const fnItem: DsFunctionCallOutput = {
            type: 'function_call',
            id: `agy-fn-${randomUUID()}`,
            callId: call.callId,
            name: call.name,
            arguments: call.arguments,
          };
          outputItems.push(fnItem);
        }
        const usage: DsUsage = {
          inputTokens: res.usage.inputTokens,
          outputTokens: res.usage.outputTokens,
          cachedTokens: res.usage.cachedTokens,
          reasoningTokens: res.usage.reasoningTokens,
        };
        return {
          status: 'completed',
          text: parsed.text,
          reasoning: '',
          toolCalls: parsed.toolCalls,
          outputItems,
          usage,
          incompleteReason: null,
          model: res.model,
          responseId: null,
          durationMs: res.durationMs,
          interrupted: false,
          failure: null,
        };
      } catch (err) {
        throw this.toDsClientError(err, request.signal, 'agy_stream_error');
      }
    }

    const prompt = request.instructions ? `${request.instructions}\n\n${inputText}` : inputText;
    try {
      const res = await this.engine.runTurn(
        {
          prompt,
          ...(images.length > 0 ? { images } : {}),
          ...(request.model === undefined ? {} : { model: request.model }),
        },
        {
          onEvent: (ev) => {
            if (ev.kind === 'text_delta' && typeof ev.delta === 'string') {
              callbacks.onTextDelta?.(ev.delta);
            }
          },
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        },
      );
      if (res.reasoning !== '') {
        callbacks.onReasoningDelta?.(res.reasoning);
      }
      const failed = res.status !== 'SUCCESS';
      if (!failed) {
        this.streak = 0;
      } else if (res.status !== 'CANCELED') {
        this.streak += 1;
      }
      const usage: DsUsage = {
        inputTokens: res.usage.inputTokens,
        outputTokens: res.usage.outputTokens,
        cachedTokens: res.usage.cachedTokens,
        reasoningTokens: res.usage.reasoningTokens,
      };
      const outputItems: DsOutputItem[] = [];
      if (res.reasoning !== '') {
        outputItems.push({ type: 'reasoning', id: `agy-r-${randomUUID()}`, text: res.reasoning });
      }
      if (res.text !== '') {
        outputItems.push({ type: 'message', id: `agy-${randomUUID()}`, text: res.text });
      }
      return {
        status: failed ? (res.status === 'CANCELED' || res.status === 'TIMEOUT' ? 'incomplete' : 'failed') : 'completed',
        text: res.text,
        reasoning: res.reasoning,
        toolCalls: [],
        outputItems,
        usage,
        incompleteReason: null,
        model: res.model,
        responseId: res.conversationId,
        durationMs: res.durationMs,
        interrupted: res.status === 'CANCELED' || res.status === 'TIMEOUT',
        failure: failed
          ? {
              code: res.status === 'CANCELED' ? 'aborted' : (res.status === 'TIMEOUT' ? 'timeout_silent' : 'agy_error'),
              message: res.error ?? `AGY 返回状态 ${res.status}`,
            }
          : null,
      };
    } catch (err) {
      throw this.toDsClientError(err, request.signal, 'agy_stream_error');
    }
  }
}
