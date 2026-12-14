import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { ConfigError, configHash, defaultConfig, loadConfig } from '../src/config/config.ts';
import { EventLog } from '../src/log/event-log.ts';
import { emptyProjection } from '../src/log/types.ts';
import type { AppEvent, PolicyDenied, ToolResult, TurnEnd } from '../src/log/types.js';
import { DsClientError } from '../src/model/ds-client.ts';
import { scanPluginPackage } from '../src/plugin/package-store.ts';
import {
  AgyDsClientAdapter,
  AgyEngineClient,
  resolvePythonCommand,
  type AgyInitResult,
  type AgyStreamEvent,
  type AgyTurnRunResult,
} from '../src/runtime/agy-engine-client.ts';
import { AgyHostMcpBridge } from '../src/runtime/agy-host-mcp.ts';
import { AgyTurnEngine, isHostBridgeToolEvent } from '../src/runtime/turn-engine.ts';
import { applyOne } from '../src/state/fold.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import type { AgentLoopDeps } from '../src/runtime/agent-loop.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function hasAnyPycacheOrPyc(dir: string): boolean {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__pycache__' || entry.name.endsWith('.pyc') || entry.name.endsWith('.pyo')) {
      return true;
    }
    if (entry.isDirectory() && hasAnyPycacheOrPyc(join(dir, entry.name))) {
      return true;
    }
  }
  return false;
}

test('config: engine 缺省不物化、不改 configHash，合法/非法 engine.agy 严格校验且默认 permissionMode=accept-edits', async () => {
  const dir = makeTempDir('irmia-agy-cfg-');
  try {
    const def = defaultConfig(dir);
    assert.equal(def.engine, undefined);

    writeFileSync(join(dir, 'config.json'), JSON.stringify({ schemaVersion: def.schemaVersion }), 'utf8');
    const loadedDefault = await loadConfig(dir);
    assert.equal(loadedDefault.config.engine, undefined);
    assert.equal(loadedDefault.configHash, configHash(def));

    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        schemaVersion: def.schemaVersion,
        engine: {
          mode: 'agy',
          agy: {
            heavyModel: 'gemini-4-neon-xhigh',
            lightModel: 'gemini-4-carbon-low',
            effort: 'high',
          },
        },
      }),
      'utf8',
    );
    const loadedAgy = await loadConfig(dir);
    assert.equal(loadedAgy.config.engine?.mode, 'agy');
    assert.equal(loadedAgy.config.engine?.agy?.driver, 'agy-cli');
    assert.equal(loadedAgy.config.engine?.agy?.heavyModel, 'gemini-4-neon-xhigh');
    assert.equal(loadedAgy.config.engine?.agy?.lightModel, 'gemini-4-carbon-low');
    assert.equal(loadedAgy.config.engine?.agy?.effort, 'high');
    assert.equal(loadedAgy.config.engine?.agy?.permissionMode, 'accept-edits');
    assert.equal(loadedAgy.config.engine?.agy?.lightRotateTurns, 15);

    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({ schemaVersion: def.schemaVersion, engine: { mode: 'invalid-mode' } }),
      'utf8',
    );
    await assert.rejects(() => loadConfig(dir), ConfigError);

    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({ schemaVersion: def.schemaVersion, engine: { mode: 'agy', agy: { driver: 'bad-driver' } } }),
      'utf8',
    );
    await assert.rejects(() => loadConfig(dir), ConfigError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plugin: plugins/builtin/linre-agy-engine 通过 L.i.N.R.E 插件包扫描且无 __pycache__ 脏文件', () => {
  const pkgRoot = resolve(process.cwd(), 'plugins', 'builtin', 'linre-agy-engine');
  assert.equal(hasAnyPycacheOrPyc(pkgRoot), false, '内置插件目录不得残留 __pycache__ 或 .pyc 文件');
  const scanned = scanPluginPackage(pkgRoot);
  assert.equal(scanned.manifest.id, 'linre-agy-engine');
  assert.equal(scanned.manifest.apiVersion, 2);
  assert.ok(scanned.fileCount <= 16, `预期轻量化纯脚本包，实际文件数 ${scanned.fileCount}`);
  assert.ok(scanned.totalBytes < 256 * 1024, `预期包体积远小于 8MB，实际 ${scanned.totalBytes} B`);
});

test('AgyHostMcpBridge: Bearer/Origin 校验、三态白名单与禁用隐藏拦截、超限保护及 SSE 热更', async () => {
  const registry = new ToolRegistry();
  registry.register({
    name: 'speak',
    description: '测试发言工具',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    executionMode: 'exclusive',
    sideEffect: 'destructive',
    timeoutMs: 5_000,
    handler: async (args) => ({ content: `已发送: ${String((args as { text?: string }).text ?? '')}` }),
  });
  registry.register({
    name: 'shell_exec',
    description: '高危命令行工具',
    parameters: { type: 'object', properties: { cmd: { type: 'string' } } },
    executionMode: 'exclusive',
    sideEffect: 'destructive',
    timeoutMs: 5_000,
    handler: async () => ({ content: 'exec-ok' }),
  });
  registry.register({
    name: 'disabled_tool',
    description: '被用户禁用的工具',
    parameters: { type: 'object', properties: {} },
    executionMode: 'parallel',
    sideEffect: 'none',
    timeoutMs: 5_000,
    handler: async () => ({ content: 'should-not-run' }),
  });
  registry.register({
    name: 'hidden_tool',
    description: '代码级隐藏的工具',
    parameters: { type: 'object', properties: {} },
    executionMode: 'parallel',
    sideEffect: 'none',
    timeoutMs: 5_000,
    handler: async () => ({ content: 'should-not-run' }),
  });
  registry.register({
    name: 'mcp',
    description: 'MCP server 的入口：不带 server 看有哪些 server，带 server 看它有哪些工具，server+tool 就是调用（一次调一件）。',
    parameters: {
      type: 'object',
      properties: {
        server: { type: 'string' },
        tool: { type: 'string' },
        args: { type: 'object' },
      },
    },
    executionMode: 'exclusive',
    sideEffect: 'none',
    timeoutMs: 5_000,
    handler: async () => ({ content: 'mcp-ok' }),
  });
  registry.register({
    name: 'task',
    description: '应被回流桥排除的子代理元工具',
    parameters: { type: 'object', properties: {} },
    executionMode: 'exclusive',
    sideEffect: 'destructive',
    timeoutMs: 5_000,
    handler: async () => ({ content: 'blocked' }),
  });
  registry.setDisabled(['disabled_tool']);
  registry.setHidden(['hidden_tool']);

  // 三态白名单：只允许 destructive 中的 ['speak']，不允许 'shell_exec'
  let destructivePolicy: boolean | readonly string[] = ['speak'];
  const bridge = new AgyHostMcpBridge({
    getRegistry: () => registry,
    includeDestructive: () => destructivePolicy,
  });
  const { url, token } = await bridge.start();
  const executedTools: string[] = [];

  try {
    // 1. 缺 token → 401；带 Origin 头 → 403（拒绝跨域）
    const unauth = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(unauth.status, 401);

    const corsRes = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(corsRes.status, 403);

    // 2. initialize + tools/list（验证三态白名单不泄露 shell_exec、不泄露 disabled/hidden/task）
    const initRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
    });
    assert.equal(initRes.status, 200);
    assert.ok(initRes.headers.get('mcp-session-id'));
    const initJson = (await initRes.json()) as { result: { capabilities: { tools: { listChanged: boolean } } } };
    assert.equal(initJson.result.capabilities.tools.listChanged, true);

    const listRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string; description: string }> } };
    const names = listJson.result.tools.map((t) => t.name);
    assert.deepEqual(names, ['speak', 'mcp']);
    const mcpTool = listJson.result.tools.find((t) => t.name === 'mcp');
    assert.ok(mcpTool?.description.includes('tool="?关键词"'), '回流桥应为 mcp 透出启发式搜索用法');

    // 3. 未绑定活跃 Turn → 拒绝执行
    const deniedRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'speak', arguments: { text: 'hi' } },
      }),
    });
    const deniedJson = (await deniedRes.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    assert.equal(deniedJson.result.isError, true);

    // 4. 绑定 Turn 执行器后：白名单内 speak 放行，白名单外 shell_exec / disabled / hidden 一律拒绝且不触发 executor
    bridge.bindTurnExecutor(async (name, args) => {
      executedTools.push(name);
      return {
        content: `bridge-ok:${name}:${String(args['text'] ?? '')}`,
        isError: false,
      };
    });

    const callTool = async (id: number, name: string, args: Record<string, unknown> = {}) => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
      });
      return (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    };

    const okJson = await callTool(4, 'speak', { text: '你好妈' });
    assert.equal(okJson.result.isError, undefined);
    assert.equal(okJson.result.content[0]?.text, 'bridge-ok:speak:你好妈');

    for (const [idx, blocked] of (['shell_exec', 'disabled_tool', 'hidden_tool', 'nonexistent'] as const).entries()) {
      const blockedJson = await callTool(10 + idx, blocked, {});
      assert.equal(blockedJson.result.isError, true, `${blocked} 应被 tools/call 拦截`);
    }
    assert.deepEqual(executedTools, ['speak'], '被拦截的工具绝不应触发 executor');

    // 4.1 绑定严格轮次白名单 allowOnly 时，连非 destructive 的 mcp 也必须被拦
    bridge.bindTurnExecutor(
      async (name) => {
        executedTools.push(name);
        return { content: `ok:${name}`, isError: false };
      },
      { allowOnly: ['speak'] },
    );
    const restrictedMcp = await callTool(15, 'mcp', { tool: '?查群' });
    assert.equal(restrictedMcp.result.isError, true);
    assert.match(restrictedMcp.result.content[0]?.text ?? '', /白名单未放行/u);

    // 恢复常规绑定
    destructivePolicy = true;
    bridge.bindTurnExecutor(async (name, args) => ({
      content: `bridge-ok:${name}:${String(args['text'] ?? '')}`,
      isError: false,
    }));

    // 5. mcp 工具允许调用（如启发式搜索），但禁止递归调用 linre-host 自身
    const mcpOkJson = await callTool(5, 'mcp', { tool: '?查群成员' });
    assert.equal(mcpOkJson.result.isError, undefined);
    assert.equal(mcpOkJson.result.content[0]?.text, 'bridge-ok:mcp:');

    const selfLoopJson = await callTool(6, 'mcp', { server: 'linre-host', tool: 'speak' });
    assert.equal(selfLoopJson.result.isError, true);
    assert.match(selfLoopJson.result.content[0]?.text ?? '', /禁止.*递归/u);

    // 5.1 超 4 MiB 请求体返回 413 且服务保持健康
    const hugeBody = JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping', params: { pad: 'a'.repeat(4 * 1024 * 1024 + 1024) } });
    try {
      const hugeRes = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: hugeBody,
      });
      assert.equal(hugeRes.status, 413);
    } catch {
      // 若服务端提前销毁连接，也属于合法防护
    }
    const afterHugePing = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'ping' }),
    });
    assert.equal(afterHugePing.status, 200);

    // 6. Streamable HTTP SSE 订阅 + 插件工具热增删广播 notifications/tools/list_changed
    const sseController = new AbortController();
    const sseRes = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'text/event-stream', Authorization: `Bearer ${token}` },
      signal: sseController.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/u);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const firstChunk = await reader.read();
    assert.match(decoder.decode(firstChunk.value), /: connected/u);

    registry.register({
      name: 'plugin__demo__ping',
      description: '热重载新增的插件工具',
      parameters: { type: 'object', properties: {} },
      executionMode: 'parallel',
      sideEffect: 'none',
      timeoutMs: 5_000,
      handler: async () => ({ content: 'pong' }),
    });
    const delivered = bridge.notifyToolsChanged();
    assert.equal(delivered, 1);
    const notifyChunk = await reader.read();
    assert.match(decoder.decode(notifyChunk.value), /notifications\/tools\/list_changed/u);

    const refreshedRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' }),
    });
    const refreshedJson = (await refreshedRes.json()) as { result: { tools: Array<{ name: string }> } };
    assert.ok(refreshedJson.result.tools.some((t) => t.name === 'plugin__demo__ping'));

    registry.unregister('plugin__demo__ping');
    bridge.notifyToolsChanged();
    const removedRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/list' }),
    });
    const removedJson = (await removedRes.json()) as { result: { tools: Array<{ name: string }> } };
    assert.equal(removedJson.result.tools.some((t) => t.name === 'plugin__demo__ping'), false);

    sseController.abort();
    await reader.cancel().catch(() => {});
  } finally {
    await bridge.stop();
  }
});

test('isHostBridgeToolEvent: 精准识别 linre-host 而不误吞第三方 MCP call_mcp_tool', () => {
  const called = new Set<string>(['speak']);
  assert.equal(isHostBridgeToolEvent({ toolName: 'linre-host/speak' }, called), true);
  assert.equal(isHostBridgeToolEvent({ toolName: 'mcp__linre_host__memory_read' }, called), true);
  assert.equal(
    isHostBridgeToolEvent({ toolName: 'call_mcp_tool', parameters: { server_name: 'linre-host', tool_name: 'speak' } }, called),
    true,
  );
  assert.equal(
    isHostBridgeToolEvent({ toolName: 'call_mcp_tool', parameters: { server_name: 'github', tool_name: 'create_issue' } }, called),
    false,
  );
  assert.equal(
    isHostBridgeToolEvent({ toolName: 'call_mcp_tool', parameters: { server: 'github', tool: 'speak' } }, called),
    false,
  );
  assert.equal(isHostBridgeToolEvent({ toolName: 'call_mcp_tool', parameters: {} }, called), false);
});

test('AgyTurnEngine: 完整闭环、start 异常保护、/stop 不重投、ExecutionContext 回调、tool/result 契约与第三方 MCP 留痕', async () => {
  const dir = makeTempDir('irmia-agy-turn-');
  const log = await EventLog.open(join(dir, 'events'));
  const projection = emptyProjection();
  const registry = new ToolRegistry();
  const spoken: string[] = [];
  let interruptionWakeSeqToClaim: number | null = null;

  registry.register({
    name: 'speak',
    description: '发送对话消息',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    executionMode: 'exclusive',
    sideEffect: 'destructive',
    timeoutMs: 5_000,
    handler: async (args, ctx) => {
      const text = String((args as { text?: string }).text ?? '');
      if (interruptionWakeSeqToClaim !== null) {
        ctx.claimInterruption?.(interruptionWakeSeqToClaim);
        interruptionWakeSeqToClaim = null;
      }
      spoken.push(text);
      return { content: `已发出：${text}` };
    },
  });
  registry.register({
    name: 'boom',
    description: '必定抛错的测试工具',
    parameters: { type: 'object', properties: {} },
    executionMode: 'parallel',
    sideEffect: 'none',
    timeoutMs: 5_000,
    handler: async () => {
      throw new Error('模拟工具崩溃');
    },
  });
  registry.register({
    name: 'blocked_by_hook',
    description: '将被 PreToolUse 钩子拦截的工具',
    parameters: { type: 'object', properties: {} },
    executionMode: 'parallel',
    sideEffect: 'none',
    timeoutMs: 5_000,
    handler: async () => ({ content: 'never-runs' }),
  });

  const bridge = new AgyHostMcpBridge({
    getRegistry: () => registry,
    includeDestructive: () => true,
  });
  const { url, token } = await bridge.start();

  const promptsSeen: string[] = [];
  const bridgeResponsesSeen: string[] = [];
  let fakeStatus: 'SUCCESS' | 'ERROR' | 'CANCELED' = 'SUCCESS';
  let fakeTextOverride: string | null = null;
  let shouldStartThrow = false;
  let shouldRunThrow = false;
  let cid = 'conv-001';
  let resetCalls = 0;
  let currentConversationId: string | null = null;
  let runHook: ((opts: { onEvent?: (ev: AgyStreamEvent) => void }) => Promise<void>) | null = null;

  const getInitInfo = (): AgyInitResult => ({
    driver: 'agy-cli',
    heavyModel: 'gemini-4-neon-high',
    lightModel: 'gemini-4-carbon-low',
    conversationId: currentConversationId,
    hasSavedSession: currentConversationId !== null,
  });

  const fakeEngine = {
    heavyModel: 'gemini-4-neon-high',
    lightModel: 'gemini-4-carbon-low',
    get initializedInfo(): AgyInitResult {
      return getInitInfo();
    },
    start: async (): Promise<AgyInitResult> => {
      if (shouldStartThrow) {
        throw new Error('模拟 worker 启动失败');
      }
      return getInitInfo();
    },
    resetSession: async () => {
      resetCalls += 1;
      currentConversationId = null;
      cid = `conv-00${resetCalls + 1}`;
    },
    runTurn: async (
      params: { prompt: string },
      opts: { onEvent?: (ev: AgyStreamEvent) => void; signal?: AbortSignal },
    ): Promise<AgyTurnRunResult> => {
      promptsSeen.push(params.prompt);
      if (shouldRunThrow) {
        throw new Error('模拟 RPC 异常');
      }
      if (runHook !== null) {
        await runHook(opts);
      }
      if (fakeStatus === 'SUCCESS') {
        currentConversationId = cid;
      }
      return {
        text: fakeTextOverride ?? (fakeStatus === 'SUCCESS' ? '已完成回复' : ''),
        status: fakeStatus,
        model: 'gemini-4-neon-high',
        conversationId: cid,
        reasoning: '',
        usage: { inputTokens: 1000, outputTokens: 100, cachedTokens: 600, reasoningTokens: 20 },
        durationMs: 1200,
        ...(fakeStatus === 'ERROR' ? { error: '模拟失败' } : {}),
        sessionReset: false,
        toolEvents: [],
      };
    },
  } as unknown as AgyEngineClient;

  const turnEngine = new AgyTurnEngine({ engine: fakeEngine, bridge });

  const appendWake = (note: string): AppEvent => {
    const ev = {
      seq: log.nextSeq(),
      ts: '2026-12-08T13:30:00.000Z',
      type: 'wake/manual',
      data: { note },
      visibility: 'model',
    } as unknown as AppEvent;
    log.append(ev, { sync: true });
    applyOne(projection, ev);
    return ev;
  };

  const makeDeps = (overrides: Partial<AgentLoopDeps> = {}): AgentLoopDeps => ({
    log,
    ds: {} as AgentLoopDeps['ds'],
    registry,
    projection,
    persona: {
      identity: '我是林芮',
      constitution: '绝不绕过安全边界',
      style: '简短利落',
      state: '当前待办：测试引擎',
      personaHash: 'hash-v1',
      relationship: null,
    },
    now: () => '2026-12-08T13:30:01.000Z',
    timezone: 'Asia/Shanghai',
    pluginPromptLines: async () => ['情绪：开心'],
    ...overrides,
  });

  const invokeBridgeTool = async (name: string, args: Record<string, unknown>) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    const text = json.result.content[0]?.text ?? '';
    bridgeResponsesSeen.push(text);
    return json.result;
  };

  const readAllLogEvents = async (): Promise<AppEvent[]> => {
    const out: AppEvent[] = [];
    for await (const e of log.readAll()) out.push(e);
    return out;
  };

  try {
    // Turn 1: 首轮人格注入 + 宿主回流工具（speak 含插话销账 + boom 报错 + hook 拒绝 + PostToolUse 附加上下文 + 第三方 MCP 留痕）
    const wInterrupt = appendWake('中途插话消息');
    interruptionWakeSeqToClaim = wInterrupt.seq;
    const fakeHooks: NonNullable<AgentLoopDeps['hooks']> = {
      size: 1,
      wake: async () => ({ context: '来自 Wake 钩子' }),
      beforeToolCall: async (req: { tool: string }) => {
        if (req.tool === 'blocked_by_hook') {
          return { decision: 'deny', rule: 'demo-guard', reason: '策略禁止调用' };
        }
        return { decision: 'allow' };
      },
      afterToolCall: async (req: { tool: string }) => {
        if (req.tool === 'speak') {
          return { decision: 'allow', additionalContext: '[Presence] 你现在已在群聊中' };
        }
        return { decision: 'allow' };
      },
    } as unknown as NonNullable<AgentLoopDeps['hooks']>;

    runHook = async (opts) => {
      const speakOut = await invokeBridgeTool('speak', { text: '收到啦妈' });
      assert.match(speakOut.content[0]?.text ?? '', /\[Presence\] 你现在已在群聊中/u, 'PostToolUse additionalContext 必须回流给 AGY');
      const boomOut = await invokeBridgeTool('boom', {});
      assert.equal(boomOut.isError, true);
      const blockedOut = await invokeBridgeTool('blocked_by_hook', {});
      assert.equal(blockedOut.isError, true);

      opts.onEvent?.({ kind: 'text_delta', delta: '已完成回复' });
      // 模拟 AGY 回报两条 MCP 工具事件：一条是 linre-host（应去重），一条是第三方 github MCP（必须保留记入日志）
      opts.onEvent?.({
        kind: 'tool_done',
        tool: { toolName: 'call_mcp_tool', parameters: { server_name: 'linre-host', tool_name: 'speak' }, output: 'dup' },
      });
      opts.onEvent?.({
        kind: 'tool_done',
        tool: {
          toolName: 'call_mcp_tool',
          parameters: { server_name: 'github', tool_name: 'get_repo' },
          error: '404 Not Found',
          durationSeconds: 0.42,
        },
      });
    };

    const w1 = appendWake('测试第一句');
    const r1 = await turnEngine.runTurn(
      makeDeps({
        hooks: fakeHooks,
        interruptEpoch: () => 1,
      }),
      [w1],
    );
    runHook = null;

    assert.equal(r1.kind, 'completed');
    assert.deepEqual(spoken, ['收到啦妈']);
    assert.match(promptsSeen[0] ?? '', /IDENTITY\.md/);
    assert.match(promptsSeen[0] ?? '', /情绪：开心/);
    assert.equal(projection.budget.tokensToday, 500);
    // 中途插话应已通过 claimInterruption 销账，不再挂起
    assert.equal(projection.pending.some((p) => p.wakeSeq === wInterrupt.seq), false, 'claimInterruption 必须为插话销账');

    const events1 = await readAllLogEvents();
    const policyEvents = events1.filter((e): e is PolicyDenied => e.type === 'policy/denied');
    assert.equal(policyEvents.length, 1);
    assert.equal(policyEvents[0]?.data.tool, 'blocked_by_hook');
    assert.equal(policyEvents[0]?.data.rule, 'hook');
    assert.match(policyEvents[0]?.data.reason ?? '', /策略禁止调用/u);

    const toolCalls1 = events1.filter((e) => e.type === 'tool/call');
    assert.ok(toolCalls1.some((e) => (e.data as { name: string }).name === 'agy:call_mcp_tool'), '第三方 github call_mcp_tool 不得被误吞');
    assert.equal(toolCalls1.filter((e) => (e.data as { name: string }).name === 'speak').length, 1, 'linre-host speak 不应重复记录');

    // 验证所有 tool/result 严格符合 src/log/types.ts 契约：无多余 name/isError 字段，错误必含 error 对象
    const toolResults1 = events1.filter((e): e is ToolResult => e.type === 'tool/result');
    assert.ok(toolResults1.length >= 3);
    for (const tr of toolResults1) {
      const rawData = tr.data as unknown as Record<string, unknown>;
      assert.equal('name' in rawData, false, 'tool/result 不得写入 schema 之外的 name 字段');
      assert.equal('isError' in rawData, false, 'tool/result 不得写入 schema 之外的 isError 字段');
      if (tr.data.status !== 'ok') {
        assert.ok(tr.data.error && typeof tr.data.error.message === 'string' && typeof tr.data.error.code === 'string');
      }
    }

    // Turn 2: 同一 conversationId 续聊不应重复注入整份 IDENTITY.md
    const w2 = appendWake('测试第二句');
    const r2 = await turnEngine.runTurn(makeDeps(), [w2]);
    assert.equal(r2.kind, 'completed');
    assert.doesNotMatch(promptsSeen[1] ?? '', /## IDENTITY\.md/);
    assert.match(promptsSeen[1] ?? '', /测试第二句/);

    // Turn 3: /compact 重置后应重新注入人格基线和交接笔记
    await turnEngine.onCompactionReset('slash:compact', '这是交接摘要内容');
    assert.equal(resetCalls, 1);
    const w3 = appendWake('压缩后第一句');
    const r3 = await turnEngine.runTurn(makeDeps(), [w3]);
    assert.equal(r3.kind, 'completed');
    assert.match(promptsSeen[2] ?? '', /## IDENTITY\.md/);
    assert.match(promptsSeen[2] ?? '', /这是交接摘要内容/);

    // Turn 4: engine.start() 抛异常必须落 turn/end 并 requeue，不留悬空 turn/start
    shouldStartThrow = true;
    const wStartFail = appendWake('触发启动失败');
    const rStartFail = await turnEngine.runTurn(makeDeps(), [wStartFail]);
    shouldStartThrow = false;
    assert.equal(rStartFail.kind, 'error');
    assert.equal(projection.openTurn, null, 'start() 失败后绝不能留下悬空 openTurn');
    assert.ok(projection.pending.some((p) => p.wakeSeq === wStartFail.seq), 'start() 失败后输入应退回 pending');

    // Turn 5: 失败态且带半截文本，turn/end.spoke 必须为 false，且触发 requeue
    fakeStatus = 'ERROR';
    fakeTextOverride = '说到一半断掉的半截文本';
    const w4 = appendWake('触发错误重试');
    const r4 = await turnEngine.runTurn(makeDeps(), [w4]);
    fakeTextOverride = null;
    assert.equal(r4.kind, 'error');
    assert.ok(projection.pending.some((p) => p.wakeSeq === w4.seq), '失败轮次输入应退回 pending');
    const eventsAfterFail = await readAllLogEvents();
    const lastTurnEnd = [...eventsAfterFail].reverse().find((e): e is TurnEnd => e.type === 'turn/end');
    assert.equal(lastTurnEnd?.data.spoke, false, '失败态即使有半截文本也不得把 spoke 置为 true');

    // Turn 6: /stop 急停瞬间 runTurn 抛 RPC 异常且 signal.aborted === true，必须判 aborted 丢弃输入而非 error/requeue
    const stopAc = new AbortController();
    shouldRunThrow = true;
    runHook = null;
    // 在 runTurn 抛错前模拟信号已中止（由 fakeEngine 内部触发更贴近真实竞态）
    const origRunTurn = fakeEngine.runTurn;
    (fakeEngine as unknown as { runTurn: typeof origRunTurn }).runTurn = async (...args) => {
      stopAc.abort();
      return await origRunTurn(...args);
    };
    const rStopThrow = await turnEngine.runTurn(
      makeDeps({ signal: stopAc.signal, signalCause: () => 'stop' }),
      [w4],
    );
    (fakeEngine as unknown as { runTurn: typeof origRunTurn }).runTurn = origRunTurn;
    shouldRunThrow = false;
    assert.equal(rStopThrow.kind, 'aborted');
    if (rStopThrow.kind === 'aborted') {
      assert.equal(rStopThrow.cause, 'stop');
    }
    assert.equal(projection.pending.some((p) => p.wakeSeq === w4.seq), false, '/stop 竞态异常后输入应作废不再挂起');
  } finally {
    await bridge.stop();
    log.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AgyEngineClient & AgyDsClientAdapter: 真实 JSON-RPC、超时补发 turn/cancel、初始化失败杀进程与 failStreak 契约', async () => {
  const dir = makeTempDir('irmia-agy-rpc-');
  const pythonCmd = resolvePythonCommand();
  const mockWorkerPath = join(dir, 'mock_worker.py');
  const hangWorkerPath = join(dir, 'hang_worker.py');

  writeFileSync(
    mockWorkerPath,
    [
      'import json, sys, threading, time',
      'lock = threading.Lock()',
      'cancelled_ids = []',
      'inflight = {}',
      'def send(obj):',
      '    with lock:',
      '        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\\n")',
      '        sys.stdout.flush()',
      'def handle(msg):',
      '    req_id = msg.get("id")',
      '    method = msg.get("method")',
      '    params = msg.get("params") or {}',
      '    if method == "initialize":',
      '        send({"jsonrpc": "2.0", "id": req_id, "result": {',
      '            "driver": "agy-cli", "heavyModel": params["heavyModel"],',
      '            "lightModel": params["lightModel"], "conversationId": "conv-init", "hasSavedSession": True',
      '        }})',
      '        return',
      '    if method == "turn/cancel":',
      '        tid = str(params.get("requestId") or "")',
      '        cancelled_ids.append(tid)',
      '        ev = inflight.get(tid)',
      '        if ev: ev.set()',
      '        send({"jsonrpc": "2.0", "id": req_id, "result": {"ok": True}})',
      '        return',
      '    if method == "engine/status":',
      '        send({"jsonrpc": "2.0", "id": req_id, "result": {"cancelledIds": list(cancelled_ids)}})',
      '        return',
      '    if method == "turn/run":',
      '        prompt = str(params.get("prompt") or "")',
      '        if "SLOW" in prompt:',
      '            ev = threading.Event()',
      '            inflight[str(req_id)] = ev',
      '            ev.wait(timeout=10.0)',
      '            inflight.pop(str(req_id), None)',
      '            send({"jsonrpc": "2.0", "id": req_id, "result": {"text": "", "status": "CANCELED", "model": "h", "conversationId": "conv-init", "usage": {}, "durationMs": 10}})',
      '            return',
      '        send({"jsonrpc": "2.0", "method": "engine/event", "params": {"requestId": req_id, "kind": "text_delta", "delta": "流式"}})',
      '        send({"jsonrpc": "2.0", "id": req_id, "result": {',
      '            "text": "流式结果:" + prompt, "status": "SUCCESS", "model": "heavy-m",',
      '            "conversationId": "conv-next", "reasoning": "想了想",',
      '            "usage": {"inputTokens": 120, "outputTokens": 30, "cachedTokens": 40, "reasoningTokens": 5},',
      '            "durationMs": 55, "sessionReset": False, "toolEvents": []',
      '        }})',
      '        return',
      '    if method == "model/generate":',
      '        inp = str(params.get("input") or "")',
      '        if "FAIL" in inp:',
      '            send({"jsonrpc": "2.0", "id": req_id, "error": {"code": -32000, "message": "模拟生成报错"}})',
      '            return',
      '        send({"jsonrpc": "2.0", "id": req_id, "result": {',
      '            "text": "{\\"ok\\":true}", "model": "light-m",',
      '            "usage": {"inputTokens": 50, "outputTokens": 10, "cachedTokens": 0, "reasoningTokens": 0},',
      '            "durationMs": 20',
      '        }})',
      '        return',
      '    if method == "session/reset":',
      '        send({"jsonrpc": "2.0", "id": req_id, "result": {"ok": True}})',
      '        return',
      '    if method == "shutdown":',
      '        send({"jsonrpc": "2.0", "id": req_id, "result": {"ok": True}})',
      '        sys.exit(0)',
      'for line in sys.stdin:',
      '    line = line.strip()',
      '    if not line: continue',
      '    msg = json.loads(line)',
      '    if msg.get("method") == "shutdown":',
      '        handle(msg)',
      '        break',
      '    threading.Thread(target=handle, args=(msg,), daemon=True).start()',
    ].join('\n'),
    'utf8',
  );

  // 一个永远不回复 initialize 的假 worker，用于验证 init 超时自动杀子进程
  writeFileSync(
    hangWorkerPath,
    'import time\ntime.sleep(30)\n',
    'utf8',
  );

  const client = new AgyEngineClient({
    pythonCommand: pythonCmd,
    workerScript: mockWorkerPath,
    driver: 'agy-cli',
    dataDir: dir,
    workspaceRoot: dir,
    heavyModel: 'heavy-m',
    lightModel: 'light-m',
  });

  try {
    const info = await client.start();
    assert.equal(info.conversationId, 'conv-init');
    assert.equal(client.isRunning(), true);

    // 1. 真实 JSON-RPC 流式 turn/run + 事件推送
    const deltas: string[] = [];
    const turnRes = await client.runTurn(
      { prompt: '你好' },
      { onEvent: (ev) => { if (ev.kind === 'text_delta' && ev.delta) deltas.push(ev.delta); } },
    );
    assert.equal(turnRes.status, 'SUCCESS');
    assert.equal(turnRes.text, '流式结果:你好');
    assert.deepEqual(deltas, ['流式']);
    assert.equal(client.initializedInfo?.conversationId, 'conv-next');

    // 2. AgyDsClientAdapter 契约：generate、stream、failStreak 与 resetFailStreak
    const adapter = new AgyDsClientAdapter(client);
    assert.equal(adapter.modelFor('heavy'), 'heavy-m');
    assert.equal(adapter.modelFor('light'), 'light-m');
    assert.equal(adapter.protocolFor('light'), 'responses');
    assert.equal(adapter.lastProtocol, null);
    assert.equal(adapter.failStreak, 0);

    const genRes = await adapter.generate({
      lane: 'light',
      input: 'ping',
      text: { type: 'json_object' },
    });
    assert.equal(genRes.status, 'completed');
    assert.equal(adapter.lastProtocol, 'responses');
    assert.equal(adapter.failStreak, 0);
    assert.equal(genRes.outputItems[0]?.type, 'message');

    await assert.rejects(
      () => adapter.generate({ lane: 'light', input: 'FAIL' }),
      (err: unknown) => err instanceof DsClientError && err.kind === 'server',
    );
    assert.equal(adapter.failStreak, 1);
    adapter.resetFailStreak();
    assert.equal(adapter.failStreak, 0);

    const streamDeltas: string[] = [];
    const streamRes = await adapter.stream(
      { lane: 'heavy', input: '走流' },
      { onTextDelta: (d) => { streamDeltas.push(d); } },
    );
    assert.equal(streamRes.status, 'completed');
    assert.deepEqual(streamDeltas, ['流式']);

    // 3. RPC 超时自动补发 turn/cancel（触发 rpcWithId 的超时分支）
    // runTurn 外层超时 = timeoutMs + 15000，这里通过私有 rpcWithId 测试短超时同样触发 turn/cancel
    await assert.rejects(
      () => (client as unknown as {
        rpcWithId: (id: string, method: string, params: Record<string, unknown>, opts: { timeoutMs: number }) => Promise<unknown>;
      }).rpcWithId('timeout-req-1', 'turn/run', { prompt: 'SLOW' }, { timeoutMs: 200 }),
      /AGY RPC 超时/u,
    );
    // 给 worker 几十毫秒处理补发的 turn/cancel
    await new Promise((r) => setTimeout(r, 150));
    const st = await client.status();
    const cancelled = Array.isArray(st['cancelledIds']) ? (st['cancelledIds'] as string[]) : [];
    assert.ok(cancelled.includes('timeout-req-1'), `预期 RPC 超时自动补发 turn/cancel，实际收到：${JSON.stringify(cancelled)}`);

    await client.resetSession('test');
    assert.equal(client.initializedInfo?.conversationId, null);
    await client.stop();
    assert.equal(client.isRunning(), false);

    // 4. initialize 超时必须杀掉子进程且清理状态
    const hangClient = new AgyEngineClient({
      pythonCommand: pythonCmd,
      workerScript: hangWorkerPath,
      driver: 'agy-cli',
      dataDir: dir,
      workspaceRoot: dir,
      heavyModel: 'heavy-m',
      lightModel: 'light-m',
      initTimeoutMs: 300,
    });
    await assert.rejects(() => hangClient.start(), /AGY RPC 超时/u);
    assert.equal(hangClient.isRunning(), false, 'initialize 失败后必须终止子进程并清空 child');

    // 5. ENOENT 启动失败必须清空 this.child
    const enoentClient = new AgyEngineClient({
      pythonCommand: join(dir, 'definitely-missing-python-bin-xyz'),
      workerScript: mockWorkerPath,
      driver: 'agy-cli',
      dataDir: dir,
      workspaceRoot: dir,
      heavyModel: 'heavy-m',
      lightModel: 'light-m',
    });
    await assert.rejects(() => enoentClient.start(), /启动失败/u);
    assert.equal(enoentClient.isRunning(), false, 'ENOENT 后必须清空 child 引用');

    // 验证使用 -B + PYTHONDONTWRITEBYTECODE=1 未产生任何 __pycache__
    assert.equal(hasAnyPycacheOrPyc(dir), false, '运行 Python worker 不得产生任何 .pyc 文件');
  } finally {
    await client.stop().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Python AGY 驱动回归：大输出防管道死锁、重启 usage/turns 清零、顶层数组提取、close 清理 token 配置、SDK 超时取消', () => {
  const pkgRoot = resolve(process.cwd(), 'plugins', 'builtin', 'linre-agy-engine');
  const pythonCmd = resolvePythonCommand();
  const dir = makeTempDir('irmia-agy-py-');
  try {
    const pyTestScript = join(dir, 'verify_drivers.py');
    writeFileSync(
      pyTestScript,
      [
        'import asyncio, json, os, sys, tempfile, threading, time',
        'from pathlib import Path',
        `sys.path.insert(0, ${JSON.stringify(pkgRoot)})`,
        'from drivers.agy_cli import AgyCliDriver, _PersistentAgyProcess, _extract_json_text',
        'from drivers.agy_sdk import AgySdkDriver',
        '',
        '# 1. _extract_json_text 支持顶层数组与对象',
        'ok, val, _ = _extract_json_text("结果如下：\\n[{\\"a\\": 1}, {\\"b\\": 2}]\\n以上")',
        'assert ok and isinstance(val, list) and len(val) == 2 and val[0]["a"] == 1',
        'ok2, val2, _ = _extract_json_text("```json\\n[1, 2, 3]\\n```")',
        'assert ok2 and val2 == [1, 2, 3]',
        'ok3, val3, _ = _extract_json_text("说明 [note] 正文 {\\"k\\": \\"v\\"}")',
        'assert ok3 and val3 == {"k": "v"}',
        '',
        '# 2. _PersistentAgyProcess.start() 重启清零 last_cumulative_usage 与 turns_completed',
        'with tempfile.TemporaryDirectory() as td:',
        '    tdp = Path(td)',
        '    fake_agy = tdp / ("fake_agy.cmd" if os.name == "nt" else "fake_agy.sh")',
        '    helper_py = tdp / "fake_agy.py"',
        '    helper_py.write_text("import sys, json\\n"',
        '        "if \'-p\' in sys.argv:\\n"',
        '        "    pad = \'x\' * (150 * 1024)\\n"',
        '        "    print(json.dumps({\'status\': \'SUCCESS\', \'response\': json.dumps({\'big\': pad}), \'usage\': {\'input_tokens\': 10, \'output_tokens\': 20}}))\\n"',
        '        "    sys.exit(0)\\n"',
        '        "for line in sys.stdin:\\n"',
        '        "    print(json.dumps({\'event\': \'result\', \'result\': {\'status\': \'SUCCESS\', \'response\': \'ok\', \'usage\': {\'input_tokens\': 100, \'output_tokens\': 20}}}), flush=True)\\n", encoding="utf-8")',
        '    if os.name == "nt":',
        '        fake_agy.write_text(f"@echo off\\r\\n\\"{sys.executable}\\" -B \\"{helper_py}\\" %*\\r\\n", encoding="utf-8")',
        '    else:',
        '        fake_agy.write_text(f"#!/bin/sh\\nexec \\"{sys.executable}\\" -B \\"{helper_py}\\" \\"$@\\"\\n", encoding="utf-8")',
        '        os.chmod(fake_agy, 0o755)',
        '    settings = tdp / "s.json"',
        '    settings.write_text("{}", encoding="utf-8")',
        '    proc = _PersistentAgyProcess(lane="heavy", binary=str(fake_agy), cwd=tdp, model="m", settings_path=settings)',
        '    proc.turns_completed = 7',
        '    proc.last_cumulative_usage = {"input_tokens": 9999, "output_tokens": 888, "cache_read_tokens": 0, "thinking_tokens": 0}',
        '    proc.start()',
        '    try:',
        '        assert proc.turns_completed == 0',
        '        assert proc.last_cumulative_usage["input_tokens"] == 0',
        '    finally:',
        '        proc.stop()',
        '',
        '    # 3. AgyCliDriver 默认 permissionMode=accept-edits + _oneshot_json_schema 150KB 输出无死锁 + close() 清理 token 配置',
        '    drv = AgyCliDriver()',
        '    assert drv._permission_mode == "accept-edits"',
        '    drv.initialize({"binaryPath": str(fake_agy), "dataDir": str(tdp), "workspaceRoot": str(tdp), "hostMcpUrl": "http://127.0.0.1:9999/mcp", "hostMcpToken": "secret-tok"})',
        '    mcp_cfg = tdp / "agy-runtime" / ".agents" / "mcp_config.json"',
        '    assert mcp_cfg.is_file()',
        '    oneshot = drv._oneshot_json_schema(prompt="hi", model="m", json_schema={"type": "object"}, timeout_ms=10000, cancel_event=threading.Event())',
        '    assert len(oneshot.text) > 150000',
        '    drv.close()',
        '    assert not mcp_cfg.exists(), "close() 必须清理含 Bearer Token 的 .agents/mcp_config.json"',
        '',
        '# 4. AgySdkDriver 尊重 timeout_ms 与 cancel_event',
        'class _FakeResp:',
        '    def __init__(self, delay):',
        '        self._delay = delay',
        '    def __aiter__(self):',
        '        async def _gen():',
        '            yield "partial-"',
        '            await asyncio.sleep(self._delay)',
        '            yield "tail"',
        '        return _gen()',
        '    async def text(self):',
        '        await asyncio.sleep(self._delay)',
        '        return "done"',
        'class _FakeAgent:',
        '    conversation_id = "sdk-cid"',
        '    def __init__(self, config):',
        '        self.config = config',
        '    async def __aenter__(self): return self',
        '    async def __aexit__(self, *a): return None',
        '    async def chat(self, prompt):',
        '        return _FakeResp(5.0 if "SLOW" in prompt else 0.01)',
        'class _FakeSdk:',
        '    types = object()',
        '    Agent = _FakeAgent',
        '    @staticmethod',
        '    def LocalAgentConfig(**kw): return kw',
        'sdk = AgySdkDriver()',
        'sdk._agy_mod = _FakeSdk',
        't_res = sdk.run_turn("SLOW", request_id="r1", on_event=lambda e: None, cancel_event=threading.Event(), timeout_ms=150)',
        'assert t_res.status == "TIMEOUT" and "partial-" in t_res.text',
        'cancel_ev = threading.Event()',
        'threading.Timer(0.1, cancel_ev.set).start()',
        'c_res = sdk.run_turn("SLOW", request_id="r2", on_event=lambda e: None, cancel_event=cancel_ev, timeout_ms=5000)',
        'assert c_res.status == "CANCELED"',
        'try:',
        '    sdk.generate(lane="light", input_text="SLOW", instructions=None, json_schema=None, timeout_ms=150, cancel_event=threading.Event())',
        '    raise AssertionError("generate 应超时")',
        'except TimeoutError:',
        '    pass',
        'cancel_ev2 = threading.Event()',
        'threading.Timer(0.1, cancel_ev2.set).start()',
        'try:',
        '    sdk.generate(lane="light", input_text="SLOW", instructions=None, json_schema=None, timeout_ms=5000, cancel_event=cancel_ev2)',
        '    raise AssertionError("generate 应取消")',
        'except RuntimeError as exc:',
        '    assert "取消" in str(exc)',
        'print("PY_DRIVERS_OK")',
      ].join('\n'),
      'utf8',
    );

    const out = execFileSync(pythonCmd, ['-B', pyTestScript], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1' },
      timeout: 30_000,
    });
    assert.match(out, /PY_DRIVERS_OK/u);
    assert.equal(hasAnyPycacheOrPyc(pkgRoot), false, '执行驱动测试后内置插件目录仍不得出现 .pyc');
    assert.equal(existsSync(join(pkgRoot, 'drivers', '__pycache__')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
