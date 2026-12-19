import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { ComputerConfig } from './config.ts';

export class ComputerError extends Error {
  readonly code: string;
  constructor(message: string, code = 'COMPUTER_ERROR') { super(message); this.code = code; }
}

export interface ComputerReply {
  result: Record<string, unknown>;
  image?: { key: string; mime: string; bytes: number } | null;
}

interface Pending { child: ChildProcessWithoutNullStreams; resolve: (reply: ComputerReply) => void; reject: (error: Error) => void }
export interface ComputerSessionOptions {
  platform?: NodeJS.Platform;
  workerPath?: string;
  resolvePython?: () => Promise<string>;
}

export class ComputerSession {
  readonly dataDir: string;
  private readonly options: ComputerSessionOptions;
  private config: ComputerConfig;
  private child: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private chain: Promise<unknown> = Promise.resolve();
  private starting: Promise<void> | null = null;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private aborter = new AbortController();
  private lastError = '';
  private paused = false;
  private disposed = false;
  private generation = 0;
  private readonly closing = new WeakSet<ChildProcessWithoutNullStreams>();
  private readonly stopping = new Map<ChildProcessWithoutNullStreams, Promise<void>>();
  constructor(dataDir: string, config: ComputerConfig, options: ComputerSessionOptions = {}) {
    this.dataDir = dataDir; this.options = options; this.config = { ...config };
  }
  get enabled(): boolean { return this.config.enabled && !this.disposed; }
  get operationSignal(): AbortSignal { return this.aborter.signal; }
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.catch(() => undefined).then(fn); this.chain = next; return next;
  }
  status(): Record<string, unknown> {
    const platform = this.options.platform ?? process.platform;
    const supported = ['win32', 'linux', 'darwin'].includes(platform);
    return { config: { ...this.config }, supported, available: supported, running: this.child !== null,
      paused: this.paused, lastError: this.lastError, platform, experimental: supported && platform !== 'win32', engine: 'deskhand-native' };
  }
  private resetIdle(): void {
    if (this.idle) clearTimeout(this.idle);
    if (!this.enabled || !this.child) { this.idle = null; return; }
    this.idle = setTimeout(() => { void this.close(); }, this.config.idleTimeoutMin * 60_000);
    this.idle.unref();
  }
  private async start(): Promise<void> {
    if (this.child) return;
    if (this.starting) return this.starting;
    this.starting = this.startWorker();
    try { await this.starting; } finally { this.starting = null; }
  }
  private async startWithSignal(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    let onAbort: () => void = () => undefined;
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => {
        void this.close();
        reject(new ComputerError('启动已取消。', 'E_ABORTED'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    try { await Promise.race([this.start(), cancelled]); }
    finally { signal.removeEventListener('abort', onAbort); }
  }
  private async startWorker(): Promise<void> {
    const generation = this.generation;
    if (!['win32', 'linux', 'darwin'].includes(this.options.platform ?? process.platform)) throw new ComputerError('此平台暂不支持计算机操作。', 'COMPUTER_UNSUPPORTED');
    const python = this.config.pythonPath || await this.options.resolvePython?.() || 'python';
    if (generation !== this.generation || !this.enabled) throw new ComputerError('启动已取消。', 'E_ABORTED');
    const worker = this.options.workerPath ?? fileURLToPath(new URL('./python/worker.py', import.meta.url));
    const child = spawn(python, ['-I', '-B', '-u', worker, '--data-dir', this.dataDir, '--config', JSON.stringify(this.config)], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });
    this.child = child;
    let buffer = '';
    let stderr = '';
    let readyResolve: () => void;
    let readyReject: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    const timeout = setTimeout(() => readyReject(new ComputerError('计算机操作引擎启动超时。', 'COMPUTER_START_TIMEOUT')), 20_000);
    const failed = (error: Error): void => {
      if (!this.closing.has(child)) this.lastError = error.message;
      readyReject(error);
      for (const [id, item] of this.pending) if (item.child === child) { item.reject(error); this.pending.delete(id); }
      if (this.child === child) this.child = null;
    };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdin.on('error', error => failed(error));
    child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-4000); });
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > 512 * 1024) { failed(new ComputerError('引擎输出超过容量限制。', 'COMPUTER_OUTPUT_LIMIT')); child.kill(); return; }
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        try {
          const message = JSON.parse(line);
          if (message.state && typeof message.state.paused === 'boolean') {
            if (!this.closing.has(child)) this.paused = message.state.paused;
            continue;
          }
          if (message.ready) {
            const state = message.ready;
            if (!state.supported || !Array.isArray(state.missing) || state.missing.length) {
              failed(new ComputerError(`计算机操作组件不可用：${Array.isArray(state.missing) ? state.missing.join('、') : '无法检测运行环境'}。`, 'COMPUTER_DEPENDENCIES'));
              child.kill();
            } else { this.lastError = ''; readyResolve(); }
            continue;
          }
          const item = this.pending.get(message.id);
          if (!item || !message.result || typeof message.result !== 'object') continue;
          this.pending.delete(message.id);
          if (message.result.paused === true && !this.closing.has(child)) this.paused = true;
          item.resolve(message as ComputerReply);
        } catch { failed(new ComputerError('引擎返回了无效数据。', 'COMPUTER_PROTOCOL')); child.kill(); }
      }
    });
    child.once('error', error => failed(new ComputerError(`计算机操作引擎无法启动：${error.message}`, 'COMPUTER_RUNTIME')));
    child.once('exit', () => failed(new ComputerError(`计算机操作引擎已退出。${stderr ? ` ${stderr.slice(-800)}` : ''}`, 'COMPUTER_EXITED')));
    try { await ready; }
    catch (error) { child.kill(); throw error; }
    finally { clearTimeout(timeout); }
  }
  async request(op: 'read' | 'act' | 'control', args: Record<string, unknown>, signal: AbortSignal): Promise<ComputerReply> {
    signal.throwIfAborted();
    if (!this.enabled) throw new ComputerError('计算机操作已关闭。', 'COMPUTER_DISABLED');
    if (this.paused && op !== 'control') throw new ComputerError('计算机操作已暂停，请在官方拓展中恢复。', 'COMPUTER_PAUSED');
    const id = this.nextId++;
    const line = JSON.stringify({ id, op, args }) + '\n';
    if (Buffer.byteLength(line) > 128 * 1024) throw new ComputerError('操作参数超过容量上限。', 'COMPUTER_INPUT_LIMIT');
    await this.startWithSignal(signal); signal.throwIfAborted();
    if (this.idle) clearTimeout(this.idle);
    const child = this.child!;
    let onAbort: () => void = () => undefined;
    try {
      return await new Promise<ComputerReply>((resolve, reject) => {
        onAbort = () => {
          this.pending.delete(id);
          if (!child.stdin.destroyed) child.stdin.write('{"op":"cancel"}\n');
          void this.stopChild(child);
          reject(new ComputerError('操作已取消；已完成的输入不会自动重试。', 'E_ABORTED'));
        };
        this.pending.set(id, { child, resolve, reject });
        signal.addEventListener('abort', onAbort, { once: true });
        child.stdin.write(line, error => { if (error) { this.pending.delete(id); reject(error); } });
        if (signal.aborted) onAbort();
      });
    } finally { signal.removeEventListener('abort', onAbort); this.resetIdle(); }
  }
  private stopChild(child: ChildProcessWithoutNullStreams): Promise<void> {
    const old = this.stopping.get(child);
    if (old) return old;
    const stop = this.finishStopChild(child).finally(() => this.stopping.delete(child));
    this.stopping.set(child, stop);
    return stop;
  }
  private async finishStopChild(child: ChildProcessWithoutNullStreams): Promise<void> {
    this.closing.add(child);
    if (this.child === child) this.child = null;
    if (child.exitCode !== null || child.killed) return;
    if (!child.stdin.destroyed) { child.stdin.write('{"op":"shutdown"}\n'); child.stdin.end(); }
    await Promise.race([new Promise<void>(resolve => child.once('exit', () => resolve())), delay(900)]);
    if (child.exitCode === null) {
      child.kill();
      await Promise.race([new Promise<void>(resolve => child.once('exit', () => resolve())), delay(500)]);
    }
  }
  async close(): Promise<void> {
    this.generation++;
    if (this.idle) { clearTimeout(this.idle); this.idle = null; }
    this.aborter.abort();
    const child = this.child;
    if (child) await this.stopChild(child);
    await Promise.all(this.stopping.values());
    this.aborter = new AbortController();
  }
  async resume(): Promise<void> {
    this.paused = false;
    if (this.child) await this.request('control', { action: 'resume' }, AbortSignal.timeout(5000));
  }
  async release(turn?: number): Promise<void> {
    if (!this.child) return;
    try {
      const reply = await this.request('control', { action: 'release', ...(turn === undefined ? {} : { turn }) }, AbortSignal.timeout(3000));
      if (reply.result.ok === false) {
        this.paused = true;
        this.lastError = '键鼠释放未能确认，引擎已暂停并关闭；请检查桌面后恢复。';
        await this.close();
      }
    }
    catch { await this.close(); }
  }
  async pause(): Promise<void> {
    this.paused = true;
    if (this.child) { this.child.stdin.write('{"op":"cancel"}\n'); await this.close(); }
  }
  async configure(config: ComputerConfig): Promise<void> { await this.close(); this.config = { ...config }; }
  async dispose(): Promise<void> { this.disposed = true; await this.close(); }
}
