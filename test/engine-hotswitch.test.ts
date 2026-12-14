import assert from 'node:assert/strict';
import test from 'node:test';

import type { AppEvent, ModelLane, TurnEndReason } from '../src/log/types.js';
import type {
  DsRequest,
  DsResponse,
  DsStreamCallbacks,
  DsStreamResult,
  RetryInfo,
} from '../src/model/ds-client.js';
import type { SwitchDecision } from '../src/model/transport/registry.js';
import type { ModelProtocol } from '../src/model/transport/types.js';
import type { AgentLoopDeps } from '../src/runtime/agent-loop.ts';
import {
  DelegatingDsClient,
  DelegatingTurnEngine,
  EngineController,
  EngineSwitchError,
  type AgyEngineBundle,
  type DsClientLike,
} from '../src/runtime/engine-controller.ts';
import type { TurnEngine } from '../src/runtime/turn-engine.ts';

function makeFakeDs(
  tag: string,
  opts: {
    heavyModel?: string;
    lightModel?: string;
    generateDelayMs?: number;
    onGenerateStart?: () => void;
    onGenerateEnd?: () => void;
  } = {},
): DsClientLike & {
  emitRetry: (info: RetryInfo) => void;
  emitProtocol: (d: SwitchDecision) => void;
  emitDegraded: (ev: unknown) => void;
  generateCalls: string[];
} {
  const retryListeners = new Set<(info: RetryInfo) => void>();
  const protocolListeners = new Set<(d: SwitchDecision) => void>();
  const degradedListeners = new Set<(ev: unknown) => void>();
  const generateCalls: string[] = [];

  return {
    generateCalls,
    modelFor(lane: ModelLane): string {
      return lane === 'heavy' ? (opts.heavyModel ?? `${tag}-heavy`) : (opts.lightModel ?? `${tag}-light`);
    },
    protocolFor(_lane: ModelLane): ModelProtocol {
      return 'responses';
    },
    get lastProtocol(): ModelProtocol | null {
      return 'responses';
    },
    get failStreak(): number {
      return 0;
    },
    resetFailStreak(): void {},
    subscribeRetry(listener) {
      retryListeners.add(listener);
      return () => { retryListeners.delete(listener); };
    },
    subscribeProtocol(listener) {
      protocolListeners.add(listener);
      return () => { protocolListeners.delete(listener); };
    },
    subscribeDegraded(listener) {
      degradedListeners.add(listener);
      return () => { degradedListeners.delete(listener); };
    },
    emitRetry(info) {
      for (const l of retryListeners) l(info);
    },
    emitProtocol(d) {
      for (const l of protocolListeners) l(d);
    },
    emitDegraded(ev) {
      for (const l of degradedListeners) l(ev);
    },
    async generate(request: DsRequest): Promise<DsResponse> {
      generateCalls.push(typeof request.input === 'string' ? request.input : 'items');
      opts.onGenerateStart?.();
      try {
        if (opts.generateDelayMs && opts.generateDelayMs > 0) {
          await new Promise((r) => setTimeout(r, opts.generateDelayMs));
        }
        return {
          status: 'completed',
          outputItems: [{ type: 'message', id: `${tag}-msg`, text: `from:${tag}` }],
          usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0, reasoningTokens: 0 },
          incompleteReason: null,
          model: this.modelFor(request.lane),
          responseId: null,
          durationMs: 1,
        };
      } finally {
        opts.onGenerateEnd?.();
      }
    },
    async stream(_request: DsRequest, _callbacks?: DsStreamCallbacks): Promise<DsStreamResult> {
      return {
        status: 'completed',
        text: `stream:${tag}`,
        reasoning: '',
        toolCalls: [],
        outputItems: [],
        usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0, reasoningTokens: 0 },
        incompleteReason: null,
        model: this.modelFor('heavy'),
        responseId: null,
        durationMs: 1,
        interrupted: false,
        failure: null,
      };
    },
  };
}

function makeFakeTurnEngine(id: string): TurnEngine & { calls: number; resetReasons: string[] } {
  const engine = {
    id,
    calls: 0,
    resetReasons: [] as string[],
    async runTurn(_deps: AgentLoopDeps, _wakeEvents: readonly AppEvent[]): Promise<TurnEndReason> {
      engine.calls += 1;
      return { kind: 'completed' };
    },
    async onCompactionReset(reason: string): Promise<void> {
      engine.resetReasons.push(reason);
    },
  };
  return engine;
}

test('DelegatingDsClient & DelegatingTurnEngine: 热替换 target 自动迁移订阅与转发压缩重置', async () => {
  const ds1 = makeFakeDs('native');
  const ds2 = makeFakeDs('agy');
  const proxyDs = new DelegatingDsClient(ds1);

  const retries: number[] = [];
  const degraded: unknown[] = [];
  proxyDs.subscribeRetry((info) => retries.push(info.attempt));
  proxyDs.subscribeDegraded((ev) => degraded.push(ev));

  ds1.emitRetry({ attempt: 1, delayMs: 100, kind: 'network', lane: 'heavy' } as unknown as RetryInfo);
  ds1.emitDegraded({ kind: 'degraded' });
  assert.deepEqual(retries, [1]);
  assert.equal(degraded.length, 1);

  proxyDs.setTarget(ds2);
  // 旧 target 不应再转发，新 target 自动接管订阅
  ds1.emitRetry({ attempt: 2, delayMs: 100, kind: 'network', lane: 'heavy' } as unknown as RetryInfo);
  ds2.emitRetry({ attempt: 3, delayMs: 100, kind: 'server', lane: 'light' } as unknown as RetryInfo);
  ds2.emitDegraded({ kind: 'restored' });
  assert.deepEqual(retries, [1, 3]);
  assert.equal(degraded.length, 2);
  assert.equal(proxyDs.modelFor('heavy'), 'agy-heavy');

  const te1 = makeFakeTurnEngine('native');
  const te2 = makeFakeTurnEngine('agy');
  const proxyTe = new DelegatingTurnEngine(te1);
  assert.equal(proxyTe.id, 'native');
  proxyTe.setTarget(te2);
  assert.equal(proxyTe.id, 'agy');
  await proxyTe.onCompactionReset('auto-compact', 'handoff');
  assert.deepEqual(te2.resetReasons, ['auto-compact']);
});

test('EngineController: 空闲立即热切、动态 Native 密钥校验、持久化与 onSwitched 留痕', async () => {
  let nativeReady = false;
  const persistedModes: string[] = [];
  const switchedEvents: Array<{ from: string; to: string; persisted: boolean }> = [];

  const nativeDs1 = makeFakeDs('native-1', { heavyModel: 'deepseek-chat', lightModel: 'deepseek-lite' });
  const nativeDs2 = makeFakeDs('native-2', { heavyModel: 'deepseek-chat-v2', lightModel: 'deepseek-lite-v2' });
  let nativeBuildCount = 0;

  let agyRunning = false;
  let agyStopCount = 0;
  let bridgeStopCount = 0;
  const agyDs = makeFakeDs('agy', { heavyModel: 'gemini-4-neon-high', lightModel: 'gemini-4-carbon-low' });
  const agyTurnEngine = makeFakeTurnEngine('agy');

  const controller = new EngineController({
    initialMode: 'native',
    initialDs: nativeDs1,
    isBusy: () => false,
    checkNativeReady: () => nativeReady,
    createNativeDs: () => {
      nativeBuildCount += 1;
      return nativeDs2;
    },
    createAgyBundle: async (): Promise<AgyEngineBundle> => ({
      client: {
        heavyModel: 'gemini-4-neon-high',
        lightModel: 'gemini-4-carbon-low',
        get initializedInfo() {
          return agyRunning
            ? {
                driver: 'agy-cli',
                heavyModel: 'gemini-4-neon-high',
                lightModel: 'gemini-4-carbon-low',
                conversationId: 'c-1',
                hasSavedSession: true,
              }
            : null;
        },
        isRunning: () => agyRunning,
        start: async () => {
          agyRunning = true;
          return {
            driver: 'agy-cli',
            heavyModel: 'gemini-4-neon-high',
            lightModel: 'gemini-4-carbon-low',
            conversationId: 'c-1',
            hasSavedSession: true,
          };
        },
        stop: async () => {
          agyRunning = false;
          agyStopCount += 1;
        },
      },
      bridge: {
        stop: async () => { bridgeStopCount += 1; },
      },
      ds: agyDs,
      turnEngine: agyTurnEngine,
      driver: 'agy-cli',
    }),
    persistMode: (mode) => { persistedModes.push(mode); },
    onSwitched: (p) => { switchedEvents.push({ from: p.from, to: p.to, persisted: p.persisted }); },
  });

  // 1. 初始 status
  const s0 = controller.status();
  assert.equal(s0.mode, 'native');
  assert.equal(s0.phase, 'ready');
  assert.equal(s0.agyRunning, false);
  assert.equal(s0.nativeReady, false);

  // 2. 空闲立即切到 AGY
  const r1 = await controller.switchMode({ mode: 'agy', persist: true, by: 'owner' });
  assert.equal(r1.applied, true);
  assert.equal(r1.queued, false);
  assert.equal(r1.status.mode, 'agy');
  assert.equal(r1.status.driver, 'agy-cli');
  assert.equal(r1.status.agyRunning, true);
  assert.equal(controller.turnEngine.id, 'agy');
  assert.equal(controller.ds.modelFor('heavy'), 'gemini-4-neon-high');
  assert.deepEqual(persistedModes, ['agy']);
  assert.deepEqual(switchedEvents, [{ from: 'native', to: 'agy', persisted: true }]);

  // 3. Native 未配密钥时切回 Native → 400 engine-native-unconfigured，AGY 保持正常运行
  await assert.rejects(
    () => controller.switchMode({ mode: 'native' }),
    (err: unknown) => err instanceof EngineSwitchError && err.code === 'engine-native-unconfigured' && err.httpStatus === 400,
  );
  assert.equal(controller.status().mode, 'agy');
  assert.equal(agyRunning, true);

  // 4. 动态补上密钥后立即切回 Native，重新构建 Native DsClient 并优雅回收 AGY worker 与 bridge
  nativeReady = true;
  const r2 = await controller.switchMode({ mode: 'native', persist: false });
  assert.equal(r2.applied, true);
  assert.equal(r2.status.mode, 'native');
  assert.equal(r2.status.agyRunning, false);
  assert.equal(r2.status.nativeReady, true);
  assert.equal(nativeBuildCount, 1);
  assert.equal(controller.ds.modelFor('heavy'), 'deepseek-chat-v2');
  assert.equal(agyStopCount, 1);
  assert.equal(bridgeStopCount, 1);
  assert.deepEqual(persistedModes, ['agy'], 'persist=false 时不应写盘');
  assert.equal(switchedEvents.length, 2);
  assert.equal(switchedEvents[1]?.persisted, false);
});

test('EngineController: AGY 启动失败自动清理 worker 与 bridge 并回滚至 Native', async () => {
  let clientStopped = false;
  let bridgeStopped = false;
  const nativeDs = makeFakeDs('native');

  const controller = new EngineController({
    initialMode: 'native',
    initialDs: nativeDs,
    isBusy: () => false,
    checkNativeReady: () => true,
    createNativeDs: () => nativeDs,
    createAgyBundle: async (): Promise<AgyEngineBundle> => ({
      client: {
        heavyModel: 'h',
        lightModel: 'l',
        initializedInfo: null,
        isRunning: () => false,
        start: async () => { throw new Error('模拟 agy.exe 不存在'); },
        stop: async () => { clientStopped = true; },
      },
      bridge: {
        stop: async () => { bridgeStopped = true; },
      },
      ds: makeFakeDs('agy'),
      turnEngine: makeFakeTurnEngine('agy'),
    }),
  });

  await assert.rejects(
    () => controller.switchMode({ mode: 'agy' }),
    (err: unknown) => err instanceof EngineSwitchError && err.code === 'engine-agy-start-failed',
  );
  assert.equal(clientStopped, true, '启动失败必须自动清理 AGY client');
  assert.equal(bridgeStopped, true, '启动失败必须自动清理 AGY bridge');
  const st = controller.status();
  assert.equal(st.mode, 'native');
  assert.equal(st.desiredMode, 'native');
  assert.equal(st.phase, 'error');
  assert.match(st.lastError ?? '', /agy\.exe 不存在/u);
  assert.equal(controller.turnEngine.id, 'native');
});

test('EngineController: 活跃 Turn 期间排队到 applyPendingSwitchIfAny() 边界安全切换', async () => {
  let busy = true;
  let agyRunning = false;
  const nativeDs = makeFakeDs('native');
  const agyDs = makeFakeDs('agy');

  const controller = new EngineController({
    initialMode: 'native',
    initialDs: nativeDs,
    isBusy: () => busy,
    checkNativeReady: () => true,
    createNativeDs: () => nativeDs,
    createAgyBundle: async (): Promise<AgyEngineBundle> => ({
      client: {
        heavyModel: 'h',
        lightModel: 'l',
        initializedInfo: null,
        isRunning: () => agyRunning,
        start: async () => {
          agyRunning = true;
          return { driver: 'agy-cli', heavyModel: 'h', lightModel: 'l', conversationId: null, hasSavedSession: false };
        },
        stop: async () => { agyRunning = false; },
      },
      bridge: { stop: async () => {} },
      ds: agyDs,
      turnEngine: makeFakeTurnEngine('agy'),
    }),
  });

  const queued = await controller.switchMode({ mode: 'agy', reason: 'user-click' });
  assert.equal(queued.queued, true);
  assert.equal(queued.applied, false);
  assert.equal(queued.status.mode, 'native');
  assert.equal(queued.status.desiredMode, 'agy');
  assert.equal(queued.status.phase, 'switching-pending-turn');
  assert.equal(controller.turnEngine.id, 'native', '活跃 Turn 期间绝不能中途切引擎');

  // 模拟 Turn 结束到达 onTurnBoundary（在 busy=false 之前调用 applyPendingSwitchIfAny）
  const applied = await controller.applyPendingSwitchIfAny();
  busy = false;
  assert.equal(applied, true);
  assert.equal(controller.status().mode, 'agy');
  assert.equal(controller.status().phase, 'ready');
  assert.equal(controller.turnEngine.id, 'agy');

  // 再次调用应幂等返回 false
  assert.equal(await controller.applyPendingSwitchIfAny(), false);
});

test('EngineController: AGY → Native 等待在途 light 请求收尾后再回收 worker 与 bridge，且支持超时强收', async () => {
  const timeline: string[] = [];
  let agyRunning = true;

  const nativeDs = makeFakeDs('native', {
    onGenerateStart: () => timeline.push('native:gen-start'),
  });
  const agyDs = makeFakeDs('agy', {
    generateDelayMs: 120,
    onGenerateStart: () => timeline.push('agy:gen-start'),
    onGenerateEnd: () => timeline.push('agy:gen-end'),
  });

  const initialBundle: AgyEngineBundle = {
    client: {
      heavyModel: 'h',
      lightModel: 'l',
      initializedInfo: { driver: 'agy-cli', heavyModel: 'h', lightModel: 'l', conversationId: null, hasSavedSession: false },
      isRunning: () => agyRunning,
      start: async () => ({ driver: 'agy-cli', heavyModel: 'h', lightModel: 'l', conversationId: null, hasSavedSession: false }),
      stop: async () => {
        agyRunning = false;
        timeline.push('agy:client-stop');
      },
    },
    bridge: {
      stop: async () => { timeline.push('agy:bridge-stop'); },
    },
    ds: agyDs,
    turnEngine: makeFakeTurnEngine('agy'),
  };

  const controller = new EngineController({
    initialMode: 'agy',
    initialDs: agyDs,
    initialAgyBundle: initialBundle,
    isBusy: () => false,
    checkNativeReady: () => true,
    createNativeDs: () => nativeDs,
    createAgyBundle: async () => initialBundle,
    agyDrainTimeoutMs: 2_000,
  });

  // 发起一笔在途 AGY light 请求
  const inflightLight = controller.ds.generate({ lane: 'light', input: 'score-mood' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(controller.ds.inflightCountFor(agyDs), 1);

  // 立刻切往 Native
  const switchPromise = controller.switchMode({ mode: 'native' });
  // 切换开始后新发起的请求应已切向 Native
  await new Promise((r) => setTimeout(r, 15));
  const nativeRes = await controller.ds.generate({ lane: 'light', input: 'after-switch' });
  assert.equal(nativeRes.outputItems[0]?.type === 'message' ? nativeRes.outputItems[0].text : '', 'from:native');

  const [lightRes, switchRes] = await Promise.all([inflightLight, switchPromise]);
  assert.equal(lightRes.outputItems[0]?.type === 'message' ? lightRes.outputItems[0].text : '', 'from:agy');
  assert.equal(switchRes.applied, true);

  // 关键顺序断言：agy:gen-end 必须早于 agy:client-stop 和 agy:bridge-stop
  const endIdx = timeline.indexOf('agy:gen-end');
  const stopIdx = timeline.indexOf('agy:client-stop');
  const bridgeIdx = timeline.indexOf('agy:bridge-stop');
  assert.ok(endIdx >= 0 && stopIdx > endIdx && bridgeIdx > endIdx, `预期排空后再停，实际时序：${JSON.stringify(timeline)}`);

  // 超时强收分支：在途请求 400ms，宽限仅 60ms，应不卡死并在 ~60ms 强制回收
  const slowAgyDs = makeFakeDs('agy-slow', { generateDelayMs: 400 });
  let slowStopped = false;
  const slowBundle: AgyEngineBundle = {
    client: {
      heavyModel: 'h',
      lightModel: 'l',
      initializedInfo: null,
      isRunning: () => !slowStopped,
      start: async () => ({ driver: 'agy-cli', heavyModel: 'h', lightModel: 'l', conversationId: null, hasSavedSession: false }),
      stop: async () => { slowStopped = true; },
    },
    bridge: { stop: async () => {} },
    ds: slowAgyDs,
    turnEngine: makeFakeTurnEngine('agy'),
  };
  const timeoutCtrl = new EngineController({
    initialMode: 'agy',
    initialDs: slowAgyDs,
    initialAgyBundle: slowBundle,
    isBusy: () => false,
    checkNativeReady: () => true,
    createNativeDs: () => makeFakeDs('native-timeout'),
    createAgyBundle: async () => slowBundle,
    agyDrainTimeoutMs: 60,
  });

  const stuckLight = timeoutCtrl.ds.generate({ lane: 'light', input: 'slow' });
  await new Promise((r) => setTimeout(r, 10));
  const t0 = Date.now();
  await timeoutCtrl.switchMode({ mode: 'native' });
  const elapsed = Date.now() - t0;
  assert.equal(slowStopped, true);
  assert.ok(elapsed < 300, `预期在宽限超时后尽快回收而非死等，实际耗时 ${elapsed}ms`);
  await stuckLight;
});
