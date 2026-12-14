/**
 * Phase 1B Wave 0 基础契约与流式底座测试
 * 覆盖：
 *   1. src/runtime/live-stream.ts（首包 0ms、35ms 合批、reset 清缓冲、SSE 绝无 id: 行）
 *   2. src/log/types.ts（新增事件可见性与类型契约）
 *   3. src/state/fold.ts（wake/webhook wake===false 门控）
 *   4. src/model/render.ts（RENDER_VERSION='91'、wake/manual 附件直通与逐字节兼容、presence/* 渲染与组尾延迟兜底）
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_LIVE_STREAM_BATCH_MS,
  LiveStreamHub,
  formatLiveStreamSse,
  type LiveStreamFrame,
} from '../src/runtime/live-stream.ts';
import {
  EVENT_VISIBILITY,
  defaultVisibility,
  resolveEventVisibility,
  type AppEvent,
  type ManualAttachment,
} from '../src/log/types.ts';
import { fold } from '../src/state/fold.ts';
import {
  RENDER_VERSION,
  render,
  renderWake,
  wakeTitle,
  type RenderImageRef,
  type RenderInput,
  type RenderPersona,
} from '../src/model/render.ts';

const TEST_PERSONA: RenderPersona = {
  identity: '你是测试体。',
  constitution: '守规矩。',
  style: '简短。',
  state: '',
};

function baseRenderInput(events: AppEvent[], extra: Partial<RenderInput> = {}): RenderInput {
  return {
    persona: TEST_PERSONA,
    tools: [],
    events,
    wakeEvent: null,
    taskCard: null,
    now: '2026-12-09T12:00:00Z',
    timezone: 'Asia/Shanghai',
    model: 'fake-heavy',
    lane: 'heavy',
    ...extra,
  };
}

describe('LiveStreamHub & SSE formatting', () => {
  it('默认合批窗口为 35ms，首包 0ms 立即推送，后续增量合批并保持 chunkSeq 单调', async () => {
    assert.equal(DEFAULT_LIVE_STREAM_BATCH_MS, 35);
    const hub = new LiveStreamHub({ batchMs: 30, now: () => '2026-12-09T12:00:00.000Z' });
    const received: LiveStreamFrame[] = [];
    const unsub = hub.subscribe(f => received.push(f));
    assert.equal(hub.subscriberCount, 1);

    // 首包同步直发
    hub.pushDelta({ turn: 1, step: 1, engine: 'native', delta: '你', target: 'gui' });
    assert.equal(received.length, 1);
    assert.deepEqual(received[0], {
      type: 'text/delta',
      ts: '2026-12-09T12:00:00.000Z',
      data: { turn: 1, step: 1, engine: 'native', delta: '你', chunkSeq: 1, target: 'gui' },
    });

    // 后续增量进入合批缓冲
    hub.pushDelta({ turn: 1, step: 1, engine: 'native', delta: '好', target: 'gui' });
    hub.pushDelta({ turn: 1, step: 1, engine: 'native', delta: '呀', target: 'gui' });
    assert.equal(received.length, 1, '窗口未到期前不应立刻发第二帧');

    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(received.length, 2);
    assert.deepEqual(received[1], {
      type: 'text/delta',
      ts: '2026-12-09T12:00:00.000Z',
      data: { turn: 1, step: 1, engine: 'native', delta: '好呀', chunkSeq: 2, target: 'gui' },
    });

    unsub();
    unsub(); // 幂等
    assert.equal(hub.subscriberCount, 0);
    hub.dispose();
  });

  it('reset 立即丢弃待合批增量、发送 text/delta-reset 并复位 chunkSeq 使重试首包 0ms 直发', async () => {
    const hub = new LiveStreamHub({ batchMs: 40, now: () => '2026-12-09T12:00:01.000Z' });
    const received: LiveStreamFrame[] = [];
    hub.subscribe(f => received.push(f));

    hub.pushDelta({ turn: 2, step: 1, engine: 'agy', delta: 'A', target: 'gui' });
    hub.pushDelta({ turn: 2, step: 1, engine: 'agy', delta: 'B（应被丢弃）', target: 'gui' });
    hub.reset({ turn: 2, step: 1, reason: 'retry' });

    assert.equal(received.length, 2);
    assert.equal(received[1]!.type, 'text/delta-reset');
    if (received[1]!.type === 'text/delta-reset') {
      assert.deepEqual(received[1]!.data, { turn: 2, step: 1, reason: 'retry' });
    }

    // 等过合批窗口，确认 B 没有漏发
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(received.length, 2);

    // 重试后首包再次 0ms 直发且 chunkSeq 归 1
    hub.pushDelta({ turn: 2, step: 1, engine: 'agy', delta: '重来', target: 'gui' });
    assert.equal(received.length, 3);
    assert.equal(received[2]!.type, 'text/delta');
    if (received[2]!.type === 'text/delta') {
      assert.equal(received[2]!.data.chunkSeq, 1);
      assert.equal(received[2]!.data.delta, '重来');
    }
    hub.dispose();
  });

  it('formatLiveStreamSse 严禁输出 id: 行且订阅者异常互不干扰', () => {
    const hub = new LiveStreamHub({ batchMs: 0, now: () => '2026-12-09T12:00:02.000Z' });
    const sseChunks: string[] = [];
    hub.subscribe(() => {
      throw new Error('boom');
    });
    hub.subscribe(frame => sseChunks.push(formatLiveStreamSse(frame)));

    hub.pushDelta({ turn: 3, step: 1, engine: 'native', delta: 'hello', target: 'channel' });
    hub.reset({ turn: 3, step: 1, reason: 'aborted' });

    assert.equal(sseChunks.length, 2);
    for (const chunk of sseChunks) {
      const lines = chunk.split('\n');
      assert.ok(lines.some(line => line.startsWith('event: ')));
      assert.ok(lines.some(line => line.startsWith('data: ')));
      assert.equal(lines.some(line => line.startsWith('id:')), false, '临时流帧绝不能包含 id: 行');
      assert.ok(chunk.endsWith('\n\n'));
    }
    hub.dispose();
  });
});

describe('Event schema visibility & fold wake/webhook gate', () => {
  it('新增事件在 EVENT_VISIBILITY 中可见性正确', () => {
    const internalTypes = [
      'model/retry-progress',
      'subagent/started',
      'subagent/report',
      'subagent/message',
      'subagent/finished',
      'subagent/canceled',
      'subagent/failed',
      'engine/switched',
    ];
    for (const t of internalTypes) {
      assert.equal(EVENT_VISIBILITY[t], 'internal', `${t} 应显式标记为 internal`);
      assert.equal(defaultVisibility(t), 'internal');
    }

    assert.equal(EVENT_VISIBILITY['presence/entered'], 'model');
    assert.equal(EVENT_VISIBILITY['presence/left'], 'model');
    assert.equal(resolveEventVisibility('presence/entered', 'model'), 'model');
    assert.equal(resolveEventVisibility('presence/left', 'model'), 'model');
    assert.throws(() => resolveEventVisibility('presence/entered', 'internal'));
  });

  it('fold 对 wake/webhook 的 wake===false 严格不入 pending，缺省或 true 正常入队', () => {
    const events: AppEvent[] = [
      {
        seq: 1,
        ts: '2026-12-09T12:00:00Z',
        type: 'wake/webhook',
        visibility: 'internal',
        data: {
          path: '/webhook/alerts',
          body: '{"msg":"info"}',
          headers: {},
          ingressSourceId: 'src-1',
          source: 'monitor',
          severity: 'info',
          wake: false,
        },
      },
      {
        seq: 2,
        ts: '2026-12-09T12:01:00Z',
        type: 'wake/webhook',
        visibility: 'model',
        data: {
          path: '/webhook/alerts',
          body: '{"msg":"critical"}',
          headers: {},
          ingressSourceId: 'src-1',
          severity: 'critical',
          wake: true,
        },
      },
      {
        seq: 3,
        ts: '2026-12-09T12:02:00Z',
        type: 'wake/webhook',
        visibility: 'model',
        data: {
          path: '/webhook/legacy',
          body: 'hi',
          headers: {},
        },
      },
    ];

    const p = fold(events);
    assert.deepEqual(
      p.pending.map(item => item.wakeSeq),
      [2, 3],
      'wake: false 的 webhook 不得进入 pending',
    );
    assert.equal(p.lastWake?.at, '2026-12-09T12:02:00Z');
  });
});

describe('render v91: wake/manual attachments & presence/* deferred emission', () => {
  it('RENDER_VERSION 为 91，且 wake/manual 无 attachments 时逐字节与 v90 相同', () => {
    assert.equal(RENDER_VERSION, '91');
    const ePlain: AppEvent = {
      seq: 10,
      ts: '2026-12-09T12:00:00Z',
      type: 'wake/manual',
      visibility: 'model',
      data: { note: '帮我看看日志', person: '妈' },
    };
    const eEmptyArr: AppEvent = {
      ...ePlain,
      data: { note: '帮我看看日志', person: '妈', attachments: [] },
    };
    assert.equal(renderWake(ePlain), '[界面消息 · 妈] 帮我看看日志');
    assert.equal(renderWake(eEmptyArr), '[界面消息 · 妈] 帮我看看日志');
    assert.equal(wakeTitle(ePlain), '帮我看看日志');
  });

  it('wake/manual 带附件时：图片走 source=upload 直通 input_image，文本附摘要含 safe_read，无字回退 [附件 ×N]', () => {
    const attachments: ManualAttachment[] = [
      {
        id: 'att-img',
        kind: 'image',
        type: 'image/png',
        name: 'shot.png',
        size: 12345,
        sha256: 'abc123',
        url: '/api/media/uploads/2026-12-09/abc123-shot.png',
        localPath: 'data/media/uploads/2026-12-09/abc123-shot.png',
      },
      {
        id: 'att-txt',
        kind: 'text',
        type: 'text/plain',
        name: 'error.log',
        size: 4096,
        sha256: 'def456',
        url: '/api/media/uploads/2026-12-09/def456-error.log',
        localPath: 'data/media/uploads/2026-12-09/def456-error.log',
        excerpt: 'TypeError: boom at line 42',
        truncated: true,
      },
    ];
    const wake: AppEvent = {
      seq: 11,
      ts: '2026-12-09T12:00:00Z',
      type: 'wake/manual',
      visibility: 'model',
      data: { note: '', person: '妈', attachments },
    };

    assert.equal(wakeTitle(wake), '[附件 ×2]');
    const text = renderWake(wake);
    assert.ok(text.includes('[附件 ×2]'));
    assert.ok(text.includes('data/media/uploads/2026-12-09/abc123-shot.png'));
    assert.ok(text.includes('safe_read'));
    assert.ok(text.includes('TypeError: boom at line 42'));

    const loadedRefs: RenderImageRef[] = [];
    const req = render(baseRenderInput([wake], {
      loadImage: (ref) => {
        loadedRefs.push(ref);
        return { mediaType: 'image/png', dataUrl: 'data:image/png;base64,AAAA' };
      },
    }));

    assert.equal(loadedRefs.length, 1);
    assert.equal(loadedRefs[0]!.source, 'upload');
    assert.equal(loadedRefs[0]!.key, 'data/media/uploads/2026-12-09/abc123-shot.png');

    const wakeMsg = req.input.find(
      item => item.type === 'message' && item.role === 'user' && Array.isArray(item.content),
    );
    assert.ok(wakeMsg && wakeMsg.type === 'message' && Array.isArray(wakeMsg.content));
    assert.ok(wakeMsg.content.some(p => p.type === 'input_image' && p.image_url === 'data:image/png;base64,AAAA'));
  });

  it('presence/* 落在单步多工具调用中间时延迟至组尾（fc1,fc2,out1,out2 之后）发射，保证组连续性恒成立', () => {
    const events: AppEvent[] = [
      {
        seq: 1,
        ts: '2026-12-09T12:00:00Z',
        type: 'wake/manual',
        visibility: 'model',
        data: { note: '去看看群里' },
      },
      {
        seq: 2,
        ts: '2026-12-09T12:00:01Z',
        type: 'message/assistant',
        visibility: 'model',
        data: {
          text: null,
          toolCalls: [
            { callId: 'c1', name: 'read_channel', arguments: '{"sid":"onebot:group:100"}' },
            { callId: 'c2', name: 'speak', arguments: '{"text":"在的","to":"onebot:group:100"}' },
          ],
        },
      },
      {
        seq: 3,
        ts: '2026-12-09T12:00:02Z',
        type: 'message/reasoning',
        visibility: 'model',
        data: { turn: 1, step: 1, text: '先读群再回复。' },
      },
      {
        seq: 4,
        ts: '2026-12-09T12:00:03Z',
        type: 'tool/call',
        visibility: 'model',
        data: { turn: 1, step: 1, callId: 'c1', name: 'read_channel', arguments: '{"sid":"onebot:group:100"}', sideEffect: 'none' },
      },
      {
        seq: 5,
        ts: '2026-12-09T12:00:04Z',
        type: 'tool/result',
        visibility: 'model',
        data: { turn: 1, step: 1, callId: 'c1', callSeq: 4, status: 'ok', content: 'ok' },
      },
      // 模拟极端情况：presence/entered 落在了 c1 和 c2 之间
      {
        seq: 6,
        ts: '2026-12-09T12:00:04Z',
        type: 'presence/entered',
        visibility: 'model',
        data: { sid: 'onebot:group:100', label: '测试群', trigger: 'read_channel', callId: 'c1', turn: 1 },
      },
      {
        seq: 7,
        ts: '2026-12-09T12:00:05Z',
        type: 'tool/call',
        visibility: 'model',
        data: { turn: 1, step: 1, callId: 'c2', name: 'speak', arguments: '{"text":"在的","to":"onebot:group:100"}', sideEffect: 'idempotent' },
      },
      {
        seq: 8,
        ts: '2026-12-09T12:00:06Z',
        type: 'tool/result',
        visibility: 'model',
        data: { turn: 1, step: 1, callId: 'c2', callSeq: 7, status: 'ok', content: '发送成功' },
      },
      {
        seq: 9,
        ts: '2026-12-09T12:01:00Z',
        type: 'presence/left',
        visibility: 'model',
        data: { sid: 'onebot:group:100', label: '测试群', reason: 'explicit', trigger: 'leave_channel', turn: 1 },
      },
    ];

    const req = render(baseRenderInput(events));
    const idxFc1 = req.input.findIndex(i => i.type === 'function_call' && i.call_id === 'c1');
    const idxFc2 = req.input.findIndex(i => i.type === 'function_call' && i.call_id === 'c2');
    const idxOut1 = req.input.findIndex(i => i.type === 'function_call_output' && i.call_id === 'c1');
    const idxOut2 = req.input.findIndex(i => i.type === 'function_call_output' && i.call_id === 'c2');
    const idxEntered = req.input.findIndex(
      i => i.type === 'message' && i.role === 'developer' && typeof i.content === 'string' && i.content.includes('[频道进场]'),
    );
    const idxLeft = req.input.findIndex(
      i => i.type === 'message' && i.role === 'developer' && typeof i.content === 'string' && i.content.includes('[频道离场]'),
    );

    assert.ok(idxFc1 >= 0 && idxFc2 > idxFc1);
    assert.ok(idxOut1 > idxFc2 && idxOut2 > idxOut1, '同组多调用必须保持 fc1, fc2, out1, out2 连续');
    assert.ok(idxEntered > idxOut2, '组内 presence/entered 必须延迟到组尾 out2 之后发射');
    assert.ok(idxLeft > idxEntered, 'presence/left 保持在 presence/entered 之后');
  });
});
