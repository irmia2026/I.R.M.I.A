import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { EventLog } from '../src/log/event-log.ts';
import { defaultVisibility, emptyProjection, type AppEvent } from '../src/log/types.ts';
import type { DsClient, DsStreamResult } from '../src/model/ds-client.ts';
import {
  SUBAGENT_REPORT_PREVIEW_CHARS,
  SubagentRegistry,
} from '../src/runtime/subagent-registry.ts';
import {
  createSubagentResumeRunner,
  createTaskTool,
  type TaskRuntime,
} from '../src/runtime/subagent.ts';
import { ToolRegistry, type ToolDefinition } from '../src/tools/registry.ts';
import { okResult } from '../src/tools/types.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

const PERSONA = {
  identity: 'test-identity',
  constitution: 'test-constitution',
  style: 'test-style',
  state: '',
  personaHash: 'hash-subagent-api',
};

function makeFakeDs(
  handler: (callIndex: number, signal: AbortSignal | undefined, input: unknown) => Promise<DsStreamResult>,
): DsClient {
  let index = 0;
  return {
    modelFor: (lane: string): string => (lane === 'light' ? 'fake-light' : 'fake-heavy'),
    stream: async (req: { input?: unknown; signal?: AbortSignal }) => {
      const i = index++;
      return await handler(i, req.signal, req.input);
    },
  } as unknown as DsClient;
}

function makeDummyTool(name: string): ToolDefinition {
  return {
    name,
    description: `dummy ${name}`,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    executionMode: 'parallel',
    sideEffect: 'none',
    timeoutMs: 5_000,
    handler: async () => okResult('ok'),
  };
}

test('SubagentRegistry：profiles、install/verify 与实时 toolCount', () => {
  const parentTools = new ToolRegistry();
  parentTools.register(makeDummyTool('safe_read'));
  parentTools.register(makeDummyTool('rg_search'));

  const reg = new SubagentRegistry({
    toolRegistry: () => parentTools,
    contextLimit: 200_000,
  });

  const profiles = reg.listProfiles();
  assert.equal(profiles.enabled, true);
  assert.equal(profiles.items.length, 2);
  const taskProfile = profiles.items.find((p) => p.id === 'task');
  assert.ok(taskProfile !== undefined);
  assert.equal(taskProfile.toolCount, 2);
  assert.equal(taskProfile.available, true);
  assert.equal(taskProfile.locked, false);
  assert.deepEqual(taskProfile.missing, []);
  assert.equal(taskProfile.contextLimit, 200_000);

  const verified = reg.verifyProfile('task');
  assert.equal(verified.ok, true);
  const installed = reg.installProfile('general');
  assert.equal(installed.ok, true);

  const unknown = reg.verifyProfile('non-existent');
  assert.equal(unknown.ok, false);
  if (!unknown.ok) {
    assert.equal(unknown.status, 400);
    assert.equal(unknown.code, 'profile-unknown');
  }
});

test('SubagentRegistry + subagent.ts：完整执行、preview 截断、详情分离与终态 409', async (t) => {
  const dir = tempDirSync('linre-subagent-api-');
  const log = await EventLog.open(join(dir, 'events'));
  t.after(() => {
    log.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const projection = emptyProjection();
  const parentTools = new ToolRegistry();
  parentTools.register(makeDummyTool('safe_read'));

  const longReport = '结论内容'.repeat(100); // 400 字 > 240
  const ds = makeFakeDs(async () => ({
    status: 'completed',
    text: longReport,
    reasoning: '',
    toolCalls: [],
    outputItems: [],
    usage: { inputTokens: 120, outputTokens: 80, cachedTokens: 0, reasoningTokens: 0 },
    incompleteReason: null,
    interrupted: false,
    failure: null,
    model: 'fake-heavy',
    responseId: 'resp-1',
    durationMs: 5,
  }));

  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 11, 9, 12, 0, tick++)).toISOString();
  const subagentRegistry = new SubagentRegistry({ log, now, toolRegistry: () => parentTools });

  const rt: TaskRuntime = {
    log,
    ds,
    registry: parentTools,
    projection,
    persona: PERSONA,
    now,
    timezone: 'Asia/Shanghai',
    subagentRegistry,
  };

  const taskTool = createTaskTool({ runtime: () => rt });
  const result = await taskTool.handler(
    { description: '汇总仓库结构' },
    { callId: 'call-1', turn: 3, step: 1, signal: new AbortController().signal, workspaceRoot: dir },
  );
  assert.notEqual(result.isError, true);

  // 列表视图：含 lastReportPreview（≤ 240 + '...'）
  const listed = subagentRegistry.list({ includeArchived: true });
  assert.equal(listed.enabled, true);
  assert.equal(listed.items.length, 1);
  const item = listed.items[0]!;
  assert.equal(item.agentId, 'call-1');
  assert.equal(item.profileId, 'task');
  assert.equal(item.status, 'completed');
  assert.equal(item.parentTurn, 3);
  assert.equal(item.canCancel, false);
  assert.equal(item.canResume, false);
  assert.ok(item.lastReportPreview !== null);
  assert.equal(item.lastReportPreview.length, SUBAGENT_REPORT_PREVIEW_CHARS + 3);
  assert.ok(item.lastReportPreview.endsWith('...'));

  // 详情视图：含完整 lastReport，不含 lastReportPreview，headError 为 null
  const detailRes = subagentRegistry.getDetail('call-1');
  assert.equal(detailRes.ok, true);
  if (!detailRes.ok) return;
  assert.equal(detailRes.detail.lastReport, longReport);
  assert.equal(detailRes.detail.headError, null);
  assert.equal('lastReportPreview' in detailRes.detail, false);

  // 404 不存在
  const notFound = subagentRegistry.getDetail('missing-id');
  assert.equal(notFound.ok, false);
  if (!notFound.ok) {
    assert.equal(notFound.status, 404);
    assert.equal(notFound.code, 'subagent-not-found');
  }

  // 终态 409：cancel / message / resume
  const cancelRes = subagentRegistry.cancel('call-1');
  assert.equal(cancelRes.ok, false);
  if (!cancelRes.ok) {
    assert.equal(cancelRes.status, 409);
    assert.equal(cancelRes.code, 'subagent-terminal');
  }

  const msgRes = subagentRegistry.message('call-1', '继续');
  assert.equal(msgRes.ok, false);
  if (!msgRes.ok) {
    assert.equal(msgRes.status, 409);
    assert.equal(msgRes.code, 'subagent-terminal');
  }

  const resumeRes = await subagentRegistry.resume('call-1');
  assert.equal(resumeRes.ok, false);
  if (!resumeRes.ok) {
    assert.equal(resumeRes.status, 409);
    assert.equal(resumeRes.code, 'subagent-not-resumable');
  }

  // 验证日志中确实落盘了 subagent/started, subagent/report, subagent/finished
  const types: string[] = [];
  for await (const ev of log.readAll()) {
    if (ev.type.startsWith('subagent/')) types.push(ev.type);
  }
  assert.deepEqual(types, ['subagent/started', 'subagent/report', 'subagent/finished']);
});

test('SubagentRegistry：运行中发消息、取消中止、恢复执行与禁用态', async (t) => {
  const dir = tempDirSync('linre-subagent-ctrl-');
  const log = await EventLog.open(join(dir, 'events'));
  t.after(() => {
    log.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const projection = emptyProjection();
  const parentTools = new ToolRegistry();
  parentTools.register(makeDummyTool('safe_read'));

  let releaseFirstCall = null as (() => void) | null;
  let firstCallStarted: (() => void) | null = null;
  const firstStartedPromise = new Promise<void>((resolve) => {
    firstCallStarted = resolve;
  });

  let callCount = 0;
  const ds = makeFakeDs(async (_idx, signal) => {
    const n = ++callCount;
    if (n === 1) {
      firstCallStarted?.();
      await new Promise<void>((resolve) => {
        releaseFirstCall = resolve;
        if (signal?.aborted) resolve();
        else signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      if (signal?.aborted) {
        return {
          status: 'incomplete',
          text: '',
          reasoning: '',
          toolCalls: [],
          outputItems: [],
          usage: { inputTokens: 10, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0 },
          incompleteReason: null,
          interrupted: true,
          failure: { kind: 'aborted', code: 'aborted', message: 'aborted', retryable: false } as unknown as DsStreamResult['failure'],
          model: 'fake-heavy',
          responseId: 'resp-abort',
          durationMs: 5,
        };
      }
    }
    return {
      status: 'completed',
      text: '恢复后完成',
      reasoning: '',
      toolCalls: [],
      outputItems: [],
      usage: { inputTokens: 50, outputTokens: 20, cachedTokens: 0, reasoningTokens: 0 },
      incompleteReason: null,
      interrupted: false,
      failure: null,
      model: 'fake-heavy',
      responseId: `resp-${n}`,
      durationMs: 5,
    };
  });

  let enabled = true;
  const now = () => new Date().toISOString();
  const subagentRegistry = new SubagentRegistry({
    enabled: () => enabled,
    log,
    now,
    toolRegistry: () => parentTools,
  });

  const rt: TaskRuntime = {
    log,
    ds,
    registry: parentTools,
    projection,
    persona: PERSONA,
    now,
    timezone: 'Asia/Shanghai',
    subagentRegistry,
  };
  subagentRegistry.setResumeRunner(createSubagentResumeRunner(() => rt, subagentRegistry));

  const taskTool = createTaskTool({ runtime: () => rt });
  const runPromise = taskTool.handler(
    { description: '长耗时任务' },
    { callId: 'call-ctrl', turn: 1, step: 1, signal: new AbortController().signal, workspaceRoot: dir },
  );

  await firstStartedPromise;

  // 运行中发无效消息 → 400 message-invalid
  const badMsg = subagentRegistry.message('call-ctrl', '   ');
  assert.equal(badMsg.ok, false);
  if (!badMsg.ok) {
    assert.equal(badMsg.status, 400);
    assert.equal(badMsg.code, 'message-invalid');
  }

  // 运行中发有效消息 → 200 queued: true
  const goodMsg = subagentRegistry.message('call-ctrl', '先检查测试文件');
  assert.equal(goodMsg.ok, true);
  if (goodMsg.ok) assert.equal(goodMsg.queued, true);

  // 运行中取消 → 触发 AbortController，子代理立即结束
  const canceled = subagentRegistry.cancel('call-ctrl', { reason: 'user-stop' });
  assert.equal(canceled.ok, true);
  if (canceled.ok) assert.equal(canceled.summary.status, 'canceled');
  releaseFirstCall?.();
  const runRes = await runPromise;
  assert.equal(runRes.isError, true);

  // 确认日志中只写了一条 subagent/canceled（无重复）
  let cancelEvents = 0;
  for await (const ev of log.readAll()) {
    if (ev.type === 'subagent/canceled' && ev.data.agentId === 'call-ctrl') cancelEvents += 1;
  }
  assert.equal(cancelEvents, 1);

  // 取消后可恢复（已配置 resumeRunner）
  const beforeResume = subagentRegistry.getDetail('call-ctrl');
  assert.equal(beforeResume.ok, true);
  if (beforeResume.ok) assert.equal(beforeResume.detail.canResume, true);

  const resumed = await subagentRegistry.resume('call-ctrl');
  assert.equal(resumed.ok, true);

  // 等待后台恢复执行完成
  for (let i = 0; i < 40; i += 1) {
    const cur = subagentRegistry.getDetail('call-ctrl');
    if (cur.ok && cur.detail.status === 'completed') break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const afterResume = subagentRegistry.getDetail('call-ctrl');
  assert.equal(afterResume.ok, true);
  if (afterResume.ok) {
    assert.equal(afterResume.detail.status, 'completed');
    assert.equal(afterResume.detail.lastReport, '恢复后完成');
  }

  // 禁用态返回 400 subagents-disabled
  enabled = false;
  const disabledCancel = subagentRegistry.cancel('call-ctrl');
  assert.equal(disabledCancel.ok, false);
  if (!disabledCancel.ok) {
    assert.equal(disabledCancel.status, 400);
    assert.equal(disabledCancel.code, 'subagents-disabled');
  }
});

test('SubagentRegistry.hydrateFromLog：重启恢复 subagent/* 与旧版 parentCallId 链', async (t) => {
  const dir = tempDirSync('linre-subagent-hydrate-');
  const log = await EventLog.open(join(dir, 'events'));
  t.after(() => {
    log.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const append = (type: AppEvent['type'], data: unknown, parentCallId?: string): void => {
    log.append({
      seq: log.nextSeq(),
      ts: '2026-12-09T12:00:00.000Z',
      type,
      data,
      visibility: defaultVisibility(type),
      origin: 'test',
      ...(parentCallId !== undefined ? { parentCallId } : {}),
    } as unknown as AppEvent, { sync: true });
  };

  // 1. 停在 running 的 subagent/*（模拟进程崩溃重启）
  append('subagent/started', {
    agentId: 'crashed-1',
    profileId: 'task',
    parentCallId: 'crashed-1',
    parentTurn: 2,
    status: 'running',
  }, 'crashed-1');

  // 2. 旧版仅带 parentCallId 的历史链
  append('wake/manual', { note: '旧版子任务' }, 'legacy-call-9');
  append('message/assistant', { text: '旧版汇报结果', toolCalls: [] }, 'legacy-call-9');
  append('turn/end', { turn: 5, reason: { kind: 'completed' } }, 'legacy-call-9');

  const reg = new SubagentRegistry({ log });
  await reg.hydrateFromLog(log);

  const crashed = reg.getDetail('crashed-1');
  assert.equal(crashed.ok, true);
  if (crashed.ok) {
    assert.equal(crashed.detail.status, 'canceled');
    assert.equal(crashed.detail.canCancel, false);
  }

  const legacy = reg.getDetail('legacy-call-9');
  assert.equal(legacy.ok, true);
  if (legacy.ok) {
    assert.equal(legacy.detail.status, 'completed');
    assert.equal(legacy.detail.lastReport, '旧版汇报结果');
  }
});
