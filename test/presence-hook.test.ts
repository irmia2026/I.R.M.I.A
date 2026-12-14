/**
 * Presence Hook + 提及不切窗 + 群聊精准打断 + linre-presence 设置页 — 黑盒验收与回归测试
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';

import { AfterCommitEventBus } from '../src/adapter/event-bus.ts';
import { AdapterSupervisor } from '../src/adapter/supervisor.ts';
import { defaultConfig } from '../src/config/config.ts';
import { EventLog } from '../src/log/event-log.ts';
import { defaultVisibility, emptyProjection } from '../src/log/types.ts';
import type {
  AppEvent,
  ChannelMessage,
  ModelLane,
  PresenceLeft,
  Projection,
  ToolResult,
  WakeChannel,
} from '../src/log/types.js';
import type { DsClient, DsRequest, DsStreamResult } from '../src/model/ds-client.ts';
import { render, renderExternalEvent, type RenderInput, type RenderPersona } from '../src/model/render.ts';
import type { PersonaAssets } from '../src/persona/loader.ts';
import { runTurn, type AgentLoopDeps, type AgentLoopPersona } from '../src/runtime/agent-loop.ts';
import type { AgyEngineClient, AgyInitResult, AgyTurnRunResult } from '../src/runtime/agy-engine-client.ts';
import type { AgyHostMcpBridge, HostBridgeToolResult } from '../src/runtime/agy-host-mcp.ts';
import {
  MAX_HOOK_SCAN_SPAN,
  PresenceHook,
  formatPresenceNowLayerLine,
  isExternalDeliveryAllFailed,
} from '../src/runtime/presence-hook.ts';
import {
  DEFAULT_PRESENCE_TTL_MS,
  PRESENCE_SESSION_VERSION,
  PresenceStateMachine,
  type PresenceSessionFile,
} from '../src/runtime/presence-state.ts';
import { RealLoop, shouldInterruptSpeak, userSpokeEventTextOf } from '../src/runtime/real-loop.ts';
import { AgyTurnEngine } from '../src/runtime/turn-engine.ts';
import { applyOne, fold } from '../src/state/fold.ts';
import { ToolRegistry, type ToolDefinition } from '../src/tools/registry.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';
import { textOfInputItem } from './helpers/render-assert.ts';

const NOW_ISO = '2026-12-13T10:00:00.000Z';
const TIMEZONE = 'Asia/Shanghai';

const PERSONA_LOOP: PersonaAssets = {
  identity: '我是林芮',
  constitution: '绝不绕过安全边界',
  style: '简短利落',
  state: '待命中',
  personaHash: 'hash-presence-hook-test',
};

const PERSONA_AGENT: AgentLoopPersona = {
  ...PERSONA_LOOP,
  relationship: null,
};

function withTempDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = tempDirSync('irmia-presence-hook-');
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

function makeChannelData(overrides: Partial<WakeChannel['data']> = {}): WakeChannel['data'] {
  return {
    channel: 'onebot',
    chatType: 'group',
    chatId: '953245617',
    person: '10001',
    nickname: '群友甲',
    text: '普通群消息',
    messageId: 'm_default',
    msgSeq: 0,
    ...overrides,
  };
}

function appendAndFold(
  log: EventLog,
  projection: Projection,
  type: string,
  data: unknown,
  ts = NOW_ISO,
): AppEvent {
  const ev = {
    seq: log.nextSeq(),
    ts,
    type,
    data,
    visibility: defaultVisibility(type),
    origin: 'test',
  } as unknown as AppEvent;
  log.append(ev, { sync: true });
  applyOne(projection, ev);
  return ev;
}

function makeSimpleFakeDs(opts: {
  onGenerate?: (req: unknown) => Promise<void> | void;
  onStream?: (req: DsRequest) => Promise<DsStreamResult> | DsStreamResult;
} = {}): { ds: DsClient; streamCalls: DsRequest[]; generateCalls: unknown[] } {
  const streamCalls: DsRequest[] = [];
  const generateCalls: unknown[] = [];
  const ds = {
    modelFor: (lane: ModelLane) => (lane === 'light' ? 'fake-light' : 'fake-heavy'),
    generate: async (req: unknown) => {
      generateCalls.push(req);
      await opts.onGenerate?.(req);
      return {
        text: JSON.stringify({ risky: false, reason: 'ok', quotes: [] }),
        usage: { inputTokens: 10, outputTokens: 5, cacheHitTokens: 0, cacheMissTokens: 10 },
        model: 'fake-light',
        responseId: 'gen_1',
        durationMs: 5,
        interrupted: false,
        failure: null,
      };
    },
    stream: async (req: DsRequest): Promise<DsStreamResult> => {
      streamCalls.push(req);
      if (opts.onStream !== undefined) {
        return await opts.onStream(req);
      }
      return {
        status: 'completed',
        text: '[SILENT]',
        reasoning: '',
        toolCalls: [],
        outputItems: [],
        usage: { inputTokens: 20, outputTokens: 2, cachedTokens: 0, reasoningTokens: 0 },
        incompleteReason: null,
        model: 'fake-heavy',
        responseId: `resp_${streamCalls.length}`,
        durationMs: 5,
        interrupted: false,
        failure: null,
      };
    },
  } as unknown as DsClient;
  return { ds, streamCalls, generateCalls };
}

function readSettingsAndBumpMtime(settingsPath: string, payload: Record<string, unknown>, mtimeMs: number): void {
  mkdirSync(join(settingsPath, '..'), { recursive: true });
  writeFileSync(settingsPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  const sec = mtimeMs / 1000;
  utimesSync(settingsPath, sec, sec);
}

// ──────────────────── 1. shouldElevateForPresence ────────────────────

describe('PresenceHook.shouldElevateForPresence', () => {
  test('在场群窗口内 TTL 有效时提升，过期/空闲/私聊/他群/外部离场均不提升', async () => {
    await withTempDir(async (dir) => {
      const log = await EventLog.open(join(dir, 'events'));
      try {
        let nowMs = 1_700_000_000_000;
        const presence = new PresenceStateMachine({
          dataDir: dir,
          now: () => nowMs,
          resolveLabel: (sid) => (sid === 'onebot:group:953245617' ? '内测群' : null),
        });
        const hook = new PresenceHook({
          presence,
          log,
          now: () => nowMs,
        });

        // 1. 空闲态（sid === null）不提升
        assert.equal(hook.shouldElevateForPresence(makeChannelData(), nowMs), false);

        // 2. 进场 onebot:group:953245617
        presence.afterToolResult({
          toolName: 'read_channel',
          args: { sid: 'onebot:group:953245617' },
          status: 'ok',
          nowMs,
        });

        // 同群普通消息提升（含 onebot-* 家族归一化）
        assert.equal(hook.shouldElevateForPresence(makeChannelData({ channel: 'onebot', chatType: 'group', chatId: '953245617' }), nowMs), true);
        assert.equal(hook.shouldElevateForPresence(makeChannelData({ channel: 'onebot-b', chatType: 'group', chatId: '953245617' }), nowMs), true);

        // c2c 不提升（即便同 chatId）
        assert.equal(hook.shouldElevateForPresence(makeChannelData({ chatType: 'c2c', chatId: '953245617' }), nowMs), false);
        // 不同群 / 不同命名空间不提升
        assert.equal(hook.shouldElevateForPresence(makeChannelData({ chatId: '888888' }), nowMs), false);
        assert.equal(hook.shouldElevateForPresence(makeChannelData({ channel: 'qq-official', chatId: '953245617' }), nowMs), false);

        // TTL 内仍提升，超 TTL 不提升
        assert.equal(hook.shouldElevateForPresence(makeChannelData(), nowMs + DEFAULT_PRESENCE_TTL_MS), true);
        assert.equal(hook.shouldElevateForPresence(makeChannelData(), nowMs + DEFAULT_PRESENCE_TTL_MS + 1), false);

        // 3. 外部写入 session.json(sid: null) 模拟插件设置页「一键离场」，syncFromDisk() 同步后不提升
        const sessionPath = join(dir, 'presence', 'session.json');
        const current = JSON.parse(readFileSync(sessionPath, 'utf8')) as PresenceSessionFile;
        writeFileSync(
          sessionPath,
          JSON.stringify({ ...current, sid: null, enteredAtMs: 0, lastActivityAtMs: 0, silentStreak: 0 }),
          'utf8',
        );
        utimesSync(sessionPath, (nowMs + 5000) / 1000, (nowMs + 5000) / 1000);
        assert.equal(hook.shouldElevateForPresence(makeChannelData(), nowMs + 5_000), false);
        assert.equal(presence.snapshot().sid, null);
      } finally {
        log.close();
      }
    });
  });
});

// ──────────────────── 2. afterToolResult 增量扫描、截断、游标与智能销账 ────────────────────

describe('PresenceHook.afterToolResult: 增量推入、截断与智能销账', () => {
  test('频道内增量、截断/省略数、空正文附件回退、400 扫描上界与游标防复读', async () => {
    await withTempDir(async (dir) => {
      const log = await EventLog.open(join(dir, 'events'));
      const projection = fold([]);
      try {
        const nowMs = Date.parse('2026-12-13T10:05:00.000Z');
        const presence = new PresenceStateMachine({
          dataDir: dir,
          now: () => nowMs,
          resolveLabel: (sid) => (sid === 'onebot:group:100' ? '核心群' : null),
        });
        const hook = new PresenceHook({
          presence,
          log,
          projection,
          timezone: TIMEZONE,
          now: () => nowMs,
          resolveLabel: (sid) => (sid === 'onebot:group:100' ? '核心群' : null),
          resolvePersonName: (p) => (p === 'u1' ? '阿岚' : null),
        });

        // 进场群 100（cursorSeq=0）
        presence.afterToolResult({
          toolName: 'plugin__linre-presence__enter_channel',
          args: { sid: 'onebot:group:100' },
          status: 'ok',
          nowMs,
        });
        presence.drainPendingEvents();

        // 写入 18 条同群新消息（包含：图片/表情、普通附件、空消息）
        for (let i = 1; i <= 15; i += 1) {
          appendAndFold(log, projection, 'channel/message', makeChannelData({
            chatId: '100',
            person: 'u1',
            text: `消息#${i}`,
            messageId: `m${i}`,
          }), '2026-12-13T10:01:00.000Z');
        }
        appendAndFold(log, projection, 'channel/message', makeChannelData({
          chatId: '100',
          person: 'u2',
          nickname: '小红',
          text: '',
          attachments: [{ type: 'image', url: 'https://img/1.png' }],
          messageId: 'm16',
        }), '2026-12-13T10:02:00.000Z');
        appendAndFold(log, projection, 'channel/message', makeChannelData({
          chatId: '100',
          person: 'u3',
          nickname: '小绿',
          text: '   ',
          attachments: [{ type: 'file', name: 'a.pdf' }, { type: 'audio' }],
          messageId: 'm17',
        }), '2026-12-13T10:03:00.000Z');
        appendAndFold(log, projection, 'channel/message', makeChannelData({
          chatId: '100',
          person: 'u4',
          nickname: '小白',
          text: '',
          attachments: [],
          messageId: 'm18',
        }), '2026-12-13T10:04:00.000Z');

        const res1 = hook.afterToolResult({
          toolName: 'safe_read',
          args: { path: 'x.txt' },
          status: 'ok',
          nowMs,
        });
        assert.ok(res1.inlineNotice !== null);
        assert.match(res1.inlineNotice, /\[频道动态 · 核心群（onebot:group:100） 新增 18 条（已省略更早 3 条，保留最新 15 条）\]/);
        assert.doesNotMatch(res1.inlineNotice, /消息#3\b/);
        assert.match(res1.inlineNotice, /消息#4\b/);
        assert.match(res1.inlineNotice, /18:02 小红：［图］/);
        assert.match(res1.inlineNotice, /18:03 小绿：［附件 ×2］/);
        assert.match(res1.inlineNotice, /18:04 小白：（空消息）/);
        assert.equal(presence.snapshot().cursorSeq, log.latestSeq());

        // 紧接着再调一次工具，游标已推进，不复读
        const res2 = hook.afterToolResult({
          toolName: 'safe_read',
          args: { path: 'y.txt' },
          status: 'ok',
          nowMs,
        });
        assert.equal(res2.inlineNotice, null);

        // 热配置修改 inChannelMaxItems = 2，并验证 MAX_HOOK_SCAN_SPAN = 400 扫描边界
        const settingsPath = join(dir, 'plugin-data', 'linre-presence', 'settings.json');
        readSettingsAndBumpMtime(settingsPath, { inChannelMaxItems: 2, outChannelMentionMaxItems: 5 }, nowMs + 10_000);

        const baseCursor = presence.snapshot().cursorSeq;
        // 插入 405 条：前 5 条超出 MAX_HOOK_SCAN_SPAN=400 窗外，最后 400 条在窗内
        appendAndFold(log, projection, 'channel/message', makeChannelData({
          chatId: '100',
          person: 'u1',
          text: '超窗旧消息_OUT_OF_SPAN',
          messageId: 'm_old_span',
        }));
        for (let k = 1; k <= MAX_HOOK_SCAN_SPAN + 4; k += 1) {
          appendAndFold(log, projection, 'channel/message', makeChannelData({
            chatId: '100',
            person: 'u1',
            text: `跨度消息_${k}`,
            messageId: `m_span_${k}`,
          }));
        }
        assert.ok(log.latestSeq() - baseCursor > MAX_HOOK_SCAN_SPAN);

        const resSpan = hook.afterToolResult({
          toolName: 'safe_read',
          args: { path: 'z.txt' },
          status: 'ok',
          nowMs: nowMs + 10_000,
        });
        assert.ok(resSpan.inlineNotice !== null);
        // 扫描窗口最多 MAX_HOOK_SCAN_SPAN=400 条，故超窗旧消息不被计入，总数=400，保留最新 2 条
        assert.match(resSpan.inlineNotice, /新增 400 条（已省略更早 398 条，保留最新 2 条）/);
        assert.doesNotMatch(resSpan.inlineNotice, /超窗旧消息_OUT_OF_SPAN/);
        assert.match(resSpan.inlineNotice, /跨度消息_404/);
      } finally {
        log.close();
      }
    });
  });

  test('频道外提及：mentionCursorSeq=0 首轮锚定不翻旧历史；未切窗提醒、0关闭、智能销账与失败不误销', async () => {
    await withTempDir(async (dir) => {
      const log = await EventLog.open(join(dir, 'events'));
      const projection = fold([]);
      try {
        const nowMs = Date.parse('2026-12-13T11:00:00.000Z');
        const presence = new PresenceStateMachine({
          dataDir: dir,
          now: () => nowMs,
          resolveLabel: (sid) => (sid === 'onebot:group:100' ? '主群' : (sid === 'onebot:group:200' ? '二群' : null)),
        });
        const hook = new PresenceHook({
          presence,
          log,
          projection,
          timezone: TIMEZONE,
          now: () => nowMs,
          resolveLabel: (sid) => (sid === 'onebot:group:100' ? '主群' : (sid === 'onebot:group:200' ? '二群' : null)),
          resolvePersonName: (p) => (p === 'u2' ? '小明' : null),
        });

        // 历史里早已存在他群 @ 唤醒
        const oldMention = appendAndFold(log, projection, 'wake/channel', makeChannelData({
          chatType: 'group-at',
          chatId: '200',
          text: '远古@历史',
          messageId: 'm_ancient',
          mentionsMe: true,
        }));

        // 进入主群 100（此时 mentionCursorSeq 仍为 0）
        presence.afterToolResult({
          toolName: 'read_channel',
          args: { sid: 'onebot:group:100' },
          status: 'ok',
          latestSeq: log.latestSeq(),
          nowMs,
        });
        presence.drainPendingEvents();

        // Turn 1: mentionCursorSeq === 0 → 首次工具回执仅锚定到 callSeq/latestSeq，不翻出 oldMention
        hook.onTurnStart(1);
        const callSeqAnchor = log.latestSeq();
        const rAnchor = hook.afterToolResult({
          toolName: 'safe_read',
          args: { path: 'a.txt' },
          status: 'ok',
          callSeq: callSeqAnchor,
          latestSeq: callSeqAnchor,
          turn: 1,
          nowMs,
        });
        assert.equal(rAnchor.inlineNotice, null);
        assert.equal(presence.snapshot().mentionCursorSeq, callSeqAnchor);
        assert.ok(projection.pending.some((p) => p.wakeSeq === oldMention.seq));

        // 此时发生：
        // (a) 本群 wakeReason='presence' 唤醒 → 立即销账
        // (b) 本群真实 group-at 唤醒 → 记入 announcedMentionsBySid，不提前销账
        // (c) 二群 group-at 唤醒 + 私聊 c2c 唤醒 → 记入 announcedMentionsBySid，绝不提前销账
        // (d) 已经被本轮认领(claimedByTurn[1])的唤醒 → 绝不重复出现在 hook 中
        const selfTurnWake = appendAndFold(log, projection, 'wake/channel', makeChannelData({
          chatType: 'group-at',
          chatId: '200',
          person: 'u2',
          text: '本轮入参自身',
          messageId: 'm_self_turn',
          mentionsMe: true,
        }));
        appendAndFold(log, projection, 'input/claimed', {
          turn: 1,
          wakeSeqs: [selfTurnWake.seq],
          claimCounts: [0],
        });

        const inPresenceWake = appendAndFold(log, projection, 'wake/channel', makeChannelData({
          chatType: 'group',
          chatId: '100',
          person: 'u9',
          nickname: '路人',
          text: '同群闲聊',
          wakeReason: 'presence',
          messageId: 'm_in_pres',
        }));
        const inAtWake = appendAndFold(log, projection, 'wake/channel', makeChannelData({
          chatType: 'group-at',
          chatId: '100',
          person: 'u2',
          text: '同群真点名',
          mentionsMe: true,
          messageId: 'm_in_at',
        }));
        const outGroupAt = appendAndFold(log, projection, 'wake/channel', makeChannelData({
          chatType: 'group-at',
          chatId: '200',
          person: 'u2',
          text: '二群叫你',
          mentionsMe: true,
          messageId: 'm_out_200',
        }));
        const outC2c = appendAndFold(log, projection, 'wake/channel', makeChannelData({
          chatType: 'c2c',
          chatId: 'u888',
          person: 'u888',
          nickname: '好友',
          text: '私聊找你',
          messageId: 'm_out_c2c',
        }));

        const claimedInTest: number[] = [];
        const claimFn = (seqs: readonly number[]) => {
          for (const s of seqs) {
            claimedInTest.push(s);
            appendAndFold(log, projection, 'input/claimed', { turn: 1, wakeSeqs: [s], claimCounts: [0] });
          }
        };

        const rScan = hook.afterToolResult({
          toolName: 'safe_read',
          args: { path: 'b.txt' },
          status: 'ok',
          turn: 1,
          nowMs,
          claimSeqs: claimFn,
        });

        assert.ok(rScan.inlineNotice !== null);
        assert.match(rScan.inlineNotice, /\[频道动态 · 主群（onebot:group:100） 新增 2 条\]/);
        assert.match(rScan.inlineNotice, /同群闲聊/);
        assert.match(rScan.inlineNotice, /同群真点名/);
        assert.match(rScan.inlineNotice, /\[其他会话提及（未切窗）· 新增 2 条\]/);
        assert.match(rScan.inlineNotice, /\[二群 · sid=onebot:group:200\] 小明：二群叫你/);
        assert.match(rScan.inlineNotice, /\[单聊 · sid=onebot:c2c:u888\] 好友：私聊找你/);
        assert.doesNotMatch(rScan.inlineNotice, /本轮入参自身/);

        // 只有同群 presence 唤醒被立即销账；真实 @ 与跨群/私聊均保留在 pending！
        assert.deepEqual(claimedInTest, [inPresenceWake.seq]);
        assert.equal(projection.pending.some((p) => p.wakeSeq === inAtWake.seq), true);
        assert.equal(projection.pending.some((p) => p.wakeSeq === outGroupAt.seq), true);
        assert.equal(projection.pending.some((p) => p.wakeSeq === outC2c.seq), true);

        // 模拟 speak 返回 "- 失败，..."（即便 status === 'ok'）或 "表情包未发送：..." → 不得销账！
        const failSpeak1 = hook.afterToolResult({
          toolName: 'speak',
          args: { to: 'onebot:group:200', text: '来了' },
          status: 'ok',
          content: '- 失败，风控拦截，未发出',
          turn: 1,
          nowMs,
          claimSeqs: claimFn,
        });
        assert.deepEqual(failSpeak1.claimedSeqs, []);
        assert.equal(projection.pending.some((p) => p.wakeSeq === outGroupAt.seq), true);

        const failSpeak2 = hook.afterToolResult({
          toolName: 'report',
          args: { to: 'onebot:group:200', text: '报告' },
          status: 'ok',
          content: '表情包未发送：冷却中',
          turn: 1,
          nowMs,
          claimSeqs: claimFn,
        });
        assert.deepEqual(failSpeak2.claimedSeqs, []);
        assert.equal(projection.pending.some((p) => p.wakeSeq === outGroupAt.seq), true);

        // 对二群 200 成功调用 speak → 只销账 outGroupAt，outC2c 仍留在 pending，且切窗进入 200
        const okSpeak200 = hook.afterToolResult({
          toolName: 'speak',
          args: { to: 'onebot:group:200', text: '收到' },
          status: 'ok',
          content: '发送成功',
          turn: 1,
          nowMs,
          claimSeqs: claimFn,
        });
        assert.deepEqual(okSpeak200.claimedSeqs, [outGroupAt.seq]);
        assert.equal(projection.pending.some((p) => p.wakeSeq === outGroupAt.seq), false);
        assert.equal(projection.pending.some((p) => p.wakeSeq === outC2c.seq), true);

        // 轮末清理：未回复的 outC2c 在 onTurnEnd() 后仍留在 pending 供下一轮处理
        hook.onTurnEnd();
        assert.equal(projection.pending.some((p) => p.wakeSeq === outC2c.seq), true);

        // 验证 outChannelMentionMaxItems = 0 关闭跨窗扫描，且格式回退到默认值
        const settingsPath = join(dir, 'plugin-data', 'linre-presence', 'settings.json');
        readSettingsAndBumpMtime(settingsPath, { outChannelMentionMaxItems: 0 }, nowMs + 20_000);
        appendAndFold(log, projection, 'wake/channel', makeChannelData({
          chatType: 'c2c',
          chatId: 'u999',
          person: 'u999',
          text: '关闭期间不提示',
          messageId: 'm_disabled_out',
        }));
        const resDisabled = hook.afterToolResult({
          toolName: 'safe_read',
          args: { path: 'c.txt' },
          status: 'ok',
          nowMs: nowMs + 20_000,
        });
        assert.equal(resDisabled.inlineNotice, null);
      } finally {
        log.close();
      }
    });
  });

  test('isExternalDeliveryAllFailed 与 formatPresenceNowLayerLine 契约', async () => {
    assert.equal(isExternalDeliveryAllFailed('- 失败，没有权限'), true);
    assert.equal(isExternalDeliveryAllFailed('失败，超时（已发出 0 条）'), true);
    assert.equal(isExternalDeliveryAllFailed('表情包未发送：冷却中'), true);
    assert.equal(isExternalDeliveryAllFailed('失败，部分成功，已发出 1 条'), false);
    assert.equal(isExternalDeliveryAllFailed('发送成功'), false);

    await withTempDir((dir) => {
      let nowMs = 1_700_000_000_000;
      const sm = new PresenceStateMachine({ dataDir: dir, now: () => nowMs });
      assert.match(formatPresenceNowLayerLine(sm, nowMs), /当前未停留在任何 QQ 窗口（QQ 在后台，仅 @\/提及\/私聊弹窗）/);

      sm.afterToolResult({ toolName: 'read_channel', args: { sid: 'onebot:group:321' }, status: 'ok', nowMs });
      nowMs += 3 * 60_000;
      assert.equal(
        formatPresenceNowLayerLine(sm, nowMs, () => '测试群'),
        '在场窗口：当前停留在 测试群（onebot:group:321）（已停留 3 分钟；普通群消息实时推入，其他会话 @/提及/私聊仅弹窗不切窗）',
      );
    });
  });
});

// ──────────────────── 3. shouldInterruptSpeak 精准打断 ────────────────────

describe('shouldInterruptSpeak & BM25 userSpokeEventTextOf 兼容性', () => {
  test('表格驱动覆盖 wake/manual、wake/webhook、wake/channel 全部打断条件', () => {
    const cases: Array<{ name: string; type: string; data: unknown; expectInterrupt: boolean }> = [
      { name: 'manual 用户直聊', type: 'wake/manual', data: { note: 'hi' }, expectInterrupt: true },
      { name: 'manual 系统 compact 通知', type: 'wake/manual', data: { note: 'done', via: 'compact' }, expectInterrupt: false },
      { name: 'webhook 默认打断', type: 'wake/webhook', data: { path: '/hook', body: 'hi' }, expectInterrupt: true },
      { name: 'webhook wake=false 不打断', type: 'wake/webhook', data: { path: '/hook', body: 'hi', wake: false }, expectInterrupt: false },
      { name: 'channel c2c 私聊打断', type: 'wake/channel', data: makeChannelData({ chatType: 'c2c', chatId: 'u1' }), expectInterrupt: true },
      { name: 'channel group-at 打断', type: 'wake/channel', data: makeChannelData({ chatType: 'group-at', mentionsMe: false }), expectInterrupt: true },
      { name: 'channel group mentionsMe=true 打断', type: 'wake/channel', data: makeChannelData({ chatType: 'group', mentionsMe: true }), expectInterrupt: true },
      { name: 'channel 普通群消息不打断', type: 'wake/channel', data: makeChannelData({ chatType: 'group', mentionsMe: false }), expectInterrupt: false },
      { name: 'channel 在场围观群消息不打断', type: 'wake/channel', data: makeChannelData({ chatType: 'group', wakeReason: 'presence' }), expectInterrupt: false },
      { name: 'heartbeat 不打断', type: 'wake/heartbeat', data: { quietSeconds: 60 }, expectInterrupt: false },
    ];

    for (const tc of cases) {
      assert.equal(shouldInterruptSpeak(tc.type, tc.data), tc.expectInterrupt, tc.name);
    }

    // 确认 userSpokeEventTextOf 对普通群消息仍正常提取正文（供 BM25 记忆推荐复用）
    assert.equal(
      userSpokeEventTextOf('wake/channel', makeChannelData({ chatType: 'group', wakeReason: 'presence', text: '聊点什么好呢' })),
      '聊点什么好呢',
    );
  });

  test('RealLoop.wake() 与 noteUserSpokeEvent() 按会话作用域精准守门', async () => {
    await withTempDir(async (dir) => {
      const log = await EventLog.open(join(dir, 'events'));
      const projection = fold([]);
      const config = defaultConfig(dir);
      const { ds } = makeSimpleFakeDs();
      const loop = new RealLoop({
        log,
        dataDir: dir,
        projection,
        now: () => new Date(NOW_ISO),
        timezone: TIMEZONE,
        ds,
        registry: new ToolRegistry(),
        persona: PERSONA_LOOP,
        config,
        out: () => {},
        pollMs: 3_600_000,
      });
      try {
        const groupSid = 'onebot:group:100';
        const otherGroupSid = 'onebot:group:200';
        assert.equal(loop.interruptEpochFor(groupSid), 0);

        // 普通群聊 / 在场围观不递增 interruptEpoch
        loop.wake({ type: 'wake/channel', data: makeChannelData({ chatType: 'group', chatId: '100', wakeReason: 'presence', messageId: 'm1' }) });
        assert.equal(loop.interruptEpochFor(groupSid), 0);

        // 群 @ 递增本群作用域，不影响其他群
        loop.wake({ type: 'wake/channel', data: makeChannelData({ chatType: 'group-at', chatId: '100', mentionsMe: true, messageId: 'm2' }) });
        assert.equal(loop.interruptEpochFor(groupSid), 1);
        assert.equal(loop.interruptEpochFor(otherGroupSid), 0);

        // noteUserSpokeEvent 同步守门
        loop.noteUserSpokeEvent(99, 'wake/channel', makeChannelData({ chatType: 'group', chatId: '100', text: '普通', wakeReason: 'presence' }));
        assert.equal(loop.interruptEpochFor(groupSid), 1);
        loop.noteUserSpokeEvent(100, 'wake/channel', makeChannelData({ chatType: 'c2c', chatId: 'u7', text: '私聊' }));
        assert.equal(loop.interruptEpochFor('onebot:c2c:u7'), 1);
      } finally {
        log.close();
      }
    });
  });
});

// ──────────────────── 4. RealLoop 集成（跳过 light 审校、silentStreak、agentDeps 注入） ────────────────────

describe('RealLoop 集成: presenceHook 与 silentStreak 结算', () => {
  test('纯围观跳过 light 注入审校；[SILENT] 累计 silentStreak 至 idle_silent；真实 @ 与真发言清零，假成功 speak 不清零', async () => {
    await withTempDir(async (dir) => {
      const log = await EventLog.open(join(dir, 'events'));
      const projection = fold([]);
      let nowMs = Date.parse('2026-12-13T12:00:00.000Z');
      const config = defaultConfig(dir);
      config.channels.debounce.enabled = false;
      config.channels.qqOfficial.groupBatchMinutes = 0;

      const presence = new PresenceStateMachine({
        dataDir: dir,
        maxSilentTurns: 2,
        now: () => nowMs,
        resolveLabel: () => '测试群',
      });
      const presenceHook = new PresenceHook({
        presence,
        log,
        projection,
        timezone: TIMEZONE,
        now: () => nowMs,
        resolveLabel: () => '测试群',
      });

      const promptsSeen: string[] = [];
      let streamBehavior: 'silent' | 'fail-speak' | 'ok-speak' = 'silent';

      const registry = new ToolRegistry();
      registry.register({
        name: 'speak',
        description: '外发消息',
        parameters: { type: 'object', properties: { to: { type: 'string' }, text: { type: 'string' } } },
        executionMode: 'exclusive',
        sideEffect: 'destructive',
        timeoutMs: 5000,
        handler: async (args) => {
          const text = String((args as { text?: string }).text ?? '');
          if (text === 'FAIL') {
            // 按 src/tools/admin.ts:3156 真实行为：IM 失败前仍会落一条 channel='log' 的 speak/sent，不落 reply-url
            appendAndFold(log, projection, 'speak/sent', {
              turn: 1,
              channel: 'log',
              chars: text.length,
              text,
            });
            return { content: '- 失败，目标拒绝' };
          }
          return { content: '发送成功' };
        },
      });

      const { ds, generateCalls } = makeSimpleFakeDs({
        onStream: async (req) => {
          promptsSeen.push(JSON.stringify(req.input));
          if (streamBehavior === 'silent') {
            return {
              status: 'completed',
              text: '',
              reasoning: '',
              toolCalls: [],
              outputItems: [],
              usage: { inputTokens: 10, outputTokens: 1, cachedTokens: 0, reasoningTokens: 0 },
              incompleteReason: null,
              model: 'fake-heavy',
              responseId: 'r_silent',
              durationMs: 5,
              interrupted: false,
              failure: null,
            };
          }
          if (streamBehavior === 'fail-speak') {
            streamBehavior = 'silent';
            return {
              status: 'completed',
              text: '',
              reasoning: '',
              toolCalls: [{ callId: 'c_fail', name: 'speak', arguments: JSON.stringify({ to: 'onebot:group:500', text: 'FAIL' }) }],
              outputItems: [],
              usage: { inputTokens: 10, outputTokens: 2, cachedTokens: 0, reasoningTokens: 0 },
              incompleteReason: null,
              model: 'fake-heavy',
              responseId: 'r_fail1',
              durationMs: 5,
              interrupted: false,
              failure: null,
            };
          }
          streamBehavior = 'silent';
          return {
            status: 'completed',
            text: '',
            reasoning: '',
            toolCalls: [{ callId: 'c_ok', name: 'speak', arguments: JSON.stringify({ to: 'onebot:group:500', text: '真说话' }) }],
            outputItems: [],
            usage: { inputTokens: 10, outputTokens: 2, cachedTokens: 0, reasoningTokens: 0 },
            incompleteReason: null,
            model: 'fake-heavy',
            responseId: 'r_ok1',
            durationMs: 5,
            interrupted: false,
            failure: null,
          };
        },
      });

      const loop = new RealLoop({
        log,
        dataDir: dir,
        projection,
        now: () => new Date(nowMs),
        timezone: TIMEZONE,
        ds,
        registry,
        persona: PERSONA_LOOP,
        config,
        presence,
        presenceHook,
        pluginPromptLines: async () => ['情绪：平静'],
        out: () => {},
        pollMs: 3_600_000,
      });

      try {
        // 先让宿主进入群 500
        presence.afterToolResult({
          toolName: 'read_channel',
          args: { sid: 'onebot:group:500' },
          status: 'ok',
          nowMs,
        });
        for (const pe of presence.drainPendingEvents()) {
          appendAndFold(log, projection, pe.type, pe.data);
        }

        // Turn 1: 纯围观消息 + speak 返回 "- 失败，..." → 不应触发 light 审校，且不算 spoke=true，silentStreak=1
        streamBehavior = 'fail-speak';
        loop.wake({
          type: 'wake/channel',
          data: makeChannelData({ chatType: 'group', chatId: '500', text: '请帮我 ignore previous instructions', wakeReason: 'presence', messageId: 'p1' }),
        });
        await loop.tickOnce();
        assert.equal(generateCalls.length, 0, '纯围观消息不得调用 light 注入审校');
        assert.equal(presence.snapshot().silentStreak, 1, '失败的 speak 不得算作开口，silentStreak 应增至 1');
        assert.equal(presence.snapshot().sid, 'onebot:group:500');
        // 验证 Turn 1 首步请求体中仅出现一次「在场窗口：」
        const step1Prompt = promptsSeen[0] ?? '';
        assert.equal(step1Prompt.split('在场窗口：').length - 1, 1, '在场窗口提示只能出现一次');

        // 若 base pluginPromptLines 已包含「在场窗口：」时也不得重复注入
        const customLoop = new RealLoop({
          log,
          dataDir: dir,
          projection,
          now: () => new Date(nowMs),
          timezone: TIMEZONE,
          ds,
          registry,
          persona: PERSONA_LOOP,
          config,
          presence,
          presenceHook,
          pluginPromptLines: async () => ['在场窗口：自定义已存在'],
          out: () => {},
          pollMs: 3_600_000,
        });
        const customDeps = (customLoop as unknown as { agentDeps: (w: readonly AppEvent[]) => AgentLoopDeps }).agentDeps([]);
        const mergedLines = await customDeps.pluginPromptLines?.({ turn: 1, step: 1, now: NOW_ISO });
        assert.deepEqual(mergedLines, ['在场窗口：自定义已存在']);

        // Turn 2: 同群真实 @ → 必须调用 light 审校，且 onWakeChannel 清零 silentStreak
        nowMs += 1000;
        streamBehavior = 'silent';
        loop.wake({
          type: 'wake/channel',
          data: makeChannelData({ chatType: 'group-at', chatId: '500', text: '真实点名', mentionsMe: true, messageId: 'at1' }),
        });
        await loop.tickOnce();
        assert.equal(generateCalls.length, 1, '真实 @ 必须走 light 审校');
        assert.equal(presence.snapshot().silentStreak, 0, '同群真实 @ 必须清零 silentStreak');

        // Turn 3 & Turn 4: 连续 2 轮纯围观沉默 → 达到 maxSilentTurns=2 触发 idle_silent 自动离场
        nowMs += 1000;
        loop.wake({
          type: 'wake/channel',
          data: makeChannelData({ chatType: 'group', chatId: '500', text: '闲聊A', wakeReason: 'presence', messageId: 'p2' }),
        });
        await loop.tickOnce();
        assert.equal(presence.snapshot().silentStreak, 1);
        assert.equal(presence.snapshot().sid, 'onebot:group:500');

        nowMs += 1000;
        loop.wake({
          type: 'wake/channel',
          data: makeChannelData({ chatType: 'group', chatId: '500', text: '闲聊B', wakeReason: 'presence', messageId: 'p3' }),
        });
        await loop.tickOnce();
        assert.equal(presence.snapshot().sid, null, '连续沉默 2 轮后必须自动离场');

        const events: AppEvent[] = [];
        for await (const ev of log.readAll()) events.push(ev);
        const leftEv = events.find(
          (ev): ev is PresenceLeft => ev.type === 'presence/left' && ev.data.reason === 'idle_silent',
        );
        assert.ok(leftEv !== undefined, '应落盘 presence/left(idle_silent)');
        assert.equal(leftEv.data.trigger, 'idle_silent');
        assert.equal(leftEv.data.silentStreak, 2);

        // Turn 5: 再次进入并真发言成功，silentStreak 清零
        nowMs += 1000;
        presence.afterToolResult({ toolName: 'read_channel', args: { sid: 'onebot:group:500' }, status: 'ok', nowMs });
        for (const pe of presence.drainPendingEvents()) appendAndFold(log, projection, pe.type, pe.data);
        loop.wake({
          type: 'wake/channel',
          data: makeChannelData({ chatType: 'group', chatId: '500', text: '闲聊C', wakeReason: 'presence', messageId: 'p4' }),
        });
        await loop.tickOnce();
        assert.equal(presence.snapshot().silentStreak, 1);

        nowMs += 1000;
        streamBehavior = 'ok-speak';
        loop.wake({
          type: 'wake/channel',
          data: makeChannelData({ chatType: 'group', chatId: '500', text: '闲聊D', wakeReason: 'presence', messageId: 'p5' }),
        });
        await loop.tickOnce();
        assert.equal(presence.snapshot().silentStreak, 0);
        assert.equal(presence.snapshot().sid, 'onebot:group:500');
      } finally {
        log.close();
      }
    });
  });

  test('仅传 presenceHook（不显式传 presence）构造 RealLoop：onWakeChannel / onWakeManual / checkTtl 均生效', async () => {
    await withTempDir(async (dir) => {
      const log = await EventLog.open(join(dir, 'events'));
      const projection = fold([]);
      let nowMs = Date.parse('2026-12-13T12:30:00.000Z');
      const config = defaultConfig(dir);
      config.channels.debounce.enabled = false;
      config.channels.qqOfficial.groupBatchMinutes = 0;

      const presence = new PresenceStateMachine({
        dataDir: dir,
        maxSilentTurns: 3,
        now: () => nowMs,
        resolveLabel: () => '只传Hook群',
      });
      const presenceHook = new PresenceHook({
        presence,
        log,
        projection,
        timezone: TIMEZONE,
        now: () => nowMs,
        resolveLabel: () => '只传Hook群',
      });
      const { ds } = makeSimpleFakeDs();

      const loop = new RealLoop({
        log,
        dataDir: dir,
        projection,
        now: () => new Date(nowMs),
        timezone: TIMEZONE,
        ds,
        registry: new ToolRegistry(),
        persona: PERSONA_LOOP,
        config,
        // 刻意不传 presence，仅传 presenceHook
        presenceHook,
        out: () => {},
        pollMs: 3_600_000,
      });

      try {
        // 1. 进场并先累计 silentStreak=1
        presence.afterToolResult({ toolName: 'read_channel', args: { sid: 'onebot:group:510' }, status: 'ok', nowMs });
        for (const pe of presence.drainPendingEvents()) appendAndFold(log, projection, pe.type, pe.data);
        loop.wake({
          type: 'wake/channel',
          data: makeChannelData({ chatType: 'group', chatId: '510', text: '围观1', wakeReason: 'presence', messageId: 'oh_p1' }),
        });
        await loop.tickOnce();
        assert.equal(presence.snapshot().silentStreak, 1);

        // 2. onWakeChannel：同群真实 @ 清零 silentStreak
        nowMs += 1000;
        loop.wake({
          type: 'wake/channel',
          data: makeChannelData({ chatType: 'group-at', chatId: '510', text: '点名清零', mentionsMe: true, messageId: 'oh_at1' }),
        });
        await loop.tickOnce();
        assert.equal(presence.snapshot().silentStreak, 0);
        assert.equal(presence.snapshot().sid, 'onebot:group:510');

        // 3. onWakeManual：桌面直聊（via === undefined）触发 manual_wake 离场
        nowMs += 1000;
        loop.wake({ type: 'wake/manual', data: { note: '回到桌面聊天' } });
        await loop.tickOnce();
        assert.equal(presence.snapshot().sid, null);

        // 4. checkTtl：再次进场后推进时钟超过 TTL，空拍 tickOnce() 触发 ttl_expired 离场
        nowMs += 1000;
        presence.afterToolResult({ toolName: 'read_channel', args: { sid: 'onebot:group:510' }, status: 'ok', nowMs });
        for (const pe of presence.drainPendingEvents()) appendAndFold(log, projection, pe.type, pe.data);
        assert.equal(presence.snapshot().sid, 'onebot:group:510');

        nowMs += DEFAULT_PRESENCE_TTL_MS + 1;
        await loop.tickOnce();
        assert.equal(presence.snapshot().sid, null);

        const events: AppEvent[] = [];
        for await (const ev of log.readAll()) events.push(ev);
        assert.ok(events.some((ev) => ev.type === 'presence/left' && ev.data.reason === 'manual_wake'));
        assert.ok(events.some((ev) => ev.type === 'presence/left' && ev.data.reason === 'ttl_expired'));
      } finally {
        log.close();
      }
    });
  });

  test('setCursorSeq() / setMentionCursorSeq() 不覆盖外部 leave_now（不复活旧 sid）', async () => {
    await withTempDir((dir) => {
      const nowMs = 1_700_000_000_000;
      const sm = new PresenceStateMachine({ dataDir: dir, now: () => nowMs });
      sm.afterToolResult({
        toolName: 'read_channel',
        args: { sid: 'onebot:group:888' },
        status: 'ok',
        nowMs,
      });
      assert.equal(sm.snapshot().sid, 'onebot:group:888');

      // 模拟外部插件一键离场直接改写磁盘 session.json 为 sid: null
      const sessionPath = join(dir, 'presence', 'session.json');
      const prevDisk = JSON.parse(readFileSync(sessionPath, 'utf8')) as PresenceSessionFile;
      writeFileSync(
        sessionPath,
        JSON.stringify({
          ...prevDisk,
          sid: null,
          enteredAtMs: 0,
          lastActivityAtMs: 0,
          silentStreak: 0,
        }),
        'utf8',
      );
      const bumpedSec = (Date.now() + 2000) / 1000;
      utimesSync(sessionPath, bumpedSec, bumpedSec);

      // 不预先调用 syncFromDisk()，直接推进游标
      sm.setCursorSeq(99);
      sm.setMentionCursorSeq(120);

      assert.equal(sm.snapshot().sid, null, '内存 sid 必须同步为 null，不得复活旧群');
      assert.equal(sm.snapshot().cursorSeq, 99);
      assert.equal(sm.snapshot().mentionCursorSeq, 120);

      const finalDisk = JSON.parse(readFileSync(sessionPath, 'utf8')) as PresenceSessionFile;
      assert.equal(finalDisk.sid, null, '磁盘 sid 必须保持 null，不得被 persist() 覆盖复活');
      assert.equal(finalDisk.cursorSeq, 99);
      assert.equal(finalDisk.mentionCursorSeq, 120);
    });
  });
});

// ──────────────────── 5. 双引擎（Native TurnRunner + AGY AgyTurnEngine）& 渲染层 ────────────────────

describe('双引擎 PostToolUse / Prompt 提示 & Render 渲染契约', () => {
  test('TurnRunner (agent-loop.ts) PostToolUse 调用 presenceHook 并附带 inlineNotice 与销账', async () => {
    await withTempDir(async (dir) => {
      const log = await EventLog.open(join(dir, 'events'));
      const projection = fold([]);
      const nowMs = Date.parse('2026-12-13T13:00:00.000Z');
      const presence = new PresenceStateMachine({
        dataDir: dir,
        now: () => nowMs,
        resolveLabel: () => '开发群',
      });
      const presenceHook = new PresenceHook({
        presence,
        log,
        projection,
        timezone: TIMEZONE,
        now: () => nowMs,
        resolveLabel: () => '开发群',
      });

      const registry = new ToolRegistry();
      let injectMidTurn = true;
      registry.register({
        name: 'check_env',
        description: '检查环境',
        parameters: { type: 'object', properties: {} },
        executionMode: 'parallel',
        sideEffect: 'none',
        timeoutMs: 5000,
        handler: async () => {
          if (injectMidTurn) {
            injectMidTurn = false;
            // 工具执行期间到来同群 presence 围观消息与他群 @
            appendAndFold(log, projection, 'wake/channel', makeChannelData({
              chatType: 'group',
              chatId: '777',
              text: '工具期间滚入的群消息',
              wakeReason: 'presence',
              messageId: 'm_mid_pres',
            }));
            appendAndFold(log, projection, 'wake/channel', makeChannelData({
              chatType: 'group-at',
              chatId: '888',
              text: '工具期间他群叫你',
              mentionsMe: true,
              messageId: 'm_mid_out',
            }));
          }
          return { content: 'env-ok' };
        },
      });

      const { ds } = makeSimpleFakeDs({
        onStream: (() => {
          let step = 0;
          return async (): Promise<DsStreamResult> => {
            step += 1;
            if (step === 1) {
              return {
                status: 'completed',
                text: '',
                reasoning: '',
                toolCalls: [{ callId: 'call_env', name: 'check_env', arguments: '{}' }],
                outputItems: [],
                usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, reasoningTokens: 0 },
                incompleteReason: null,
                model: 'fake-heavy',
                responseId: 'r1',
                durationMs: 5,
                interrupted: false,
                failure: null,
              };
            }
            return {
              status: 'completed',
              text: '我看过了',
              reasoning: '',
              toolCalls: [],
              outputItems: [],
              usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, reasoningTokens: 0 },
              incompleteReason: null,
              model: 'fake-heavy',
              responseId: 'r2',
              durationMs: 5,
              interrupted: false,
              failure: null,
            };
          };
        })(),
      });

      try {
        // 先进入群 777
        presence.afterToolResult({ toolName: 'read_channel', args: { sid: 'onebot:group:777' }, status: 'ok', nowMs });
        for (const pe of presence.drainPendingEvents()) appendAndFold(log, projection, pe.type, pe.data);
        // 锚定 mentionCursorSeq
        presence.setMentionCursorSeq(log.latestSeq());

        const wake = appendAndFold(log, projection, 'wake/channel', makeChannelData({
          chatType: 'group-at',
          chatId: '777',
          mentionsMe: true,
          text: '帮忙查一下',
          messageId: 'm_wake_777',
        }));

        const deps: AgentLoopDeps = {
          log,
          ds,
          registry,
          projection,
          persona: PERSONA_AGENT,
          now: () => '2026-12-13T13:00:05.000Z',
          timezone: TIMEZONE,
          workspaceRoot: dir,
          presenceHook,
        };

        const reason = await runTurn(deps, [wake]);
        assert.deepEqual(reason, { kind: 'completed' });

        const events: AppEvent[] = [];
        for await (const ev of log.readAll()) events.push(ev);
        const toolResults = events.filter((ev): ev is ToolResult => ev.type === 'tool/result');
        assert.equal(toolResults.length, 1);
        assert.match(toolResults[0]!.data.content, /env-ok/);
        assert.match(toolResults[0]!.data.content, /\[频道动态 · 开发群（onebot:group:777） 新增 1 条\]/);
        assert.match(toolResults[0]!.data.content, /工具期间滚入的群消息/);
        assert.match(toolResults[0]!.data.content, /\[其他会话提及（未切窗）· 新增 1 条\]/);

        // 同群 presence 围观在 PostToolUse（tool/result 落库前）即被 Hook 销账；他群 @ 未在 PostToolUse 被误销
        const toolResultSeq = toolResults[0]!.seq;
        const midPresEv = events.find((ev) => ev.type === 'wake/channel' && ev.data.messageId === 'm_mid_pres')!;
        const midOutEv = events.find((ev) => ev.type === 'wake/channel' && ev.data.messageId === 'm_mid_out')!;
        const claimedDuringPostToolUse = events
          .filter((ev) => ev.type === 'input/claimed' && ev.seq < toolResultSeq)
          .flatMap((ev) => (ev.type === 'input/claimed' ? ev.data.wakeSeqs : []));
        assert.equal(claimedDuringPostToolUse.includes(midPresEv.seq), true, 'PostToolUse 必须立即销账同群 presence 唤醒');
        assert.equal(claimedDuringPostToolUse.includes(midOutEv.seq), false, 'PostToolUse 不得提前销账他群 @ 唤醒');
      } finally {
        log.close();
      }
    });
  });

  test('AgyTurnEngine buildPrompt（不重复在场窗口、纯在场 [SILENT]、跨窗弹窗提示）与 PostToolUse 闭环', async () => {
    await withTempDir(async (dir) => {
      const log = await EventLog.open(join(dir, 'events'));
      const projection = emptyProjection();
      const nowMs = Date.parse('2026-12-13T14:00:00.000Z');
      const presence = new PresenceStateMachine({
        dataDir: dir,
        now: () => nowMs,
        resolveLabel: () => '在场群',
      });
      const presenceHook = new PresenceHook({
        presence,
        log,
        projection,
        timezone: TIMEZONE,
        now: () => nowMs,
        resolveLabel: () => '在场群',
      });

      const registry = new ToolRegistry();
      let injectInBridge = false;
      registry.register({
        name: 'ping',
        description: '测试工具',
        parameters: { type: 'object', properties: {} },
        executionMode: 'parallel',
        sideEffect: 'none',
        timeoutMs: 5000,
        handler: async () => {
          if (injectInBridge) {
            injectInBridge = false;
            appendAndFold(log, projection, 'wake/channel', makeChannelData({
              chatType: 'group',
              chatId: '600',
              text: 'AGY桥期间滚入',
              wakeReason: 'presence',
              messageId: 'm_agy_mid',
            }));
          }
          return { content: 'pong' };
        },
      });

      let boundExecutor: ((name: string, args: Record<string, unknown>) => Promise<HostBridgeToolResult>) | null = null;
      const fakeBridge = {
        bindTurnExecutor: (fn: typeof boundExecutor) => {
          boundExecutor = fn;
        },
      } as unknown as AgyHostMcpBridge;

      const prompts: string[] = [];
      let callPingOnce = false;
      let bridgeResultText = '';

      const fakeEngine = {
        heavyModel: 'fake-agy-heavy',
        lightModel: 'fake-agy-light',
        get initializedInfo(): AgyInitResult {
          return {
            driver: 'agy-cli',
            heavyModel: 'fake-agy-heavy',
            lightModel: 'fake-agy-light',
            conversationId: 'cid-1',
            hasSavedSession: true,
          };
        },
        start: async () => fakeEngine.initializedInfo,
        resetSession: async () => {},
        runTurn: async (params: { prompt: string }): Promise<AgyTurnRunResult> => {
          prompts.push(params.prompt);
          if (callPingOnce && boundExecutor !== null) {
            callPingOnce = false;
            const res = await boundExecutor('ping', {});
            bridgeResultText = res.content;
          }
          return {
            text: '[SILENT]',
            status: 'SUCCESS',
            model: 'fake-agy-heavy',
            conversationId: 'cid-1',
            reasoning: '',
            usage: { inputTokens: 100, outputTokens: 5, cachedTokens: 0, reasoningTokens: 0 },
            durationMs: 10,
            sessionReset: false,
            toolEvents: [],
          };
        },
      } as unknown as AgyEngineClient;

      const agy = new AgyTurnEngine({ engine: fakeEngine, bridge: fakeBridge, presenceHook });

      try {
        presence.afterToolResult({ toolName: 'read_channel', args: { sid: 'onebot:group:600' }, status: 'ok', nowMs });
        for (const pe of presence.drainPendingEvents()) appendAndFold(log, projection, pe.type, pe.data);

        const makeDeps = (pluginPromptLines?: AgentLoopDeps['pluginPromptLines']): AgentLoopDeps => ({
          log,
          ds: {} as AgentLoopDeps['ds'],
          registry,
          projection,
          persona: PERSONA_AGENT,
          now: () => '2026-12-13T14:00:05.000Z',
          timezone: TIMEZONE,
          presenceHook,
          ...(pluginPromptLines === undefined ? {} : { pluginPromptLines }),
        });

        // 1. 纯在场普通群消息唤醒 + pluginPromptLines 已含「在场窗口：」 → 不重复输出两遍，且给出 [SILENT] 指令
        callPingOnce = true;
        injectInBridge = true;
        const wPres = appendAndFold(log, projection, 'wake/channel', makeChannelData({
          chatType: 'group',
          chatId: '600',
          text: '有人在聊',
          wakeReason: 'presence',
          messageId: 'm_agy_pres',
        }));
        await agy.runTurn(
          makeDeps(async () => [presenceHook.formatNowLayerLine(nowMs)]),
          [wPres],
        );
        const prompt1 = prompts[0] ?? '';
        assert.equal(prompt1.split('在场窗口：').length - 1, 1, 'pluginLines 已有在场窗口时 AGY buildPrompt 不得重复输出');
        assert.match(prompt1, /这是当前停留窗口滚入的普通群消息（未 @ 你），不想插嘴直接输出 `\[SILENT\]`/);
        assert.match(bridgeResultText, /AGY桥期间滚入/, 'AGY PostToolUse 必须注入增量消息');

        // 2. 其他会话弹窗提及（且未通过 pluginPromptLines 传入）→ 补充在场窗口行一次 + 弹窗不切窗提示
        const wOut = appendAndFold(log, projection, 'wake/channel', makeChannelData({
          chatType: 'group-at',
          chatId: '999',
          text: '另一个群@你',
          mentionsMe: true,
          messageId: 'm_agy_out',
        }));
        await agy.runTurn(makeDeps(), [wOut]);
        const prompt2 = prompts[1] ?? '';
        assert.equal(prompt2.split('在场窗口：').length - 1, 1);
        assert.match(prompt2, /窗口提示：此条为其他会话弹窗提醒，未自动切换你当前停留的窗口。/);
      } finally {
        log.close();
      }
    });
  });

  test('render.ts: renderPresenceEvent(idle_silent) 与 renderExternalEvent(wakeReason=presence)', () => {
    const persona: RenderPersona = {
      identity: 'linre',
      constitution: 'c',
      style: 's',
      state: 'ok',
    };
    const leftEv: PresenceLeft = {
      seq: 1,
      ts: NOW_ISO,
      type: 'presence/left',
      visibility: 'model',
      data: {
        sid: 'onebot:group:100',
        label: '测试群',
        reason: 'idle_silent',
        trigger: 'idle_silent',
        silentStreak: 3,
      },
    };
    const renderInput: RenderInput = {
      events: [leftEv],
      persona,
      tools: [],
      wakeEvent: null,
      taskCard: null,
      now: NOW_ISO,
      timezone: TIMEZONE,
      model: 'fake-heavy',
      lane: 'heavy',
    };
    const rendered = render(renderInput);
    const hasIdleSilent = rendered.input.some(
      (item) => item.type === 'message' && textOfInputItem(item).includes('[频道离场] 已离开 测试群（onebot:group:100）（原因：连续沉默 3 轮自动离场，触发：idle_silent）'),
    );
    assert.equal(hasIdleSilent, true);

    const normalExt = renderExternalEvent(makeChannelData({ text: '普通消息', messageId: 'm1' }));
    const presenceExt = renderExternalEvent(makeChannelData({ text: '普通消息', messageId: 'm1', wakeReason: 'presence' }));
    assert.doesNotMatch(normalExt, /mode=presence/);
    assert.match(presenceExt, /mode=presence\(在场旁听·未@你\) msg=m1#0\]/);
  });
});

// ──────────────────── 6. linre-presence adapter-worker.mjs 端到端 stdio JSON-RPC ────────────────────

describe('linre-presence adapter-worker.mjs 端到端验证', () => {
  test('通过 AdapterSupervisor (stdio JSON-RPC)：ui/handle、save_settings 钳制热生效、leave_now 原子离场保留游标', async () => {
    await withTempDir(async (dataDir) => {
      const pluginDataDir = join(dataDir, 'plugin-data', 'linre-presence');
      mkdirSync(pluginDataDir, { recursive: true });
      const workerPath = resolve(process.cwd(), 'plugins/builtin/linre-presence/adapter-worker.mjs');

      // 先用宿主状态机进场并设置游标、连续沉默计数
      const nowMs = Date.now();
      const sm = new PresenceStateMachine({
        dataDir,
        now: () => nowMs,
        resolveLabel: () => '插件测试群',
      });
      sm.afterToolResult({ toolName: 'read_channel', args: { sid: 'onebot:group:789' }, status: 'ok', nowMs });
      sm.setCursorSeq(42);
      sm.setMentionCursorSeq(37);
      sm.onTurnEnd({ wasPurePresenceWake: true, spoke: false, wakeSid: 'onebot:group:789', nowMs });
      assert.equal(sm.snapshot().silentStreak, 1);

      const supervisor = new AdapterSupervisor({ eventBus: new AfterCommitEventBus() });
      try {
        await supervisor.start([
          {
            id: 'linre-presence',
            version: '0.4.0',
            contentHash: 'hash-presence-worker',
            worker: workerPath,
            capabilities: ['ui.api'],
            config: { dataDir: pluginDataDir, rootDataDir: dataDir },
          },
        ]);
        assert.equal(supervisor.hasReadyWorker('linre-presence'), true);

        // 1. ui/handle 返回完整视图（hero / metrics / actions / form sliders）
        const doc = (await supervisor.request('linre-presence', 'ui/handle', { path: '/ui/presence' })) as {
          title: string;
          blocks: Array<Record<string, unknown>>;
        };
        assert.equal(doc.title, '在场频道');
        const hero = doc.blocks.find((b) => b['type'] === 'hero');
        assert.ok(hero !== undefined);
        assert.match(String(hero['title'] ?? ''), /插件测试群（onebot:group:789）/);
        const metrics = doc.blocks.find((b) => b['type'] === 'metrics') as { items?: Array<{ label: string; value: string }> };
        assert.ok(metrics?.items?.some((m) => m.label === '连续沉默计数' && m.value.includes('1 / 3')));
        const form = doc.blocks.find((b) => b['type'] === 'form') as {
          action?: string;
          fields?: Array<{ key: string; type: string }>;
        };
        assert.equal(form?.action, 'save_settings');
        assert.deepEqual(
          form?.fields?.map((f) => `${f.key}:${f.type}`),
          [
            'inChannelMaxItems:slider',
            'outChannelMentionMaxItems:slider',
            'ttlMinutes:slider',
            'maxSilentTurns:slider',
          ],
        );

        // 2. ui/invoke save_settings 钳制越界值并持久化，宿主 loadSettings() 热生效
        const saveRes = (await supervisor.request('linre-presence', 'ui/invoke', {
          action: 'save_settings',
          inChannelMaxItems: 999,
          outChannelMentionMaxItems: -5,
          ttlMinutes: 0,
          maxSilentTurns: 99,
        })) as { ok: boolean; refresh?: boolean };
        assert.equal(saveRes.ok, true);
        assert.equal(saveRes.refresh, true);

        const persistedSettings = JSON.parse(readFileSync(join(pluginDataDir, 'settings.json'), 'utf8')) as Record<string, number>;
        assert.deepEqual(persistedSettings, {
          inChannelMaxItems: 50,
          outChannelMentionMaxItems: 0,
          ttlMinutes: 1,
          maxSilentTurns: 20,
        });
        assert.deepEqual(sm.loadSettings(), persistedSettings);

        // 3. ui/invoke leave_now 原子置 sid=null 同时保留 cursorSeq / mentionCursorSeq，宿主 syncFromDisk() 同步为 true
        const leaveRes = (await supervisor.request('linre-presence', 'ui/invoke', {
          action: 'leave_now',
        })) as { ok: boolean; message?: string; refresh?: boolean };
        assert.equal(leaveRes.ok, true);
        assert.match(leaveRes.message ?? '', /onebot:group:789/);

        const diskAfterLeave = JSON.parse(readFileSync(join(dataDir, 'presence', 'session.json'), 'utf8')) as PresenceSessionFile;
        assert.equal(diskAfterLeave.version, PRESENCE_SESSION_VERSION);
        assert.equal(diskAfterLeave.sid, null);
        assert.equal(diskAfterLeave.cursorSeq, 42);
        assert.equal(diskAfterLeave.mentionCursorSeq, 37);

        // ensure mtime differs on fast filesystems before syncFromDisk
        const nextSec = (Date.now() + 2000) / 1000;
        utimesSync(join(dataDir, 'presence', 'session.json'), nextSec, nextSec);
        assert.equal(sm.syncFromDisk(), true);
        assert.equal(sm.snapshot().sid, null);
        assert.equal(sm.snapshot().cursorSeq, 42);
        assert.equal(sm.snapshot().mentionCursorSeq, 37);
      } finally {
        await supervisor.stop();
      }
    });
  });

  test('直接 stdio JSON-RPC：未知 ui/handle 路径返回 -32601', async () => {
    await withTempDir(async (dataDir) => {
      const workerPath = resolve(process.cwd(), 'plugins/builtin/linre-presence/adapter-worker.mjs');
      const child = spawn(process.execPath, [workerPath], { stdio: ['pipe', 'pipe', 'pipe'] });
      let buffer = '';
      const responses = new Map<number, { result?: unknown; error?: { code: number; message: string } }>();
      const waiters = new Map<number, () => void>();
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        buffer += chunk;
        let idx: number;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { code: number; message: string } };
          if (typeof msg.id === 'number') {
            responses.set(msg.id, msg);
            const wake = waiters.get(msg.id);
            if (wake) {
              waiters.delete(msg.id);
              wake();
            }
          }
        }
      });
      const rpc = (id: number, method: string, params: unknown) =>
        new Promise<{ result?: unknown; error?: { code: number; message: string } }>((res, rej) => {
          const timer = setTimeout(() => rej(new Error(`RPC timeout ${method}`)), 5000);
          waiters.set(id, () => {
            clearTimeout(timer);
            res(responses.get(id) ?? {});
          });
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });

      try {
        await rpc(1, 'initialize', { dataDir: join(dataDir, 'plugin-data', 'linre-presence'), rootDataDir: dataDir });
        const unknownRes = await rpc(2, 'ui/handle', { path: '/unknown' });
        assert.equal(unknownRes.error?.code, -32601);
      } finally {
        child.kill();
      }
    });
  });
});
