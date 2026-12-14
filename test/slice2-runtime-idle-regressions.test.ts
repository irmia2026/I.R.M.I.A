import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { EventLog } from '../src/log/event-log.ts';
import type { AppEvent, StepReasoningProgress, ToolCall, TurnEnd } from '../src/log/types.js';
import { emptyProjection } from '../src/log/types.ts';
import { defaultConfig } from '../src/config/config.ts';
import { applyOne } from '../src/state/fold.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import { runTurn, type AgentLoopDeps } from '../src/runtime/agent-loop.ts';
import {
  resolvePythonCommand,
  type AgyEngineClient,
  type AgyInitResult,
  type AgyStreamEvent,
  type AgyTurnRunResult,
} from '../src/runtime/agy-engine-client.ts';
import { AgyHostMcpBridge } from '../src/runtime/agy-host-mcp.ts';
import { AgyTurnEngine, isHostBridgeToolEvent, isOutboundChannelMcpCall } from '../src/runtime/turn-engine.ts';
import {
  PresenceStateMachine,
  isExternalDeliveryAllFailed,
  PRESENCE_SESSION_VERSION,
} from '../src/runtime/presence-state.ts';
import { PresenceHook } from '../src/runtime/presence-hook.ts';
import { RealLoop } from '../src/runtime/real-loop.ts';
import { assertReasoningEchoIntegrity, render } from '../src/model/render.ts';
import type { DsClient, DsStreamResult } from '../src/model/ds-client.js';
import { QqGateway } from '../src/channel/qq-official.ts';
import type { WsClient, WsCloseInfo, WsMessage } from '../src/channel/ws-client.js';
import { TimerStore } from '../src/wake/timer-store.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

// ─────────────────── 1. agy_cli.py P0 爆预算 + 空串回退 + step_progress 保活 ───────────────────

test('agy_cli.py: 续连首轮校准累计 usage 基线防爆预算、空串 response 回退 accumulated_text、step_progress 保活', () => {
  const pkgRoot = resolve(process.cwd(), 'plugins', 'builtin', 'linre-agy-engine');
  const pythonCmd = resolvePythonCommand();
  const dir = makeTempDir('irmia-s2-agy-py-');
  try {
    const pyScript = join(dir, 'verify_slice2.py');
    writeFileSync(
      pyScript,
      [
        'import json, os, sys, tempfile, threading',
        'from pathlib import Path',
        `sys.path.insert(0, ${JSON.stringify(pkgRoot)})`,
        'from drivers.agy_cli import _PersistentAgyProcess',
        '',
        'with tempfile.TemporaryDirectory() as td:',
        '    tdp = Path(td)',
        '    helper = tdp / "fake_agy.py"',
        '    helper.write_text(',
        '        "import json, sys\\n"',
        '        "turn = 0\\n"',
        '        "for line in sys.stdin:\\n"',
        '        "    turn += 1\\n"',
        '        "    if turn == 1:\\n"',
        '        "        print(json.dumps({\'event\': \'step_update\', \'step_update\': {\'step_type\': \'thinking\', \'state\': \'ACTIVE\', \'step_index\': 0}}), flush=True)\\n"',
        '        "        print(json.dumps({\'event\': \'step_update\', \'step_update\': {\'step_type\': \'text\', \'state\': \'DONE\', \'text_delta\': \'真实流式正文\', \'usage\': {\'input_tokens\': 1200, \'output_tokens\': 80, \'cache_read_tokens\': 600, \'thinking_tokens\': 10}}}), flush=True)\\n"',
        '        "        print(json.dumps({\'event\': \'result\', \'result\': {\'status\': \'SUCCESS\', \'response\': \'\', \'conversation_id\': \'conv-resumed\', \'usage\': {\'input_tokens\': 20894320, \'output_tokens\': 160448, \'cache_read_tokens\': 20890000, \'thinking_tokens\': 5000}}}), flush=True)\\n"',
        '        "    else:\\n"',
        '        "        print(json.dumps({\'event\': \'result\', \'result\': {\'status\': \'SUCCESS\', \'response\': \'第二轮正文\', \'conversation_id\': \'conv-resumed\', \'usage\': {\'input_tokens\': 20896000, \'output_tokens\': 160600, \'cache_read_tokens\': 20891000, \'thinking_tokens\': 5040}}}), flush=True)\\n",',
        '        encoding="utf-8",',
        '    )',
        '    fake_agy = tdp / ("fake_agy.cmd" if os.name == "nt" else "fake_agy.sh")',
        '    if os.name == "nt":',
        '        fake_agy.write_text(f"@echo off\\r\\n\\"{sys.executable}\\" -B \\"{helper}\\" %*\\r\\n", encoding="utf-8")',
        '    else:',
        '        fake_agy.write_text(f"#!/bin/sh\\nexec \\"{sys.executable}\\" -B \\"{helper}\\" \\"$@\\"\\n", encoding="utf-8")',
        '        os.chmod(fake_agy, 0o755)',
        '    settings = tdp / "s.json"',
        '    settings.write_text("{}", encoding="utf-8")',
        '    proc = _PersistentAgyProcess(',
        '        lane="heavy", binary=str(fake_agy), cwd=tdp, model="m",',
        '        settings_path=settings, resume_conversation_id="conv-resumed",',
        '    )',
        '    seen_events = []',
        '    try:',
        '        r1 = proc.send_and_stream("hi", on_event=seen_events.append, cancel_event=threading.Event(), timeout_ms=10000)',
        '        assert r1["response"] == "真实流式正文", f"空串 response 必须回退 accumulated_text，实际: {r1[\'response\']!r}"',
        '        assert r1["usage"].input_tokens == 1200, f"续连首轮必须用 step_usage 而非 2089 万历史累计，实际: {r1[\'usage\']}"',
        '        assert r1["usage"].output_tokens == 80',
        '        assert any(e.get("kind") == "step_progress" for e in seen_events), f"thinking 步应发 step_progress: {seen_events}"',
        '        r2 = proc.send_and_stream("next", on_event=None, cancel_event=threading.Event(), timeout_ms=10000)',
        '        assert r2["response"] == "第二轮正文"',
        '        assert r2["usage"].input_tokens == 1680, f"续连第二轮应准确差分，实际: {r2[\'usage\']}"',
        '        assert r2["usage"].output_tokens == 152',
        '    finally:',
        '        proc.stop()',
        'print("SLICE2_PY_OK")',
      ].join('\n'),
      'utf8',
    );
    const out = execFileSync(pythonCmd, ['-B', pyScript], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1' },
      timeout: 30_000,
    });
    assert.match(out, /SLICE2_PY_OK/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─────────────────── 2. AgyTurnEngine: 去重、外发判定、看门狗保活、空响应续跑、真实 idleReason ───────────────────

test('AgyTurnEngine: PascalCase 去重、外发失败/MCP 外发判定、保活事件、空响应单次续跑与真实 idleReason', async () => {
  // 2.1 PascalCase 去重与 MCP 外发识别
  const called = new Set<string>(['read_channel']);
  assert.equal(
    isHostBridgeToolEvent(
      { toolName: 'call_mcp_tool', parameters: { ServerName: 'linre-host', ToolName: 'read_channel', Arguments: {} } },
      called,
    ),
    true,
  );
  assert.equal(
    isHostBridgeToolEvent(
      { toolName: 'call_mcp_tool', parameters: { ServerName: 'github', ToolName: 'get_repo', Arguments: {} } },
      called,
    ),
    false,
  );
  assert.equal(
    isOutboundChannelMcpCall('mcp', { server: 'onebot11-mcp', tool: 'send_group_msg', args: { group_id: 123 } }),
    true,
  );
  assert.equal(
    isOutboundChannelMcpCall('plugin__linre-onebot__invoke_action', { action: 'send_private_msg', params: { user_id: 456 } }),
    true,
  );
  assert.equal(
    isOutboundChannelMcpCall('mcp', { server: 'onebot11-mcp', tool: 'get_group_member_list', args: { group_id: 123 } }),
    false,
  );

  // 2.2 端到端 AgyTurnEngine 行为验证
  const dir = makeTempDir('irmia-s2-agy-ts-');
  const log = await EventLog.open(join(dir, 'events'));
  const projection = emptyProjection();
  const registry = new ToolRegistry();
  let speakReply = '- 失败，平台网络超时';
  registry.register({
    name: 'speak',
    description: 'speak',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
    executionMode: 'exclusive',
    sideEffect: 'destructive',
    timeoutMs: 5_000,
    handler: async () => ({ content: speakReply }),
  });
  registry.register({
    name: 'mcp',
    description: 'mcp',
    parameters: { type: 'object', properties: { server: { type: 'string' }, tool: { type: 'string' }, args: { type: 'object' } } },
    executionMode: 'exclusive',
    sideEffect: 'none',
    timeoutMs: 5_000,
    handler: async () => ({ content: JSON.stringify({ ok: true, data: { message_id: 1 } }) }),
  });
  registry.register({
    name: 'read_channel',
    description: 'read_channel',
    parameters: { type: 'object', properties: { sid: { type: 'string' } } },
    executionMode: 'parallel',
    sideEffect: 'none',
    timeoutMs: 5_000,
    handler: async () => ({ content: '最近消息内容' }),
  });

  let boundExecutor: ((name: string, args: Record<string, unknown>) => Promise<unknown>) | null = null;
  const fakeBridge = {
    bindTurnExecutor: (fn: (name: string, args: Record<string, unknown>) => Promise<unknown>) => {
      boundExecutor = fn;
    },
    clearTurnExecutor: () => {
      boundExecutor = null;
    },
  } as unknown as AgyHostMcpBridge;
  const callBridge = async (name: string, args: Record<string, unknown>) => {
    if (boundExecutor === null) throw new Error('bridge executor not bound');
    return await boundExecutor(name, args);
  };

  let runTurnImpl!: (params: { prompt: string }, opts: { onEvent?: (ev: AgyStreamEvent) => void }) => Promise<AgyTurnRunResult>;
  const fakeEngine = {
    heavyModel: 'gemini-4-neon-medium',
    lightModel: 'gemini-4-carbon-low',
    initializedInfo: { driver: 'agy-cli', heavyModel: 'h', lightModel: 'l', conversationId: 'cid-1', hasSavedSession: true } as AgyInitResult,
    start: async () => ({ driver: 'agy-cli', heavyModel: 'h', lightModel: 'l', conversationId: 'cid-1', hasSavedSession: true }),
    resetSession: async () => {},
    runTurn: async (params: { prompt: string }, opts: { onEvent?: (ev: AgyStreamEvent) => void }) => runTurnImpl(params, opts),
  } as unknown as AgyEngineClient;

  const engine = new AgyTurnEngine({ engine: fakeEngine, bridge: fakeBridge });
  const makeDeps = (): AgentLoopDeps => ({
    log,
    ds: {} as AgentLoopDeps['ds'],
    registry,
    projection,
    persona: { identity: 'id', constitution: 'c', style: 's', state: 'st', personaHash: 'h1', relationship: null },
    now: () => '2026-12-14T00:00:00.000Z',
    timezone: 'Asia/Shanghai',
  });
  const appendChannelWake = (chatType: 'c2c' | 'group-at', text: string): AppEvent => {
    const ev = {
      seq: log.nextSeq(),
      ts: '2026-12-14T00:00:00.000Z',
      type: 'wake/channel',
      data: { channel: 'onebot', chatType, chatId: '10001', person: 'u1', text },
      visibility: 'model',
    } as unknown as AppEvent;
    log.append(ev, { sync: true });
    applyOne(projection, ev);
    return ev;
  };
  const readAll = async (): Promise<AppEvent[]> => {
    const all: AppEvent[] = [];
    for await (const e of log.readAll()) all.push(e);
    return all;
  };

  try {
    // 场景 A：纯通道轮 speak 返回 `- 失败，...` 不得置 spoke=true，且纯文本归入 reasoning 带明确 idleReason
    const wA = appendChannelWake('group-at', '测试外发失败');
    runTurnImpl = async (_p, opts) => {
      await callBridge('speak', { text: '你好' });
      // 同时验证 tool_active 立即写出进度保活事件，以及 PascalCase linre-host 去重
      opts.onEvent?.({ kind: 'tool_active', toolName: 'agy:read_file', stepIndex: 1 });
      opts.onEvent?.({
        kind: 'tool_done',
        tool: { toolName: 'call_mcp_tool', parameters: { ServerName: 'linre-host', ToolName: 'speak', Arguments: { text: '你好' } } },
      });
      return {
        text: '我以为发成功了',
        status: 'SUCCESS',
        model: 'h',
        conversationId: 'cid-1',
        reasoning: '',
        usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 0, reasoningTokens: 0 },
        durationMs: 100,
        sessionReset: false,
        toolEvents: [],
      };
    };
    const rA = await engine.runTurn(makeDeps(), [wA]);
    assert.equal(rA.kind, 'completed');
    const evsA = await readAll();
    const endA = [...evsA].reverse().find((e): e is TurnEnd => e.type === 'turn/end')!;
    assert.equal(endA.data.spoke, false, '纯通道轮 speak 外发全失败不得置 spoke=true');
    assert.match(endA.data.idleReason?.note ?? '', /channel_text_dropped/u);
    assert.ok(evsA.some((e): e is StepReasoningProgress => e.type === 'step/reasoning-progress' && e.data.turn === endA.data.turn));
    assert.equal(
      evsA.filter((e): e is ToolCall => e.type === 'tool/call' && e.data.turn === endA.data.turn && e.data.name === 'agy:call_mcp_tool').length,
      0,
      'PascalCase linre-host call_mcp_tool 必须去重',
    );

    // 场景 B：纯通道轮经 MCP 外发消息成功 → 正确置 spoke=true
    const wB = appendChannelWake('group-at', '用 MCP 发消息');
    runTurnImpl = async () => {
      await callBridge('mcp', { server: 'onebot11-mcp', tool: 'send_group_msg', args: { group_id: 10001, message: 'hi' } });
      return {
        text: '[SILENT]',
        status: 'SUCCESS',
        model: 'h',
        conversationId: 'cid-1',
        reasoning: '',
        usage: { inputTokens: 100, outputTokens: 10, cachedTokens: 0, reasoningTokens: 0 },
        durationMs: 50,
        sessionReset: false,
        toolEvents: [],
      };
    };
    await engine.runTurn(makeDeps(), [wB]);
    const evsB = await readAll();
    const endB = [...evsB].reverse().find((e): e is TurnEnd => e.type === 'turn/end')!;
    assert.equal(endB.data.spoke, true, '经通道 MCP 外发成功后应记 spoke=true');

    // 场景 C：调完工具返回空串 "" → 触发且仅触发 1 次续跑纠偏并成功发言
    speakReply = '- 发送成功';
    const wC = appendChannelWake('c2c', '帮我看一下频道');
    let callsC = 0;
    runTurnImpl = async (p) => {
      callsC += 1;
      if (callsC === 1) {
        assert.match(p.prompt, /私聊消息/u, 'c2c 私聊出口指令应明确提示勿无故静默');
        await callBridge('read_channel', { sid: 'onebot:group:10001' });
        return {
          text: '',
          status: 'SUCCESS',
          model: 'h',
          conversationId: 'cid-1',
          reasoning: '',
          usage: { inputTokens: 80, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0 },
          durationMs: 40,
          sessionReset: false,
          toolEvents: [],
        };
      }
      await callBridge('speak', { text: '看完了，没问题' });
      return {
        text: '[SILENT]',
        status: 'SUCCESS',
        model: 'h',
        conversationId: 'cid-1',
        reasoning: '',
        usage: { inputTokens: 90, outputTokens: 15, cachedTokens: 0, reasoningTokens: 0 },
        durationMs: 60,
        sessionReset: false,
        toolEvents: [],
      };
    };
    await engine.runTurn(makeDeps(), [wC]);
    assert.equal(callsC, 2, '调完工具返回空串应触发单次续跑纠偏');
    const evsC = await readAll();
    const endC = [...evsC].reverse().find((e): e is TurnEnd => e.type === 'turn/end')!;
    assert.equal(endC.data.spoke, true, '续跑纠偏调用 speak 后应成功发言');
  } finally {
    log.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─────────────────── 3. PresenceStateMachine + PresenceHook 回归 ───────────────────

test('Presence: leave_channel 失败宿主兜底离场且不销账、report 失败不进场、syncFromDisk 同步新 sid 与过期锁破锁', async () => {
  const dir = makeTempDir('irmia-s2-presence-');
  const log = await EventLog.open(join(dir, 'events'));
  const projection = emptyProjection();
  try {
    // 3.1 统一失败判据：识别 admin.ts `- 失败，...` 前缀
    assert.equal(isExternalDeliveryAllFailed('- 失败，发送被平台拒绝'), true);
    assert.equal(isExternalDeliveryAllFailed('- 推送失败：超时\n- 失败，已发出 0 条'), true);
    assert.equal(isExternalDeliveryAllFailed('- 失败，已发出 1/2 条；网络中断'), false);

    let nowMs = 1_700_000_000_000;
    const sm = new PresenceStateMachine({ dataDir: dir, now: () => nowMs });
    const hook = new PresenceHook({ presence: sm, log, projection, now: () => nowMs });

    // 先正常进入群聊
    const enterRes = sm.afterToolResult({
      toolName: 'read_channel',
      args: { sid: 'onebot:group:777' },
      status: 'ok',
      latestSeq: 10,
      nowMs,
    });
    assert.equal(enterRes.changed, true);
    assert.equal(sm.snapshot().sid, 'onebot:group:777');
    sm.drainPendingEvents();

    // 写入一条待处理的 presence 群唤醒
    const wakeEv = {
      seq: log.nextSeq(),
      ts: new Date(nowMs + 1000).toISOString(),
      type: 'wake/channel',
      data: { channel: 'onebot', chatType: 'group', chatId: '777', person: 'u2', text: '新群消息', wakeReason: 'presence' },
      visibility: 'model',
    } as unknown as AppEvent;
    log.append(wakeEv, { sync: true });
    applyOne(projection, wakeEv);

    // 模拟 MCP 崩溃：plugin__linre-presence__leave_channel 返回 error/isError=true
    const claimed: number[] = [];
    const leaveHookRes = hook.afterToolResult({
      toolName: 'plugin__linre-presence__leave_channel',
      args: {},
      status: 'error',
      isError: true,
      content: 'MCP server linre-presence__presence 未能启动 (code=1)',
      latestSeq: wakeEv.seq,
      nowMs: nowMs + 2000,
      claimSeqs: (seqs) => claimed.push(...seqs),
    });
    assert.equal(leaveHookRes.transition.changed, true, 'leave_channel 失败时宿主必须兜底离场');
    assert.equal(sm.snapshot().sid, null, '宿主内存状态必须已离场');
    assert.match(leaveHookRes.inlineNotice ?? '', /兜底离场/u);
    assert.deepEqual(claimed, [], '工具失败分支不得误销账新到的 presence 唤醒');
    assert.deepEqual(leaveHookRes.claimedSeqs, []);

    // 3.2 speak / report 外发全失败（带 `- ` 前缀且 status=ok）绝不误进场
    const speakFail = sm.afterToolResult({
      toolName: 'speak',
      args: { to: 'onebot:group:888', text: 'hi' },
      status: 'ok',
      content: '- 失败，发送超时',
      nowMs: nowMs + 3000,
    });
    assert.equal(speakFail.changed, false);
    assert.equal(sm.snapshot().sid, null);
    const reportFail = sm.afterToolResult({
      toolName: 'report',
      args: { to: 'onebot:group:888', text: 'long' },
      status: 'ok',
      content: '- 失败，连接已断开',
      nowMs: nowMs + 4000,
    });
    assert.equal(reportFail.changed, false);
    assert.equal(sm.snapshot().sid, null);

    // 3.3 syncFromDisk 必须同步外部写入的新 sid，不得被下次 persist() 覆盖回旧值
    const sessionPath = join(dir, 'presence', 'session.json');
    const externalPayload = {
      version: PRESENCE_SESSION_VERSION,
      sid: 'onebot:group:999',
      label: '外部新群',
      enteredAtMs: nowMs + 5000,
      lastActivityAtMs: nowMs + 5000,
      enteredBy: 'enter_channel',
      cursorSeq: 50,
      mentionCursorSeq: 50,
      silentStreak: 0,
    };
    writeFileSync(sessionPath, JSON.stringify(externalPayload), 'utf8');
    // 推进 mtime 避免同一毫秒被 mtime+size 缓存跳过
    const futureDate = new Date(Date.now() + 5_000);
    utimesSync(sessionPath, futureDate, futureDate);
    assert.equal(sm.syncFromDisk(), true);
    assert.equal(sm.snapshot().sid, 'onebot:group:999');

    // 3.4 模拟 MCP enter_channel / leave_channel 先写盘后宿主回执，宿主仍须产出正式 presence/* 事件
    writeFileSync(
      sessionPath,
      JSON.stringify({ ...externalPayload, sid: 'onebot:group:1001', cursorSeq: 90 }),
      'utf8',
    );
    const enterAfterMcp = sm.afterToolResult({
      toolName: 'plugin__linre-presence__enter_channel',
      args: { sid: 'onebot:group:1001' },
      status: 'ok',
      latestSeq: 91,
      nowMs: nowMs + 6000,
    });
    assert.equal(enterAfterMcp.changed, true);
    assert.deepEqual(enterAfterMcp.events.map((e) => e.type), ['presence/left', 'presence/entered']);

    writeFileSync(
      sessionPath,
      JSON.stringify({ version: PRESENCE_SESSION_VERSION, sid: null, enteredAtMs: 0, lastActivityAtMs: 0, cursorSeq: 92, mentionCursorSeq: 50, silentStreak: 0 }),
      'utf8',
    );
    const leaveAfterMcp = sm.afterToolResult({
      toolName: 'plugin__linre-presence__leave_channel',
      args: {},
      status: 'ok',
      latestSeq: 92,
      nowMs: nowMs + 7000,
    });
    assert.equal(leaveAfterMcp.changed, true);
    assert.deepEqual(leaveAfterMcp.events.map((e) => e.type), ['presence/left']);

    // 恢复进入 999 后验证过期锁破锁
    sm.afterToolResult({ toolName: 'read_channel', args: { sid: 'onebot:group:999' }, status: 'ok', latestSeq: 92, nowMs: nowMs + 8000 });

    // 3.5 残留过期/死 PID `.lock` 文件时，persist() 自动破锁并原子落盘且释放锁
    const lockPath = `${sessionPath}.lock`;
    writeFileSync(lockPath, JSON.stringify({ pid: 999_999, token: 'dead', createdAt: Date.now() - 60_000, host: '' }), 'utf8');
    const staleDate = new Date(Date.now() - 60_000);
    utimesSync(lockPath, staleDate, staleDate);
    sm.setCursorSeq(99);
    assert.equal(existsSync(lockPath), false, 'persist() 完成后必须清理锁文件');
    const persisted = JSON.parse(readFileSync(sessionPath, 'utf8')) as { sid: string; cursorSeq: number };
    assert.equal(persisted.sid, 'onebot:group:999');
    assert.equal(persisted.cursorSeq, 99);
  } finally {
    log.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─────────────────── 4. RealLoop: writeProjectionCache 异常隔离 + stop() 中断长 Turn ───────────────────

test('RealLoop: writeProjectionCache 写失败不触发 unhandledRejection；stop() 立即中断在途长 Turn', async () => {
  const dir = makeTempDir('irmia-s2-loop-');
  const log = await EventLog.open(join(dir, 'events'));
  const projection = emptyProjection();
  const rejections: unknown[] = [];
  const onRej = (reason: unknown) => { rejections.push(reason); };
  process.on('unhandledRejection', onRej);
  try {
    // 4.1 令 projection.json 成为一个目录，必然触发 rename 失败
    mkdirSync(join(dir, 'projection.json'), { recursive: true });
    const logs: string[] = [];
    let abortedByStop = false;
    let enteredTurn!: () => void;
    const turnStarted = new Promise<void>((r) => { enteredTurn = r; });

    const loop = new RealLoop({
      log,
      dataDir: dir,
      projection,
      ds: { modelFor: () => 'm', protocolFor: () => 'responses', lastProtocol: 'responses', failStreak: 0, resetFailStreak: () => {}, generate: async () => { throw new Error('unused'); }, stream: async () => { throw new Error('unused'); } } as unknown as DsClient,
      registry: new ToolRegistry(),
      persona: { load: async () => ({ identity: '', constitution: '', style: '', state: '', personaHash: 'h', relationship: null }) } as unknown as never,
      config: defaultConfig(dir),
      now: () => new Date(),
      timezone: 'Asia/Shanghai',
      out: (line) => { logs.push(line); },
      turnEngine: {
        id: 'fake-slow',
        runTurn: async (deps) => {
          enteredTurn();
          await new Promise<void>((resolvePromise) => {
            if (deps.signal?.aborted) {
              abortedByStop = true;
              resolvePromise();
              return;
            }
            deps.signal?.addEventListener('abort', () => {
              abortedByStop = true;
              resolvePromise();
            }, { once: true });
          });
          return { kind: 'aborted', cause: 'signal' };
        },
      },
    });

    await loop.writeProjectionCache();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(rejections.length, 0, 'writeProjectionCache 失败绝不得产生 unhandledRejection');
    assert.ok(logs.some((l) => l.includes('写入缓存失败')));

    // 4.2 在途长 Turn 被 loop.stop() 立即中断而非干等
    loop.wake({ type: 'wake/manual', data: { note: '长耗时任务' } });
    loop.start();
    await turnStarted;
    const stopStart = Date.now();
    await loop.stop();
    const stopElapsed = Date.now() - stopStart;
    assert.equal(abortedByStop, true, 'loop.stop() 必须主动 abort 在途 stopController');
    assert.ok(stopElapsed < 3_000, `stop() 应立即完成，实际耗时 ${stopElapsed}ms`);
  } finally {
    process.off('unhandledRejection', onRej);
    log.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─────────────────── 5. Native 引擎: 流式空输出重试 + 截断禁执行半截 toolCalls ───────────────────

test('Native AgentLoop: step 2 流式空输出自动重试自愈、耗尽不记 completed；max_output_tokens/content_filter 截断禁执行半截 toolCalls', async () => {
  const dir = makeTempDir('irmia-s2-native-');
  const log = await EventLog.open(join(dir, 'events'));
  try {
    // 5.1 step 1 调工具 → step 2 连续 2 次仅思维链空输出 → 第 3 次成功吐正文
    const projection1 = emptyProjection();
    const registry1 = new ToolRegistry();
    registry1.register({
      name: 'lookup',
      description: 'lookup',
      parameters: { type: 'object', properties: {} },
      executionMode: 'parallel',
      sideEffect: 'none',
      timeoutMs: 5_000,
      handler: async () => ({ content: '查询结果=42' }),
    });
    const responses1: DsStreamResult[] = [
      {
        status: 'completed', text: '', reasoning: '先查一下',
        toolCalls: [{ callId: 'c1', name: 'lookup', arguments: '{}' }],
        outputItems: [
          { type: 'reasoning', id: 'r1', text: '先查一下' },
          { type: 'function_call', id: 'f1', callId: 'c1', name: 'lookup', arguments: '{}' },
        ],
        usage: { inputTokens: 10, outputTokens: 10, cachedTokens: 0, reasoningTokens: 5 },
        incompleteReason: null, model: 'm', responseId: '1', durationMs: 5, interrupted: false, failure: null,
      },
      {
        status: 'incomplete', text: '', reasoning: '只思考没正文1', toolCalls: [],
        outputItems: [{ type: 'reasoning', id: 'r2', text: '只思考没正文1' }],
        usage: { inputTokens: 20, outputTokens: 5, cachedTokens: 0, reasoningTokens: 5 },
        incompleteReason: null, model: 'm', responseId: '2', durationMs: 5, interrupted: false, failure: null,
      },
      {
        status: 'incomplete', text: '', reasoning: '只思考没正文2', toolCalls: [],
        outputItems: [{ type: 'reasoning', id: 'r3', text: '只思考没正文2' }],
        usage: { inputTokens: 20, outputTokens: 5, cachedTokens: 0, reasoningTokens: 5 },
        incompleteReason: null, model: 'm', responseId: '3', durationMs: 5, interrupted: false, failure: null,
      },
      {
        status: 'completed', text: '答案是 42', reasoning: '好了', toolCalls: [],
        outputItems: [{ type: 'reasoning', id: 'r4', text: '好了' }, { type: 'message', id: 'm4', text: '答案是 42' }],
        usage: { inputTokens: 20, outputTokens: 10, cachedTokens: 0, reasoningTokens: 3 },
        incompleteReason: null, model: 'm', responseId: '4', durationMs: 5, interrupted: false, failure: null,
      },
    ];
    let idx1 = 0;
    const ds1 = {
      modelFor: () => 'm',
      lastProtocol: 'responses',
      stream: async () => responses1[idx1++]!,
    } as unknown as DsClient;
    const wake1 = {
      seq: log.nextSeq(), ts: '2026-12-14T00:00:00.000Z',
      type: 'wake/manual', data: { note: '查 42' }, visibility: 'model',
    } as unknown as AppEvent;
    log.append(wake1, { sync: true });
    applyOne(projection1, wake1);

    const reason1 = await runTurn({
      log, ds: ds1, registry: registry1, projection: projection1,
      persona: { identity: 'id', constitution: '', style: '', state: '', personaHash: 'h', relationship: null },
      now: () => '2026-12-14T00:00:01.000Z', timezone: 'Asia/Shanghai',
      modelRetry: { maxAttempts: 3, initialDelayMs: 1, maxDelayMs: 5 },
    }, [wake1]);
    assert.equal(reason1.kind, 'completed');
    assert.equal(idx1, 4, 'step 2 两次空流后第 3 次必须重试成功');

    // 5.2 step 2 连续 3 次空流耗尽 → 绝不返回 completed，而是 error(empty_response, retry='none')
    let idx2 = 0;
    const responses2: DsStreamResult[] = [
      responses1[0]!,
      responses1[1]!,
      responses1[1]!,
      responses1[1]!,
    ];
    const ds2 = { modelFor: () => 'm', lastProtocol: 'responses', stream: async () => responses2[idx2++]! } as unknown as DsClient;
    const wake2 = {
      seq: log.nextSeq(), ts: '2026-12-14T00:00:02.000Z',
      type: 'wake/manual', data: { note: '全空场景' }, visibility: 'model',
    } as unknown as AppEvent;
    log.append(wake2, { sync: true });
    applyOne(projection1, wake2);

    const reason2 = await runTurn({
      log, ds: ds2, registry: registry1, projection: projection1,
      persona: { identity: 'id', constitution: '', style: '', state: '', personaHash: 'h', relationship: null },
      now: () => '2026-12-14T00:00:03.000Z', timezone: 'Asia/Shanghai',
      modelRetry: { maxAttempts: 3, initialDelayMs: 1, maxDelayMs: 5 },
    }, [wake2]);
    assert.equal(reason2.kind, 'error');
    if (reason2.kind === 'error') {
      assert.equal(reason2.code, 'empty_response');
      assert.equal(reason2.retry, 'none');
    }

    // 5.3 max_output_tokens 与 content_filter 截断携带 toolCalls 时绝不执行工具
    for (const incompleteReason of ['max_output_tokens', 'content_filter'] as const) {
      let executed = 0;
      const reg3 = new ToolRegistry();
      reg3.register({
        name: 'danger',
        description: 'danger',
        parameters: { type: 'object', properties: {} },
        executionMode: 'exclusive',
        sideEffect: 'none',
        timeoutMs: 5_000,
        handler: async () => { executed += 1; return { content: 'ran' }; },
      });
      const ds3 = {
        modelFor: () => 'm',
        lastProtocol: 'responses',
        stream: async (): Promise<DsStreamResult> => ({
          status: 'incomplete', text: '半截', reasoning: '想',
          toolCalls: [{ callId: 'c_trunc', name: 'danger', arguments: '{"partial' }],
          outputItems: [{ type: 'function_call', id: 'f', callId: 'c_trunc', name: 'danger', arguments: '{"partial' }],
          usage: { inputTokens: 10, outputTokens: 99, cachedTokens: 0, reasoningTokens: 5 },
          incompleteReason, model: 'm', responseId: 't', durationMs: 5, interrupted: false, failure: null,
        }),
      } as unknown as DsClient;
      const wake3 = {
        seq: log.nextSeq(), ts: '2026-12-14T00:00:04.000Z',
        type: 'wake/manual', data: { note: incompleteReason }, visibility: 'model',
      } as unknown as AppEvent;
      log.append(wake3, { sync: true });
      applyOne(projection1, wake3);

      const reason3 = await runTurn({
        log, ds: ds3, registry: reg3, projection: projection1,
        persona: { identity: 'id', constitution: '', style: '', state: '', personaHash: 'h', relationship: null },
        now: () => '2026-12-14T00:00:05.000Z', timezone: 'Asia/Shanghai',
      }, [wake3]);
      assert.equal(executed, 0, `${incompleteReason} 截断不得执行半截 toolCalls`);
      if (incompleteReason === 'max_output_tokens') assert.equal(reason3.kind, 'max-tokens');
      else assert.deepEqual(reason3, { kind: 'incomplete', reason: 'content_filter' });
    }
  } finally {
    log.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─────────────────── 6. render.ts 跨引擎兼容（AGY → Native） ───────────────────

test('render.ts: AGY 历史无 reasoning 桌面直聊正文得以保留，且 tool/call → reasoning 反常组序自动归位', () => {
  const events: AppEvent[] = [
    { seq: 1, ts: '2026-12-14T00:00:00.000Z', type: 'wake/manual', data: { note: '先聊一句' }, visibility: 'model', origin: 'web' } as unknown as AppEvent,
    // AGY 桌面直聊无 reasoning 正文
    { seq: 2, ts: '2026-12-14T00:00:01.000Z', type: 'message/assistant', data: { text: 'AGY 说的第一句话', toolCalls: [] }, visibility: 'model', origin: 'runtime/turn-engine' } as unknown as AppEvent,
    // 普通 speak 工具段落（origin='main'）仍按孤儿丢弃，防 400
    { seq: 3, ts: '2026-12-14T00:00:02.000Z', type: 'message/assistant', data: { text: 'speak 内部段落', toolCalls: [] }, visibility: 'model', origin: 'main' } as unknown as AppEvent,
    // AGY 工具轮：先落 tool/call + tool/result，轮末才落 message/reasoning
    { seq: 4, ts: '2026-12-14T00:00:03.000Z', type: 'wake/manual', data: { note: '查一下文件' }, visibility: 'model', origin: 'web' } as unknown as AppEvent,
    { seq: 5, ts: '2026-12-14T00:00:04.000Z', type: 'tool/call', data: { turn: 2, step: 1, callId: 'agy-host-2-1', name: 'safe_read', arguments: '{"path":"a.txt"}', sideEffect: 'none' }, visibility: 'model', origin: 'runtime/turn-engine' } as unknown as AppEvent,
    { seq: 6, ts: '2026-12-14T00:00:05.000Z', type: 'tool/result', data: { turn: 2, step: 1, callId: 'agy-host-2-1', callSeq: 5, status: 'ok', content: '文件内容', durationMs: 5 }, visibility: 'model', origin: 'runtime/turn-engine' } as unknown as AppEvent,
    { seq: 7, ts: '2026-12-14T00:00:06.000Z', type: 'message/reasoning', data: { turn: 2, step: 1, text: '轮末补落的推理文本' }, visibility: 'model', origin: 'runtime/turn-engine' } as unknown as AppEvent,
    // 切回 Native 后的新一轮输入
    { seq: 8, ts: '2026-12-14T00:00:07.000Z', type: 'turn/start', data: { turn: 3 }, visibility: 'internal', origin: 'runtime/agent-loop' } as unknown as AppEvent,
  ];
  const wakeNow = { seq: 9, ts: '2026-12-14T00:00:07.000Z', type: 'wake/manual', data: { note: '切回 Native 了，你还记得刚才的话吗' }, visibility: 'model', origin: 'web' } as unknown as AppEvent;

  const rendered = render({
    events,
    persona: { identity: 'id', constitution: '', style: '', state: '' },
    tools: [],
    wakeEvent: null,
    pinnedWake: { event: wakeNow, beforeSeq: 8 },
    taskCard: null,
    now: '2026-12-14T00:00:08.000Z',
    timezone: 'Asia/Shanghai',
    model: 'deepseek-reasoner',
    lane: 'heavy',
    channelRender: null,
  });

  // 必须通过发送前自洽断言
  assert.doesNotThrow(() => assertReasoningEchoIntegrity(rendered.input));

  // AGY 桌面直聊正文保留，origin='main' 仍丢弃
  const assistantTexts = rendered.input
    .filter((i): i is Extract<typeof i, { type: 'message' }> => i.type === 'message' && i.role === 'assistant')
    .map((i) => String(i.content));
  assert.ok(assistantTexts.includes('AGY 说的第一句话'), `AGY 历史正文必须保留，实际: ${JSON.stringify(assistantTexts)}`);
  assert.equal(assistantTexts.includes('speak 内部段落'), false, 'speak 内部段落仍应按孤儿丢弃');

  // reasoning 必须归位至 function_call 之前，输出为 reasoning → function_call → function_call_output
  const rIdx = rendered.input.findIndex((i) => i.type === 'reasoning');
  const fcIdx = rendered.input.findIndex((i) => i.type === 'function_call');
  const outIdx = rendered.input.findIndex((i) => i.type === 'function_call_output');
  assert.ok(rIdx >= 0 && fcIdx > rIdx && outIdx > fcIdx, `组序应为 reasoning(${rIdx}) < fc(${fcIdx}) < out(${outIdx})`);
});

// ─────────────────── 7. QqGateway 代际防僵尸 WS & TimerStore 跨多拍写回 at ───────────────────

test('QqGateway: 建连挂起期间 stop() 或 requestReconnect() 立即关闭过期连接，杜绝僵尸 WS 与双连', async () => {
  const closedReasons: string[] = [];
  const pendingConnects: Array<(ws: WsClient) => void> = [];
  const connectWaiters: Array<() => void> = [];
  const waitConnectCall = (n: number): Promise<void> => {
    if (pendingConnects.length >= n) return Promise.resolve();
    return new Promise<void>((r) => { connectWaiters.push(r); });
  };
  const makeFakeWs = (): WsClient => {
    let msgCb: ((m: WsMessage) => void) | null = null;
    let closeCb: ((i: WsCloseInfo) => void) | null = null;
    return {
      isOpen: () => true,
      send: () => {},
      close: (_code?: number, reason?: string) => {
        closedReasons.push(reason ?? '');
        closeCb?.({ code: 1000, reason: reason ?? '', byLocal: true });
      },
      setReadTimeout: () => {},
      onMessage: (cb: (m: WsMessage) => void) => { msgCb = cb; },
      onError: () => {},
      onClose: (cb: (i: WsCloseInfo) => void) => { closeCb = cb; },
      _emit: (text: string) => { msgCb?.({ type: 'text', text, bytes: Buffer.from(text) }); },
    } as unknown as WsClient;
  };

  const gw = new QqGateway({
    token: async () => 'tok',
    gatewayUrl: async () => 'wss://mock.qq.example/ws',
    reconnectBaseMs: 5,
    connect: async () => await new Promise<WsClient>((r) => {
      pendingConnects.push(r);
      const waiters = connectWaiters.splice(0, connectWaiters.length);
      for (const w of waiters) w();
    }),
    onWake: () => {},
  });

  // 场景 A：建连期触发 requestReconnect()，前一代过期连接回来后立即关闭，不产生双连
  gw.start();
  await waitConnectCall(1);
  gw.requestReconnect('test-reconnect');
  await waitConnectCall(2);
  pendingConnects[0]!(makeFakeWs());
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(closedReasons.includes('connection superseded'), `requestReconnect 后前代过期连接必须立即关闭，实际: ${JSON.stringify(closedReasons)}`);

  // 场景 B：建连期触发 stop()，第 2 代连接回来后也必须立即关闭，不挂载僵尸 client
  closedReasons.length = 0;
  gw.stop();
  pendingConnects[1]!(makeFakeWs());
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(closedReasons.includes('connection superseded'), `stop() 后才建好的连接必须立刻关闭，实际: ${JSON.stringify(closedReasons)}`);
  assert.equal(gw.snapshot().hasClient, false, 'stop() 后不得挂载僵尸 client');
});

test('TimerStore: 离线跨多拍 cron 写回推进后的 entry.at 并持久化，残留旧 .tmp 不影响落盘', async () => {
  const dir = makeTempDir('irmia-s2-timer-');
  const filePath = join(dir, 'timers.json');
  try {
    // 预置一个旧同名 tmp 残留文件验证唯一序号不受冲突影响
    writeFileSync(`${filePath}.tmp.${process.pid}`, 'stale', 'utf8');

    let nowMs = Date.parse('2026-12-14T00:00:00.000Z');
    const emittedSets: Array<{ timerId: string; at?: string }> = [];
    const store = new TimerStore(filePath, {
      now: () => new Date(nowMs),
      setTimeout: (fn) => setTimeout(fn, 60_000) as unknown,
      clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
    });
    store.setEventSink({
      set: (ev) => { emittedSets.push({ timerId: ev.timerId, ...(ev.at === undefined ? {} : { at: ev.at }) }); },
      cancelled: () => {},
    });

    // 模拟盘上加载一条 2 小时前已过期的每小时整点 cron
    await store.importEntries([
      { timerId: 'cron-1', cron: '0 * * * *', at: '2026-12-13T22:00:00.000Z', payload: { kind: 'check' } },
    ]);
    // 把时间推进到整点后 30 秒，start() 会立即 settle 这条过期 cron
    nowMs = Date.parse('2026-12-14T00:00:30.000Z');
    const fired: string[] = [];
    store.start((entry) => { fired.push(entry.timerId); });
    await store.flush();
    store.stop();

    assert.deepEqual(fired, ['cron-1']);
    const after = store.get('cron-1');
    assert.ok(after !== null);
    assert.ok(Date.parse(after.at) > nowMs, `推进后的 entry.at(${after.at}) 必须严格晚于当前时刻`);
    assert.equal(after.at, '2026-12-14T01:00:00.000Z');
    const lastSet = emittedSets.at(-1);
    assert.equal(lastSet?.at, '2026-12-14T01:00:00.000Z', 'timer/set 事件必须携带推进后的未来 at');
    const disk = JSON.parse(readFileSync(filePath, 'utf8')) as { entries: Array<{ timerId: string; at: string }> };
    assert.equal(disk.entries[0]?.at, '2026-12-14T01:00:00.000Z', 'timers.json 落盘 at 必须同步更新');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
