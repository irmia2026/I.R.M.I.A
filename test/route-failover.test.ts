/**
 * LINRE-002 A 半 + B 半：Native 模型降级改道、零内容失败结算、模型名强制替换与定时探活恢复测试。
 */

import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import test, { type TestContext } from 'node:test';

import {
  DsClient,
  type DegradedChangeEvent,
} from '../src/model/ds-client.ts';

interface RecordedHit {
  url: string;
  authorization: string | null;
  model: string;
  body: string;
}

async function startMockServer(
  t: TestContext,
  hits: RecordedHit[],
  handler: (req: IncomingMessage, res: ServerResponse, hit: RecordedHit) => void,
): Promise<string> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('error', () => {});
    res.on('error', () => {});
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      let model = '';
      try {
        const parsed = JSON.parse(body) as { model?: unknown };
        if (typeof parsed.model === 'string') model = parsed.model;
      } catch {
        /* non-JSON body */
      }
      const hit: RecordedHit = {
        url: req.url ?? '',
        authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : null,
        model,
        body,
      };
      hits.push(hit);
      handler(req, res, hit);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${address.port}`;
}

function sendResponsesSse(res: ServerResponse, text: string, model: string): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\n\n`);
  res.write(`event: response.completed\ndata: ${JSON.stringify({
    type: 'response.completed',
    response: {
      id: 'resp_ok',
      status: 'completed',
      model,
      output: [{ type: 'message', id: 'msg_1', content: [{ type: 'output_text', text }] }],
      usage: { input_tokens: 10, output_tokens: 5 },
    },
  })}\n\n`);
  res.end();
}

function sendResponsesJson(res: ServerResponse, text: string, model: string): void {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    id: 'resp_json_ok',
    status: 'completed',
    model,
    output: [{ type: 'message', id: 'msg_1', content: [{ type: 'output_text', text }] }],
    usage: { input_tokens: 10, output_tokens: 5 },
  }));
}

function sendChatJson(res: ServerResponse, text: string, model: string): void {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    id: 'chatcmpl_ok',
    object: 'chat.completion',
    model,
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  }));
}

test('LINRE-002 A+B：stream() 连续 3 次零内容中断触发改道，发往备用端点的 model 必须强制替换为 degraded.model，且支持定时探活恢复', async (t) => {
  const primaryHits: RecordedHit[] = [];
  const backupHits: RecordedHit[] = [];
  let primaryMode: 'zero-byte-drop' | 'ok' = 'zero-byte-drop';

  const primaryUrl = await startMockServer(t, primaryHits, (_req, res) => {
    if (primaryMode === 'zero-byte-drop') {
      // 返回 200 SSE 响应头但零内容直接结束（没有终态事件）
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end();
      return;
    }
    sendResponsesSse(res, '主端点恢复', 'deepseek-v4-pro');
  });

  const backupUrl = await startMockServer(t, backupHits, (_req, res, hit) => {
    sendResponsesSse(res, '备用端点回复', hit.model);
  });

  let clock = 1_000_000;
  const events: DegradedChangeEvent[] = [];

  const ds = new DsClient({
    baseUrl: primaryUrl,
    apiKey: 'sk-primary',
    heavyModel: 'deepseek-v4-pro',
    lightModel: 'deepseek-flash',
    heavyProtocol: 'responses',
    now: () => clock,
    degradedRoute: {
      baseUrl: backupUrl,
      apiKey: 'sk-backup',
      model: 'backup-model-v2',
      protocol: 'responses',
      threshold: 3,
      probeIntervalMs: 60_000,
    },
  });
  const unsub = ds.subscribeDegraded((ev) => events.push(ev));
  t.after(unsub);

  // 未改道前：modelFor 返回主模型，显式传入 request.model 保持原值
  assert.equal(ds.isDegraded('heavy'), false);
  assert.equal(ds.modelFor('heavy'), 'deepseek-v4-pro');

  // 连续 3 次零内容流式中断
  for (let i = 1; i <= 3; i += 1) {
    const res = await ds.stream({
      lane: 'heavy',
      model: 'deepseek-v4-pro',
      input: `attempt-${i}`,
    });
    assert.equal(res.interrupted, true);
    assert.notEqual(res.failure, null);
    assert.equal(ds.failStreak, i, `第 ${i} 次零内容中断不应在响应头过早清零 failStreak`);
  }

  // 达阈值 3 后已切入改道态，收到 model/degraded 通知
  assert.equal(ds.isDegraded('heavy'), true);
  assert.equal(ds.isDegraded('light'), false, 'heavy 改道不影响 light lane');
  assert.equal(ds.modelFor('heavy'), 'backup-model-v2');
  assert.equal(ds.modelFor('light'), 'deepseek-flash');
  assert.equal(events.length, 1);
  assert.equal(events[0]?.degraded, true);
  assert.equal(events[0]?.lane, 'heavy');
  assert.equal(events[0]?.model, 'backup-model-v2');

  // ★ 反向断言（B 半核心）：改道态下即使调用方显式传主模型名，发往备用端点的请求体 model 必须被替换为 degraded.model
  const degradedRes = await ds.stream({
    lane: 'heavy',
    model: 'deepseek-v4-pro',
    input: 'after-degraded',
  });
  assert.equal(degradedRes.failure, null);
  assert.equal(degradedRes.text, '备用端点回复');
  assert.equal(backupHits.length, 1);
  assert.equal(backupHits[0]?.authorization, 'Bearer sk-backup');
  assert.notEqual(backupHits[0]?.model, 'deepseek-v4-pro', '改道时绝不允许把主模型名原样发往备用端点');
  assert.equal(backupHits[0]?.model, 'backup-model-v2');

  // 未到 probeIntervalMs（仅推进 30s < 60s）时继续走备用端点
  clock += 30_000;
  await ds.stream({ lane: 'heavy', model: 'deepseek-v4-pro', input: 'still-degraded' });
  assert.equal(primaryHits.length, 3);
  assert.equal(backupHits.length, 2);
  assert.equal(backupHits[1]?.model, 'backup-model-v2');

  // 推进到 >= 60s：触发探活，若主端点仍失败，维持改道态且不发恢复通知
  clock += 31_000;
  const failedProbe = await ds.stream({ lane: 'heavy', model: 'deepseek-v4-pro', input: 'probe-fail' });
  assert.equal(failedProbe.interrupted, true);
  assert.equal(primaryHits.length, 4);
  assert.equal(primaryHits[3]?.model, 'deepseek-v4-pro');
  assert.equal(ds.isDegraded('heavy'), true);
  assert.equal(events.length, 1);

  // 探活失败后未满下个 probeIntervalMs，继续走备用端点
  clock += 10_000;
  await ds.stream({ lane: 'heavy', model: 'deepseek-v4-pro', input: 'after-failed-probe' });
  assert.equal(backupHits.length, 3);

  // 主端点恢复，推进 >= 60s 后再次探活 ⇒ 成功并触发恢复通知
  primaryMode = 'ok';
  clock += 60_000;
  const restoredRes = await ds.stream({ lane: 'heavy', model: 'deepseek-v4-pro', input: 'probe-ok' });
  assert.equal(restoredRes.failure, null);
  assert.equal(restoredRes.text, '主端点恢复');
  assert.equal(ds.isDegraded('heavy'), false);
  assert.equal(ds.modelFor('heavy'), 'deepseek-v4-pro');
  assert.equal(events.length, 2);
  assert.equal(events[1]?.degraded, false);
  assert.equal(events[1]?.lane, 'heavy');
  assert.equal(events[1]?.model, 'deepseek-v4-pro');

  // 恢复后发请求走主端点，且显式 request.model 保持原值兼容
  await ds.stream({ lane: 'heavy', model: 'custom-override-model', input: 'after-restored' });
  assert.equal(primaryHits.length, 6);
  assert.equal(primaryHits[5]?.model, 'custom-override-model');
});

test('LINRE-002 A 半：aborted 中断不计入连续失败，已交付部分内容中断会清零连续失败', async (t) => {
  const primaryHits: RecordedHit[] = [];
  const backupHits: RecordedHit[] = [];
  let mode: 'hang' | 'partial-drop' | 'zero-drop' = 'hang';

  const primaryUrl = await startMockServer(t, primaryHits, (_req, res) => {
    if (mode === 'hang') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // 挂住等待客户端 abort
      return;
    }
    if (mode === 'partial-drop') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: '已有部分内容' })}\n\n`);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end();
  });
  const backupUrl = await startMockServer(t, backupHits, (_req, res, hit) => {
    sendResponsesSse(res, 'backup', hit.model);
  });

  const events: DegradedChangeEvent[] = [];
  const ds = new DsClient({
    baseUrl: primaryUrl,
    apiKey: 'sk-primary',
    heavyProtocol: 'responses',
    onDegradedChange: (ev) => events.push(ev),
    degradedRoute: {
      baseUrl: backupUrl,
      apiKey: 'sk-backup',
      model: 'backup-model',
      threshold: 2,
    },
  });

  // 1. 先 1 次零内容中断（连续失败 = 1）
  mode = 'zero-drop';
  await ds.stream({ lane: 'heavy', input: 'drop-1' });
  assert.equal(ds.failStreak, 1);
  assert.equal(ds.isDegraded('heavy'), false);

  // 2. 连续 2 次主动 abort（零内容）⇒ 不计入失败、不触发改道
  mode = 'hang';
  for (let i = 0; i < 2; i += 1) {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    await assert.rejects(
      () => ds.stream({ lane: 'heavy', input: `abort-${i}`, signal: ac.signal }),
      (err: unknown) => err instanceof Error && 'kind' in err && (err as { kind: string }).kind === 'aborted',
    );
  }
  assert.equal(ds.failStreak, 1, 'aborted 不应改变 failStreak');
  assert.equal(ds.isDegraded('heavy'), false);
  assert.equal(events.length, 0);

  // 3. 有部分文本交付的中断 ⇒ 经 noteDelivered() 清零连续失败
  mode = 'partial-drop';
  const partial = await ds.stream({ lane: 'heavy', input: 'partial' });
  assert.equal(partial.text, '已有部分内容');
  assert.equal(partial.interrupted, true);
  assert.equal(ds.failStreak, 0, '已交付内容的流应清零 failStreak');
  assert.equal(ds.isDegraded('heavy'), false);

  // 4. 清零后再来 1 次零内容中断，仍未达阈值 2，不会误改道
  mode = 'zero-drop';
  await ds.stream({ lane: 'heavy', input: 'drop-after-reset' });
  assert.equal(ds.failStreak, 1);
  assert.equal(ds.isDegraded('heavy'), false);
  assert.equal(backupHits.length, 0);
});

test('LINRE-002 B 半：generate() 连续失败改道至 Chat 协议备用端点并强制替换 model', async (t) => {
  const primaryHits: RecordedHit[] = [];
  const backupHits: RecordedHit[] = [];

  const primaryUrl = await startMockServer(t, primaryHits, (_req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'service unavailable' } }));
  });
  const backupUrl = await startMockServer(t, backupHits, (req, res, hit) => {
    if (req.url === '/chat/completions') {
      sendChatJson(res, '备用 chat 响应', hit.model);
      return;
    }
    sendResponsesJson(res, 'unexpected responses', hit.model);
  });

  const ds = new DsClient({
    baseUrl: primaryUrl,
    apiKey: 'sk-primary',
    heavyModel: 'primary-heavy',
    heavyProtocol: 'responses',
    maxAttempts: 1,
    sleep: async () => {},
    degradedRoute: {
      baseUrl: backupUrl,
      apiKey: 'sk-backup-chat',
      model: 'qwen-fallback',
      protocol: 'chat-completions',
      threshold: 2,
    },
  });

  for (let i = 0; i < 2; i += 1) {
    await assert.rejects(() => ds.generate({ lane: 'heavy', model: 'primary-heavy', input: `fail-${i}` }));
  }
  assert.equal(ds.isDegraded('heavy'), true);
  assert.equal(ds.modelFor('heavy'), 'qwen-fallback');
  assert.equal(ds.protocolFor('heavy'), 'chat-completions');

  const res = await ds.generate({ lane: 'heavy', model: 'primary-heavy', input: 'now-backup' });
  assert.equal(res.protocol, 'chat-completions');
  assert.equal(backupHits.length, 1);
  assert.equal(backupHits[0]?.url, '/chat/completions');
  assert.equal(backupHits[0]?.authorization, 'Bearer sk-backup-chat');
  assert.notEqual(backupHits[0]?.model, 'primary-heavy');
  assert.equal(backupHits[0]?.model, 'qwen-fallback');
});
