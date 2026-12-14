/**
 * MCP 客户端池与 killProcessTree 生命周期专项回归测试：
 * 1. runGracefulCancel 配合取消时及时 reap 旧进程，防覆盖泄漏；
 * 2. ensureReady / startConnection 的 shuttingDown 门禁；
 * 3. applyDeclarations 并发窗口、reason:'shutdown'、以及 registryRef 工具注销；
 * 4. wrapChildProcess 崩溃时捕获脱敏 stderr 尾部并带入 McpServerExitedError / startFailureText；
 * 5. onConnectionExit 补齐统计字段 & 稳定运行满 backoffResetMs 后 status().consecutiveFailures 自动归零；
 * 6. killProcessTree / killProcessTreeAsync 非阻塞终止子进程。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  MCP_ERROR_CODES,
  McpClientPool,
  type McpProcess,
  type McpServerEntry,
  type McpServerStoppedData,
} from '../src/mcp/client.ts';
import { killProcessTreeAsync } from '../src/process/kill-tree.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

async function waitFor(predicate: () => boolean, timeoutMs = 4_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`等待超时（${timeoutMs}ms）：${label}`);
}

test('runGracefulCancel：server 配合 notifications/cancelled 迅速回包后，旧进程必须被 reap 退出而不泄漏', async (t) => {
  const dir = tempDirSync('irmia-mcp-cancel-leak-');
  const scriptPath = join(dir, 'coop-cancel-server.mjs');
  writeFileSync(scriptPath, `
const active = new Map();
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'coop', version: '1.0.0' } } });
    } else if (msg.method === 'tools/list') {
      send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'slow', description: 'slow', inputSchema: { type: 'object', properties: {} } }] } });
    } else if (msg.method === 'notifications/cancelled') {
      const id = msg.params?.requestId;
      const timer = active.get(id);
      if (timer) {
        clearTimeout(timer);
        active.delete(id);
        // 像 linre-presence 一样配合取消并迅速回包
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'cancelled-ok' }] } });
      }
    } else if (msg.method === 'tools/call') {
      if (msg.params?.arguments?.fast) {
        send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'pid:' + process.pid }] } });
      } else {
        const timer = setTimeout(() => {
          active.delete(msg.id);
          send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'late' }] } });
        }, 30_000);
        active.set(msg.id, timer);
      }
    }
  }
});
process.stdin.on('end', () => process.exit(0));
process.stdin.on('close', () => process.exit(0));
`, 'utf8');

  const stopped: McpServerStoppedData[] = [];
  const pool = new McpClientPool({
    servers: [{ name: 'coop', command: process.execPath, args: [scriptPath], toolsCache: false }],
    dataDir: dir,
    rssSampler: null,
    cancelGraceMs: 400,
    shutdownStdinWaitMs: 500,
    emit: (type, data) => {
      if (type === 'mcp/server-stopped') stopped.push(data as McpServerStoppedData);
    },
  });
  t.after(async () => {
    await pool.shutdown();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. 正常调用取得首个 pid
  const first = await pool.callTool('coop', 'slow', { fast: true });
  assert.equal(first.isError ?? false, false, first.content);
  const pid1 = Number(first.content.replace('pid:', ''));
  assert.ok(Number.isInteger(pid1) && pid1 > 0);

  // 2. 发起慢调用并由 AbortSignal 中断 → server 迅速回 late response → 旧连接必须被 reap 退出
  const ac = new AbortController();
  const slowCall = pool.callTool('coop', 'slow', {}, { signal: ac.signal });
  setTimeout(() => ac.abort(), 80);
  const abortedRes = await slowCall;
  assert.equal(abortedRes.isError, true);
  assert.equal(abortedRes.error?.code, MCP_ERROR_CODES.aborted);

  await waitFor(() => stopped.length >= 1, 3_000, '配合取消的旧进程被优雅回收');
  assert.equal(stopped[0]?.reason, 'shutdown');

  // 验证 pid1 进程确实已退出（绝无泄漏）
  await waitFor(() => {
    try {
      process.kill(pid1, 0);
      return false;
    } catch {
      return true;
    }
  }, 3_000, '旧进程 pid1 必须已退出');

  // 3. 再次调用应正常拉起新进程（不同 pid）
  const second = await pool.callTool('coop', 'slow', { fast: true });
  assert.equal(second.isError ?? false, false, second.content);
  const pid2 = Number(second.content.replace('pid:', ''));
  assert.notEqual(pid2, pid1);
});

test('shuttingDown 门禁：shutdown 进行期间拦截并发拉起，permanent 模式停机后永不重拉', async (t) => {
  const dir = tempDirSync('irmia-mcp-shutdown-gate-');
  let spawns = 0;
  const exitRef: { fn: (() => void) | null } = { fn: null };
  const fakeProcess = {
    pid: 12345,
    onStdout: () => {},
    onStderr: () => {},
    onExit: (handler: (code: number | null, signal: string | null) => void) => {
      exitRef.fn = () => handler(0, null);
    },
    write: () => {},
    closeStdin: () => {},
    kill: () => { exitRef.fn?.(); },
  };
  const pool = new McpClientPool({
    servers: [
      { name: 'slow-stop', command: process.execPath, args: ['noop.mjs'] },
      { name: 'demo', command: process.execPath, args: ['noop.mjs'] },
    ],
    dataDir: dir,
    rssSampler: null,
    shutdownStdinWaitMs: 300,
    shutdownTermWaitMs: 300,
    shutdownKillGraceMs: 100,
    emit: () => {},
    spawner: (entry) => {
      spawns += 1;
      if (entry.name === 'slow-stop') return fakeProcess;
      throw new Error('should never spawn demo during/after permanent shutdown');
    },
  });
  t.after(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. 发起一个卡在握手的启动任务，同时触发 shutdown()：期间并发调用 demo 必须被门禁拒绝且不 spawn
  const pendingStart = pool.callTool('slow-stop', 'ping', {});
  await new Promise((r) => setTimeout(r, 20));
  const shutdownPromise = pool.shutdown({ permanent: true });
  const concurrentRes = await pool.callTool('demo', 'ping', {});
  assert.equal(concurrentRes.isError, true);
  assert.equal(spawns, 1, 'shutdown 进行期间不能再 spawn 新 server');
  exitRef.fn?.();
  await shutdownPromise;
  await pendingStart;

  // 2. permanent shutdown 返回后，后续调用绝不再 spawn
  const res = await pool.callTool('demo', 'ping', {});
  assert.equal(res.isError, true);
  assert.equal(spawns, 1, 'permanent shutdown 之后绝不能再 spawn 新进程');
  await assert.rejects(() => pool.listTools('demo', { requireConnected: true }), /已停止|shutdown/u);
  assert.equal(spawns, 1);
});

test('applyDeclarations：热更移除 server 记 reason:shutdown 且从 registryRef 注销工具', async (t) => {
  const dir = tempDirSync('irmia-mcp-apply-unreg-');
  const scriptPath = join(dir, 'echo-server.mjs');
  writeFileSync(scriptPath, `
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'echo', version: '1.0.0' } } });
    } else if (msg.method === 'tools/list') {
      send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }] } });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`, 'utf8');

  const registry = new ToolRegistry();
  const stopped: McpServerStoppedData[] = [];
  const pool = new McpClientPool({
    servers: [{ name: 'echo', command: process.execPath, args: [scriptPath], toolsCache: false }],
    dataDir: dir,
    registry,
    rssSampler: null,
    emit: (type, data) => {
      if (type === 'mcp/server-stopped') stopped.push(data as McpServerStoppedData);
    },
  });
  t.after(async () => {
    await pool.shutdown();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  await pool.registerAll();
  assert.ok(registry.get('mcp__echo__ping') !== null, '启动后工具已注册进 registry');

  const change = await pool.applyDeclarations([]);
  assert.deepEqual(change.removed, ['echo']);
  assert.equal(registry.get('mcp__echo__ping'), null, '热更移除 server 后必须从 registry 注销旧工具');
  assert.equal(stopped[0]?.reason, 'shutdown', '正常声明热更应记 shutdown 而非 crashed');
});

test('wrapChildProcess 崩溃时捕获脱敏 stderr 并带入 startFailureText', async (t) => {
  const dir = tempDirSync('irmia-mcp-stderr-crash-');
  const crashScript = join(dir, 'crash.mjs');
  writeFileSync(crashScript, `
process.stderr.write('Error [ERR_MODULE_NOT_FOUND]: missing_helper.mjs?token=top_secret_val\\n');
process.exit(1);
`, 'utf8');

  const pool = new McpClientPool({
    servers: [{ name: 'crasher', command: process.execPath, args: [crashScript], toolsCache: false }],
    dataDir: dir,
    rssSampler: null,
    emit: () => {},
  });
  t.after(async () => {
    await pool.shutdown();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const res = await pool.callTool('crasher', 'any', {});
  assert.equal(res.isError, true);
  assert.equal(res.error?.code, MCP_ERROR_CODES.spawnFailed);
  assert.match(res.content, /code=1/u);
  assert.match(res.content, /ERR_MODULE_NOT_FOUND/u, '回执必须带出崩溃 stderr 尾部便于诊断');
  assert.doesNotMatch(res.content, /top_secret_val/u, 'stderr 尾部敏感 token 必须已脱敏');
});

test('稳定运行满 backoffResetMs 后 status().consecutiveFailures 自动归零 & onConnectionExit 补齐统计字段', async (t) => {
  const dir = tempDirSync('irmia-mcp-stats-reset-');
  let clock = 10_000_000;
  let shouldFail = true;
  const triggerExitRef: { fn: ((code: number | null, signal: string | null) => void) | null } = { fn: null };
  const stopped: McpServerStoppedData[] = [];

  const spawner = (_entry: McpServerEntry): McpProcess => {
    if (shouldFail) throw new Error('boom-once');
    let stdoutCb: ((chunk: string) => void) | null = null;
    return {
      pid: 42424,
      onStdout: (cb) => { stdoutCb = cb; },
      onStderr: () => {},
      onExit: (cb) => { triggerExitRef.fn = cb; },
      write: (line) => {
        const msg = JSON.parse(line) as { id?: number; method?: string };
        if (msg.method === 'initialize') {
          queueMicrotask(() => {
            stdoutCb?.(`${JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'stub', version: '1.0.0' } },
            })}\n`);
          });
        } else if (msg.method === 'tools/list') {
          queueMicrotask(() => {
            stdoutCb?.(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } })}\n`);
          });
        }
      },
      closeStdin: () => {},
      kill: () => {},
    };
  };

  const pool = new McpClientPool({
    servers: [{ name: 'stub', command: 'node', args: ['stub.mjs'], toolsCache: false }],
    dataDir: dir,
    rssSampler: null,
    now: () => clock,
    backoffBaseMs: 1_000,
    backoffResetMs: 5_000,
    spawner,
    emit: (type, data) => {
      if (type === 'mcp/server-stopped') stopped.push(data as McpServerStoppedData);
    },
  });
  t.after(async () => {
    await pool.shutdown();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1. 失败一次 → consecutiveFailures=1
  const r1 = await pool.callTool('stub', 'noop', {});
  assert.equal(r1.isError, true);
  assert.equal(pool.status()[0]?.consecutiveFailures, 1);

  // 2. 退避过后启动成功 → 未满窗口仍为 1
  clock += 1_500;
  shouldFail = false;
  await pool.listTools('stub', { requireConnected: true });
  assert.equal(pool.status()[0]?.consecutiveFailures, 1);

  // 3. 稳定运行满 backoffResetMs → status() 自动清零为 0（无需等下次失败）
  clock += 5_500;
  assert.equal(pool.status()[0]?.consecutiveFailures, 0);

  // 4. 异常退出 → onConnectionExit 补齐 uptimeMs/inFlightPeak/rssMb 与 lastStopReason
  assert.ok(triggerExitRef.fn !== null);
  triggerExitRef.fn(1, null);
  assert.equal(pool.status()[0]?.lastStopReason, 'crashed');
  assert.ok(pool.status()[0]!.lastReclaimedAtMs !== null);
  assert.equal(stopped.length, 1);
  assert.equal(stopped[0]?.reason, 'crashed');
  assert.equal(typeof stopped[0]?.uptimeMs, 'number');
  assert.ok((stopped[0]?.uptimeMs ?? 0) >= 5_500);
  assert.equal(typeof stopped[0]?.inFlightPeak, 'number');
});

test('killProcessTreeAsync 非阻塞终止子进程', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const outcome = await killProcessTreeAsync(child, { forceTree: true, timeoutMs: 2_000 });
  await exited;
  assert.equal(outcome.usedTaskkill, process.platform === 'win32');
});
