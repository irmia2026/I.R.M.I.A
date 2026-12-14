import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { EventLog } from '../src/log/event-log.ts';
import type { AppEvent, CompactionDecision, CompactionSummary } from '../src/log/types.js';
import { emptyProjection } from '../src/log/types.ts';
import { applyOne } from '../src/state/fold.ts';
import { createAdminTools, setSleepForTest } from '../src/tools/admin.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import type { ToolContext } from '../src/tools/types.ts';
import { TimerStore } from '../src/wake/timer-store.ts';
import type { AgentLoopDeps } from '../src/runtime/agent-loop.ts';
import {
  resolvePythonCommand,
  type AgyEngineClient,
  type AgyTurnRunResult,
} from '../src/runtime/agy-engine-client.ts';
import { AgyHostMcpBridge } from '../src/runtime/agy-host-mcp.ts';
import { agyAttachmentsDirOf } from '../src/runtime/agy-multimodal.ts';
import { AgyTurnEngine } from '../src/runtime/turn-engine.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

// ─────────────────── 1. linre-affect: 跳过 presence 路人水话 ───────────────────

test('linre-affect triage: 跳过群聊 presence 旁观水话，保留私聊与 @提及', async () => {
  const triageMod = await import(
    pathToFileURL(resolve(REPO_ROOT, 'plugins', 'builtin', 'linre-affect', 'lib', 'triage.mjs')).href
  ) as { triageEvent: (ev: unknown, cfg?: unknown) => unknown };

  const presenceChatter = {
    seq: 100,
    type: 'wake/channel',
    ts: '2026-12-14T12:00:00.000Z',
    data: {
      channel: 'onebot',
      chatType: 'group',
      wakeReason: 'presence',
      mentionsMe: false,
      senderId: '999999',
      text: '路人随便聊两句水话',
    },
  };
  assert.equal(triageMod.triageEvent(presenceChatter, { ownerIds: ['10001'] }), null);

  const directC2c = {
    seq: 101,
    type: 'wake/channel',
    ts: '2026-12-14T12:00:05.000Z',
    data: {
      channel: 'onebot',
      chatType: 'c2c',
      senderId: '10001',
      text: '今天辛苦啦，表现超棒',
    },
  };
  assert.ok(triageMod.triageEvent(directC2c, { ownerIds: ['10001'] }) !== null);

  const groupAt = {
    seq: 102,
    type: 'wake/channel',
    ts: '2026-12-14T12:00:06.000Z',
    data: {
      channel: 'onebot',
      chatType: 'group-at',
      mentionsMe: true,
      senderId: '888888',
      text: '在吗帮我看看这个',
    },
  };
  assert.ok(triageMod.triageEvent(groupAt, { ownerIds: ['10001'] }) !== null);
});

// ─────────────────── 2. speak: 单段封顶 4s、不让慢贴图锁死主循环 ───────────────────

test('speak: 单段打字等待封顶 4000ms，且后置贴图卡住时不超过内联窗口阻塞 speak 返回', async (t) => {
  const waits: number[] = [];
  setSleepForTest(async (ms) => { waits.push(ms); });
  t.after(() => { setSleepForTest(null); });

  let stickerResolved = false;
  const tk = createAdminTools({
    timers: new TimerStore(null),
    emit: () => {},
    speakTyping: { typingEffect: true, charsPerMinute: 90 },
    replyTargetOf: () => ({ url: 'onebot:c2c:10001', idempotencyKey: 't-1' }),
    replyPoster: { async post() { return { ok: true, status: 200 }; } },
    stickerAdvisor: {
      async select() {
        return {
          mediaId: 'm1',
          filePath: join(REPO_ROOT, 'LICENSE'),
          tag: 'happy',
          position: 'after',
        };
      },
    },
    mediaDispatcher: async () => {
      // 模拟 OneBot 15s 超时（测 4s 远超 2.5s 内联窗口）
      await new Promise((r) => {
        const tm = setTimeout(r, 4_000);
        tm.unref?.();
      });
      stickerResolved = true;
      return { ok: true };
    },
  });

  const ctx: ToolContext = {
    callId: 'c-speak-cap',
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
    workspaceRoot: REPO_ROOT,
  };
  const t0 = Date.now();
  // 20 字 @ 90字/分 = 13333ms，应被 SPEAK_MAX_DELAY_MS 封顶到 4000ms
  const res = await tk.byName('speak').handler({ text: '一二三四五六七八九十一二三四五六七八九十' }, ctx);
  const elapsed = Date.now() - t0;

  assert.equal(res.isError, undefined, res.content);
  assert.deepEqual(waits, [4000], '单段等待上限应收紧至 4000ms');
  assert.ok(elapsed < 3_500, `慢贴图不应锁死 speak 直到 4s，实际耗时 ${elapsed}ms`);
  assert.equal(stickerResolved, false, '应先放行 speak 再后台完成贴图');
});

// ─────────────────── 3. agy[light]: 独立 agy-attachments + 按单轮上下文轮转 + context_input_tokens ───────────────────

test('agy_cli.py: agy-attachments 独立隔离、light 按单轮上下文水位而非全生命周期累加轮转、透传 context_input_tokens', () => {
  const fakeData = makeTempDir('irmia-agy-attach-');
  try {
    const attachDir = agyAttachmentsDirOf(fakeData);
    assert.ok(!attachDir.includes('agy-runtime'), `attachments 目录不应位于 agy-runtime 下: ${attachDir}`);
    assert.ok(attachDir.endsWith('agy-attachments'));

    const pkgRoot = resolve(REPO_ROOT, 'plugins', 'builtin', 'linre-agy-engine');
    const pythonCmd = resolvePythonCommand();
    const pyScript = join(fakeData, 'verify_light_rotate.py');
    writeFileSync(
      pyScript,
      [
        'import json, os, sys, tempfile, threading',
        'from pathlib import Path',
        `sys.path.insert(0, ${JSON.stringify(pkgRoot)})`,
        'from drivers.agy_cli import AgyCliDriver, _PersistentAgyProcess',
        '',
        'with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as td:',
        '    tdp = Path(td)',
        '    helper = tdp / "fake_agy.py"',
        '    helper.write_text(',
        '        "import json, sys\\n"',
        '        "turn = 0\\n"',
        '        "for line in sys.stdin:\\n"',
        '        "    turn += 1\\n"',
        '        "    # 每轮单步仅 18k，但 3 轮累计达 54k (>50k)\\n"',
        '        "    print(json.dumps({\'event\': \'step_update\', \'step_update\': {\'step_type\': \'text\', \'state\': \'DONE\', \'text_delta\': f\'ok-{turn}\', \'usage\': {\'input_tokens\': 18000, \'output_tokens\': 20}}}), flush=True)\\n"',
        '        "    print(json.dumps({\'event\': \'result\', \'result\': {\'status\': \'SUCCESS\', \'response\': f\'ok-{turn}\', \'conversation_id\': \'conv-light\', \'usage\': {\'input_tokens\': 18000 * turn, \'output_tokens\': 20 * turn}}}), flush=True)\\n",',
        '        encoding="utf-8",',
        '    )',
        '    fake_agy = tdp / ("fake_agy.cmd" if os.name == "nt" else "fake_agy.sh")',
        '    if os.name == "nt":',
        '        fake_agy.write_text(f"@echo off\\r\\n\\"{sys.executable}\\" -B \\"{helper}\\" %*\\r\\n", encoding="utf-8")',
        '    else:',
        '        fake_agy.write_text(f"#!/bin/sh\\nexec \\"{sys.executable}\\" -B \\"{helper}\\" \\"$@\\"\\n", encoding="utf-8")',
        '        os.chmod(fake_agy, 0o755)',
        '    drv = AgyCliDriver()',
        '    drv.initialize({',
        '        "binaryPath": str(fake_agy),',
        '        "dataDir": str(tdp / "data"),',
        '        "workspaceRoot": str(tdp / "ws"),',
        '        "lightRotateTurns": 15,',
        '        "lightRotateTokens": 50000,',
        '        "cleanupTransientOnRotate": False,',
        '    })',
        '    try:',
        '        assert "agy-runtime" not in str(drv._attachments_dir), f"attachments 仍在 agy-runtime 内: {drv._attachments_dir}"',
        '        assert "agy-runtime" not in str(drv._host_attachments_dir)',
        '        p1 = drv._ensure_light_proc(None)',
        '        for i in range(4):',
        '            r = p1.send_and_stream(f"q{i}", on_event=None, cancel_event=threading.Event(), timeout_ms=10000)',
        '            assert r["context_input_tokens"] == 18000, f"单轮上下文水位应为 18000，实际: {r[\'context_input_tokens\']}"',
        '            p_next = drv._ensure_light_proc(None)',
        '            assert p_next is p1, f"累计 72k 但单步仅 18k 时不应提前冷重启第 {i+1} 轮"',
        '        # 当单步上下文真正超过 50k 时才轮转',
        '        p1.last_context_input_tokens = 55000',
        '        p2 = drv._ensure_light_proc(None)',
        '        assert p2 is not p1, "单步上下文突破 50k 阈值后应正常轮转"',
        '    finally:',
        '        drv.close()',
        'print("LIGHT_ROTATE_OK")',
      ].join('\n'),
      'utf8',
    );
    const out = execFileSync(pythonCmd, ['-B', pyScript], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1' },
      timeout: 30_000,
    });
    assert.match(out, /LIGHT_ROTATE_OK/u);
  } finally {
    rmSync(fakeData, { recursive: true, force: true });
  }
});

// ─────────────────── 4. AGY 吃上框架自动压缩闭环 ───────────────────

test('AgyTurnEngine: 吃上框架自动压缩（落 compaction/summary + compaction/decision + onCompactionReset + 下一轮注入交接笔记）', async () => {
  const dir = makeTempDir('irmia-agy-compact-');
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

    const resetReasons: string[] = [];
    const seenPrompts: string[] = [];
    const warningCalls: Array<{ historyTokens: number | null; reason: string; threshold: number }> = [];
    let turnNo = 0;

    const fakeEngine = {
      heavyModel: 'gemini-4-neon-medium',
      lightModel: 'gemini-4-carbon-low',
      initializedInfo: {
        driver: 'agy-cli',
        heavyModel: 'gemini-4-neon-medium',
        lightModel: 'gemini-4-carbon-low',
        conversationId: 'conv-old-giant',
        hasSavedSession: true,
      },
      start: async () => fakeEngine.initializedInfo,
      resetSession: async (reason: string) => {
        resetReasons.push(reason);
        fakeEngine.initializedInfo = {
          ...fakeEngine.initializedInfo,
          conversationId: 'conv-fresh-after-compact',
          hasSavedSession: false,
        };
      },
      runTurn: async (req: { prompt: string }): Promise<AgyTurnRunResult> => {
        turnNo += 1;
        seenPrompts.push(req.prompt);
        return {
          text: turnNo === 1 ? '收到，第一轮回复完成' : '收到，压缩后新会话无缝接上',
          status: 'SUCCESS',
          model: 'gemini-4-neon-medium',
          conversationId: fakeEngine.initializedInfo.conversationId,
          reasoning: '',
          usage: { inputTokens: 1500, outputTokens: 60, cachedTokens: 1000, reasoningTokens: 0 },
          // 第一轮回报 AGY 真实上下文水位 220k，突破阈值 180k；第二轮新会话回落到 8k
          contextInputTokens: turnNo === 1 ? 220_000 : 8_000,
          durationMs: 100,
          sessionReset: false,
          toolEvents: [],
        };
      },
    } as unknown as AgyEngineClient;

    const engine = new AgyTurnEngine({ engine: fakeEngine, bridge });
    const makeWake = (text: string): AppEvent => {
      const ev = {
        seq: log!.nextSeq(),
        ts: '2026-12-14T14:00:00.000Z',
        type: 'wake/manual',
        visibility: 'model',
        origin: 'web/server',
        data: { note: text },
      } as unknown as AppEvent;
      log!.append(ev, { sync: true });
      applyOne(projection, ev);
      return ev;
    };

    const deps: AgentLoopDeps = {
      log,
      projection,
      ds: {} as AgentLoopDeps['ds'],
      registry,
      now: () => '2026-12-14T14:00:01.000Z',
      timezone: 'Asia/Shanghai',
      persona: {
        identity: '林芮',
        constitution: 'c',
        style: 's',
        state: '当前待办：准备发版 v0.1.1',
        personaHash: 'h1',
        relationship: null,
      },
      compaction: {
        thresholdTokens: 180_000,
        budgetTokens: 4_000,
        foldTokens: 1_500,
      },
      compactionWarning: (historyTokens, reason, threshold) => {
        warningCalls.push({ historyTokens, reason, threshold });
        return { fired: false, tier: 0, ratio: (historyTokens ?? 0) / threshold, reason: 'none' };
      },
    };

    // 第 1 轮：AGY 真实上下文 220k > 180k，触发自动压缩与重置
    const r1 = await engine.runTurn(deps, [makeWake('第一轮聊聊 v0.1.1 发版')]);
    assert.equal(r1.kind, 'completed');
    assert.deepEqual(resetReasons, ['auto-compaction'], '过阈值后应自动调用 onCompactionReset 重置老会话');

    const events1: AppEvent[] = [];
    for await (const e of log.readAll()) events1.push(e);
    const summaries = events1.filter((e): e is CompactionSummary => e.type === 'compaction/summary');
    const decisions = events1.filter((e): e is CompactionDecision => e.type === 'compaction/decision');
    assert.equal(summaries.length, 1, '应落盘一条 compaction/summary');
    assert.ok(summaries[0]!.data.summary.trim().length > 0);
    assert.equal(decisions.length, 1, '应落盘一条 compaction/decision');
    assert.equal(decisions[0]!.data.reason, 'wrote');
    assert.equal(decisions[0]!.data.inputTokens, 220_000);
    assert.equal(warningCalls.length, 1);
    assert.equal(warningCalls[0]!.historyTokens, 220_000);

    // 第 2 轮：新会话 bootstrap 应自动注入上一段交接笔记，且 8k < 180k 不重复压缩
    const r2 = await engine.runTurn(deps, [makeWake('压缩完了吗')]);
    assert.equal(r2.kind, 'completed');
    assert.equal(resetReasons.length, 1, '新会话水位 8k 不应再次触发压缩');
    assert.match(seenPrompts[1]!, /上一段会话交接笔记（Handoff）/u, '新会话首轮必须注入压缩交接笔记');
  } finally {
    log?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
