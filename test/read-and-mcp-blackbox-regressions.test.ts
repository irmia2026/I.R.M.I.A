import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

import { EventLog } from '../src/log/event-log.ts';
import type { AppEvent, ToolResult, TurnEnd } from '../src/log/types.js';
import { emptyProjection } from '../src/log/types.ts';
import { applyOne } from '../src/state/fold.ts';
import { createAdminTools, type ChannelMessageView, type ChannelSpoken } from '../src/tools/admin.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import type { ToolContext } from '../src/tools/types.ts';
import { TimerStore } from '../src/wake/timer-store.ts';
import type { AgentLoopDeps } from '../src/runtime/agent-loop.ts';
import {
  resolvePythonCommand,
  type AgyEngineClient,
  type AgyStreamEvent,
  type AgyTurnRunResult,
} from '../src/runtime/agy-engine-client.ts';
import { AgyHostMcpBridge } from '../src/runtime/agy-host-mcp.ts';
import {
  AgyTurnEngine,
  consumeHostBridgeToolEvent,
  isAgyToolEventFailed,
  isHostBridgeToolEvent,
} from '../src/runtime/turn-engine.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

// ─────────────────── 1. consumeHostBridgeToolEvent / isHostBridgeToolEvent 反黑盒契约 ───────────────────

test('turn-engine: 失败/非 DONE 或未到达宿主桥的 linre-host 调用绝不被静默吞掉', () => {
  const calledSet = new Set<string>(['read_channel', 'speak']);
  assert.equal(
    isAgyToolEventFailed({ error: 'MCP server disconnected', state: 'DONE' }),
    true,
  );
  assert.equal(
    isAgyToolEventFailed({ error: null, state: 'DENIED' }),
    true,
  );
  assert.equal(
    isAgyToolEventFailed({ error: null, state: 'DONE' }),
    false,
  );

  // 带 error 或非 DONE 的 linre-host 调用绝不跳过
  assert.equal(
    isHostBridgeToolEvent(
      {
        toolName: 'call_mcp_tool',
        state: 'ERROR',
        error: 'upstream timeout',
        parameters: { ServerName: 'linre-host', ToolName: 'speak', Arguments: {} },
      },
      calledSet,
    ),
    false,
  );

  // 按次核销：宿主桥实际只收到了 1 次 read_channel
  const counts = new Map<string, number>([['read_channel', 1]]);
  const first = consumeHostBridgeToolEvent(
    {
      toolName: 'call_mcp_tool',
      state: 'DONE',
      parameters: { ServerName: 'linre-host', ToolName: 'read_channel', Arguments: {} },
    },
    counts,
  );
  assert.deepEqual(first, { consumed: true, unreachedHostBridge: false });
  assert.equal(counts.size, 0);

  // 同轮第 2 次 linre-host 调用未到达宿主桥，必须显式暴露 unreachedHostBridge=true
  const second = consumeHostBridgeToolEvent(
    {
      toolName: 'call_mcp_tool',
      state: 'DONE',
      parameters: { ServerName: 'linre-host', ToolName: 'read_channel', Arguments: {} },
    },
    counts,
  );
  assert.deepEqual(second, { consumed: false, unreachedHostBridge: true });

  // 从未到桥的 speak 也不能被吞
  const missedSpeak = consumeHostBridgeToolEvent(
    {
      toolName: 'call_mcp_tool',
      state: 'DONE',
      parameters: { ServerName: 'linre-host', ToolName: 'speak', Arguments: { text: 'hello' } },
    },
    counts,
  );
  assert.deepEqual(missedSpeak, { consumed: false, unreachedHostBridge: true });
});

// ─────────────────── 2. AgyTurnEngine: 失败落库、lastHostToolFailed、[SILENT] 单次纠偏与 catch 补落 ───────────────────

test('AgyTurnEngine: 未到桥/失败工具落库置位 lastHostToolFailed、直接唤醒 [SILENT] 单次纠偏且异常不丢轨迹', async () => {
  const dir = makeTempDir('irmia-agy-blackbox-');
  let log: EventLog | null = null;
  try {
    log = await EventLog.open(join(dir, 'events'));
    const projection = emptyProjection();
    const registry = new ToolRegistry();
    const bridge = new AgyHostMcpBridge({
      getRegistry: () => registry,
      includeDestructive: () => false,
      sseKeepaliveMs: 0,
    });
    const logs: string[] = [];

    const runScenario = async (mode: 'silent-then-silent' | 'throw-after-fail-tool') => {
      let calls = 0;
      const fakeEngine = {
        heavyModel: 'test-model',
        lightModel: 'test-light',
        initializedInfo: { driver: 'agy-cli', heavyModel: 'test-model', lightModel: 'test-light', conversationId: 'conv-1', hasSavedSession: true },
        start: async () => ({ driver: 'agy-cli', heavyModel: 'test-model', lightModel: 'test-light', conversationId: 'conv-1', hasSavedSession: true }),
        runTurn: async (_req: { prompt: string }, opts?: { onEvent?: (ev: AgyStreamEvent) => void }): Promise<AgyTurnRunResult> => {
          calls += 1;
          if (calls === 1) {
            // 模拟一次未到达宿主桥的 linre-host/speak（且 AGY 侧甚至没有填 error）+ 一次被拒绝的 linre-bridge 调用
            opts?.onEvent?.({
              kind: 'tool_done',
              tool: {
                stepIndex: 10,
                toolName: 'call_mcp_tool',
                state: 'DONE',
                parameters: { ServerName: 'linre-host', ToolName: 'speak', Arguments: { text: 'test' } },
              },
            });
            opts?.onEvent?.({
              kind: 'tool_done',
              tool: {
                stepIndex: 11,
                toolName: 'call_mcp_tool',
                state: 'DENIED',
                error: 'tool denied by policy',
                parameters: { ServerName: 'linre-bridge', ToolName: 'linre_onebot_send', Arguments: {} },
              },
            });
            if (mode === 'throw-after-fail-tool') {
              throw new Error('simulated worker crash');
            }
            return {
              text: '[SILENT]',
              status: 'SUCCESS',
              model: 'test-model',
              conversationId: 'conv-1',
              reasoning: '',
              usage: { inputTokens: 100, outputTokens: 3, cachedTokens: 0, reasoningTokens: 0 },
              durationMs: 120,
              sessionReset: false,
              toolEvents: [],
            };
          }
          // 纠偏重试轮仍输出 [SILENT]，验证绝不死循环且如实记录 silent_after_tool_error
          return {
            text: '[SILENT]',
            status: 'SUCCESS',
            model: 'test-model',
            conversationId: 'conv-1',
            reasoning: '',
            usage: { inputTokens: 50, outputTokens: 3, cachedTokens: 0, reasoningTokens: 0 },
            durationMs: 80,
            sessionReset: false,
            toolEvents: [],
          };
        },
        resetSession: async () => {},
      } as unknown as AgyEngineClient;

      const engine = new AgyTurnEngine({
        engine: fakeEngine,
        bridge,
        onLog: (line) => logs.push(line),
      });

      const wake: AppEvent = {
        seq: log.nextSeq(),
        ts: '2026-12-14T12:00:00.000Z',
        type: 'wake/channel',
        visibility: 'external',
        origin: 'channel/onebot',
        data: {
          channel: 'onebot',
          chatType: 'c2c',
          chatId: '3891958380',
          person: '3891958380',
          messageId: 'm-1',
          text: '在不？',
          mentionsMe: true,
        },
      } as unknown as AppEvent;
      log.append(wake, { sync: true });
      applyOne(projection, wake);

      const deps: AgentLoopDeps = {
        log,
        projection,
        ds: {} as AgentLoopDeps['ds'],
        registry,
        now: () => '2026-12-14T12:00:01.000Z',
        timezone: 'Asia/Shanghai',
        persona: {
          identity: '林芮',
          constitution: 'c',
          style: 's',
          state: '',
          personaHash: 'h1',
          relationship: null,
        },
      };

      const res = await engine.runTurn(deps, [wake]);
      return { res, calls };
    };

    const readAllEvents = async (): Promise<AppEvent[]> => {
      const items: AppEvent[] = [];
      for await (const e of log!.readAll()) items.push(e);
      return items;
    };

    const s1 = await runScenario('silent-then-silent');
    assert.equal(s1.res.kind, 'completed');
    assert.equal(s1.calls, 2, '直接私聊工具失败后输出 [SILENT] 应触发且仅触发 1 次纠偏续跑');

    const allAfterS1 = await readAllEvents();
    const errResults = allAfterS1.filter(
      (e): e is ToolResult => e.type === 'tool/result' && e.data.status === 'error',
    );
    assert.equal(errResults.length, 2, '未到桥的 linre-host 与 DENIED 工具均必须落为 tool/result(error)');
    assert.match(errResults[0]!.data.content, /宿主回流桥未收到/u);
    assert.match(errResults[1]!.data.content, /tool denied by policy/u);

    const turnEnds = allAfterS1.filter((e): e is TurnEnd => e.type === 'turn/end');
    const lastEnd = turnEnds[turnEnds.length - 1]!;
    assert.equal(lastEnd.data.idleReason?.code, 'other');
    assert.match(lastEnd.data.idleReason?.note ?? '', /silent_after_tool_error/u);

    const beforeS2Count = errResults.length;
    const s2 = await runScenario('throw-after-fail-tool');
    assert.equal(s2.res.kind, 'error');
    const allAfterS2 = await readAllEvents();
    const errResultsAfterS2 = allAfterS2.filter(
      (e): e is ToolResult => e.type === 'tool/result' && e.data.status === 'error',
    );
    assert.equal(
      errResultsAfterS2.length,
      beforeS2Count + 2,
      'worker 抛异常走 catch 分支时也必须补落已收集到的失败工具轨迹',
    );
  } finally {
    log?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─────────────────── 3. read_channel 历史 `（我）` 不再挤爆整屏 ───────────────────

test('read_channel: 重启后新消息超过 limit（watermark=0）时，旧历史（我）绝不挤掉最新外部消息', async () => {
  const sid = 'onebot:group:1072448930';
  const ctx: ToolContext = {
    callId: 'c-rc-1',
    turn: 754,
    step: 1,
    signal: new AbortController().signal,
    workspaceRoot: REPO_ROOT,
  };
  // 20 条外部新消息（msgSeq=101..120, seq=2001..2020），远新于重启前持久已读水位 durableMark=50
  const externalMessages: ChannelMessageView[] = Array.from({ length: 20 }, (_, idx) => {
    const n = idx + 1;
    const ts = new Date(Date.parse('2026-12-14T02:00:00.000Z') + n * 1000).toISOString();
    return {
      sid,
      channel: 'onebot',
      chatType: 'group',
      person: `U${n}`,
      nickname: `群友${n}`,
      text: `最新群消息-${n}`,
      messageId: `msg-${n}`,
      msgSeq: 100 + n,
      seq: 2000 + n,
      ts,
    };
  });
  // 25 条几天前的历史 `（我）`（seq=101..125，全部早于 fetchFloor=2001）
  const oldSpoken: ChannelSpoken[] = Array.from({ length: 25 }, (_, idx) => {
    const n = idx + 1;
    const ts = new Date(Date.parse('2026-12-10T01:00:00.000Z') + n * 1000).toISOString();
    return {
      text: `多日前旧发言-${n}`,
      ts,
      parts: 1,
      seq: 100 + n,
      atMs: Date.parse(ts),
    };
  });

  const tk = createAdminTools({
    timers: new TimerStore(null),
    emit: () => {},
    channelReader: async () => externalMessages,
    channelSpokenReader: async () => oldSpoken,
    channelSessions: () => [{
      sid,
      channel: 'onebot',
      chatType: 'group',
      chatId: '1072448930',
      unread: 20,
      lastTs: '2026-12-14T02:01:00.000Z',
      readUpToSeq: 50,
    }],
  });
  const res = await tk.byName('read_channel').handler({ sid, limit: 20 }, ctx);
  assert.equal(res.isError, undefined);
  assert.doesNotMatch(res.content, /多日前旧发言-/u, '早于取数窗口下界的历史（我）绝不能挤进首屏');
  assert.match(res.content, /最新群消息-20/u, '最新外部群消息必须完整可见');
  assert.match(res.content, /最新群消息-1\b/u, '窗口内全部 20 条外部消息都应展示');
});

test('read_channel: 窗口内自己连续多条发言也不得将外部新消息挤成 0 条', async () => {
  const sid = 'onebot:group:1072448930';
  const ctx: ToolContext = {
    callId: 'c-rc-2',
    turn: 755,
    step: 1,
    signal: new AbortController().signal,
    workspaceRoot: REPO_ROOT,
  };
  const externalMessages: ChannelMessageView[] = Array.from({ length: 10 }, (_, idx) => {
    const n = idx + 1;
    const ts = new Date(Date.parse('2026-12-14T03:00:00.000Z') + n * 2000).toISOString();
    return {
      sid,
      channel: 'onebot',
      chatType: 'group',
      person: `U${n}`,
      nickname: `群友${n}`,
      text: `窗口外人消息-${n}`,
      messageId: `m2-${n}`,
      msgSeq: 200 + n,
      seq: 3000 + n * 2,
      ts,
    };
  });
  // 紧接着自己在窗口内连发 12 条发言（seq=3101..3112）
  const recentSpoken: ChannelSpoken[] = Array.from({ length: 12 }, (_, idx) => {
    const n = idx + 1;
    const ts = new Date(Date.parse('2026-12-14T03:01:00.000Z') + n * 1000).toISOString();
    return {
      text: `我连发-${n}`,
      ts,
      parts: 1,
      seq: 3100 + n,
      atMs: Date.parse(ts),
    };
  });

  const tk = createAdminTools({
    timers: new TimerStore(null),
    emit: () => {},
    channelReader: async () => externalMessages,
    channelSpokenReader: async () => recentSpoken,
    channelSessions: () => [{
      sid,
      channel: 'onebot',
      chatType: 'group',
      chatId: '1072448930',
      unread: 10,
      lastTs: '2026-12-14T03:02:00.000Z',
      readUpToSeq: 50,
    }],
  });
  const res = await tk.byName('read_channel').handler({ sid, limit: 10 }, ctx);
  const extMatches = res.content.match(/窗口外人消息-\d+/gu) ?? [];
  const spokenMatches = res.content.match(/我连发-\d+/gu) ?? [];
  assert.ok(extMatches.length >= 5, `limit=10 时外部新消息至少应保留 5 条，实际仅 ${extMatches.length} 条`);
  assert.ok(spokenMatches.length >= 1, '自己最近发的话仍应保留在视野内');
  assert.ok(extMatches.length + spokenMatches.length <= 10, '总展示行数不应超过 limit');
});

// ─────────────────── 4. agy_cli.py 非 DONE 工具步 + 未知事件日志 + 代理 chunked/SSE ───────────────────

test('agy_cli.py: 记录 ERROR/DENIED/CANCELED 工具终态并输出 stderr 诊断（不丢失败步）', () => {
  const pkgRoot = resolve(REPO_ROOT, 'plugins', 'builtin', 'linre-agy-engine');
  const pythonCmd = resolvePythonCommand();
  const dir = makeTempDir('irmia-agy-py-toolerr-');
  try {
    const pyScript = join(dir, 'verify_tool_errors.py');
    writeFileSync(
      pyScript,
      [
        'import io, json, os, sys, tempfile, threading',
        'from pathlib import Path',
        `sys.path.insert(0, ${JSON.stringify(pkgRoot)})`,
        'from drivers.agy_cli import _PersistentAgyProcess',
        '',
        'with tempfile.TemporaryDirectory() as td:',
        '    tdp = Path(td)',
        '    helper = tdp / "fake_agy.py"',
        '    helper.write_text(',
        '        "import json, sys\\n"',
        '        "for line in sys.stdin:\\n"',
        '        "    print(json.dumps({\'event\': \'step_update\', \'step_update\': {\'step_type\': \'tool\', \'state\': \'ACTIVE\', \'step_index\': 1, \'tool_name\': \'call_mcp_tool\'}}), flush=True)\\n"',
        '        "    print(json.dumps({\'event\': \'step_update\', \'step_update\': {\'step_type\': \'tool\', \'state\': \'ERROR\', \'step_index\': 1, \'tool_name\': \'call_mcp_tool\', \'tool_info\': {\'parameters\': {\'ServerName\': \'linre-host\', \'ToolName\': \'speak\'}, \'error\': \'EOF on stream\'}}}), flush=True)\\n"',
        '        "    print(json.dumps({\'event\': \'step_update\', \'step_update\': {\'step_type\': \'tool\', \'state\': \'DENIED\', \'step_index\': 2, \'tool_name\': \'call_mcp_tool\', \'tool_info\': {\'parameters\': {\'ServerName\': \'linre-bridge\'}}}}), flush=True)\\n"',
        '        "    print(json.dumps({\'event\': \'warning\', \'detail\': \'mcp reconnecting\' }), flush=True)\\n"',
        '        "    print(json.dumps({\'event\': \'result\', \'result\': {\'status\': \'SUCCESS\', \'response\': \'[SILENT]\', \'conversation_id\': \'c1\'}}), flush=True)\\n",',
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
        '    proc = _PersistentAgyProcess(lane="heavy", binary=str(fake_agy), cwd=tdp, model="m", settings_path=settings)',
        '    seen = []',
        '    stderr_buf = io.StringIO()',
        '    old_stderr = sys.stderr',
        '    sys.stderr = stderr_buf',
        '    try:',
        '        res = proc.send_and_stream("hi", on_event=seen.append, cancel_event=threading.Event(), timeout_ms=10000)',
        '    finally:',
        '        sys.stderr = old_stderr',
        '        proc.stop()',
        '    assert len(res["tool_events"]) == 2, f"应捕获 2 条失败工具步，实际: {res[\'tool_events\']}"',
        '    assert res["tool_events"][0]["state"] == "ERROR" and "EOF on stream" in str(res["tool_events"][0]["error"])',
        '    assert res["tool_events"][1]["state"] == "DENIED" and "DENIED" in str(res["tool_events"][1]["error"])',
        '    done_events = [e for e in seen if e.get("kind") == "tool_done"]',
        '    assert len(done_events) == 2',
        '    err_logs = stderr_buf.getvalue()',
        '    assert "tool 异常/非DONE" in err_logs, f"缺少非 DONE 工具 stderr 诊断: {err_logs}"',
        '    assert "收到未识别事件 event=warning" in err_logs, f"缺少未知事件 stderr 诊断: {err_logs}"',
        'print("PY_TOOLERR_OK")',
      ].join('\n'),
      'utf8',
    );
    const out = execFileSync(pythonCmd, ['-B', pyScript], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1' },
      timeout: 30_000,
    });
    assert.match(out, /PY_TOOLERR_OK/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AgyHostMcpBridge + _LoopbackMcpAuthProxy: SSE 心跳保活、chunked POST、协议头透传与 4xx 诊断日志', async (t) => {
  const registry = new ToolRegistry();
  const bridgeLogs: string[] = [];
  const bridge = new AgyHostMcpBridge({
    getRegistry: () => registry,
    includeDestructive: () => false,
    sseKeepaliveMs: 120,
    onLog: (line) => bridgeLogs.push(line),
  });
  let started: { url: string; token: string };
  try {
    started = await bridge.start();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') {
      t.skip('沙箱禁 loopback bind，留宿主机补验');
      return;
    }
    throw err;
  }

  const pkgRoot = resolve(REPO_ROOT, 'plugins', 'builtin', 'linre-agy-engine');
  const pythonCmd = resolvePythonCommand();
  const dir = makeTempDir('irmia-agy-proxy-e2e-');
  try {
    const pyScript = join(dir, 'verify_proxy.py');
    writeFileSync(
      pyScript,
      [
        'import http.client, json, socket, sys, time',
        'from urllib.parse import urlsplit',
        `sys.path.insert(0, ${JSON.stringify(pkgRoot)})`,
        'from drivers.agy_cli import _LoopbackMcpAuthProxy',
        '',
        `proxy = _LoopbackMcpAuthProxy(${JSON.stringify(started.url)}, ${JSON.stringify(started.token)})`,
        'proxy_url = proxy.start()',
        'p = urlsplit(proxy_url)',
        'try:',
        '    # 1. Transfer-Encoding: chunked POST + MCP-Protocol-Version 透传',
        '    payload = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping"}).encode("utf-8")',
        '    raw_req = (',
        '        f"POST /mcp HTTP/1.1\\r\\n"',
        '        f"Host: 127.0.0.1:{p.port}\\r\\n"',
        '        f"Content-Type: application/json\\r\\n"',
        '        f"MCP-Protocol-Version: 2025-03-26\\r\\n"',
        '        f"Transfer-Encoding: chunked\\r\\n"',
        '        f"Connection: close\\r\\n\\r\\n"',
        '        f"{len(payload):x}\\r\\n"',
        '    ).encode("ascii") + payload + b"\\r\\n0\\r\\n\\r\\n"',
        '    with socket.create_connection(("127.0.0.1", p.port), timeout=5.0) as s:',
        '        s.sendall(raw_req)',
        '        resp_bytes = b""',
        '        while True:',
        '            chunk = s.recv(4096)',
        '            if not chunk:',
        '                break',
        '            resp_bytes += chunk',
        '    assert b"200 OK" in resp_bytes and b\'"id":1\' in resp_bytes, f"chunked POST 失败: {resp_bytes!r}"',
        '',
        '    # 2. GET /mcp SSE 收到 : connected 与多次 : keepalive 且不提前断连',
        '    conn = http.client.HTTPConnection("127.0.0.1", p.port, timeout=5.0)',
        '    conn.request("GET", "/mcp", headers={"Accept": "text/event-stream"})',
        '    resp = conn.getresponse()',
        '    assert resp.status == 200',
        '    collected = b""',
        '    deadline = time.monotonic() + 2.0',
        '    while time.monotonic() < deadline and collected.count(b": keepalive") < 2:',
        '        part = resp.read1(1024)',
        '        assert part, f"SSE 提前断开: {collected!r}"',
        '        collected += part',
        '    assert b": connected" in collected and collected.count(b": keepalive") >= 2, f"SSE 心跳不足: {collected!r}"',
        '',
        '    # 3. 触发 404 路径检查桥/代理拒绝日志，并验证 proxy.stop() 能迅速回收阻塞中的 SSE 连接',
        '    t0 = time.monotonic()',
        '    proxy.stop()',
        '    assert (time.monotonic() - t0) < 2.0, "proxy.stop() 被活跃 SSE 阻塞"',
        '    conn.close()',
        '    # 直接打一次错误 token 到上游桥，验证 401 诊断日志',
        `    u = urlsplit(${JSON.stringify(started.url)})`,
        '    c2 = http.client.HTTPConnection(u.hostname, u.port, timeout=3.0)',
        '    c2.request("POST", "/mcp", body=b"{}", headers={"Authorization": "Bearer wrong"})',
        '    r2 = c2.getresponse()',
        '    assert r2.status == 401',
        '    c2.close()',
        'finally:',
        '    proxy.stop()',
        'print("PROXY_E2E_OK")',
      ].join('\n'),
      'utf8',
    );
    let out = '';
    try {
      const res = await execFileAsync(pythonCmd, ['-B', pyScript], {
        encoding: 'utf8',
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1' },
        timeout: 20_000,
      });
      out = res.stdout;
    } catch (err) {
      const stderr = String((err as { stderr?: unknown }).stderr ?? '');
      if (stderr.includes('PermissionError') || stderr.includes('WinError 10013')) {
        t.skip('沙箱禁 Python loopback socket，留宿主机补验');
        return;
      }
      throw err;
    }
    assert.match(out, /PROXY_E2E_OK/u);
    assert.ok(
      bridgeLogs.some((line) => line.includes('401')),
      `AgyHostMcpBridge 应记录 401 拒绝日志，实际: ${JSON.stringify(bridgeLogs)}`,
    );
  } finally {
    await bridge.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
