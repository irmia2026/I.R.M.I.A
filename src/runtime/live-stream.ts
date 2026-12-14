/**
 * Irmia Agent — 进程内临时流式广播中心（LiveStreamHub）
 *
 * 定位：承接 Native / AGY 双引擎的实时打字机增量（`text/delta`）与重置信号（`text/delta-reset`），
 * 仅在进程内广播给 SSE 等订阅者，**绝不落盘 EventLog**（事件日志仍只落最终 `message/assistant`）。
 *
 * 两条铁律：
 *   1. SSE 帧严禁输出 `id:` 行（否则会污染客户端 `Last-Event-ID` 断点续拉游标）；
 *   2. 首包 0ms 立即推送，后续增量按 35ms 轻量合批，兼顾首字延迟与连接吞吐；
 *      收到 `reset()` 时丢弃尚未发出的缓冲并立即广播 `text/delta-reset`。
 */

export type LiveStreamEngine = 'native' | 'agy';

export type LiveStreamTarget = 'gui' | 'channel';

export type LiveStreamResetReason = 'retry' | 'aborted' | 'error' | 'superseded-by-tool';

export interface TextDeltaData {
  turn: number;
  step: number;
  engine: LiveStreamEngine;
  delta: string;
  chunkSeq: number;
  target: LiveStreamTarget;
}

export interface TextDeltaResetData {
  turn: number;
  step: number;
  reason: LiveStreamResetReason;
}

export interface TextDeltaFrame {
  type: 'text/delta';
  ts: string;
  data: TextDeltaData;
}

export interface TextDeltaResetFrame {
  type: 'text/delta-reset';
  ts: string;
  data: TextDeltaResetData;
}

export type LiveStreamFrame = TextDeltaFrame | TextDeltaResetFrame;

export type LiveStreamListener = (frame: LiveStreamFrame) => void;

export interface PushTextDeltaInput {
  turn: number;
  step: number;
  engine: LiveStreamEngine;
  delta: string;
  target: LiveStreamTarget;
}

export interface ResetTextDeltaInput {
  turn: number;
  step: number;
  reason: LiveStreamResetReason;
}

export interface LiveStreamHubOptions {
  /** 首包之后的合批窗口（毫秒），默认 35ms */
  batchMs?: number;
  /** 时钟注入（默认 `() => new Date().toISOString()`，便于单测确定性断言） */
  now?: () => string;
}

export const DEFAULT_LIVE_STREAM_BATCH_MS = 35;

interface StreamSlot {
  turn: number;
  step: number;
  engine: LiveStreamEngine;
  target: LiveStreamTarget;
  chunkSeq: number;
  pendingDelta: string;
  timer: ReturnType<typeof setTimeout> | null;
}

function slotKeyOf(turn: number, step: number): string {
  return `${turn}:${step}`;
}

/**
 * 将进程内临时流帧格式化为 SSE 文本块。
 *
 * ⚠ 刻意**不输出 `id:` 行**：`text/delta` / `text/delta-reset` 没有 EventLog seq，
 * 一旦带上 `id:` 会覆盖前端 `EventSource` 的 `Last-Event-ID`，导致断线重连后漏拉正式事件。
 */
export function formatLiveStreamSse(frame: LiveStreamFrame): string {
  return `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`;
}

export class LiveStreamHub {
  readonly #batchMs: number;
  readonly #now: () => string;
  readonly #listeners = new Set<LiveStreamListener>();
  readonly #slots = new Map<string, StreamSlot>();

  constructor(options: LiveStreamHubOptions = {}) {
    const rawBatchMs = options.batchMs ?? DEFAULT_LIVE_STREAM_BATCH_MS;
    this.#batchMs = Number.isFinite(rawBatchMs) && rawBatchMs >= 0 ? Math.floor(rawBatchMs) : DEFAULT_LIVE_STREAM_BATCH_MS;
    this.#now = options.now ?? (() => new Date().toISOString());
  }

  /** 订阅进程内临时流帧；返回幂等退订函数 */
  subscribe(listener: LiveStreamListener): () => void {
    this.#listeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.#listeners.delete(listener);
    };
  }

  /** 当前活跃订阅者数量（供诊断/测试用） */
  get subscriberCount(): number {
    return this.#listeners.size;
  }

  /**
   * 推入一段模型输出增量：
   * - 首包（该 turn/step 尚未发出任何包）0ms 立即广播；
   * - 后续增量在 `batchMs`（默认 35ms）内合批为单帧广播；
   * - 若同一 turn/step 切换了 `engine` 或 `target`，先立刻刷出旧缓冲再推送新段。
   */
  pushDelta(input: PushTextDeltaInput): void {
    if (input.delta === '') return;
    const key = slotKeyOf(input.turn, input.step);
    let slot = this.#slots.get(key);
    if (slot === undefined) {
      slot = {
        turn: input.turn,
        step: input.step,
        engine: input.engine,
        target: input.target,
        chunkSeq: 0,
        pendingDelta: '',
        timer: null,
      };
      this.#slots.set(key, slot);
    } else if (slot.engine !== input.engine || slot.target !== input.target) {
      this.#flushSlot(slot);
      slot.engine = input.engine;
      slot.target = input.target;
    }

    // 首包 0ms 直发（或 batchMs === 0 时直发）
    if (slot.chunkSeq === 0 || this.#batchMs === 0) {
      slot.pendingDelta += input.delta;
      this.#flushSlot(slot);
      return;
    }

    slot.pendingDelta += input.delta;
    if (slot.timer === null) {
      slot.timer = setTimeout(() => {
        slot.timer = null;
        this.#flushSlot(slot);
      }, this.#batchMs);
      if (typeof slot.timer === 'object' && slot.timer !== null && 'unref' in slot.timer) {
        (slot.timer as { unref?: () => void }).unref?.();
      }
    }
  }

  /**
   * 立即刷出指定 `(turn, step)`（或全部）尚未发出的合批缓冲。
   * 典型用法：单步流式结束、准备落盘 `message/assistant` 之前调用，避免末尾残留延迟。
   */
  flush(turn?: number, step?: number): void {
    if (turn !== undefined && step !== undefined) {
      const slot = this.#slots.get(slotKeyOf(turn, step));
      if (slot !== undefined) this.#flushSlot(slot);
      return;
    }
    for (const slot of this.#slots.values()) {
      this.#flushSlot(slot);
    }
  }

  /**
   * 结束并回收指定 `(turn, step)` 的槽位（先刷出残余增量，再释放内存）。
   */
  finish(turn: number, step: number): void {
    const key = slotKeyOf(turn, step);
    const slot = this.#slots.get(key);
    if (slot === undefined) return;
    this.#flushSlot(slot);
    this.#slots.delete(key);
  }

  /**
   * 通知客户端清空当前 `(turn, step)` 的临时打字机气泡：
   * 立即丢弃该步未发出的待合批增量、取消定时器并归零 `chunkSeq`，随后同步广播 `text/delta-reset`。
   */
  reset(input: ResetTextDeltaInput): void {
    const key = slotKeyOf(input.turn, input.step);
    const slot = this.#slots.get(key);
    if (slot !== undefined) {
      if (slot.timer !== null) {
        clearTimeout(slot.timer);
        slot.timer = null;
      }
      slot.pendingDelta = '';
      slot.chunkSeq = 0;
      this.#slots.delete(key);
    }
    this.#broadcast({
      type: 'text/delta-reset',
      ts: this.#now(),
      data: {
        turn: input.turn,
        step: input.step,
        reason: input.reason,
      },
    });
  }

  /** 清理所有挂起定时器与状态（进程关闭或测试 teardown 调用） */
  dispose(): void {
    for (const slot of this.#slots.values()) {
      if (slot.timer !== null) {
        clearTimeout(slot.timer);
        slot.timer = null;
      }
    }
    this.#slots.clear();
    this.#listeners.clear();
  }

  #flushSlot(slot: StreamSlot): void {
    if (slot.timer !== null) {
      clearTimeout(slot.timer);
      slot.timer = null;
    }
    if (slot.pendingDelta === '') return;
    const delta = slot.pendingDelta;
    slot.pendingDelta = '';
    slot.chunkSeq += 1;
    this.#broadcast({
      type: 'text/delta',
      ts: this.#now(),
      data: {
        turn: slot.turn,
        step: slot.step,
        engine: slot.engine,
        delta,
        chunkSeq: slot.chunkSeq,
        target: slot.target,
      },
    });
  }

  #broadcast(frame: LiveStreamFrame): void {
    if (this.#listeners.size === 0) return;
    for (const listener of [...this.#listeners]) {
      try {
        listener(frame);
      } catch {
        // 单个订阅者异常不影响其余订阅者与主流程
      }
    }
  }
}
