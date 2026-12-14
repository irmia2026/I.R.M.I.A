import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { installPluginPackage } from '../src/plugin/package-store.ts';
import { PresenceStateMachine } from '../src/runtime/presence-state.ts';

async function startIsolatedPresenceMcp(dataDir: string) {
  const pkg = installPluginPackage(resolve('plugins/builtin/linre-presence'), dataDir);
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: pkg.rootDir,
    env: { ...process.env, IRMIA_DATA_DIR: dataDir },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses = new Map<number, (msg: Record<string, unknown>) => void>();
  let stderr = '';
  let buf = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderr += chunk; });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (typeof msg['id'] === 'number') {
        const resolver = responses.get(msg['id']);
        if (resolver) {
          responses.delete(msg['id']);
          resolver(msg);
        }
      }
    }
  });

  const rpc = (id: number, method: string, params: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
      const t = setTimeout(() => rejectPromise(new Error(`rpc timeout ${method}; stderr=${stderr}`)), 8000);
      responses.set(id, (msg) => {
        clearTimeout(t);
        resolvePromise(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolveExit) => {
        child.once('exit', () => resolveExit());
      });
      try { child.stdin.end(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
      await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 2000))]);
    }
  };

  return { child, rpc, pkg, close, getStderr: () => stderr };
}

test('linre-presence 隔离安装后消费宿主 session.json(v2) 联动 wait_messages 与 leave_channel', async () => {
  const root = join(tmpdir(), `linre-presence-link-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  const eventsDir = join(root, 'events');
  mkdirSync(eventsDir, { recursive: true });

  const now = Date.now();
  const lines = [
    JSON.stringify({
      seq: 1,
      ts: new Date(now - 20_000).toISOString(),
      type: 'channel/message',
      data: { channel: 'onebot', chatType: 'group', chatId: '705463642', person: '10001', nickname: '测试群友', text: '历史第一句', messageId: 'm1' },
    }),
  ];
  const eventFile = join(eventsDir, '000000000001.jsonl');
  writeFileSync(eventFile, `${lines.join('\n')}\n`, 'utf8');

  // C3 单一真相源：宿主 PresenceStateMachine 经 read_channel 落盘 session.json (v2)
  const sm = new PresenceStateMachine({ dataDir: root, now: () => now });
  sm.afterToolResult({
    toolName: 'read_channel',
    args: { sid: 'onebot:group:705463642', limit: 20 },
    status: 'ok',
    latestSeq: 1,
  });

  const proc = await startIsolatedPresenceMcp(root);
  try {
    const init = await proc.rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0.1' } });
    const initResult = init['result'] as { serverInfo?: { name?: string } } | undefined;
    assert.equal(initResult?.serverInfo?.name, 'linre-presence');

    const waitPromise = proc.rpc(2, 'tools/call', { name: 'wait_messages', arguments: { seconds: 3, graceMs: 0 } });
    await new Promise((r) => setTimeout(r, 200));
    const nextLine = JSON.stringify({
      seq: 2,
      ts: new Date().toISOString(),
      type: 'channel/message',
      data: { channel: 'onebot', chatType: 'group', chatId: '705463642', person: '10001', nickname: '测试群友', text: '跟进第二句', messageId: 'm2' },
    });
    writeFileSync(eventFile, `${readFileSync(eventFile, 'utf8')}${nextLine}\n`, 'utf8');

    const waitRes = await waitPromise;
    const waitBody = waitRes['result'] as { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
    const text = waitBody?.content?.[0]?.text ?? '';
    assert.equal(waitBody?.isError, undefined, text);
    assert.match(text, /onebot:group:705463642/u);
    assert.match(text, /跟进第二句/u);

    const leaveRes = await proc.rpc(3, 'tools/call', { name: 'leave_channel', arguments: {} });
    const leaveBody = leaveRes['result'] as { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
    assert.equal(leaveBody?.isError, undefined);
    assert.match(leaveBody?.content?.[0]?.text ?? '', /已退出 onebot:group:705463642/u);
  } finally {
    await proc.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('linre-presence 冷启动/空闲回收后 wait_messages 不丢失 cursorSeq 到 EOF 之间的离线消息', async () => {
  const root = join(tmpdir(), `linre-presence-catchup-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  const eventsDir = join(root, 'events');
  mkdirSync(eventsDir, { recursive: true });

  const now = Date.now();
  const eventFile = join(eventsDir, '000000000001.jsonl');
  const seededEvents = [
    {
      seq: 10,
      ts: new Date(now - 30_000).toISOString(),
      type: 'channel/message',
      data: { channel: 'onebot', chatType: 'group', chatId: '888001', person: '10001', nickname: '甲', text: '进场前旧消息', messageId: 'm10' },
    },
    {
      seq: 11,
      ts: new Date(now - 5_000).toISOString(),
      type: 'channel/message',
      data: { channel: 'onebot', chatType: 'group', chatId: '888001', person: '10002', nickname: '乙', text: '冷启动前刚到的新消息A', messageId: 'm11' },
    },
    {
      seq: 12,
      ts: new Date(now - 2_000).toISOString(),
      type: 'channel/message',
      data: { channel: 'onebot', chatType: 'group', chatId: '888001', person: '10002', nickname: '乙', text: '冷启动前刚到的新消息B', messageId: 'm12' },
    },
  ];
  writeFileSync(eventFile, `${seededEvents.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');

  // 宿主在 seq=10 进场，随后 seq=11,12 写入日志，此时 linre-presence MCP 才冷启动
  const sm = new PresenceStateMachine({ dataDir: root, now: () => now });
  sm.afterToolResult({
    toolName: 'read_channel',
    args: { sid: 'onebot:group:888001', limit: 20 },
    status: 'ok',
    latestSeq: 10,
  });

  const proc = await startIsolatedPresenceMcp(root);
  try {
    await proc.rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0.1' } });
    const waitRes = await proc.rpc(2, 'tools/call', { name: 'wait_messages', arguments: { seconds: 2, graceMs: 0 } });
    const waitBody = waitRes['result'] as { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
    const text = waitBody?.content?.[0]?.text ?? '';
    assert.equal(waitBody?.isError, undefined, text);
    assert.doesNotMatch(text, /进场前旧消息/u);
    assert.match(text, /冷启动前刚到的新消息A/u);
    assert.match(text, /冷启动前刚到的新消息B/u);
  } finally {
    await proc.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
