/**
 * Phase 1B Workpack C3 — Presence 频道进出 Hook 状态机与插件收口全量测试
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AppEvent } from '../src/log/types.js';
import {
  DEFAULT_IN_CHANNEL_MAX_ITEMS,
  DEFAULT_MAX_SILENT_TURNS,
  DEFAULT_OUT_CHANNEL_MENTION_MAX_ITEMS,
  DEFAULT_PRESENCE_TTL_MINUTES,
  DEFAULT_PRESENCE_TTL_MS,
  PRESENCE_SESSION_VERSION,
  PresenceStateMachine,
  appendPresenceInlineNotice,
  type PresenceSessionFile,
} from '../src/runtime/presence-state.ts';

function withTempDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'irmia-presence-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

function readSession(dataDir: string): PresenceSessionFile {
  return JSON.parse(readFileSync(join(dataDir, 'presence', 'session.json'), 'utf8')) as PresenceSessionFile;
}

describe('PresenceStateMachine: 全覆盖涉频道触发面', () => {
  it('enter_channel / leave_channel 正常进出，且对自身回执去重不重复追加 inlineNotice', async () => {
    await withTempDir((dataDir) => {
      let now = 1_700_000_000_000;
      const sm = new PresenceStateMachine({
        dataDir,
        now: () => now,
        resolveLabel: (sid) => (sid === 'onebot:group:953245617' ? '内测群' : null),
      });

      const entered = sm.afterToolResult({
        toolName: 'plugin__linre-presence__enter_channel',
        args: { sid: 'onebot:group:953245617' },
        status: 'ok',
        turn: 10,
        callId: 'c1',
      });
      assert.equal(entered.changed, true);
      assert.equal(entered.inlineNotice, null);
      assert.equal(entered.events.length, 1);
      assert.equal(entered.events[0]?.type, 'presence/entered');
      assert.equal(entered.events[0]?.visibility, 'model');
      if (entered.events[0]?.type === 'presence/entered') {
        assert.equal(entered.events[0].data.sid, 'onebot:group:953245617');
        assert.equal(entered.events[0].data.label, '内测群');
        assert.equal(entered.events[0].data.trigger, 'enter_channel');
        assert.equal(entered.events[0].data.callId, 'c1');
        assert.equal(entered.events[0].data.turn, 10);
      }

      const disk1 = readSession(dataDir);
      assert.equal(disk1.version, PRESENCE_SESSION_VERSION);
      assert.equal(disk1.sid, 'onebot:group:953245617');
      assert.equal(disk1.label, '内测群');
      assert.deepEqual(disk1.match, { channel: 'onebot', chatType: 'group', chatId: '953245617' });
      assert.equal(disk1.enteredAtMs, now);
      assert.equal(disk1.lastActivityAtMs, now);
      assert.equal(disk1.enteredBy, 'enter_channel');

      now += 30_000;
      const left = sm.afterToolResult({
        toolName: 'plugin__linre-presence__leave_channel',
        args: {},
        status: 'ok',
        turn: 10,
        callId: 'c2',
      });
      assert.equal(left.changed, true);
      assert.equal(left.inlineNotice, null);
      assert.equal(left.events.length, 1);
      assert.equal(left.events[0]?.type, 'presence/left');
      if (left.events[0]?.type === 'presence/left') {
        assert.equal(left.events[0].data.sid, 'onebot:group:953245617');
        assert.equal(left.events[0].data.reason, 'explicit');
        assert.equal(left.events[0].data.trigger, 'leave_channel');
      }

      const disk2 = readSession(dataDir);
      assert.equal(disk2.version, PRESENCE_SESSION_VERSION);
      assert.equal(disk2.sid, null);
    });
  });

  it('read_channel(sid) / speak(to & fallback) / report(to) / send_media(to) / wake/channel 均正确迁移', () => {
    let now = 1_700_000_000_000;
    const sm = new PresenceStateMachine({ now: () => now });

    // read_channel(sid)
    const r1 = sm.afterToolResult({
      toolName: 'read_channel',
      args: { sid: 'onebot:group:1001' },
      status: 'ok',
    });
    assert.equal(r1.changed, true);
    assert.equal(r1.events[0]?.type, 'presence/entered');
    assert.equal(r1.inlineNotice, '[频道状态] 已进入 onebot:group:1001');

    // speak(to) 切换到群 2002
    now += 1000;
    const r2 = sm.afterToolResult({
      toolName: 'speak',
      args: { to: 'onebot:group:2002', text: '大家好' },
      status: 'ok',
      content: '已发出',
    });
    assert.equal(r2.changed, true);
    assert.equal(r2.events.length, 2);
    assert.equal(r2.events[0]?.type, 'presence/left');
    assert.equal(r2.events[1]?.type, 'presence/entered');
    assert.equal(r2.inlineNotice, '[频道状态] 已离开 onebot:group:1001，切换进入 onebot:group:2002');

    // report 未显式传 to，使用本轮 fallbackReplyTarget 切到 qq:group:3003
    now += 1000;
    const r3 = sm.afterToolResult({
      toolName: 'report',
      args: { text: '进度汇报' },
      fallbackReplyTarget: 'qq:group-at:3003',
      status: 'ok',
    });
    assert.equal(r3.changed, true);
    assert.equal(sm.snapshot().sid, 'qq:group:3003');
    assert.deepEqual(sm.snapshot().match, { channel: 'qq-official', chatType: 'group', chatId: '3003' });

    // send_media(to) 切到私聊
    now += 1000;
    const r4 = sm.afterToolResult({
      toolName: 'send_media',
      args: { to: 'onebot:c2c:4004', path: 'a.png' },
      status: 'ok',
    });
    assert.equal(r4.changed, true);
    assert.equal(sm.snapshot().sid, 'onebot:c2c:4004');

    // wake/channel 提及不切频道：跨群 @ 保持在 onebot:c2c:4004 不切换
    now += 1000;
    const r5 = sm.onWakeChannel({
      channel: 'onebot',
      chatType: 'group-at',
      chatId: '5005',
      wakeSeq: 88,
      turn: 12,
    });
    assert.equal(r5.changed, false);
    assert.equal(r5.events.length, 0);
    assert.equal(sm.snapshot().sid, 'onebot:c2c:4004');

    // 空闲态收到 wake/channel 也不进窗
    const idleSm = new PresenceStateMachine({ now: () => now });
    const r6 = idleSm.onWakeChannel({
      channel: 'onebot',
      chatType: 'group-at',
      chatId: '5005',
      wakeSeq: 89,
      turn: 13,
    });
    assert.equal(r6.changed, false);
    assert.equal(idleSm.snapshot().sid, null);

    // 同频道非围观真实点名仅清零 silentStreak，不产出状态事件
    sm.afterToolResult({ toolName: 'read_channel', args: { sid: 'onebot:group:5005' }, status: 'ok' });
    sm.drainPendingEvents();
    sm.onTurnEnd({ wasPurePresenceWake: true, spoke: false, wakeSid: 'onebot:group:5005' });
    assert.equal(sm.snapshot().silentStreak, 1);

    const r7 = sm.onWakeChannel({
      channel: 'onebot',
      chatType: 'group',
      chatId: '5005',
      wakeReason: 'presence',
      wakeSeq: 90,
    });
    assert.equal(r7.changed, false);
    assert.equal(sm.snapshot().silentStreak, 1);

    const r8 = sm.onWakeChannel({
      channel: 'onebot',
      chatType: 'group-at',
      chatId: '5005',
      wakeSeq: 91,
    });
    assert.equal(r8.changed, false);
    assert.equal(sm.snapshot().silentStreak, 0);
  });

  it('linre-onebot 群聊/私聊动作触发进场与切换，全局只读查询与业务失败不误触发', () => {
    let now = 1_700_000_000_000;
    const sm = new PresenceStateMachine({ now: () => now });

    // 全局查询：get_login_info / get_group_list / search_actions / get_stranger_info
    for (const [tool, params] of [
      ['query_action', { action: 'get_login_info', params: {} }],
      ['query_action', { action: 'get_group_list', params: {} }],
      ['search_actions', { query: 'poke' }],
      ['get_action', { name: 'send_poke' }],
      ['query_action', { action: 'get_stranger_info', params: { user_id: 12345 } }],
    ] as const) {
      const res = sm.afterToolResult({
        toolName: 'mcp',
        args: { server: 'linre-onebot__onebot', tool, args: params },
        status: 'ok',
        content: '{"ok":true}',
      });
      assert.equal(res.changed, false, `全局查询 ${tool} 不应触发进场`);
      assert.equal(sm.snapshot().sid, null);
    }

    // 业务层失败回执不触发
    const bizFail = sm.afterToolResult({
      toolName: 'mcp',
      args: {
        server: 'linre-onebot__onebot',
        tool: 'invoke_action',
        args: { action: 'set_group_ban', params: { group_id: 99999, user_id: 111, duration: 60 } },
      },
      status: 'ok',
      content: '{"ok":false,"reason":"权限不足"}',
    });
    assert.equal(bizFail.changed, false);
    assert.equal(sm.snapshot().sid, null);

    // 群聊动作：invoke_action(send_poke, group_id)
    now += 1000;
    const groupPoke = sm.afterToolResult({
      toolName: 'mcp',
      args: {
        server: 'linre-onebot__onebot',
        tool: 'invoke_action',
        args: { action: 'send_poke', params: { group_id: 88888, user_id: 111 } },
      },
      status: 'ok',
      content: '{"ok":true}',
    });
    assert.equal(groupPoke.changed, true);
    assert.equal(sm.snapshot().sid, 'onebot:group:88888');
    if (groupPoke.events[0]?.type === 'presence/entered') {
      assert.equal(groupPoke.events[0].data.trigger, 'linre-onebot');
    }

    // 私聊动作：invoke_action(send_poke, 仅 user_id) 切换至 c2c
    now += 1000;
    const privatePoke = sm.afterToolResult({
      toolName: 'mcp',
      args: {
        server: 'linre-onebot__onebot',
        tool: 'invoke_action',
        args: { action: 'send_poke', params: { user_id: 77777 } },
      },
      status: 'ok',
      content: '{"ok":true}',
    });
    assert.equal(privatePoke.changed, true);
    assert.equal(privatePoke.events.length, 2);
    assert.equal(sm.snapshot().sid, 'onebot:c2c:77777');
  });
});

describe('PresenceStateMachine: 忽略边界、幂等性与离场规则', () => {
  it('无 sid 的 read_channel、纯本机 speak、speak 全失败、失败工具调用均不误触发', () => {
    const sm = new PresenceStateMachine({ now: () => 1_700_000_000_000 });

    assert.equal(
      sm.afterToolResult({ toolName: 'read_channel', args: {}, status: 'ok' }).changed,
      false,
    );
    assert.equal(
      sm.afterToolResult({ toolName: 'speak', args: { text: '本机说话' }, status: 'ok', content: '已在本机对话流落盘' }).changed,
      false,
    );
    assert.equal(
      sm.afterToolResult({
        toolName: 'speak',
        args: { to: 'onebot:group:123', text: '测试' },
        status: 'ok',
        content: '失败，没有权限（平台拒绝），不必重试',
      }).changed,
      false,
    );
    assert.equal(
      sm.afterToolResult({
        toolName: 'speak',
        args: { to: 'onebot:group:123', text: '', sticker: 'happy' },
        status: 'ok',
        content: '表情包未发送：冷却中',
      }).changed,
      false,
    );
    assert.equal(
      sm.afterToolResult({
        toolName: 'read_channel',
        args: { sid: 'onebot:group:123' },
        status: 'error',
      }).changed,
      false,
    );
    assert.equal(
      sm.afterToolResult({
        toolName: 'read_channel',
        args: { sid: 'onebot:group:123' },
        status: 'ok',
        isError: true,
      }).changed,
      false,
    );
    assert.equal(sm.snapshot().sid, null);
    assert.equal(sm.drainPendingEvents().length, 0);
  });

  it('同频道连续动作严格幂等：零重复事件、零内联提示，但刷新 lastActivityAtMs', () => {
    let now = 1_700_000_000_000;
    const sm = new PresenceStateMachine({ now: () => now });

    const first = sm.afterToolResult({
      toolName: 'read_channel',
      args: { sid: 'onebot:group:100' },
      status: 'ok',
    });
    assert.equal(first.changed, true);
    assert.equal(sm.drainPendingEvents().length, 1);

    now += 60_000;
    const second = sm.afterToolResult({
      toolName: 'speak',
      args: { to: 'onebot:group:100', text: '在呢' },
      status: 'ok',
    });
    assert.equal(second.changed, false);
    assert.equal(second.events.length, 0);
    assert.equal(second.inlineNotice, null);
    assert.equal(sm.snapshot().lastActivityAtMs, now);

    now += 60_000;
    const third = sm.afterToolResult({
      toolName: 'plugin__linre-presence__wait_messages',
      args: { seconds: 30 },
      status: 'ok',
    });
    assert.equal(third.changed, false);
    assert.equal(sm.snapshot().lastActivityAtMs, now);
    assert.equal(sm.drainPendingEvents().length, 0);
  });

  it('wake/manual 仅用户直聊离场，via 系统通报保持在场；普通 turn/end 保持在场且不刷新活跃时间', () => {
    let now = 1_700_000_000_000;
    const sm = new PresenceStateMachine({ now: () => now });
    sm.afterToolResult({ toolName: 'read_channel', args: { sid: 'onebot:group:200' }, status: 'ok' });
    sm.drainPendingEvents();
    const initialLastActive = sm.snapshot().lastActivityAtMs;

    // 所有系统通报 via 均不踢出
    for (const via of ['compact', 'restart', 'dream', 'mcp', 'compact-soon', 'self-organize', 'system'] as const) {
      now += 10_000;
      const res = sm.onWakeManual({ via, wakeSeq: 100 });
      assert.equal(res.changed, false, `via=${via} 不应踢出频道`);
      assert.equal(sm.snapshot().sid, 'onebot:group:200');
    }

    // 普通 turn/end 保持在场且不刷新 lastActivityAtMs
    now += 30_000;
    const endRes = sm.onTurnEnd({ turn: 5 });
    assert.equal(endRes.changed, false);
    assert.equal(sm.snapshot().sid, 'onebot:group:200');
    assert.equal(sm.snapshot().lastActivityAtMs, initialLastActive);

    // 用户桌面直聊（via === undefined）触发离场
    now += 10_000;
    const manualRes = sm.onWakeManual({ wakeSeq: 101, turn: 6 });
    assert.equal(manualRes.changed, true);
    assert.equal(manualRes.events.length, 1);
    assert.equal(manualRes.events[0]?.type, 'presence/left');
    if (manualRes.events[0]?.type === 'presence/left') {
      assert.equal(manualRes.events[0].data.reason, 'manual_wake');
      assert.equal(manualRes.events[0].data.trigger, 'wake/manual');
      assert.equal(manualRes.events[0].data.wakeSeq, 101);
    }
    assert.equal(sm.snapshot().sid, null);
  });

  it('超过 10 分钟 TTL 自动离场；TTL 内保持在场，超时后新动作先 ttl_expired 再 entered', () => {
    let now = 1_700_000_000_000;
    const sm = new PresenceStateMachine({ now: () => now, ttlMs: DEFAULT_PRESENCE_TTL_MS });

    sm.afterToolResult({ toolName: 'read_channel', args: { sid: 'onebot:group:300' }, status: 'ok' });
    sm.drainPendingEvents();

    // 刚好 10 分钟整（未超过）不离场
    now += DEFAULT_PRESENCE_TTL_MS;
    assert.equal(sm.checkTtl().changed, false);
    assert.equal(sm.snapshot().sid, 'onebot:group:300');

    // 超过 1ms 触发 ttl_expired
    now += 1;
    const expired = sm.checkTtl();
    assert.equal(expired.changed, true);
    assert.equal(expired.events.length, 1);
    assert.equal(expired.events[0]?.type, 'presence/left');
    if (expired.events[0]?.type === 'presence/left') {
      assert.equal(expired.events[0].data.reason, 'ttl_expired');
      assert.equal(expired.events[0].data.trigger, 'ttl_expired');
      assert.equal(expired.events[0].data.idleMs, DEFAULT_PRESENCE_TTL_MS + 1);
    }
    assert.equal(sm.snapshot().sid, null);

    // 再次进入后若未主动巡检直接超 10 分钟再来同频道新动作：先落 ttl_expired 再落 entered
    sm.afterToolResult({ toolName: 'read_channel', args: { sid: 'onebot:group:300' }, status: 'ok' });
    sm.drainPendingEvents();
    now += DEFAULT_PRESENCE_TTL_MS + 5_000;
    const reenter = sm.afterToolResult({
      toolName: 'speak',
      args: { to: 'onebot:group:300', text: '我回来了' },
      status: 'ok',
    });
    assert.equal(reenter.changed, true);
    assert.equal(reenter.events.length, 2);
    assert.equal(reenter.events[0]?.type, 'presence/left');
    if (reenter.events[0]?.type === 'presence/left') {
      assert.equal(reenter.events[0].data.reason, 'ttl_expired');
    }
    assert.equal(reenter.events[1]?.type, 'presence/entered');
    if (reenter.events[1]?.type === 'presence/entered') {
      assert.equal(reenter.events[1].data.sid, 'onebot:group:300');
      assert.equal(reenter.events[1].data.fromSid, undefined);
    }
  });
});

describe('PresenceStateMachine: 批次队列双轨输出与重启恢复', () => {
  it('同一步多工具调用暂存批次队列，appendPresenceInlineNotice 正确拼接，整批结束统一 drain', () => {
    const sm = new PresenceStateMachine({ now: () => 1_700_000_000_000 });

    const r1 = sm.afterToolResult({
      toolName: 'read_channel',
      args: { sid: 'onebot:group:111' },
      status: 'ok',
      callId: 'call-1',
    });
    const text1 = appendPresenceInlineNotice('群 111 最近 5 条消息', r1.inlineNotice);
    assert.equal(text1, '群 111 最近 5 条消息\n\n[频道状态] 已进入 onebot:group:111');

    const r2 = sm.afterToolResult({
      toolName: 'speak',
      args: { to: 'onebot:group:222', text: '转告一下' },
      status: 'ok',
      callId: 'call-2',
    });
    const text2 = appendPresenceInlineNotice('已发送', r2.inlineNotice);
    assert.equal(text2, '已发送\n\n[频道状态] 已离开 onebot:group:111，切换进入 onebot:group:222');

    const drained = sm.drainPendingEvents();
    assert.equal(drained.length, 3);
    assert.deepEqual(
      drained.map((e) => e.type),
      ['presence/entered', 'presence/left', 'presence/entered'],
    );
    assert.equal(sm.drainPendingEvents().length, 0);
  });

  it('重启从 EventLog 末条 presence/* 恢复并同步回写 session.json (v2)', async () => {
    await withTempDir((dataDir) => {
      const t1 = '2026-12-09T10:00:00.000Z';
      const t2 = '2026-12-09T10:03:00.000Z';
      const events: AppEvent[] = [
        {
          seq: 10,
          ts: t1,
          type: 'presence/entered',
          visibility: 'model',
          data: { sid: 'onebot:group:666', label: '测试群', trigger: 'read_channel' },
        },
        {
          seq: 11,
          ts: t2,
          type: 'speak/sent',
          visibility: 'internal',
          data: {
            turn: 1,
            channel: 'reply-url',
            chars: 2,
            sid: 'onebot:group:666',
            text: '你好',
            spokenParts: 1,
          },
        },
      ];

      const sm = new PresenceStateMachine({ dataDir });
      const snap = sm.restoreFromEvents(events, Date.parse('2026-12-09T10:04:00.000Z'));
      assert.equal(snap.sid, 'onebot:group:666');
      assert.equal(snap.label, '测试群');
      assert.equal(snap.enteredAtMs, Date.parse(t1));
      assert.equal(snap.lastActivityAtMs, Date.parse(t2));
      assert.equal(snap.enteredBy, 'read_channel');
      assert.equal(snap.cursorSeq, 11);

      const disk = readSession(dataDir);
      assert.equal(disk.version, PRESENCE_SESSION_VERSION);
      assert.equal(disk.sid, 'onebot:group:666');
      assert.equal(disk.lastActivityAtMs, Date.parse(t2));

      // 若末条是 presence/left，恢复为空闲态并同步清空 session.json
      const eventsAfterLeft: AppEvent[] = [
        ...events,
        {
          seq: 12,
          ts: '2026-12-09T10:05:00.000Z',
          type: 'presence/left',
          visibility: 'model',
          data: { sid: 'onebot:group:666', reason: 'manual_wake', trigger: 'wake/manual' },
        },
      ];
      const snap2 = sm.restoreFromEvents(eventsAfterLeft, Date.parse('2026-12-09T10:06:00.000Z'));
      assert.equal(snap2.sid, null);
      assert.equal(readSession(dataDir).sid, null);
    });
  });
});

describe('linre-presence server.mjs: 消费宿主 session.json (v2) 收口验证', () => {
  async function callPresenceMcp(
    dataDir: string,
    calls: Array<{ name: string; args: Record<string, unknown> }>,
    onAfterInitialize?: () => void,
    extraEnv?: Record<string, string | undefined>,
  ): Promise<Array<{ text: string; isError: boolean }>> {
    const serverPath = resolve(process.cwd(), 'plugins/builtin/linre-presence/server.mjs');
    const env: NodeJS.ProcessEnv = { ...process.env, IRMIA_DATA_DIR: dataDir };
    if (extraEnv !== undefined) {
      for (const [k, v] of Object.entries(extraEnv)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
      }
    }
    const child = spawn(process.execPath, [serverPath], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const responses = new Map<number, { result?: { content?: Array<{ text?: string }>; isError?: boolean } }>();
    let buffer = '';
    const waiters = new Map<number, () => void>();

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line === '') continue;
        const msg = JSON.parse(line) as { id?: number; result?: { content?: Array<{ text?: string }>; isError?: boolean } };
        if (typeof msg.id === 'number') {
          responses.set(msg.id, msg);
          const wake = waiters.get(msg.id);
          if (wake !== undefined) {
            waiters.delete(msg.id);
            wake();
          }
        }
      }
    });

    const rpc = (id: number, method: string, params: unknown): Promise<{ result?: { content?: Array<{ text?: string }>; isError?: boolean } }> =>
      new Promise((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => rejectPromise(new Error(`MCP timeout for ${method}#${id}`)), 8000);
        waiters.set(id, () => {
          clearTimeout(timer);
          resolvePromise(responses.get(id) ?? {});
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    try {
      await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0.1' } });
      onAfterInitialize?.();
      const out: Array<{ text: string; isError: boolean }> = [];
      let nextId = 2;
      for (const call of calls) {
        const res = await rpc(nextId++, 'tools/call', { name: call.name, arguments: call.args });
        const text = res.result?.content?.[0]?.text ?? '';
        out.push({ text, isError: res.result?.isError === true });
      }
      return out;
    } finally {
      child.kill();
    }
  }

  it('不再扫描 tool/call 猜测 read_channel，完全信任宿主同步的 session.json v2', async () => {
    await withTempDir(async (dataDir) => {
      const eventsDir = join(dataDir, 'events');
      mkdirSync(eventsDir, { recursive: true });
      const eventFile = join(eventsDir, '000001.jsonl');
      // 写入一条旧的 tool/call(read_channel)，但不写 session.json
      writeFileSync(
        eventFile,
        `${JSON.stringify({
          seq: 1,
          ts: new Date().toISOString(),
          type: 'tool/call',
          visibility: 'model',
          data: { turn: 1, step: 1, callId: 'c1', name: 'read_channel', arguments: JSON.stringify({ sid: 'onebot:group:953245617' }) },
        })}\n`,
        'utf8',
      );

      // 1. 宿主未写入 session.json → wait_messages 直接报不在频道里
      const r1 = await callPresenceMcp(dataDir, [{ name: 'wait_messages', args: { seconds: 1 } }]);
      assert.equal(r1[0]?.isError, true);
      assert.match(r1[0]?.text ?? '', /不在任何频道/);

      // 2. 宿主 PresenceStateMachine 写入 session.json v2 → wait_messages 直接读到并收到新消息
      const sm = new PresenceStateMachine({ dataDir, now: () => Date.now() });
      sm.afterToolResult({ toolName: 'read_channel', args: { sid: 'onebot:group:953245617' }, status: 'ok' });

      const r2 = await callPresenceMcp(
        dataDir,
        [{ name: 'wait_messages', args: { seconds: 2 } }],
        () => {
          setTimeout(() => {
            const line = `${JSON.stringify({
              seq: 2,
              ts: new Date().toISOString(),
              type: 'channel/message',
              visibility: 'internal',
              data: {
                channel: 'onebot',
                chatType: 'group',
                chatId: '953245617',
                person: '10001',
                nickname: '小明',
                text: '宿主状态机收口成功',
                messageId: '42',
                msgSeq: 2,
              },
            })}\n`;
            writeFileSync(eventFile, `${readFileSync(eventFile, 'utf8')}${line}`, 'utf8');
          }, 150);
        },
      );
      assert.equal(r2[0]?.isError, false);
      assert.match(r2[0]?.text ?? '', /宿主状态机收口成功/);
      assert.match(r2[0]?.text ?? '', /·m42/);

      // 3. 宿主 session.json 中 lastActivityAtMs 超 10 分钟 → wait_messages 直接判超时离场
      const staleTime = Date.now() - DEFAULT_PRESENCE_TTL_MS - 5_000;
      const staleSm = new PresenceStateMachine({ dataDir, now: () => staleTime });
      staleSm.afterToolResult({ toolName: 'read_channel', args: { sid: 'onebot:group:953245617' }, status: 'ok' });

      const r3 = await callPresenceMcp(dataDir, [{ name: 'wait_messages', args: { seconds: 1 } }]);
      assert.equal(r3[0]?.isError, true);
      assert.match(r3[0]?.text ?? '', /超过 10 分钟/);
      assert.equal(readSession(dataDir).sid, null);
    });
  });

  it('matchesSid：拦截同 chatId 不同 chatType/缺省 chatType/跨命名空间，兼容 onebot-* 与 group-at', async () => {
    await withTempDir(async (dataDir) => {
      const eventsDir = join(dataDir, 'events');
      mkdirSync(eventsDir, { recursive: true });
      const eventFile = join(eventsDir, '000001.jsonl');
      const nowIso = new Date().toISOString();
      const mkEvent = (seq: number, data: Record<string, unknown>) =>
        JSON.stringify({ seq, ts: nowIso, type: 'channel/message', visibility: 'internal', data });

      writeFileSync(
        eventFile,
        [
          mkEvent(1, { channel: 'onebot', chatType: 'c2c', chatId: '953245617', person: 'u1', text: '私聊勿串', messageId: 'm1' }),
          mkEvent(2, { channel: 'onebot', chatId: '953245617', person: 'u2', text: '缺chatType勿串', messageId: 'm2' }),
          mkEvent(3, { channel: 'onebot-b', chatType: 'group-at', chatId: '953245617', person: 'u3', text: '家族群@命中', messageId: 'm3' }),
          mkEvent(4, { channel: 'qq-official', chatType: 'group', chatId: '953245617', person: 'u4', text: '官Bot勿串', messageId: 'm4' }),
        ].join('\n') + '\n',
        'utf8',
      );

      // enter_channel 传 group-at 应归一成 onebot:group:953245617，历史仅命中 seq=3
      const entered = await callPresenceMcp(dataDir, [
        { name: 'enter_channel', args: { sid: 'onebot:group-at:953245617', count: 20 } },
      ]);
      assert.equal(entered[0]?.isError, false);
      assert.match(entered[0]?.text ?? '', /家族群@命中/);
      assert.doesNotMatch(entered[0]?.text ?? '', /私聊勿串|缺chatType勿串|官Bot勿串/);

      // wait_messages 期间写入 c2c 与 onebot-work 群消息，只收后者
      const waited = await callPresenceMcp(
        dataDir,
        [{ name: 'wait_messages', args: { seconds: 3, graceMs: 0 } }],
        () => {
          setTimeout(() => {
            const extra = [
              mkEvent(5, { channel: 'onebot', chatType: 'c2c', chatId: '953245617', person: 'u1', text: '实时私聊勿串', messageId: 'm5' }),
              mkEvent(6, { channel: 'onebot-work', chatType: 'group', chatId: '953245617', person: 'u5', text: '实时家族群命中', messageId: 'm6' }),
            ].join('\n') + '\n';
            writeFileSync(eventFile, `${readFileSync(eventFile, 'utf8')}${extra}`, 'utf8');
          }, 120);
        },
      );
      assert.equal(waited[0]?.isError, false);
      assert.match(waited[0]?.text ?? '', /实时家族群命中/);
      assert.doesNotMatch(waited[0]?.text ?? '', /实时私聊勿串/);
    });
  });

  it('eventFiles / readNewEvents：多分片按文件序与 seq 升序读取，不漏低分片新事件', async () => {
    await withTempDir(async (dataDir) => {
      const eventsDir = join(dataDir, 'events');
      mkdirSync(eventsDir, { recursive: true });
      const shard1 = join(eventsDir, '000001.jsonl');
      const shard2 = join(eventsDir, '000002.jsonl');
      const shard10 = join(eventsDir, '000010.jsonl');
      const nowIso = new Date().toISOString();
      const mkEvent = (seq: number, text: string) => JSON.stringify({
        seq,
        ts: nowIso,
        type: 'channel/message',
        visibility: 'internal',
        data: { channel: 'onebot', chatType: 'group', chatId: '5001', person: 'u1', text, messageId: `m${seq}` },
      });

      writeFileSync(shard1, `${mkEvent(1, '基准消息')}\n`, 'utf8');
      writeFileSync(shard10, `${mkEvent(9, '高分片初始消息')}\n`, 'utf8');

      const sm = new PresenceStateMachine({ dataDir, now: () => Date.now() });
      sm.afterToolResult({ toolName: 'read_channel', args: { sid: 'onebot:group:5001' }, status: 'ok' });

      const waited = await callPresenceMcp(
        dataDir,
        [{ name: 'wait_messages', args: { seconds: 3, graceMs: 0 } }],
        () => {
          setTimeout(() => {
            // 同批写入低分片 (seq=5) 与高分片 (seq=10)，且故意在同次轮询可全部可见
            writeFileSync(shard2, `${mkEvent(5, '低分片新消息')}\n`, 'utf8');
            writeFileSync(shard10, `${readFileSync(shard10, 'utf8')}${mkEvent(10, '高分片新消息')}\n`, 'utf8');
          }, 120);
        },
      );
      assert.equal(waited[0]?.isError, false);
      const out = waited[0]?.text ?? '';
      const idxLow = out.indexOf('低分片新消息');
      const idxHigh = out.indexOf('高分片新消息');
      assert.ok(idxLow >= 0 && idxHigh > idxLow, `应同时收到高低分片且按 seq 升序输出，实际：\n${out}`);
    });
  });

  it('LINRE_PRESENCE_GRACE_MS="" 空串时不关闭聚合，保持默认 1200ms 宽限', async () => {
    await withTempDir(async (dataDir) => {
      const eventsDir = join(dataDir, 'events');
      mkdirSync(eventsDir, { recursive: true });
      const eventFile = join(eventsDir, '000001.jsonl');
      const nowIso = new Date().toISOString();
      const mkEvent = (seq: number, text: string) => JSON.stringify({
        seq,
        ts: nowIso,
        type: 'channel/message',
        visibility: 'internal',
        data: { channel: 'onebot', chatType: 'group', chatId: '6001', person: 'u1', text, messageId: `m${seq}` },
      });
      writeFileSync(eventFile, `${mkEvent(1, '基准')}\n`, 'utf8');

      const sm = new PresenceStateMachine({ dataDir, now: () => Date.now() });
      sm.afterToolResult({ toolName: 'read_channel', args: { sid: 'onebot:group:6001' }, status: 'ok' });

      const waited = await callPresenceMcp(
        dataDir,
        [{ name: 'wait_messages', args: { seconds: 4 } }],
        () => {
          setTimeout(() => {
            writeFileSync(eventFile, `${readFileSync(eventFile, 'utf8')}${mkEvent(2, '首条连发')}\n`, 'utf8');
          }, 100);
          setTimeout(() => {
            writeFileSync(eventFile, `${readFileSync(eventFile, 'utf8')}${mkEvent(3, '次条连发')}\n`, 'utf8');
          }, 450);
        },
        { LINRE_PRESENCE_GRACE_MS: '' },
      );
      assert.equal(waited[0]?.isError, false);
      assert.match(waited[0]?.text ?? '', /来了 2 条/);
      assert.match(waited[0]?.text ?? '', /首条连发/);
      assert.match(waited[0]?.text ?? '', /次条连发/);
    });
  });

  it('enter_channel 同 sid 重入保留宿主 label，切换新 sid 时不串联旧 label', async () => {
    await withTempDir(async (dataDir) => {
      mkdirSync(join(dataDir, 'events'), { recursive: true });
      const sm = new PresenceStateMachine({
        dataDir,
        now: () => Date.now(),
        resolveLabel: (sid) => (sid === 'onebot:group:777' ? '亲友群' : null),
      });
      sm.afterToolResult({ toolName: 'read_channel', args: { sid: 'onebot:group:777' }, status: 'ok' });
      assert.equal(readSession(dataDir).label, '亲友群');

      const reenter = await callPresenceMcp(dataDir, [
        { name: 'enter_channel', args: { sid: 'onebot:group-at:777' } },
      ]);
      assert.equal(reenter[0]?.isError, false);
      assert.equal(readSession(dataDir).sid, 'onebot:group:777');
      assert.equal(readSession(dataDir).label, '亲友群');

      const switchCh = await callPresenceMcp(dataDir, [
        { name: 'enter_channel', args: { sid: 'onebot:group:888' } },
      ]);
      assert.equal(switchCh[0]?.isError, false);
      assert.equal(readSession(dataDir).sid, 'onebot:group:888');
      assert.equal(readSession(dataDir).label, undefined);
    });
  });

  it('plugin.json / tools.json / SKILL.md / server.mjs 版本对齐且 wait_messages 支持 graceMs', async () => {
    const pkgDir = resolve(process.cwd(), 'plugins/builtin/linre-presence');
    const pluginJson = JSON.parse(readFileSync(join(pkgDir, 'plugin.json'), 'utf8')) as { version?: string };
    const toolsJson = JSON.parse(readFileSync(join(pkgDir, 'tools.json'), 'utf8')) as Array<{
      name: string;
      inputSchema?: { properties?: Record<string, { type?: string; minimum?: number; maximum?: number }> };
    }>;
    const skillMd = readFileSync(join(pkgDir, 'skills/presence/SKILL.md'), 'utf8');
    const skillVersionMatch = /^version:\s*(\S+)/mu.exec(skillMd);

    assert.equal(pluginJson.version, '0.4.0');
    assert.equal(skillVersionMatch?.[1], '0.4.0');

    const waitToolJson = toolsJson.find((t) => t.name === 'wait_messages');
    assert.deepEqual(waitToolJson?.inputSchema?.properties?.['graceMs'], {
      type: 'integer',
      minimum: 0,
      maximum: 5000,
      description: '收到首条消息后的连发聚合宽限（毫秒），默认 1200，0 表示立刻返回。',
    });

    // 通过真实 stdio MCP 验证 initialize serverInfo.version 与 tools/list schema
    await withTempDir(async (dataDir) => {
      mkdirSync(join(dataDir, 'events'), { recursive: true });
      const serverPath = join(pkgDir, 'server.mjs');
      const child = spawn(process.execPath, [serverPath], {
        env: { ...process.env, IRMIA_DATA_DIR: dataDir },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let buf = '';
      const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        buf += chunk;
        let i: number;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as Record<string, unknown>;
          if (typeof msg['id'] === 'number') {
            const w = waiters.get(msg['id']);
            if (w) {
              waiters.delete(msg['id']);
              w(msg);
            }
          }
        }
      });
      const rpc = (id: number, method: string, params: unknown) =>
        new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
          const t = setTimeout(() => rejectPromise(new Error(`timeout ${method}`)), 5000);
          waiters.set(id, (msg) => {
            clearTimeout(t);
            resolvePromise(msg);
          });
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });
      try {
        const initRes = await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
        const initResult = initRes['result'] as { serverInfo?: { version?: string } };
        assert.equal(initResult.serverInfo?.version, '0.4.0');

        const listRes = await rpc(2, 'tools/list', {});
        const listResult = listRes['result'] as {
          tools?: Array<{ name: string; inputSchema?: { properties?: Record<string, { type?: string; minimum?: number; maximum?: number }> } }>;
        };
        const waitListed = listResult.tools?.find((t) => t.name === 'wait_messages');
        assert.equal(waitListed?.inputSchema?.properties?.['graceMs']?.type, 'integer');
        assert.equal(waitListed?.inputSchema?.properties?.['graceMs']?.minimum, 0);
        assert.equal(waitListed?.inputSchema?.properties?.['graceMs']?.maximum, 5000);
      } finally {
        child.kill();
      }
    });
  });
});

describe('PresenceStateMachine: 连续沉默离场、热配置、磁盘同步与游标防复读', () => {
  it('idle_silent 连续沉默自动离场（默认 3 轮触发、异频道不计数、maxSilentTurns=0 关闭）', async () => {
    await withTempDir((dataDir) => {
      let now = 1_700_000_000_000;
      const sm = new PresenceStateMachine({
        dataDir,
        now: () => now,
        resolveLabel: (sid) => (sid === 'onebot:group:9001' ? '测试闲聊群' : null),
      });

      sm.afterToolResult({
        toolName: 'read_channel',
        args: { sid: 'onebot:group:9001' },
        status: 'ok',
        latestSeq: 50,
      });
      sm.setMentionCursorSeq(50);
      sm.drainPendingEvents();

      // 异频道的 pure presence 唤醒不影响当前在场频道沉默计数
      now += 1000;
      const otherWake = sm.onTurnEnd({
        turn: 1,
        wasPurePresenceWake: true,
        spoke: false,
        wakeSid: 'onebot:group:9999',
      });
      assert.equal(otherWake.changed, false);
      assert.equal(sm.snapshot().silentStreak, 0);

      // 第 1、2 轮连续沉默：仅递增 silentStreak 并持久化，不离场
      now += 1000;
      const t1 = sm.onTurnEnd({ turn: 2, wasPurePresenceWake: true, spoke: false, wakeSid: 'onebot:group:9001' });
      assert.equal(t1.changed, false);
      assert.equal(sm.snapshot().silentStreak, 1);
      assert.equal(readSession(dataDir).silentStreak, 1);

      now += 1000;
      const t2 = sm.onTurnEnd({ turn: 3, wasPurePresenceWake: true, spoke: false, wakeSid: 'onebot:group:9001' });
      assert.equal(t2.changed, false);
      assert.equal(sm.snapshot().silentStreak, 2);

      // 第 3 轮达默认阈值 3：产出 presence/left(idle_silent)，清空 sid 但保留游标
      now += 1000;
      const t3 = sm.onTurnEnd({ turn: 4, wasPurePresenceWake: true, spoke: false, wakeSid: 'onebot:group:9001' });
      assert.equal(t3.changed, true);
      assert.equal(t3.events.length, 1);
      assert.equal(t3.events[0]?.type, 'presence/left');
      if (t3.events[0]?.type === 'presence/left') {
        assert.equal(t3.events[0].data.sid, 'onebot:group:9001');
        assert.equal(t3.events[0].data.label, '测试闲聊群');
        assert.equal(t3.events[0].data.reason, 'idle_silent');
        assert.equal(t3.events[0].data.trigger, 'idle_silent');
        assert.equal(t3.events[0].data.silentStreak, 3);
        assert.equal(t3.events[0].data.turn, 4);
      }
      assert.equal(sm.snapshot().sid, null);
      assert.equal(sm.snapshot().silentStreak, 0);
      assert.equal(sm.snapshot().cursorSeq, 50);
      assert.equal(sm.snapshot().mentionCursorSeq, 50);
      assert.equal(readSession(dataDir).sid, null);
      assert.equal(readSession(dataDir).cursorSeq, 50);

      // maxSilentTurns = 0 时永不自动离场
      const neverLeave = new PresenceStateMachine({ now: () => now, maxSilentTurns: 0 });
      neverLeave.afterToolResult({ toolName: 'read_channel', args: { sid: 'onebot:group:9002' }, status: 'ok' });
      for (let i = 1; i <= 5; i += 1) {
        const res = neverLeave.onTurnEnd({ turn: i, wasPurePresenceWake: true, spoke: false, wakeSid: 'onebot:group:9002' });
        assert.equal(res.changed, false);
        assert.equal(neverLeave.snapshot().sid, 'onebot:group:9002');
      }
    });
  });

  it('spoke=true、同频道主动动作与同频道真实点名均重置 silentStreak', async () => {
    await withTempDir((dataDir) => {
      let now = 1_700_000_000_000;
      const sm = new PresenceStateMachine({ dataDir, now: () => now });
      sm.afterToolResult({ toolName: 'read_channel', args: { sid: 'onebot:group:9100' }, status: 'ok' });

      sm.onTurnEnd({ turn: 1, wasPurePresenceWake: true, spoke: false, wakeSid: 'onebot:group:9100' });
      sm.onTurnEnd({ turn: 2, wasPurePresenceWake: true, spoke: false, wakeSid: 'onebot:group:9100' });
      assert.equal(sm.snapshot().silentStreak, 2);

      // 本轮开口（spoke: true）立即清零并同步落盘
      now += 1000;
      const resetRes = sm.onTurnEnd({ turn: 3, wasPurePresenceWake: true, spoke: true, wakeSid: 'onebot:group:9100' });
      assert.equal(resetRes.changed, false);
      assert.equal(sm.snapshot().silentStreak, 0);
      assert.equal(readSession(dataDir).silentStreak, 0);

      // 再次累积 2 轮后，再次沉默到第 3 轮才离场（证明计数器确实归零过）
      sm.onTurnEnd({ turn: 4, wasPurePresenceWake: true, spoke: false });
      sm.onTurnEnd({ turn: 5, wasPurePresenceWake: true, spoke: false });
      assert.equal(sm.snapshot().silentStreak, 2);
      const leaveRes = sm.onTurnEnd({ turn: 6, wasPurePresenceWake: true, spoke: false });
      assert.equal(leaveRes.changed, true);
      assert.equal(sm.snapshot().sid, null);
    });
  });

  it('loadSettings() mtime 缓存热读：plugin-data 优先于 presence 回退，并即时生效 TTL 与沉默阈值', async () => {
    await withTempDir((dataDir) => {
      let now = 1_700_000_000_000;
      const sm = new PresenceStateMachine({ dataDir, now: () => now });

      // 无文件时返回默认设置
      assert.deepEqual(sm.loadSettings(), {
        inChannelMaxItems: DEFAULT_IN_CHANNEL_MAX_ITEMS,
        outChannelMentionMaxItems: DEFAULT_OUT_CHANNEL_MENTION_MAX_ITEMS,
        ttlMinutes: DEFAULT_PRESENCE_TTL_MINUTES,
        maxSilentTurns: DEFAULT_MAX_SILENT_TURNS,
      });

      // 先写旧回退目录 presence/settings.json
      const legacyPath = join(dataDir, 'presence', 'settings.json');
      mkdirSync(join(dataDir, 'presence'), { recursive: true });
      writeFileSync(legacyPath, JSON.stringify({
        inChannelMaxItems: 8,
        outChannelMentionMaxItems: 0,
        ttlMinutes: 2,
        maxSilentTurns: 2,
      }), 'utf8');
      assert.deepEqual(sm.loadSettings(), {
        inChannelMaxItems: 8,
        outChannelMentionMaxItems: 0,
        ttlMinutes: 2,
        maxSilentTurns: 2,
      });

      // 再写 plugin-data/linre-presence/settings.json 应优先命中并做范围钳制
      const pluginSettingsDir = join(dataDir, 'plugin-data', 'linre-presence');
      mkdirSync(pluginSettingsDir, { recursive: true });
      const pluginSettingsPath = join(pluginSettingsDir, 'settings.json');
      writeFileSync(pluginSettingsPath, JSON.stringify({
        inChannelMaxItems: 999,
        outChannelMentionMaxItems: -5,
        ttlMinutes: 1,
        maxSilentTurns: 1,
      }), 'utf8');
      assert.deepEqual(sm.loadSettings(), {
        inChannelMaxItems: 50,
        outChannelMentionMaxItems: 0,
        ttlMinutes: 1,
        maxSilentTurns: 1,
      });

      // ttlMinutes=1 立即控制 isExpired
      sm.afterToolResult({ toolName: 'read_channel', args: { sid: 'onebot:group:9200' }, status: 'ok' });
      now += 60_001;
      assert.equal(sm.isExpired(), true);

      // maxSilentTurns=1 立即在 1 轮沉默时触发离场
      sm.afterToolResult({ toolName: 'read_channel', args: { sid: 'onebot:group:9200' }, status: 'ok' });
      const left = sm.onTurnEnd({ wasPurePresenceWake: true, spoke: false });
      assert.equal(left.changed, true);
      assert.equal(left.events[0]?.type, 'presence/left');
    });
  });

  it('syncFromDisk() 同步外部一键离场与外部推进的 cursorSeq / mentionCursorSeq', async () => {
    await withTempDir((dataDir) => {
      const now = 1_700_000_000_000;
      const sm = new PresenceStateMachine({ dataDir, now: () => now });
      sm.afterToolResult({
        toolName: 'read_channel',
        args: { sid: 'onebot:group:9300' },
        status: 'ok',
        latestSeq: 10,
      });
      sm.setMentionCursorSeq(10);

      // 1. 模拟插件 wait_messages 推进磁盘 cursorSeq / mentionCursorSeq（显式推进 mtime，避免粗粒度文件系统同毫秒命中）
      const sessionPath = join(dataDir, 'presence', 'session.json');
      const prevMtimeMs = statSync(sessionPath).mtimeMs;
      const disk1 = readSession(dataDir);
      disk1.cursorSeq = 25;
      disk1.mentionCursorSeq = 28;
      writeFileSync(sessionPath, JSON.stringify(disk1), 'utf8');
      utimesSync(sessionPath, new Date(prevMtimeMs + 2_000), new Date(prevMtimeMs + 2_000));
      assert.equal(sm.syncFromDisk(), false);
      assert.equal(sm.snapshot().cursorSeq, 25);
      assert.equal(sm.snapshot().mentionCursorSeq, 28);

      // 2. 模拟插件设置页「一键离场」（写 sid: null 并推进 mtime）
      const cleared: PresenceSessionFile = {
        version: PRESENCE_SESSION_VERSION,
        sid: null,
        enteredAtMs: 0,
        lastActivityAtMs: 0,
        cursorSeq: 30,
        mentionCursorSeq: 32,
        silentStreak: 0,
      };
      writeFileSync(sessionPath, JSON.stringify(cleared), 'utf8');
      utimesSync(sessionPath, new Date(prevMtimeMs + 4_000), new Date(prevMtimeMs + 4_000));
      assert.equal(sm.syncFromDisk(), true);
      assert.equal(sm.snapshot().sid, null);
      assert.equal(sm.snapshot().cursorSeq, 30);
    });
  });

  it('afterToolResult(callSeq, latestSeq) 与 setMentionCursorSeq() 游标防复读语义', () => {
    const now = 1_700_000_000_000;
    const sm = new PresenceStateMachine({ now: () => now });

    // 1. speak 首次进场：cursorSeq 锚定到 callSeq（不吞掉 callSeq..latestSeq 期间新消息）
    sm.afterToolResult({
      toolName: 'speak',
      args: { to: 'onebot:group:9400', text: 'hello' },
      status: 'ok',
      callSeq: 100,
      latestSeq: 105,
    });
    assert.equal(sm.snapshot().sid, 'onebot:group:9400');
    assert.equal(sm.snapshot().cursorSeq, 100);
    assert.equal(sm.snapshot().mentionCursorSeq, 100);

    // 2. 同频道 speak：不提前推高 cursorSeq，留给 PresenceHook 捕获新消息
    sm.afterToolResult({
      toolName: 'speak',
      args: { to: 'onebot:group:9400', text: 'again' },
      status: 'ok',
      callSeq: 106,
      latestSeq: 112,
    });
    assert.equal(sm.snapshot().cursorSeq, 100);

    // 3. 同频道 read_channel(sid)：将 cursorSeq 推至 latestSeq，防止 Hook 复读刚看过的历史
    sm.afterToolResult({
      toolName: 'read_channel',
      args: { sid: 'onebot:group:9400' },
      status: 'ok',
      callSeq: 113,
      latestSeq: 120,
    });
    assert.equal(sm.snapshot().cursorSeq, 120);

    // 4. enter_channel 切窗：推进 cursorSeq 至 latestSeq
    sm.afterToolResult({
      toolName: 'enter_channel',
      args: { sid: 'onebot:group:9401' },
      status: 'ok',
      callSeq: 121,
      latestSeq: 130,
    });
    assert.equal(sm.snapshot().sid, 'onebot:group:9401');
    assert.equal(sm.snapshot().cursorSeq, 130);

    // 5. setMentionCursorSeq 单调不减
    sm.setMentionCursorSeq(150);
    assert.equal(sm.snapshot().mentionCursorSeq, 150);
    sm.setMentionCursorSeq(120);
    assert.equal(sm.snapshot().mentionCursorSeq, 150);
  });
});
