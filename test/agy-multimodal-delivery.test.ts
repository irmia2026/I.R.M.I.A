import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import test from 'node:test';

import { EventLog } from '../src/log/event-log.ts';
import { emptyProjection } from '../src/log/types.ts';
import type {
  AppEvent,
  InputDeadLetter,
  InputDiscarded,
  InputRequeued,
  AssistantMessage,
  ReasoningMessage,
  TurnEnd,
} from '../src/log/types.js';
import type { AgentLoopDeps } from '../src/runtime/agent-loop.ts';
import {
  AgyDsClientAdapter,
  AgyEngineClient,
  resolvePythonCommand,
  type AgyInitResult,
  type AgyStreamEvent,
  type AgyTurnRunResult,
} from '../src/runtime/agy-engine-client.ts';
import { AgyHostMcpBridge } from '../src/runtime/agy-host-mcp.ts';
import {
  extractAndMaterializeDsInputImages,
  materializeTurnImages,
  type AgyImageAttachment,
} from '../src/runtime/agy-multimodal.ts';
import {
  LiveStreamHub,
  formatLiveStreamSse,
  type LiveStreamFrame,
} from '../src/runtime/live-stream.ts';
import { AgyTurnEngine } from '../src/runtime/turn-engine.ts';
import { allEventsOf } from '../src/state/event-snapshot.ts';
import { applyOne } from '../src/state/fold.ts';
import { McpClientPool } from '../src/mcp/client.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import { createVisionTools } from '../src/tools/vision.ts';

// 1x1 合法 PNG 字节（用于真实魔数校验）
const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2f8AAAAASUVORK5CYII=',
  'base64',
);
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BYTES.toString('base64')}`;

// 最小合法 JPEG 字节头（SOI + APP0 + EOI）
const TINY_JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
const TINY_JPEG_DATA_URL = `data:image/jpeg;base64,${TINY_JPEG_BYTES.toString('base64')}`;

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('agy-multimodal: 物化 wake/manual、wake/channel、image/attached 与 DsInputItem 图片至 agy-runtime/attachments 并拒绝伪装文件', () => {
  const dir = makeTempDir('irmia-agy-mm-');
  const workspaceRoot = join(dir, 'workspace');
  const uploadsDir = join(dir, 'media', 'uploads', '2026-12-09');
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(uploadsDir, { recursive: true });

  try {
    // 1. 上传目录真 PNG + 伪装 SVG
    const uploadPng = join(uploadsDir, 'cat.png');
    const fakePng = join(uploadsDir, 'evil.png');
    writeFileSync(uploadPng, TINY_PNG_BYTES);
    writeFileSync(fakePng, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');

    // 2. 工作区本地 JPEG（供 image/attached）
    const wsJpg = join(workspaceRoot, 'photo.jpg');
    writeFileSync(wsJpg, TINY_JPEG_BYTES);

    const wakeManualEv = {
      seq: 1,
      ts: '2026-12-09T12:00:00.000Z',
      type: 'wake/manual',
      visibility: 'model',
      data: {
        note: '看这两张图',
        attachments: [
          { id: 'a1', kind: 'image', type: 'image/png', name: 'cat.png', size: TINY_PNG_BYTES.length, sha256: 'x', url: '/api/media/uploads/x', localPath: uploadPng },
          { id: 'a2', kind: 'image', type: 'image/png', name: 'evil.png', size: 60, sha256: 'y', url: '/api/media/uploads/y', localPath: fakePng },
        ],
      },
    } as unknown as AppEvent;

    const wakeChannelEv = {
      seq: 2,
      ts: '2026-12-09T12:00:01.000Z',
      type: 'wake/channel',
      visibility: 'model',
      data: {
        channel: 'onebot',
        chatType: 'group-at',
        person: 'u1',
        chatId: 'g1',
        text: '群友发图',
        messageId: 'm1',
        msgSeq: 1,
        attachments: [
          { type: 'image/jpeg', url: 'https://example.invalid/pic.jpg', name: 'pic.jpg' },
        ],
      },
    } as unknown as AppEvent;

    const imageAttachedEv = {
      seq: 3,
      ts: '2026-12-09T12:00:02.000Z',
      type: 'image/attached',
      visibility: 'model',
      data: {
        key: 'photo.jpg',
        mime: 'image/jpeg',
        name: 'photo.jpg',
      },
    } as unknown as AppEvent;

    const imgs = materializeTurnImages({
      wakeEvents: [wakeManualEv, wakeChannelEv],
      extraEvents: [imageAttachedEv],
      dataDir: dir,
      workspaceRoot,
      loadImage: (ref) => {
        if (ref.source === 'remote' && ref.key === 'https://example.invalid/pic.jpg') {
          return { mediaType: 'image/jpeg', dataUrl: TINY_JPEG_DATA_URL };
        }
        return null;
      },
    });

    // cat.png 应物化为 .png；pic.jpg 与 photo.jpg 内容相同自动去重为 1 个 .jpg；evil.png 被魔数校验拒掉
    assert.equal(imgs.length, 2);
    const pngImg = imgs.find((i) => i.mime === 'image/png');
    const jpgImg = imgs.find((i) => i.mime === 'image/jpeg');
    assert.ok(pngImg && existsSync(pngImg.path) && extname(pngImg.path) === '.png');
    assert.ok(jpgImg && existsSync(jpgImg.path) && extname(jpgImg.path) === '.jpg');
    assert.ok(pngImg.path.includes(join('agy-runtime', 'attachments')));

    // 3. DsInputItem[] 中的 input_image 提取与物化
    const extracted = extractAndMaterializeDsInputImages(
      [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: '请描述这张图' },
            { type: 'input_image', image_url: TINY_PNG_DATA_URL },
          ],
        },
      ],
      dir,
    );
    assert.equal(extracted.images.length, 1);
    assert.equal(extracted.images[0]?.mime, 'image/png');
    assert.equal(existsSync(extracted.images[0]!.path), true);
    assert.match(extracted.text, /\[附件图片 #1:/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AgyEngineClient & Python 驱动：JSON-RPC images 透传、agy-cli --add-dir 与附件块、agy-sdk Image.from_file', async () => {
  const dir = makeTempDir('irmia-agy-py-mm-');
  const pythonCmd = resolvePythonCommand();
  const mockWorkerPath = join(dir, 'mock_mm_worker.py');
  const pkgDir = resolve(process.cwd(), 'plugins', 'builtin', 'linre-agy-engine');

  writeFileSync(
    mockWorkerPath,
    [
      'import json, sys',
      'for line in sys.stdin:',
      '    line = line.strip()',
      '    if not line: continue',
      '    msg = json.loads(line)',
      '    req_id = msg.get("id")',
      '    method = msg.get("method")',
      '    params = msg.get("params") or {}',
      '    if method == "initialize":',
      '        res = {"driver": "agy-cli", "heavyModel": "h", "lightModel": "l", "conversationId": None, "hasSavedSession": False}',
      '    elif method == "model/generate":',
      '        imgs = params.get("images") or []',
      '        res = {"text": json.dumps({"count": len(imgs), "firstMime": imgs[0]["mime"] if imgs else None}), "model": "l", "usage": {}, "durationMs": 5}',
      '    elif method == "shutdown":',
      '        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "result": {"ok": True}}) + "\\n")',
      '        sys.stdout.flush()',
      '        break',
      '    else:',
      '        res = {"ok": True}',
      '    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req_id, "result": res}) + "\\n")',
      '    sys.stdout.flush()',
    ].join('\n'),
    'utf8',
  );

  const client = new AgyEngineClient({
    pythonCommand: pythonCmd,
    workerScript: mockWorkerPath,
    driver: 'agy-cli',
    dataDir: dir,
    workspaceRoot: dir,
    heavyModel: 'h',
    lightModel: 'l',
  });

  try {
    await client.start();
    const adapter = new AgyDsClientAdapter(client);
    const gen = await adapter.generate({
      lane: 'light',
      input: [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: '看图' },
            { type: 'input_image', image_url: TINY_PNG_DATA_URL },
          ],
        },
      ],
    });
    const body = gen.outputItems[0]?.type === 'message' ? JSON.parse(gen.outputItems[0].text) as { count: number; firstMime: string } : null;
    assert.deepEqual(body, { count: 1, firstMime: 'image/png' });
  } finally {
    await client.stop();
  }

  // 直接用 python -B 验证 agy_cli.py 与 agy_sdk.py 的多模态组装逻辑（不生成 .pyc）
  const imgFile = join(dir, 'sample.png');
  writeFileSync(imgFile, TINY_PNG_BYTES);

  const pyScript = [
    'import json, sys, tempfile, threading, types',
    'from pathlib import Path',
    `sys.path.insert(0, ${JSON.stringify(pkgDir)})`,
    'from drivers.agy_cli import AgyCliDriver, _format_cli_image_block',
    'from drivers.agy_sdk import AgySdkDriver',
    'with tempfile.TemporaryDirectory() as td:',
    '    td_path = Path(td)',
    '    fake_bin = td_path / "agy.exe"',
    '    fake_bin.write_text("stub", encoding="utf-8")',
    '    cli = AgyCliDriver()',
    '    cli.initialize({"binaryPath": str(fake_bin), "dataDir": str(td_path), "workspaceRoot": str(td_path / "ws")})',
    '    light_settings = json.loads((td_path / "agy-runtime-light" / "settings.light.json").read_text(encoding="utf-8"))',
    '    assert light_settings["toolPermission"] == "request-review", f"got {light_settings}"',
    '    assert "read_file(*)" in light_settings["permissions"]["allow"]',
    '    assert "command(*)" in light_settings["permissions"]["deny"]',
    `    blk = _format_cli_image_block([{"path": ${JSON.stringify(imgFile)}, "mime": "image/png", "name": "sample.png"}])`,
    '    assert "[本轮本地可读图片附件]" in blk and "read_file" in blk and "sample.png" in blk',
    '    # 构造假 google.antigravity 验证 AgySdkDriver.Image.from_file',
    '    seen_payloads = []',
    '    class FakeImage:',
    '        def __init__(self, p): self.p = p',
    '        @classmethod',
    '        def from_file(cls, p): return cls(p)',
    '    class FakeResp:',
    '        def __aiter__(self):',
    '            async def _gen():',
    '                yield "ok-sdk"',
    '            return _gen()',
    '        async def text(self): return "ok-sdk-gen"',
    '    class FakeAgent:',
    '        conversation_id = "sdk-c1"',
    '        def __init__(self, config): self.config = config',
    '        async def __aenter__(self): return self',
    '        async def __aexit__(self, *a): return False',
    '        async def chat(self, payload):',
    '            seen_payloads.append(payload)',
    '            return FakeResp()',
    '    fake_agy = types.SimpleNamespace(Image=FakeImage, LocalAgentConfig=lambda **kw: kw, Agent=FakeAgent, types=types.SimpleNamespace())',
    '    sdk = AgySdkDriver()',
    '    sdk._agy_mod = fake_agy',
    '    sdk._heavy_model = "h"',
    '    sdk._light_model = "l"',
    `    imgs = [{"path": ${JSON.stringify(imgFile)}, "mime": "image/png"}]`,
    '    r_turn = sdk.run_turn("hello", request_id="r1", on_event=lambda e: None, cancel_event=threading.Event(), images=imgs)',
    '    assert r_turn.status == "SUCCESS" and r_turn.text == "ok-sdk"',
    '    r_gen = sdk.generate(lane="light", input_text="desc", instructions=None, json_schema=None, timeout_ms=5000, cancel_event=threading.Event(), images=imgs)',
    '    assert r_gen.text == "ok-sdk-gen"',
    '    assert len(seen_payloads) == 2',
    '    assert isinstance(seen_payloads[0], list) and isinstance(seen_payloads[0][1], FakeImage)',
    '    assert isinstance(seen_payloads[1], list) and isinstance(seen_payloads[1][1], FakeImage)',
    '    print("PY_MM_OK")',
  ].join('\n');

  const out = execFileSync(pythonCmd, ['-B', '-c', pyScript], { encoding: 'utf8' });
  assert.match(out, /PY_MM_OK/u);
  rmSync(dir, { recursive: true, force: true });
});

test('AgyTurnEngine: 四象限通道回投防重发/防漏发、LiveStreamHub 临时帧与契约字段修复', async () => {
  const dir = makeTempDir('irmia-agy-quad-');
  const log = await EventLog.open(join(dir, 'events'));
  const projection = emptyProjection();
  const registry = new ToolRegistry();
  const liveStream = new LiveStreamHub({ batchMs: 0, now: () => '2026-12-09T12:00:00.000Z' });
  const frames: LiveStreamFrame[] = [];
  const unsub = liveStream.subscribe((f) => frames.push(f));

  const spokenTexts: string[] = [];
  registry.register({
    name: 'speak',
    description: '发送消息（模拟宿主已落 message/assistant）',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    executionMode: 'exclusive',
    sideEffect: 'destructive',
    timeoutMs: 5_000,
    handler: async (args) => {
      const text = String((args as { text?: string }).text ?? '');
      spokenTexts.push(text);
      // 真实 admin.ts 的 speak 会自己落 message/assistant
      const ev = {
        seq: log.nextSeq(),
        ts: '2026-12-09T12:00:01.000Z',
        type: 'message/assistant',
        data: { text, toolCalls: [] },
        visibility: 'model',
      } as unknown as AppEvent;
      log.append(ev, { sync: true });
      applyOne(projection, ev);
      return { content: `已发送: ${text}` };
    },
  });
  registry.register({
    name: 'send_media',
    description: '发送通道媒体',
    parameters: { type: 'object', properties: {} },
    executionMode: 'exclusive',
    sideEffect: 'destructive',
    timeoutMs: 5_000,
    handler: async () => ({ content: '媒体已发送' }),
  });

  const bridge = new AgyHostMcpBridge({
    getRegistry: () => registry,
    includeDestructive: () => true,
  });
  const { url, token } = await bridge.start();

  const invokeBridge = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    assert.equal(res.status, 200);
  };

  let nextRunHandler: (
    params: { prompt: string; images?: readonly AgyImageAttachment[] },
    opts: { onEvent?: (ev: AgyStreamEvent) => void },
  ) => Promise<AgyTurnRunResult> = async () => ({
    text: '',
    status: 'SUCCESS',
    model: 'h',
    conversationId: 'c1',
    reasoning: '',
    usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, reasoningTokens: 0 },
    durationMs: 10,
    sessionReset: false,
    toolEvents: [],
  });

  const seenPrompts: string[] = [];
  const fakeEngine = {
    heavyModel: 'h',
    lightModel: 'l',
    dataDir: dir,
    initializedInfo: { driver: 'agy-cli', heavyModel: 'h', lightModel: 'l', conversationId: 'c1', hasSavedSession: true } as AgyInitResult,
    start: async () => ({ driver: 'agy-cli', heavyModel: 'h', lightModel: 'l', conversationId: 'c1', hasSavedSession: true }),
    resetSession: async () => {},
    runTurn: async (
      params: { prompt: string; images?: readonly AgyImageAttachment[] },
      opts: { onEvent?: (ev: AgyStreamEvent) => void },
    ) => {
      seenPrompts.push(params.prompt);
      return await nextRunHandler(params, opts);
    },
  } as unknown as AgyEngineClient;

  const diagnosticLogs: string[] = [];
  const engine = new AgyTurnEngine({
    engine: fakeEngine,
    bridge,
    liveStream,
    onLog: (l) => diagnosticLogs.push(l),
  });

  const appendEvent = (type: AppEvent['type'], data: Record<string, unknown>): AppEvent => {
    const ev = {
      seq: log.nextSeq(),
      ts: '2026-12-09T12:00:00.000Z',
      type,
      data,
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
    persona: { identity: '林芮', constitution: '', style: '', state: '', personaHash: 'h1', relationship: null },
    now: () => '2026-12-09T12:00:01.000Z',
    timezone: 'Asia/Shanghai',
    ...overrides,
  });

  const readAll = async (): Promise<AppEvent[]> => {
    const out: AppEvent[] = [];
    for await (const e of log.readAll()) out.push(e);
    return out;
  };

  try {
    // ── 象限 ①：桌面直聊且调 speak → 推 text/delta-reset(superseded-by-tool)，不写第二条 message/assistant，残余归 reasoning
    frames.length = 0;
    const wGui1 = appendEvent('wake/manual', { note: '妈在桌面找你' });
    nextRunHandler = async (_p, opts) => {
      opts.onEvent?.({ kind: 'text_delta', delta: '先打几个字' });
      await invokeBridge('speak', { text: '桌面直聊走 speak' });
      return {
        text: '这是内部收尾总结',
        status: 'SUCCESS',
        model: 'h',
        conversationId: 'c1',
        reasoning: '',
        usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, reasoningTokens: 0 },
        durationMs: 10,
        sessionReset: false,
        toolEvents: [],
      };
    };
    const r1 = await engine.runTurn(makeDeps(), [wGui1]);
    assert.equal(r1.kind, 'completed');
    assert.ok(frames.some((f) => f.type === 'text/delta' && f.data.target === 'gui'));
    assert.ok(frames.some((f) => f.type === 'text/delta-reset' && f.data.reason === 'superseded-by-tool'));
    for (const f of frames) {
      assert.equal(formatLiveStreamSse(f).includes('\nid:'), false, 'SSE 临时帧绝不得包含 id: 行');
    }
    const evs1 = await readAll();
    const asst1 = evs1.filter((e): e is AssistantMessage => e.type === 'message/assistant');
    assert.equal(asst1.length, 1, '象限 ① 绝不能落第二条 message/assistant');
    assert.equal(asst1[0]?.data.text, '桌面直聊走 speak');
    const reas1 = evs1.filter((e): e is ReasoningMessage => e.type === 'message/reasoning');
    assert.ok(reas1.some((e) => e.data.text.includes('这是内部收尾总结')));
    assert.match(seenPrompts[0] ?? '', /直接输出回复文本.*\[SILENT\]/u);

    // ── 象限 ②：桌面直聊未调 speak → 正常落唯一 message/assistant 并 spoke=true
    frames.length = 0;
    const wGui2 = appendEvent('wake/manual', { note: '直接回我' });
    nextRunHandler = async (_p, opts) => {
      opts.onEvent?.({ kind: 'text_delta', delta: '直接文本回复' });
      return {
        text: '直接文本回复',
        status: 'SUCCESS',
        model: 'h',
        conversationId: 'c1',
        reasoning: '',
        usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, reasoningTokens: 0 },
        durationMs: 10,
        sessionReset: false,
        toolEvents: [],
      };
    };
    const r2 = await engine.runTurn(makeDeps(), [wGui2]);
    assert.equal(r2.kind, 'completed');
    assert.equal(frames.filter((f) => f.type === 'text/delta-reset').length, 0);
    const evs2 = await readAll();
    const asst2 = evs2.filter((e): e is AssistantMessage => e.type === 'message/assistant');
    assert.equal(asst2.length, 2);
    assert.equal(asst2[1]?.data.text, '直接文本回复');

    // ── 象限 ③：纯通道轮且已调 send_media → target='channel'，不写额外 message/assistant，spoke=true
    frames.length = 0;
    const wChan1 = appendEvent('wake/channel', {
      channel: 'onebot', chatType: 'group-at', person: 'u1', chatId: 'g1', text: '发张图', messageId: 'm1', msgSeq: 1,
    });
    nextRunHandler = async (_p, opts) => {
      opts.onEvent?.({ kind: 'text_delta', delta: '已发送完毕' });
      await invokeBridge('send_media', {});
      return {
        text: '已发送完毕',
        status: 'SUCCESS',
        model: 'h',
        conversationId: 'c1',
        reasoning: '',
        usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, reasoningTokens: 0 },
        durationMs: 10,
        sessionReset: false,
        toolEvents: [],
      };
    };
    const r3 = await engine.runTurn(makeDeps(), [wChan1]);
    assert.equal(r3.kind, 'completed');
    assert.ok(frames.every((f) => f.type !== 'text/delta' || f.data.target === 'channel'));
    const evs3 = await readAll();
    assert.equal(evs3.filter((e) => e.type === 'message/assistant').length, 2, '象限 ③ 不得写额外 message/assistant');
    const lastTurnEnd3 = [...evs3].reverse().find((e): e is TurnEnd => e.type === 'turn/end');
    assert.equal(lastTurnEnd3?.data.spoke, true);
    assert.match(seenPrompts[2] ?? '', /必须.*speak.*\[SILENT\]/u);

    // ── 象限 ④（默认 drop-to-reasoning）：纯通道轮未调通道工具却吐纯文本 → 绝不盲发、归 reasoning、spoke=false
    const wChan2 = appendEvent('wake/channel', {
      channel: 'onebot', chatType: 'group-at', person: 'u2', chatId: 'g1', text: '在吗', messageId: 'm2', msgSeq: 2,
    });
    nextRunHandler = async () => ({
      text: '社死内心戏文本',
      status: 'SUCCESS',
      model: 'h',
      conversationId: 'c1',
      reasoning: '',
      usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, reasoningTokens: 0 },
      durationMs: 10,
      sessionReset: false,
      toolEvents: [],
    });
    const r4 = await engine.runTurn(makeDeps(), [wChan2]);
    assert.equal(r4.kind, 'completed');
    const evs4 = await readAll();
    assert.equal(evs4.filter((e) => e.type === 'message/assistant').length, 2, '象限 ④ 默认绝不落 message/assistant');
    const lastTurnEnd4 = [...evs4].reverse().find((e): e is TurnEnd => e.type === 'turn/end');
    assert.equal(lastTurnEnd4?.data.spoke, false);
    assert.ok(evs4.some((e) => e.type === 'message/reasoning' && e.data.text.includes('社死内心戏文本')));
    assert.ok(diagnosticLogs.some((l) => l.includes('spoke=false')));

    // ── 象限 ④（auto-speak 可选模式）：自动通过 speak 兜底
    const autoSpeakEngine = new AgyTurnEngine({
      engine: fakeEngine,
      bridge,
      channelTextFallback: 'auto-speak',
    });
    const wChan3 = appendEvent('wake/channel', {
      channel: 'onebot', chatType: 'c2c', person: 'u3', chatId: 'u3', text: '你好', messageId: 'm3', msgSeq: 3,
    });
    nextRunHandler = async () => ({
      text: '自动兜底回复',
      status: 'SUCCESS',
      model: 'h',
      conversationId: 'c1',
      reasoning: '',
      usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, reasoningTokens: 0 },
      durationMs: 10,
      sessionReset: false,
      toolEvents: [],
    });
    const r4b = await autoSpeakEngine.runTurn(makeDeps(), [wChan3]);
    assert.equal(r4b.kind, 'completed');
    assert.ok(spokenTexts.includes('自动兜底回复'));

    // ── 契约修复 1：/stop 急停 → 逐条 input/discarded{inputSeq, claimCount, reason, by} + text/delta-reset(aborted)
    frames.length = 0;
    const stopAc = new AbortController();
    const wStop = appendEvent('wake/manual', { note: '将被急停' });
    nextRunHandler = async (_p, opts) => {
      opts.onEvent?.({ kind: 'text_delta', delta: '说到一半' });
      stopAc.abort();
      return {
        text: '说到一半',
        status: 'CANCELED',
        model: 'h',
        conversationId: 'c1',
        reasoning: '',
        usage: { inputTokens: 5, outputTokens: 2, cachedTokens: 0, reasoningTokens: 0 },
        durationMs: 5,
        sessionReset: false,
        toolEvents: [],
      };
    };
    const rStop = await engine.runTurn(makeDeps({ signal: stopAc.signal, signalCause: () => 'stop' }), [wStop]);
    assert.equal(rStop.kind, 'aborted');
    assert.ok(frames.some((f) => f.type === 'text/delta-reset' && f.data.reason === 'aborted'));
    const evsStop = await readAll();
    const discarded = evsStop.filter((e): e is InputDiscarded => e.type === 'input/discarded');
    const hitDiscard = discarded.find((e) => e.data.inputSeq === wStop.seq);
    assert.ok(hitDiscard, '必须按 inputSeq 逐条落 input/discarded');
    assert.equal(hitDiscard.data.by, 'owner');
    assert.equal(hitDiscard.data.reason, 'owner-stop');
    assert.equal(typeof hitDiscard.data.claimCount, 'number');
    assert.equal('wakeSeqs' in (hitDiscard.data as unknown as Record<string, unknown>), false);

    // ── 契约修复 2：非急停 CANCELED（cause='signal'）→ 走 input/requeued(turn-interrupted) 而非丢弃
    const sigAc = new AbortController();
    const wSig = appendEvent('wake/manual', { note: '关机中断应重投' });
    nextRunHandler = async () => {
      sigAc.abort();
      return {
        text: '',
        status: 'CANCELED',
        model: 'h',
        conversationId: 'c1',
        reasoning: '',
        usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0 },
        durationMs: 5,
        sessionReset: false,
        toolEvents: [],
      };
    };
    const rSig = await engine.runTurn(makeDeps({ signal: sigAc.signal, signalCause: () => 'signal' }), [wSig]);
    assert.equal(rSig.kind, 'aborted');
    const evsSig = await readAll();
    const requeued = evsSig.filter((e): e is InputRequeued => e.type === 'input/requeued');
    assert.ok(requeued.some((e) => e.data.reason === 'turn-interrupted' && e.data.wakeSeqs.includes(wSig.seq)));
    assert.equal(projection.pending.some((p) => p.wakeSeq === wSig.seq), true);

    // ── 契约修复 3：连续失败达上限 → input/dead-letter{inputSeq, claimCount, reason:'claim-limit', lastError}
    const wDead = appendEvent('wake/manual', { note: '连续三次失败进死信' });
    nextRunHandler = async () => ({
      text: '',
      status: 'ERROR',
      model: 'h',
      conversationId: 'c1',
      reasoning: '',
      usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0 },
      durationMs: 5,
      error: '模拟持续错误',
      sessionReset: false,
      toolEvents: [],
    });
    await engine.runTurn(makeDeps(), [wDead]);
    await engine.runTurn(makeDeps(), [wDead]);
    await engine.runTurn(makeDeps(), [wDead]);
    const evsDead = await readAll();
    const deadLetters = evsDead.filter((e): e is InputDeadLetter => e.type === 'input/dead-letter');
    const hitDead = deadLetters.find((e) => e.data.inputSeq === wDead.seq);
    assert.ok(hitDead, '必须按 inputSeq 落 input/dead-letter');
    assert.equal(hitDead.data.claimCount, 3);
    assert.equal(hitDead.data.reason, 'claim-limit');
    assert.match(hitDead.data.lastError ?? '', /模拟持续错误/u);
    assert.equal('wakeSeq' in (hitDead.data as unknown as Record<string, unknown>), false);
  } finally {
    unsub();
    liveStream.dispose();
    await bridge.stop();
    log.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP ImageContent 全链路：回流桥透传 + TurnEngine 当拍捕获 image/attached 并防次轮重复', async () => {
  const dir = makeTempDir('irmia-agy-mcp-img-');
  const workspace = join(dir, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const localImg = join(workspace, 'cat.png');
  writeFileSync(localImg, TINY_PNG_BYTES);

  const log = await EventLog.open(join(dir, 'events'));
  const projection = emptyProjection();
  const appendEvent = (type: string, data: unknown, visibility: 'model' | 'internal' = 'model'): AppEvent => {
    const ev = {
      seq: log.nextSeq(),
      ts: new Date().toISOString(),
      type,
      data,
      visibility,
      origin: 'test',
    } as unknown as AppEvent;
    log.append(ev, { sync: true });
    applyOne(projection, ev);
    return ev;
  };

  const registry = new ToolRegistry();
  // 模拟一个像 read_channel / vision_read(inline:true) 一样写入 image/attached 的宿主工具
  registry.register({
    name: 'mock_inline_tool',
    description: '写入 image/attached 供当拍直传',
    parameters: { type: 'object', properties: {} },
    executionMode: 'parallel',
    sideEffect: 'none',
    timeoutMs: 5_000,
    handler: async () => {
      appendEvent('image/attached', { key: 'cat.png', mime: 'image/png', name: 'cat.png' }, 'model');
      return { content: '已挂载图片' };
    },
  });
  // 模拟一个直接返回 images（并混入非法 SVG）的宿主工具
  registry.register({
    name: 'mock_direct_img',
    description: '直接通过 ToolHandlerResult.images 返回图片',
    parameters: { type: 'object', properties: {} },
    executionMode: 'parallel',
    sideEffect: 'none',
    timeoutMs: 5_000,
    handler: async () => ({
      content: '拿到两张图（其中一张伪装 SVG）',
      images: [
        { data: TINY_PNG_BYTES.toString('base64'), mimeType: 'image/png' },
        { data: Buffer.from('<svg></svg>').toString('base64'), mimeType: 'image/png' },
      ],
    }),
  });

  const bridge = new AgyHostMcpBridge({
    getRegistry: () => registry,
    includeDestructive: () => true,
  });
  const started = await bridge.start();

  const seenTurnImages: AgyImageAttachment[][] = [];
  let turnHandler: (params: { prompt: string; images?: readonly AgyImageAttachment[] }) => Promise<AgyTurnRunResult> = async () => ({
    text: 'ok',
    status: 'SUCCESS',
    model: 'h',
    conversationId: 'cid-img',
    reasoning: '',
    usage: { inputTokens: 10, outputTokens: 2, cachedTokens: 0, reasoningTokens: 0 },
    durationMs: 10,
    sessionReset: false,
    toolEvents: [],
  });

  const fakeClient = {
    heavyModel: 'h',
    lightModel: 'l',
    dataDir: dir,
    initializedInfo: { driver: 'agy-cli', heavyModel: 'h', lightModel: 'l', conversationId: 'cid-img', hasSavedSession: true } as AgyInitResult,
    start: async () => fakeClient.initializedInfo,
    resetSession: async () => {},
    runTurn: async (params: { prompt: string; images?: readonly AgyImageAttachment[] }) => {
      seenTurnImages.push([...(params.images ?? [])]);
      return await turnHandler(params);
    },
  } as unknown as AgyEngineClient;

  const engine = new AgyTurnEngine({ engine: fakeClient, bridge });
  const makeDeps = (): AgentLoopDeps => ({
    log,
    projection,
    registry,
    persona: { identity: 'id', constitution: '', style: '', state: '', relationship: null, personaHash: 'p1' },
    timezone: 'Asia/Shanghai',
    workspaceRoot: workspace,
    now: () => new Date().toISOString(),
    ds: {} as AgentLoopDeps['ds'],
  });

  const callBridgeTool = async (name: string): Promise<Record<string, unknown>> => {
    const resp = await fetch(started.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${started.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: `call-${name}`,
        method: 'tools/call',
        params: { name, arguments: {} },
      }),
    });
    assert.equal(resp.status, 200);
    return (await resp.json()) as Record<string, unknown>;
  };

  try {
    let inlineMcpResp: Record<string, unknown> | null = null;
    let directMcpResp: Record<string, unknown> | null = null;
    turnHandler = async () => {
      inlineMcpResp = await callBridgeTool('mock_inline_tool');
      directMcpResp = await callBridgeTool('mock_direct_img');
      return {
        text: '看完了',
        status: 'SUCCESS',
        model: 'h',
        conversationId: 'cid-img',
        reasoning: '',
        usage: { inputTokens: 10, outputTokens: 2, cachedTokens: 0, reasoningTokens: 0 },
        durationMs: 10,
        sessionReset: false,
        toolEvents: [],
      };
    };

    const w1 = appendEvent('wake/manual', { note: '帮我看图' });
    const r1 = await engine.runTurn(makeDeps(), [w1]);
    assert.equal(r1.kind, 'completed');

    // 验证 1：mock_inline_tool 写下的 image/attached 当拍即作为 MCP ImageContent 返回
    const inlineContent = ((inlineMcpResp as unknown as { result?: { content?: Array<Record<string, unknown>> } })?.result?.content) ?? [];
    assert.equal(inlineContent.length, 2);
    assert.equal(inlineContent[0]?.['type'], 'text');
    assert.equal(inlineContent[1]?.['type'], 'image');
    assert.equal(inlineContent[1]?.['mimeType'], 'image/png');
    assert.equal(inlineContent[1]?.['data'], TINY_PNG_BYTES.toString('base64'));

    // 验证 2：mock_direct_img 的合法 PNG 透传，伪装 SVG 被魔数校验过滤
    const directContent = ((directMcpResp as unknown as { result?: { content?: Array<Record<string, unknown>> } })?.result?.content) ?? [];
    assert.equal(directContent.length, 2);
    assert.equal(directContent[1]?.['type'], 'image');
    assert.equal(directContent[1]?.['mimeType'], 'image/png');

    // 验证 3：事件日志 tool/result 里不含 base64（防止 jsonl 膨胀）
    const allEvs = await allEventsOf(log);
    const toolResults = allEvs.filter((e) => e.type === 'tool/result');
    assert.ok(toolResults.length >= 2);
    for (const tr of toolResults) {
      assert.equal('images' in (tr.data as unknown as Record<string, unknown>), false);
    }

    // 验证 4：下一轮不再把上一轮已通过 MCP 交付过的 image/attached 重复喂入 turnImages
    turnHandler = async () => ({
      text: '下一轮',
      status: 'SUCCESS',
      model: 'h',
      conversationId: 'cid-img',
      reasoning: '',
      usage: { inputTokens: 10, outputTokens: 2, cachedTokens: 0, reasoningTokens: 0 },
      durationMs: 10,
      sessionReset: false,
      toolEvents: [],
    });
    const w2 = appendEvent('wake/manual', { note: '纯文本追问' });
    await engine.runTurn(makeDeps(), [w2]);
    assert.equal(seenTurnImages.length, 2);
    assert.equal(seenTurnImages[1]!.length, 0, '上一轮已通过 MCP 交付的 image/attached 不应次轮重塞');
  } finally {
    await bridge.stop();
    log.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('vision_read 支持远程 HTTP(S) 图片 URL 直看、本地缓存复用与 SSRF/魔数拒绝', async () => {
  const dir = makeTempDir('irmia-vision-url-');
  const workspace = join(dir, 'workspace');
  mkdirSync(workspace, { recursive: true });

  let fetchCalls = 0;
  const mockNetDeps = {
    lookup: async (host: string) => {
      if (host === 'cdn.example.test') return ['93.184.216.34'];
      if (host === '127.0.0.1' || host === 'localhost') return ['127.0.0.1'];
      return ['93.184.216.34'];
    },
    fetch: (async (input: string | URL | Request) => {
      fetchCalls += 1;
      const u = String(input);
      if (u.endsWith('/ok.png')) {
        return new Response(TINY_PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      if (u.endsWith('/evil.png')) {
        return new Response('<svg xmlns="http://www.w3.org/2000/svg"><script>x</script></svg>', {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch,
  };

  const emitted: Array<{ type: string; data: { key: string; mime: string; name?: string } }> = [];
  const tools = createVisionTools({
    dsClient: {
      generate: async () => {
        throw new Error('inline 模式不应调模型');
      },
    },
    dataDir: dir,
    emit: (type, data) => { emitted.push({ type, data }); },
    imagesToContext: true,
    netDeps: mockNetDeps,
  });
  const visionRead = tools.find((t) => t.name === 'vision_read')!;
  const ctx = {
    callId: 'c1',
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
    workspaceRoot: workspace,
  };

  try {
    // 1. 合法公网 PNG URL：inline=true 直接落缓存 + 写 image/attached + 附 images 供 MCP 直传
    const r1 = await visionRead.handler({ paths: ['https://cdn.example.test/ok.png'], inline: true }, ctx);
    assert.equal(r1.isError, undefined);
    assert.equal(fetchCalls, 1);
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0]?.data.mime, 'image/png');
    assert.equal(r1.images?.length, 1);
    assert.equal(r1.images?.[0]?.mimeType, 'image/png');
    assert.equal(r1.images?.[0]?.data, TINY_PNG_BYTES.toString('base64'));

    // 2. 再次读取同一 URL：命中 blobs/images 本地缓存，零次网络请求
    const r2 = await visionRead.handler({ paths: ['https://cdn.example.test/ok.png'], inline: true }, ctx);
    assert.equal(r2.isError, undefined);
    assert.equal(fetchCalls, 1, '二次读取应复用本地缓存不再拉网');
    assert.equal(r2.images?.length, 1);

    // 3. SSRF 拦截：私网/环回地址直接拒掉，绝不发起 fetch
    const rSsrf = await visionRead.handler({ paths: ['http://127.0.0.1:8080/internal.png'], inline: true }, ctx);
    assert.equal(rSsrf.isError, true);
    assert.equal(rSsrf.error?.code, 'SSRF_BLOCKED');
    assert.equal(fetchCalls, 1);

    // 4. 魔数校验：伪装成 PNG 的 SVG 被拒绝
    const rSvg = await visionRead.handler({ paths: ['https://cdn.example.test/evil.png'], inline: true }, ctx);
    assert.equal(rSvg.isError, true);
    assert.equal(rSvg.error?.code, 'UNSUPPORTED_TYPE');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('外部 McpPool 收到 ImageContent 时魔数校验并透传至 ToolHandlerResult.images 且落盘缓存', async () => {
  const dir = makeTempDir('irmia-mcp-img-pass-');
  const serverScript = join(dir, 'mock-img-mcp.mjs');
  writeFileSync(
    serverScript,
    [
      'import readline from "node:readline";',
      `const PNG_B64 = ${JSON.stringify(TINY_PNG_BYTES.toString('base64'))};`,
      `const SVG_B64 = ${JSON.stringify(Buffer.from('<svg></svg>').toString('base64'))};`,
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.id === undefined) return;',
      '  let result = {};',
      '  if (msg.method === "initialize") {',
      '    result = { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "mock-img", version: "1.0.0" } };',
      '  } else if (msg.method === "tools/list") {',
      '    result = { tools: [{ name: "snap", description: "return png and fake svg", inputSchema: { type: "object", properties: {} } }] };',
      '  } else if (msg.method === "tools/call") {',
      '    result = {',
      '      content: [',
      '        { type: "text", text: "截图完成" },',
      '        { type: "image", data: PNG_B64, mimeType: "image/png" },',
      '        { type: "image", data: SVG_B64, mimeType: "image/png" },',
      '      ],',
      '    };',
      '  }',
      '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");',
      '});',
    ].join('\n'),
    'utf8',
  );

  const pool = new McpClientPool({
    servers: [
      {
        name: 'img_ext',
        command: process.execPath,
        args: [serverScript],
        env: {},
        disabled: false,
        tools: {},
      },
    ],
    emit: () => {},
    dataDir: dir,
    rssSample: false,
  });

  try {
    const res = await pool.callTool('img_ext', 'snap', {});
    assert.equal(res.isError, undefined);
    assert.match(res.content, /截图完成/u);
    assert.match(res.content, /已透传图像并缓存至/u);
    assert.match(res.content, /已拒绝透传/u);
    assert.equal(res.images?.length, 1);
    assert.equal(res.images?.[0]?.mimeType, 'image/png');
    assert.equal(res.images?.[0]?.data, TINY_PNG_BYTES.toString('base64'));
  } finally {
    await pool.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
