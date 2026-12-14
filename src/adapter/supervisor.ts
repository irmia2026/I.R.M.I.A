import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import type { EventView } from './api.ts';
import type { EventSubscriptionHandle, AfterCommitEventBus } from './event-bus.ts';
import { killProcessTree, killProcessTreeAsync } from '../process/kill-tree.ts';

export const MAX_LINE_BYTES = 16 * 1024 * 1024;
export const INLINE_BODY_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const MAX_STDERR_LINES = 20;
const MAX_STDERR_TAIL_CHARS = 400;
const EXIT_CLOSE_GRACE_MS = 80;

export interface AdapterHttpRequestParams {
  readonly method: string;
  readonly path: string;
  readonly route: string;
  readonly relativePath: string;
  readonly query: Readonly<Record<string, string | readonly string[]>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly contentType?: string;
  readonly body?: unknown;
  readonly bodyBase64?: string;
  readonly bodyFile?: string;
}

export interface AdapterHttpHandleOptions {
  readonly rawBody?: Buffer;
  readonly tmpDir?: string;
  readonly inlineLimitBytes?: number;
}

export interface AdapterHttpJsonResponse {
  readonly kind: 'json';
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: unknown;
}

export interface AdapterHttpBinaryResponse {
  readonly kind: 'binary';
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly bodyBase64: string;
  readonly contentType: string;
}

export interface AdapterHttpFileResponse {
  readonly kind: 'file';
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly filePath: string;
  readonly contentType?: string;
}

export type AdapterHttpResponse =
  | AdapterHttpJsonResponse
  | AdapterHttpBinaryResponse
  | AdapterHttpFileResponse;

export interface AdapterCommandRequestParams {
  readonly command: string;
  readonly method: 'POST' | 'DELETE';
  readonly payload: unknown;
}

export interface AdapterWorkerSpec {
  readonly id: string;
  readonly version: string;
  readonly contentHash: string;
  readonly worker: string;
  readonly capabilities: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly config?: Readonly<Record<string, unknown>>;
}

export interface AdapterWorkerStatus {
  readonly id: string;
  readonly worker: string;
  readonly state: 'starting' | 'ready' | 'failed' | 'stopped';
  readonly error?: string;
}

export interface AdapterSupervisorOptions {
  readonly eventBus: AfterCommitEventBus;
  readonly handshakeTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly onEffectProposal?: (pluginId: string, proposal: unknown) => void | Promise<void>;
  readonly onFailure?: (pluginId: string, error: unknown) => void;
  readonly onEventAppend?: (pluginId: string, contentHash: string, payload: unknown) => string | null;
  /**
   * `model/generate` 的宿主实现（worker → 宿主）。
   *
   * 只做转发：能力门（`model.invoke`）在这一侧，密钥与端点也在这一侧；
   * 插件进程永远看不到 baseUrl / apiKey。抛错即回 JSON-RPC error。
   */
  readonly onModelRequest?: (spec: AdapterWorkerSpec, params: unknown) => Promise<unknown>;
  /**
   * `media/store` 的宿主实现（worker → 宿主）。
   *
   * 插件**不直接写宿主文件系统**：它交字节与扩展名，宿主按内容哈希落盘到
   * `data/media/plugin/<pluginId>/`，只回一个**宿主相对路径**（`send_media` 认得的那种）。
   */
  readonly onAssetStore?: (spec: AdapterWorkerSpec, params: unknown) => Promise<unknown>;
  readonly onAssetResolve?: (spec: AdapterWorkerSpec, params: unknown) => Promise<unknown>;
  readonly spawn?: typeof spawn;
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface WorkerState {
  readonly spec: AdapterWorkerSpec;
  readonly child: ChildProcessWithoutNullStreams;
  readonly pending: Map<string, PendingRequest>;
  subscription: EventSubscriptionHandle | undefined;
  buffer: string;
  stderrLines: string[];
  stdinClosed: boolean;
  failureNotified: boolean;
  exitPendingTimer: ReturnType<typeof setTimeout> | null;
  nextId: number;
  status: AdapterWorkerStatus;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sanitizeStderrText(raw: string, maxChars = MAX_STDERR_TAIL_CHARS): string {
  let out = raw
    .replace(/((?:https?|wss?):\/\/)([^/\s:@]+):([^/\s@]+)@/giu, '$1***:***@')
    .replace(/([?&](?:access_token|token|auth_token|auth|api_key|apikey|secret|password|passwd|pwd|sig|signature|credential)=)([^&#\s"']+)/giu, '$1***')
    .replace(/(authorization\s*[:=]\s*(?:bearer|basic)\s+)([^\s,;'"`]+)/giu, '$1***')
    .replace(/(bearer\s+)([A-Za-z0-9._~+/=-]{8,})/giu, '$1***')
    .replace(/\b((?:access_token|api_key|apikey|secret_key|password|passwd)\s*[:=]\s*["']?)([^\s,"'&;]{4,})/giu, '$1***')
    .trim();
  if (out.length > maxChars) out = `${out.slice(0, maxChars)}…`;
  return out;
}

function stderrTailOf(state: WorkerState): string {
  if (state.stderrLines.length === 0) return '';
  return sanitizeStderrText(state.stderrLines.join(' | '));
}

function writeChildStdin(state: WorkerState, line: string): void {
  const stdin = state.child.stdin;
  if (state.stdinClosed || !stdin.writable || stdin.destroyed) {
    throw new Error('adapter stdin is closed');
  }
  stdin.write(line);
}

function safeJson(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(safeJson);
  const source = value as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(source)) {
    if (/^(?:path|url|uri|data|data_base64|image_base64|base64|token|secret|password|authorization|apiKey)$/iu.test(key)) continue;
    output[key] = safeJson(item);
  }
  return output;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function sanitizeEventData(data: unknown): unknown {
  if (!isRecord(data) || !Array.isArray(data['attachments'])) return safeJson(data);
  const sanitizedAttachments = data['attachments']
    .filter((entry): entry is Record<string, unknown> => isRecord(entry))
    .map((entry) => {
      const type = typeof entry['type'] === 'string' ? entry['type'] : 'unknown';
      const name = typeof entry['name'] === 'string' && entry['name'] !== '' ? entry['name'] : undefined;
      const text = typeof entry['text'] === 'string' && entry['text'] !== '' ? entry['text'] : undefined;
      const rawUrl = typeof entry['url'] === 'string' ? entry['url'].trim() : '';
      const isSticker = entry['isSticker'] === true;
      return {
        type,
        ...(name === undefined ? {} : { name }),
        ...(text === undefined ? {} : { text }),
        ...(isSticker ? { isSticker: true } : {}),
        ...(rawUrl === '' ? {} : { attachmentId: sha256Hex(rawUrl) }),
      };
    });
  return safeJson({ ...data, attachments: sanitizedAttachments });
}

export function adapterEventView(event: EventView<unknown>): EventView<unknown> | null {
  const allowedInternal = event.type === 'channel/message'
    || event.type === 'speak/sent'
    || event.type.startsWith('plugin/');
  if (event.visibility !== 'model' && !allowedInternal) return null;
  return {
    seq: event.seq,
    ts: event.ts,
    type: event.type,
    data: sanitizeEventData(event.data),
    visibility: 'model',
    ...(event.origin === undefined ? {} : { origin: event.origin }),
    ...(event.correlation === undefined ? {} : { correlation: event.correlation }),
  };
}

function normalizeResponseStatus(value: unknown): number {
  if (value === undefined) return 200;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 100 || value > 599) {
    throw new Error('adapter http response status must be an integer between 100 and 599');
  }
  return value;
}

function normalizeResponseHeaders(value: unknown): Readonly<Record<string, string>> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error('adapter http response headers must be an object');
  const headers: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') headers[key] = item;
  }
  return headers;
}

function parseAdapterHttpResponse(raw: unknown): AdapterHttpResponse {
  if (!isRecord(raw)) throw new Error('adapter http response must be an object');
  const status = normalizeResponseStatus(raw['status']);
  const headers = normalizeResponseHeaders(raw['headers']);

  if (typeof raw['filePath'] === 'string') {
    const contentType = typeof raw['contentType'] === 'string' && raw['contentType'].trim() !== ''
      ? raw['contentType'].trim()
      : undefined;
    return {
      kind: 'file',
      status,
      ...(headers === undefined ? {} : { headers }),
      filePath: raw['filePath'],
      ...(contentType === undefined ? {} : { contentType }),
    };
  }

  if (typeof raw['bodyBase64'] === 'string') {
    if (typeof raw['contentType'] !== 'string' || raw['contentType'].trim() === '') {
      throw new Error('adapter binary http response requires a non-empty contentType');
    }
    return {
      kind: 'binary',
      status,
      ...(headers === undefined ? {} : { headers }),
      bodyBase64: raw['bodyBase64'],
      contentType: raw['contentType'].trim(),
    };
  }

  return {
    kind: 'json',
    status,
    ...(headers === undefined ? {} : { headers }),
    body: raw['body'] ?? null,
  };
}

export class AdapterSupervisor {
  private readonly eventBus: AfterCommitEventBus;
  private readonly handshakeTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly onEffectProposal: ((pluginId: string, proposal: unknown) => void | Promise<void>) | undefined;
  private readonly onFailure: ((pluginId: string, error: unknown) => void) | undefined;
  private readonly onModelRequest: ((spec: AdapterWorkerSpec, params: unknown) => Promise<unknown>) | undefined;
  private readonly onAssetStore: ((spec: AdapterWorkerSpec, params: unknown) => Promise<unknown>) | undefined;
  private readonly onAssetResolve: ((spec: AdapterWorkerSpec, params: unknown) => Promise<unknown>) | undefined;
  private readonly spawnProcess: typeof spawn;
  private readonly onEventAppend?: AdapterSupervisorOptions['onEventAppend'];

  private readonly workers = new Map<string, WorkerState>();

  constructor(options: AdapterSupervisorOptions) {
    this.eventBus = options.eventBus;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    if (!Number.isFinite(this.handshakeTimeoutMs) || this.handshakeTimeoutMs < 1) throw new RangeError('invalid handshakeTimeoutMs');
    if (!Number.isFinite(this.requestTimeoutMs) || this.requestTimeoutMs < 1) throw new RangeError('invalid requestTimeoutMs');
    this.onEffectProposal = options.onEffectProposal;
    this.onFailure = options.onFailure;
    this.onModelRequest = options.onModelRequest;
    this.onAssetStore = options.onAssetStore;
    this.onAssetResolve = options.onAssetResolve;
    this.onEventAppend = options.onEventAppend;
    this.spawnProcess = options.spawn ?? spawn;
  }

  statuses(): readonly AdapterWorkerStatus[] {
    return [...this.workers.values()].map((worker) => worker.status);
  }

  hasReadyWorker(pluginId: string): boolean {
    const worker = this.workers.get(pluginId);
    return worker !== undefined && worker.status.state === 'ready';
  }

  async start(specs: readonly AdapterWorkerSpec[]): Promise<void> {
    for (const spec of specs) {
      const existing = this.workers.get(spec.id);
      if (existing !== undefined) {
        if (existing.status.state !== 'failed') continue;
        this.workers.delete(spec.id);
      }
      try {
        await this.startOne(spec);
      } catch (error) {
        const failed = this.workers.get(spec.id);
        if (failed === undefined || !failed.failureNotified) {
          if (failed !== undefined) failed.failureNotified = true;
          this.onFailure?.(spec.id, error);
        }
      }
    }
  }

  async apply(specs: readonly AdapterWorkerSpec[]): Promise<void> {
    const wanted = new Map(specs.map((spec) => [spec.id, spec]));
    for (const id of [...this.workers.keys()]) {
      const current = this.workers.get(id);
      const next = wanted.get(id);
      if (
        next === undefined
        || current?.status.state === 'failed'
        || next.contentHash !== current?.spec.contentHash
        || next.worker !== current?.spec.worker
      ) {
        await this.stopOne(id);
      }
    }
    await this.start(specs);
  }

  async request(pluginId: string, method: string, params?: unknown): Promise<unknown> {
    const worker = this.workers.get(pluginId);
    if (worker === undefined || worker.status.state !== 'ready') throw new Error(`adapter ${pluginId} is not ready`);
    const id = `${pluginId}:${worker.nextId++}:${randomUUID()}`;
    const message = { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) };
    const result = await new Promise<unknown>((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        worker.pending.delete(id);
        reject(new Error(`adapter request timed out: ${method}`));
      }, this.requestTimeoutMs);
      worker.pending.set(id, { resolve: resolvePromise, reject, timer });
      try {
        writeChildStdin(worker, `${JSON.stringify(message)}\n`);
      } catch (error) {
        clearTimeout(timer);
        worker.pending.delete(id);
        reject(error);
      }
    });
    if (isRecord(result) && 'proposal' in result) await this.onEffectProposal?.(pluginId, result.proposal);
    return result;
  }

  async handleHttp(
    pluginId: string,
    params: AdapterHttpRequestParams,
    options: AdapterHttpHandleOptions = {},
  ): Promise<AdapterHttpResponse> {
    const worker = this.workers.get(pluginId);
    if (worker === undefined || worker.status.state !== 'ready') {
      throw new Error(`adapter ${pluginId} is not ready`);
    }
    if (!worker.spec.capabilities.includes('core.route')) {
      throw new Error(`adapter ${pluginId} lacks core.route capability`);
    }

    let tempFilePath: string | undefined;
    let payload: AdapterHttpRequestParams = params;
    if (options.rawBody !== undefined) {
      const limit = options.inlineLimitBytes ?? INLINE_BODY_MAX_BYTES;
      if (options.rawBody.byteLength <= limit) {
        payload = {
          ...params,
          bodyBase64: options.rawBody.toString('base64'),
        };
      } else {
        const tmpRoot = options.tmpDir ?? join(tmpdir(), 'linre-plugin-http');
        mkdirSync(tmpRoot, { recursive: true });
        tempFilePath = join(tmpRoot, `body-${randomUUID()}.bin`);
        writeFileSync(tempFilePath, options.rawBody);
        payload = {
          ...params,
          bodyFile: tempFilePath,
        };
      }
    }

    try {
      const raw = await this.request(pluginId, 'http/handle', payload);
      return parseAdapterHttpResponse(raw);
    } finally {
      if (tempFilePath !== undefined) {
        try {
          rmSync(tempFilePath, { force: true });
        } catch {
          // 忽略临时文件清理失败
        }
      }
    }
  }

  async runCommand(pluginId: string, params: AdapterCommandRequestParams): Promise<AdapterHttpResponse> {
    const worker = this.workers.get(pluginId);
    if (worker === undefined || worker.status.state !== 'ready') {
      throw new Error(`adapter ${pluginId} is not ready`);
    }
    if (!worker.spec.capabilities.includes('core.route')) {
      throw new Error(`adapter ${pluginId} lacks core.route capability`);
    }
    const raw = await this.request(pluginId, 'command/run', params);
    return parseAdapterHttpResponse(raw);
  }

  async stop(): Promise<void> {
    for (const id of [...this.workers.keys()]) await this.stopOne(id);
  }

  private async startOne(spec: AdapterWorkerSpec): Promise<void> {
    const workerPath = resolve(spec.worker);
    const child = this.spawnProcess(process.execPath, [workerPath], {
      cwd: spec.cwd ?? dirname(workerPath),
      env: { ...process.env, ...(spec.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const state: WorkerState = {
      spec,
      child,
      pending: new Map<string, PendingRequest>(),
      subscription: undefined,
      buffer: '',
      stderrLines: [],
      stdinClosed: false,
      failureNotified: false,
      exitPendingTimer: null,
      nextId: 1,
      status: { id: spec.id, worker: basename(workerPath), state: 'starting' },
    };
    this.workers.set(spec.id, state);
    child.stdin.on('error', () => {
      state.stdinClosed = true;
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.readOutput(state, chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      for (const raw of chunk.split(/\r?\n/u)) {
        const line = raw.trim();
        if (line === '') continue;
        state.stderrLines.push(line);
        if (state.stderrLines.length > MAX_STDERR_LINES) {
          state.stderrLines = state.stderrLines.slice(-MAX_STDERR_LINES);
        }
      }
    });
    const reportExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (state.exitPendingTimer !== null) {
        clearTimeout(state.exitPendingTimer);
        state.exitPendingTimer = null;
      }
      if (state.status.state === 'stopped') return;
      const tail = stderrTailOf(state);
      const suffix = tail === '' ? '' : `; stderr: ${tail}`;
      this.failWorker(state, new Error(`adapter exited (${code ?? 'null'}/${signal ?? 'none'})${suffix}`));
    };
    child.once('error', (error) => this.failWorker(state, error));
    child.once('exit', (code, signal) => {
      if (state.status.state === 'stopped') return;
      if (state.exitPendingTimer === null) {
        state.exitPendingTimer = setTimeout(() => {
          reportExit(code, signal);
        }, EXIT_CLOSE_GRACE_MS);
        state.exitPendingTimer.unref?.();
      }
    });
    child.once('close', (code, signal) => {
      reportExit(code, signal);
    });
    try {
      await this.requestWithTimeout(state, 'initialize', {
        protocolVersion: '2',
        protocol: 'linre.adapter.v2',
        adapter: { id: spec.id, version: spec.version },
        capabilities: spec.capabilities,
        ...(spec.config === undefined ? {} : { config: spec.config }),
      }, this.handshakeTimeoutMs);
      if (state.status.state !== 'starting') {
        throw new Error(state.status.error ?? `adapter ${spec.id} aborted during handshake`);
      }
      state.status = { id: spec.id, worker: basename(workerPath), state: 'ready' };
      state.subscription = this.eventBus.subscribeWithHandle({
        types: ['*'],
        timeoutMs: this.requestTimeoutMs,
        handler: async (event) => {
          const view = adapterEventView(event);
          if (view === null) return;
          this.notify(state, 'events/observe', { event: view });
        },
      });
    } catch (error) {
      this.failWorker(state, error);
      throw error;
    }
  }

  private notify(state: WorkerState, method: string, params: unknown): void {
    if (state.status.state !== 'ready') return;
    try {
      writeChildStdin(state, `${JSON.stringify({ jsonrpc: '2.0', method, params }).replace(/\u2028/gu, '\\u2028').replace(/\u2029/gu, '\\u2029')}\n`);
    } catch (error) {
      this.failWorker(state, error);
    }
  }

  private async requestWithTimeout(state: WorkerState, method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    const id = `${state.spec.id}:handshake:${randomUUID()}`;
    return await new Promise<unknown>((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        state.pending.delete(id);
        reject(new Error(`adapter handshake timed out: ${method}`));
      }, timeoutMs);
      state.pending.set(id, { resolve: resolvePromise, reject, timer });
      try {
        writeChildStdin(state, `${JSON.stringify({ jsonrpc: '2.0', id, method, params }).replace(/\u2028/gu, '\\u2028').replace(/\u2029/gu, '\\u2029')}\n`);
      } catch (error) {
        clearTimeout(timer);
        state.pending.delete(id);
        reject(error);
      }
    });
  }

  private readOutput(state: WorkerState, chunk: string): void {
    state.buffer += chunk;
    if (Buffer.byteLength(state.buffer, 'utf8') > MAX_LINE_BYTES * 2) {
      this.failWorker(state, new Error('adapter output buffer too large'));
      return;
    }
    let index = state.buffer.indexOf('\n');
    while (index >= 0) {
      const raw = state.buffer.slice(0, index).trim();
      state.buffer = state.buffer.slice(index + 1);
      if (raw !== '') {
        if (Buffer.byteLength(raw, 'utf8') > MAX_LINE_BYTES) {
          this.failWorker(state, new Error('adapter response too large'));
          return;
        }
        try {
          this.handleMessage(state, JSON.parse(raw) as Record<string, unknown>);
        } catch (error) {
          this.failWorker(state, error);
          return;
        }
      }
      index = state.buffer.indexOf('\n');
    }
  }

  private handleMessage(state: WorkerState, message: Record<string, unknown>): void {
    if (typeof message.method === 'string' && message.id !== undefined) {
      this.handleWorkerRequest(state, message);
      return;
    }
    const id = typeof message.id === 'string' ? message.id : null;
    if (id === null) return;
    const pending = state.pending.get(id);
    if (pending === undefined) return;
    state.pending.delete(id);
    clearTimeout(pending.timer);
    if (message.error !== undefined) pending.reject(new Error(errorText((message.error as Record<string, unknown>)['message'])));
    else pending.resolve(message.result);
  }

  private handleWorkerRequest(state: WorkerState, message: Record<string, unknown>): void {
    const id = message.id;
    const reply = (body: Record<string, unknown>): void => {
      try {
        writeChildStdin(state, `${JSON.stringify({ jsonrpc: '2.0', id, ...body })}\n`);
      } catch {
        // worker 已退或管道已关：忽略回写
      }
    };
    if (message.method === 'effect/propose') {
      const handler = this.onEffectProposal;
      void (async () => {
        try {
          await handler?.(state.spec.id, message.params);
        } catch {
          // 记录失败不影响回执：提案本来就不执行
        }
        reply({ result: { accepted: false, reason: '本版不执行副作用提案：只记录，不入队' } });
      })();
      return;
    }
    if (message.method === 'model/generate') {
      // 能力门在最前面：未声明的插件连参数都不该被解析。
      if (!state.spec.capabilities.includes('model.invoke')) {
        reply({ error: { code: -32003, message: 'model/generate 需要能力 model.invoke' } });
        return;
      }
      const handler = this.onModelRequest;
      if (handler === undefined) {
        reply({ error: { code: -32001, message: 'model/generate 未启用' } });
        return;
      }
      void (async () => {
        try {
          reply({ result: await handler(state.spec, message.params) });
        } catch (error) {
          reply({ error: { code: -32002, message: errorText(error) } });
        }
      })();
      return;
    }
    if (message.method === 'media/store') {
      if (!state.spec.capabilities.includes('asset.store')) {
        reply({ error: { code: -32003, message: 'media/store 需要能力 asset.store' } });
        return;
      }
      const handler = this.onAssetStore;
      if (handler === undefined) {
        reply({ error: { code: -32001, message: 'media/store 未启用' } });
        return;
      }
      void (async () => {
        try {
          reply({ result: await handler(state.spec, message.params) });
        } catch (error) {
          reply({ error: { code: -32002, message: errorText(error) } });
        }
      })();
      return;
    }
    if (message.method === 'media/resolve') {
      if (!state.spec.capabilities.includes('asset.resolve')) {
        reply({ error: { code: -32003, message: 'media/resolve 需要能力 asset.resolve' } });
        return;
      }
      const handler = this.onAssetResolve;
      if (handler === undefined) {
        reply({ error: { code: -32001, message: 'media/resolve 未启用' } });
        return;
      }
      void (async () => {
        try {
          reply({ result: await handler(state.spec, message.params) });
        } catch (error) {
          reply({ error: { code: -32002, message: errorText(error) } });
        }
      })();
      return;
    }
    if (message.method !== 'event/append') {
      reply({ error: { code: -32601, message: `Method not found: ${String(message.method)}` } });
      return;
    }
    const handler = this.onEventAppend;
    if (handler === undefined) {
      reply({ error: { code: -32001, message: 'event/append 未启用' } });
      return;
    }
    let failure: string | null;
    try {
      failure = handler(state.spec.id, state.spec.contentHash, message.params);
    } catch (error) {
      failure = errorText(error);
    }
    if (failure !== null) reply({ error: { code: -32602, message: failure } });
    else reply({ result: { ok: true } });
  }

  private failWorker(state: WorkerState, error: unknown): void {
    if (state.status.state === 'failed' || state.status.state === 'stopped') return;
    if (state.exitPendingTimer !== null) {
      clearTimeout(state.exitPendingTimer);
      state.exitPendingTimer = null;
    }
    const tail = stderrTailOf(state);
    const rawMsg = errorText(error);
    const message = tail !== '' && !rawMsg.includes(tail) ? `${rawMsg}; stderr: ${tail}` : rawMsg;
    state.status = { ...state.status, state: 'failed', error: message };
    state.subscription?.cancel();
    state.subscription = undefined;
    for (const pending of state.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    state.pending.clear();
    if (!state.child.killed && state.child.exitCode === null && state.child.signalCode === null) {
      try {
        state.child.stdin.end();
      } catch {
        // 忽略关闭异常
      }
      killProcessTree(state.child, { forceTree: true });
    }
    if (!state.failureNotified) {
      state.failureNotified = true;
      this.onFailure?.(state.spec.id, error);
    }
  }

  private async stopOne(id: string): Promise<void> {
    const state = this.workers.get(id);
    if (state === undefined) return;
    if (state.exitPendingTimer !== null) {
      clearTimeout(state.exitPendingTimer);
      state.exitPendingTimer = null;
    }
    state.status = { ...state.status, state: 'stopped' };
    const sub = state.subscription;
    state.subscription = undefined;
    sub?.cancel();
    await sub?.drain();
    for (const pending of state.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('adapter stopped'));
    }
    state.pending.clear();
    if (!state.child.killed && state.child.exitCode === null && state.child.signalCode === null) {
      try {
        state.child.stdin.end();
      } catch {
        // 忽略关闭异常
      }
      const exited = await new Promise<boolean>((resolveExit) => {
        const timer = setTimeout(() => resolveExit(state.child.exitCode !== null || state.child.signalCode !== null), 1_000);
        timer.unref?.();
        state.child.once('exit', () => {
          clearTimeout(timer);
          resolveExit(true);
        });
        try {
          state.child.kill();
        } catch {
          clearTimeout(timer);
          resolveExit(true);
        }
      });
      if (!exited && state.child.exitCode === null && state.child.signalCode === null) {
        await killProcessTreeAsync(state.child, { forceTree: true });
      }
    }
    this.workers.delete(id);
  }
}

export { DEFAULT_HANDSHAKE_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS };
