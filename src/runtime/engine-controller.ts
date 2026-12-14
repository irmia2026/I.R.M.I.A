/**
 * Irmia Agent — 运行期引擎热切控制器（EngineController）与稳定代理层
 *
 * 职责：
 * 1. `DelegatingDsClient`：对外提供与 `DsClient` 兼容的稳定引用，支持热替换底层实现
 *    （Native `DsClient` ↔ AGY `AgyDsClientAdapter`），自动迁移 `subscribeRetry` /
 *    `subscribeProtocol` / `subscribeDegraded` 订阅，并按底层目标追踪在途 `generate()` 计数；
 * 2. `DelegatingTurnEngine`：对外提供稳定的 `TurnEngine` 引用，支持热替换底层执行引擎
 *    （`NativeTurnEngine` ↔ `AgyTurnEngine`）；
 * 3. `EngineController`：串行互斥状态机，支持：
 *    - 空闲时立即热切；
 *    - 活跃 Turn 期间绝不中断在途轮次，排队至 `applyPendingSwitchIfAny()`（Turn 边界安全切换）；
 *    - 切回 Native 时动态校验密钥（支持刚配置完即切，缺密钥返回 `engine-native-unconfigured`）；
 *    - 切往 AGY 时启动失败自动清理已建 worker 与 bridge 并回滚至 Native；
 *    - AGY → Native 先切 `DelegatingDsClient` 指向 Native，等待发往旧 AGY 的在途 `light` 调用
 *      最多 5s（可配）收尾后再优雅回收 worker 与 bridge，避免孤儿进程与端口泄漏；
 *    - 提供同步 `status()` 快照供 `dashboard.engine` 与 `GET /api/engine` 消费。
 *
 * 零外部运行时依赖：只使用 node: 标准库。
 */

import type { AppEvent, EngineMode, ModelLane, TurnEndReason } from '../log/types.js';
import type {
  DsRequest,
  DsResponse,
  DsStreamCallbacks,
  DsStreamResult,
  RetryInfo,
} from '../model/ds-client.js';
import type { SwitchDecision } from '../model/transport/registry.js';
import type { ModelProtocol } from '../model/transport/types.js';
import type { AgentLoopDeps } from './agent-loop.ts';
import type { AgyEngineClient } from './agy-engine-client.ts';
import type { AgyHostMcpBridge } from './agy-host-mcp.ts';
import { NativeTurnEngine, type TurnEngine } from './turn-engine.ts';

export type EnginePhase = 'ready' | 'switching' | 'switching-pending-turn' | 'error';

export type EngineSwitchErrorCode =
  | 'engine-native-unconfigured'
  | 'engine-agy-start-failed'
  | 'engine-invalid-mode';

export class EngineSwitchError extends Error {
  readonly code: EngineSwitchErrorCode;
  readonly httpStatus: number;

  constructor(code: EngineSwitchErrorCode, httpStatus: number, message: string) {
    super(message);
    this.name = 'EngineSwitchError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

/** 满足 Native `DsClient` 与 `AgyDsClientAdapter` 公共交集的最小接口 */
export interface DsClientLike {
  modelFor(lane: ModelLane): string;
  protocolFor(lane: ModelLane): ModelProtocol;
  readonly lastProtocol: ModelProtocol | null;
  readonly failStreak: number;
  resetFailStreak(): void;
  subscribeRetry(listener: (info: RetryInfo) => void): () => void;
  subscribeProtocol(listener: (decision: SwitchDecision) => void): () => void;
  subscribeDegraded?(listener: (event: unknown) => void): () => void;
  generate(request: DsRequest & { timeoutMs?: number }): Promise<DsResponse>;
  stream(request: DsRequest, callbacks?: DsStreamCallbacks): Promise<DsStreamResult>;
}

/**
 * 稳定的 `DsClient` 代理：下游持有同一实例，热切时原子切换底层 target，
 * 自动迁移已注册订阅，并按 target 独立追踪在途 `generate()` 数量以便优雅排空。
 */
export class DelegatingDsClient implements DsClientLike {
  private target: DsClientLike;
  private readonly retryListeners = new Set<(info: RetryInfo) => void>();
  private readonly protocolListeners = new Set<(decision: SwitchDecision) => void>();
  private readonly degradedListeners = new Set<(event: unknown) => void>();
  private unsubRetry: (() => void) | null = null;
  private unsubProtocol: (() => void) | null = null;
  private unsubDegraded: (() => void) | null = null;

  private readonly inflightByTarget = new Map<DsClientLike, number>();
  private readonly idleWaiters = new Map<DsClientLike, Set<() => void>>();

  constructor(initialTarget: DsClientLike) {
    this.target = initialTarget;
    this.attachSubscriptions(initialTarget);
  }

  get currentTarget(): DsClientLike {
    return this.target;
  }

  setTarget(nextTarget: DsClientLike): void {
    if (nextTarget === this.target) return;
    this.detachSubscriptions();
    this.target = nextTarget;
    this.attachSubscriptions(nextTarget);
  }

  /** 返回指定 target（缺省为当前 target）上正在执行的 `generate()` 数量 */
  inflightCountFor(target: DsClientLike = this.target): number {
    return this.inflightByTarget.get(target) ?? 0;
  }

  /** 等待发往指定旧 target 的在途 `generate()` 归零，最长等待 `timeoutMs` 毫秒 */
  async waitForTargetIdle(target: DsClientLike, timeoutMs: number): Promise<boolean> {
    if (this.inflightCountFor(target) <= 0) return true;
    const waitMs = Math.max(0, Math.floor(timeoutMs));
    if (waitMs === 0) return false;
    return await new Promise<boolean>((resolvePromise) => {
      let settled = false;
      const onIdle = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.idleWaiters.get(target)?.delete(onIdle);
        resolvePromise(true);
      };
      let waiters = this.idleWaiters.get(target);
      if (waiters === undefined) {
        waiters = new Set();
        this.idleWaiters.set(target, waiters);
      }
      waiters.add(onIdle);

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.idleWaiters.get(target)?.delete(onIdle);
        resolvePromise(this.inflightCountFor(target) <= 0);
      }, waitMs);
      timer.unref?.();
    });
  }

  modelFor(lane: ModelLane): string {
    return this.target.modelFor(lane);
  }

  protocolFor(lane: ModelLane): ModelProtocol {
    return this.target.protocolFor(lane);
  }

  get lastProtocol(): ModelProtocol | null {
    return this.target.lastProtocol;
  }

  get failStreak(): number {
    return this.target.failStreak;
  }

  resetFailStreak(): void {
    this.target.resetFailStreak();
  }

  subscribeRetry(listener: (info: RetryInfo) => void): () => void {
    this.retryListeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.retryListeners.delete(listener);
    };
  }

  subscribeProtocol(listener: (decision: SwitchDecision) => void): () => void {
    this.protocolListeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.protocolListeners.delete(listener);
    };
  }

  subscribeDegraded(listener: (event: unknown) => void): () => void {
    this.degradedListeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.degradedListeners.delete(listener);
    };
  }

  async generate(request: DsRequest & { timeoutMs?: number }): Promise<DsResponse> {
    const pinned = this.target;
    const prev = this.inflightByTarget.get(pinned) ?? 0;
    this.inflightByTarget.set(pinned, prev + 1);
    try {
      return await pinned.generate(request);
    } finally {
      const remaining = (this.inflightByTarget.get(pinned) ?? 1) - 1;
      if (remaining <= 0) {
        this.inflightByTarget.delete(pinned);
        const waiters = this.idleWaiters.get(pinned);
        if (waiters !== undefined) {
          this.idleWaiters.delete(pinned);
          for (const wake of [...waiters]) {
            try { wake(); } catch { /* ignore */ }
          }
        }
      } else {
        this.inflightByTarget.set(pinned, remaining);
      }
    }
  }

  async stream(request: DsRequest, callbacks: DsStreamCallbacks = {}): Promise<DsStreamResult> {
    return await this.target.stream(request, callbacks);
  }

  dispose(): void {
    this.detachSubscriptions();
    this.retryListeners.clear();
    this.protocolListeners.clear();
    this.degradedListeners.clear();
  }

  private attachSubscriptions(target: DsClientLike): void {
    this.unsubRetry = target.subscribeRetry((info) => {
      for (const listener of [...this.retryListeners]) {
        try { listener(info); } catch { /* ignore */ }
      }
    });
    this.unsubProtocol = target.subscribeProtocol((decision) => {
      for (const listener of [...this.protocolListeners]) {
        try { listener(decision); } catch { /* ignore */ }
      }
    });
    if (typeof target.subscribeDegraded === 'function') {
      this.unsubDegraded = target.subscribeDegraded((event) => {
        for (const listener of [...this.degradedListeners]) {
          try { listener(event); } catch { /* ignore */ }
        }
      });
    } else {
      this.unsubDegraded = null;
    }
  }

  private detachSubscriptions(): void {
    try { this.unsubRetry?.(); } catch { /* ignore */ }
    try { this.unsubProtocol?.(); } catch { /* ignore */ }
    try { this.unsubDegraded?.(); } catch { /* ignore */ }
    this.unsubRetry = null;
    this.unsubProtocol = null;
    this.unsubDegraded = null;
  }
}

/** 稳定的 `TurnEngine` 代理：下游 `RealLoop` 持有同一实例，热切时原子替换底层引擎 */
export class DelegatingTurnEngine implements TurnEngine {
  private target: TurnEngine;

  constructor(initialTarget: TurnEngine) {
    this.target = initialTarget;
  }

  get id(): string {
    return this.target.id;
  }

  get currentTarget(): TurnEngine {
    return this.target;
  }

  setTarget(nextTarget: TurnEngine): void {
    this.target = nextTarget;
  }

  async runTurn(deps: AgentLoopDeps, wakeEvents: readonly AppEvent[]): Promise<TurnEndReason> {
    return await this.target.runTurn(deps, wakeEvents);
  }

  async onCompactionReset(reason: string, handoffText?: string): Promise<void> {
    if (typeof this.target.onCompactionReset === 'function') {
      await this.target.onCompactionReset(reason, handoffText);
    }
  }
}

export interface AgyEngineBundle {
  readonly client: Pick<AgyEngineClient, 'start' | 'stop' | 'isRunning' | 'heavyModel' | 'lightModel' | 'initializedInfo'>;
  readonly bridge: Pick<AgyHostMcpBridge, 'stop'> & { readonly running?: boolean };
  readonly ds: DsClientLike;
  readonly turnEngine: TurnEngine;
  readonly driver?: string;
}

export interface EngineStatusSnapshot {
  readonly mode: EngineMode;
  readonly desiredMode: EngineMode;
  readonly phase: EnginePhase;
  readonly driver: string | null;
  readonly heavyModel: string;
  readonly lightModel: string;
  readonly agyRunning: boolean;
  readonly nativeReady: boolean;
  readonly lastError: string | null;
}

export interface EngineSwitchRequest {
  readonly mode: EngineMode;
  readonly persist?: boolean;
  readonly reason?: string;
  readonly by?: string;
}

export interface EngineSwitchResult {
  readonly ok: true;
  readonly applied: boolean;
  readonly queued: boolean;
  readonly status: EngineStatusSnapshot;
}

export interface EngineSwitchedCallbackPayload {
  readonly from: EngineMode;
  readonly to: EngineMode;
  readonly driver?: string;
  readonly persisted: boolean;
  readonly reason?: string;
  readonly by?: string;
}

export interface EngineControllerOptions {
  readonly initialMode: EngineMode;
  readonly initialDs: DsClientLike;
  readonly initialTurnEngine?: TurnEngine;
  readonly initialAgyBundle?: AgyEngineBundle | null;
  readonly isBusy: () => boolean;
  /** 动态校验 Native 密钥是否就绪（如 `resolveKey('heavy') !== null`） */
  readonly checkNativeReady: () => boolean;
  /** 创建/重建 Native DsClient（切回 Native 时调用，确保吃到新配置的密钥与端点） */
  readonly createNativeDs: () => DsClientLike | Promise<DsClientLike>;
  /** 创建并启动 AGY 引擎与宿主回流桥；若失败将由控制器自动清理并回滚 */
  readonly createAgyBundle: () => Promise<AgyEngineBundle>;
  readonly nativeTurnEngine?: TurnEngine;
  /** 供 `status()` 展示 Native 模式下模型名（缺省从当前 ds 读取） */
  readonly getNativeModels?: () => { heavyModel: string; lightModel: string };
  /** 供 `status()` 展示 AGY 模式下模型与驱动信息（缺省从 bundle 读取） */
  readonly getAgyModels?: () => { heavyModel: string; lightModel: string; driver?: string };
  /** `persist !== false` 时将新 `mode` 原子持久化至 config.json */
  readonly persistMode?: (mode: EngineMode) => Promise<void> | void;
  /** 切换成功后回调（用于落盘 `engine/switched` 事件） */
  readonly onSwitched?: (payload: EngineSwitchedCallbackPayload) => void;
  /** AGY → Native 时等待旧 AGY 在途 `light` 请求收尾的最大毫秒数（默认 5000） */
  readonly agyDrainTimeoutMs?: number;
  readonly onLog?: (line: string) => void;
}

const DEFAULT_AGY_DRAIN_TIMEOUT_MS = 5_000;

interface PendingSwitch {
  readonly mode: EngineMode;
  readonly persist: boolean;
  readonly reason?: string;
  readonly by?: string;
}

async function stopAgyBundleSafely(
  bundle: AgyEngineBundle | null,
  onLog?: (line: string) => void,
): Promise<void> {
  if (bundle === null) return;
  try {
    await bundle.client.stop();
  } catch (err) {
    onLog?.(`[引擎] 停止 AGY worker 异常（已忽略）：${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    await bundle.bridge.stop();
  } catch (err) {
    onLog?.(`[引擎] 停止 AGY 宿主回流桥异常（已忽略）：${err instanceof Error ? err.message : String(err)}`);
  }
}

export class EngineController {
  readonly ds: DelegatingDsClient;
  readonly turnEngine: DelegatingTurnEngine;

  private readonly options: EngineControllerOptions;
  private readonly nativeTurnEngine: TurnEngine;
  private readonly drainTimeoutMs: number;

  private currentMode: EngineMode;
  private desiredMode: EngineMode;
  private phase: EnginePhase = 'ready';
  private lastError: string | null = null;
  private agyBundle: AgyEngineBundle | null;
  private pendingSwitch: PendingSwitch | null = null;
  private mutexTail: Promise<void> = Promise.resolve();

  constructor(options: EngineControllerOptions) {
    this.options = options;
    this.nativeTurnEngine = options.nativeTurnEngine ?? new NativeTurnEngine();
    this.drainTimeoutMs = options.agyDrainTimeoutMs !== undefined && options.agyDrainTimeoutMs >= 0
      ? Math.floor(options.agyDrainTimeoutMs)
      : DEFAULT_AGY_DRAIN_TIMEOUT_MS;

    this.currentMode = options.initialMode;
    this.desiredMode = options.initialMode;
    this.agyBundle = options.initialAgyBundle ?? null;
    this.ds = new DelegatingDsClient(options.initialDs);
    const initialEngine = options.initialTurnEngine
      ?? (options.initialMode === 'agy' && this.agyBundle !== null
        ? this.agyBundle.turnEngine
        : this.nativeTurnEngine);
    this.turnEngine = new DelegatingTurnEngine(initialEngine);
  }

  /** 返回当前引擎观测快照（供 `dashboard.engine` 与 `GET /api/engine`） */
  status(): EngineStatusSnapshot {
    let nativeReady = false;
    try {
      nativeReady = this.options.checkNativeReady() === true;
    } catch {
      nativeReady = false;
    }
    const agyRunning = this.agyBundle !== null && this.agyBundle.client.isRunning();
    let heavyModel: string;
    let lightModel: string;
    let driver: string | null = null;

    if (this.currentMode === 'agy') {
      const info = this.agyBundle?.client.initializedInfo ?? null;
      const cfgModels = this.options.getAgyModels?.();
      driver = info?.driver ?? this.agyBundle?.driver ?? cfgModels?.driver ?? 'agy-cli';
      heavyModel = info?.heavyModel ?? this.agyBundle?.client.heavyModel ?? cfgModels?.heavyModel ?? this.ds.modelFor('heavy');
      lightModel = info?.lightModel ?? this.agyBundle?.client.lightModel ?? cfgModels?.lightModel ?? this.ds.modelFor('light');
    } else {
      const nativeModels = this.options.getNativeModels?.();
      heavyModel = nativeModels?.heavyModel ?? this.ds.modelFor('heavy');
      lightModel = nativeModels?.lightModel ?? this.ds.modelFor('light');
    }

    return {
      mode: this.currentMode,
      desiredMode: this.desiredMode,
      phase: this.phase,
      driver,
      heavyModel,
      lightModel,
      agyRunning,
      nativeReady,
      lastError: this.lastError,
    };
  }

  /**
   * 请求切换执行引擎：
   * - 空闲时在互斥锁内立即执行切换；
   * - 活跃 Turn 期间绝不中断当前 Turn，排队至 `applyPendingSwitchIfAny()`。
   */
  async switchMode(request: EngineSwitchRequest): Promise<EngineSwitchResult> {
    if (request.mode !== 'native' && request.mode !== 'agy') {
      throw new EngineSwitchError(
        'engine-invalid-mode',
        400,
        `不支持的引擎模式：${String(request.mode)}（仅支持 native / agy）`,
      );
    }

    return await this.runExclusive(async () => {
      const persist = request.persist !== false;

      // 预检：切往 native 必须先确认密钥可用
      if (request.mode === 'native' && this.options.checkNativeReady() !== true) {
        throw new EngineSwitchError(
          'engine-native-unconfigured',
          400,
          'Native 引擎未配置可用 API 密钥，请先在设置页配置模型密钥后再切换。',
        );
      }

      // 幂等：目标与当前一致
      if (request.mode === this.currentMode) {
        this.pendingSwitch = null;
        this.desiredMode = this.currentMode;
        this.phase = 'ready';
        this.lastError = null;
        return {
          ok: true,
          applied: true,
          queued: false,
          status: this.status(),
        };
      }

      // 活跃 Turn 期间排队到 Turn 边界
      if (this.options.isBusy()) {
        this.pendingSwitch = {
          mode: request.mode,
          persist,
          ...(request.reason === undefined ? {} : { reason: request.reason }),
          ...(request.by === undefined ? {} : { by: request.by }),
        };
        this.desiredMode = request.mode;
        this.phase = 'switching-pending-turn';
        this.lastError = null;
        this.options.onLog?.(`[引擎] 当前有活跃 Turn，已排队切换引擎：${this.currentMode} → ${request.mode}`);
        return {
          ok: true,
          applied: false,
          queued: true,
          status: this.status(),
        };
      }

      await this.executeSwitch({
        mode: request.mode,
        persist,
        ...(request.reason === undefined ? {} : { reason: request.reason }),
        ...(request.by === undefined ? {} : { by: request.by }),
      });

      return {
        ok: true,
        applied: true,
        queued: false,
        status: this.status(),
      };
    });
  }

  /**
   * 挂靠在 `RealLoop` 的 Turn 边界（`busy=false` 之前）调用：
   * 若存在排队中的切换请求，则在此安全窗口完成热切。
   * 不会向外抛出异常，失败时记录 `lastError` 与 `phase='error'` 并保持原引擎继续运行。
   */
  async applyPendingSwitchIfAny(): Promise<boolean> {
    if (this.pendingSwitch === null) return false;
    return await this.runExclusive(async () => {
      const pending = this.pendingSwitch;
      if (pending === null) return false;
      this.pendingSwitch = null;
      if (pending.mode === this.currentMode) {
        this.desiredMode = this.currentMode;
        this.phase = 'ready';
        this.lastError = null;
        return false;
      }
      try {
        await this.executeSwitch(pending);
        return true;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.lastError = message;
        this.phase = 'error';
        this.desiredMode = this.currentMode;
        this.options.onLog?.(`[引擎] Turn 边界热切至 ${pending.mode} 失败（已保持 ${this.currentMode}）：${message}`);
        return false;
      }
    });
  }

  /** 进程退出时回收全部资源（包括 AGY worker 与回流桥） */
  async dispose(): Promise<void> {
    await this.runExclusive(async () => {
      this.pendingSwitch = null;
      const old = this.agyBundle;
      this.agyBundle = null;
      await stopAgyBundleSafely(old, this.options.onLog);
      this.ds.dispose();
    });
  }

  private async executeSwitch(req: PendingSwitch): Promise<void> {
    const from = this.currentMode;
    const to = req.mode;
    this.phase = 'switching';
    this.desiredMode = to;
    this.lastError = null;

    if (to === 'agy') {
      let createdBundle: AgyEngineBundle | null = null;
      try {
        createdBundle = await this.options.createAgyBundle();
        await createdBundle.client.start();
      } catch (err) {
        await stopAgyBundleSafely(createdBundle, this.options.onLog);
        const message = err instanceof Error ? err.message : String(err);
        this.currentMode = from;
        this.desiredMode = from;
        this.phase = 'error';
        this.lastError = message;
        this.options.onLog?.(`[引擎] 切换至 AGY 失败，已自动清理并回滚至 ${from}：${message}`);
        throw new EngineSwitchError(
          'engine-agy-start-failed',
          500,
          `AGY 引擎启动失败，已回滚至 ${from}：${message}`,
        );
      }

      const oldBundle = this.agyBundle;
      this.agyBundle = createdBundle;
      this.ds.setTarget(createdBundle.ds);
      this.turnEngine.setTarget(createdBundle.turnEngine);
      this.currentMode = 'agy';
      this.desiredMode = 'agy';
      this.phase = 'ready';
      this.lastError = null;

      if (oldBundle !== null && oldBundle !== createdBundle) {
        await stopAgyBundleSafely(oldBundle, this.options.onLog);
      }

      let persisted = false;
      if (req.persist && this.options.persistMode !== undefined) {
        await this.options.persistMode('agy');
        persisted = true;
      }

      const driver = createdBundle.client.initializedInfo?.driver ?? createdBundle.driver;
      this.options.onLog?.(`[引擎] 已热切至 AGY 引擎（driver=${driver ?? 'agy-cli'}，persisted=${persisted}）`);
      this.options.onSwitched?.({
        from,
        to: 'agy',
        ...(driver === undefined ? {} : { driver }),
        persisted,
        ...(req.reason === undefined ? {} : { reason: req.reason }),
        ...(req.by === undefined ? {} : { by: req.by }),
      });
      return;
    }

    // to === 'native'
    if (this.options.checkNativeReady() !== true) {
      this.currentMode = from;
      this.desiredMode = from;
      this.phase = 'error';
      this.lastError = 'Native 引擎未配置可用 API 密钥';
      throw new EngineSwitchError(
        'engine-native-unconfigured',
        400,
        'Native 引擎未配置可用 API 密钥，请先在设置页配置模型密钥后再切换。',
      );
    }

    let nativeDs: DsClientLike;
    try {
      nativeDs = await this.options.createNativeDs();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.currentMode = from;
      this.desiredMode = from;
      this.phase = 'error';
      this.lastError = message;
      throw err;
    }

    const oldBundle = this.agyBundle;
    // 先将代理切换至 Native，新发起的 light/heavy 调用立即走 Native
    this.ds.setTarget(nativeDs);
    this.turnEngine.setTarget(this.nativeTurnEngine);
    this.currentMode = 'native';
    this.desiredMode = 'native';
    this.phase = 'ready';
    this.lastError = null;

    // 优雅排空旧 AGY 在途 light 请求（最多 5s），再关闭 worker 与 bridge
    if (oldBundle !== null) {
      const drained = await this.ds.waitForTargetIdle(oldBundle.ds, this.drainTimeoutMs);
      if (!drained) {
        this.options.onLog?.(`[引擎] 等待在途 AGY light 请求超时（${this.drainTimeoutMs}ms），开始强制回收 worker 与回流桥`);
      }
      this.agyBundle = null;
      await stopAgyBundleSafely(oldBundle, this.options.onLog);
    }

    let persisted = false;
    if (req.persist && this.options.persistMode !== undefined) {
      await this.options.persistMode('native');
      persisted = true;
    }

    this.options.onLog?.(`[引擎] 已热切至 Native 引擎（persisted=${persisted}）`);
    this.options.onSwitched?.({
      from,
      to: 'native',
      persisted,
      ...(req.reason === undefined ? {} : { reason: req.reason }),
      ...(req.by === undefined ? {} : { by: req.by }),
    });
  }

  private async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.mutexTail;
    let release!: () => void;
    this.mutexTail = new Promise<void>((resolvePromise) => {
      release = resolvePromise;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
