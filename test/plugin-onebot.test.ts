/**
 * 内置插件 `linre-onebot` 单测：
 *   1. 插件包扫描与 manifest / mcp.json 规范性校验
 *   2. 端点发现（env 覆盖、从已安装插件包深层目录向上定位 config.json、token 遮罩）
 *   3. 动作目录检索与 query_action 只读拦截
 *   4. 真实 stdio MCP 子进程 + 假 OneBot 11 WebSocket 服务端端到端闭环
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { join, resolve } from 'node:path';
import test, { describe } from 'node:test';

import { parseFrame } from '../src/channel/ws-client.ts';
import { scanPluginPackage } from '../src/plugin/package-store.ts';
import { tempDirSync } from './helpers/temp-dirs.ts';

// @ts-expect-error ESM .mjs plugin helper without declaration file
import { getActionEntry, isReadOnlyAction, loadActionCatalog, searchActions } from '../plugins/builtin/linre-onebot/lib/catalog.mjs';
// @ts-expect-error ESM .mjs plugin helper without declaration file
import { OneBotWsClient, buildOneBotConnectUrl, maskWsUrl, resolveOneBotEndpoint } from '../plugins/builtin/linre-onebot/lib/ws-client.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const PLUGIN_DIR = join(REPO_ROOT, 'plugins', 'builtin', 'linre-onebot');
const SERVER_SCRIPT = join(PLUGIN_DIR, 'server.mjs');
const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function buildServerTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

interface FakeOneBotWsServer {
  url: string;
  requests: Array<{ action: string; params: Record<string, unknown>; echo: string }>;
  handshakes: string[];
  close(): Promise<void>;
}

async function startFakeOneBotWs(expectedToken = ''): Promise<FakeOneBotWsServer> {
  const requests: Array<{ action: string; params: Record<string, unknown>; echo: string }> = [];
  const handshakes: string[] = [];
  const sockets = new Set<Socket>();

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let upgraded = false;
    let buf: Buffer = Buffer.alloc(0);

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const head = buf.subarray(0, idx).toString('utf8');
        buf = buf.subarray(idx + 4);
        const lines = head.split('\r\n');
        const reqPath = (lines[0] ?? '').split(' ')[1] ?? '/';
        handshakes.push(reqPath);
        const headers = new Map<string, string>();
        for (const line of lines.slice(1)) {
          const sep = line.indexOf(':');
          if (sep > 0) headers.set(line.slice(0, sep).trim().toLowerCase(), line.slice(sep + 1).trim());
        }
        const url = new URL(reqPath, 'http://127.0.0.1');
        if (expectedToken && url.searchParams.get('access_token') !== expectedToken) {
          socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n');
          return;
        }
        const key = headers.get('sec-websocket-key') ?? '';
        const accept = createHash('sha1').update(key + WS_MAGIC).digest('base64');
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\n'
          + 'Upgrade: websocket\r\n'
          + 'Connection: Upgrade\r\n'
          + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
        upgraded = true;
        // 主动推送一条心跳事件，验证客户端会静默忽略非 echo 推送
        socket.write(buildServerTextFrame(JSON.stringify({ post_type: 'meta_event', meta_event_type: 'heartbeat' })));
      }

      while (upgraded && buf.length >= 2) {
        const parsed = parseFrame(buf, 1024 * 1024);
        if (parsed.kind === 'need-more') break;
        if (parsed.kind === 'protocol-error') {
          socket.end();
          return;
        }
        buf = buf.subarray(parsed.consumed);
        if (parsed.header.opcode === 0x08) {
          socket.end();
          return;
        }
        if (parsed.header.opcode !== 0x01) continue;
        const req = JSON.parse(parsed.payload.toString('utf8')) as {
          action: string;
          params?: Record<string, unknown>;
          echo: string;
        };
        requests.push({ action: req.action, params: req.params ?? {}, echo: req.echo });
        let data: unknown = { ok: true };
        if (req.action === 'get_stranger_info') {
          data = { user_id: req.params?.user_id, nickname: 'BerryTest', age: 18, sex: 'unknown' };
        } else if (req.action === 'send_poke') {
          data = null;
        }
        socket.write(buildServerTextFrame(JSON.stringify({
          status: 'ok',
          retcode: 0,
          data,
          echo: req.echo,
        })));
      }
    });
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const addr = server.address();
  assert(addr && typeof addr === 'object');

  return {
    url: `ws://127.0.0.1:${addr.port}`,
    requests,
    handshakes,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

describe('plugins/builtin/linre-onebot', () => {
  test('插件包通过 scanPluginPackage 规范校验', () => {
    const pkg = scanPluginPackage(PLUGIN_DIR);
    assert.equal(pkg.manifest.id, 'linre-onebot');
    assert.equal(pkg.manifest.apiVersion, 1);
    assert.equal(pkg.manifest.contributions.mcp, 'mcp.json');
    assert.ok(pkg.contentHash.length >= 16);
  });

  test('端点解析支持 env 覆盖、深层安装目录向上找 config.json 与 token 遮罩', () => {
    const root = tempDirSync('linre-onebot-cfg-');
    const fakeInstalledDir = join(root, 'data', 'plugins', 'packages', 'linre-onebot', 'abc123');
    mkdirSync(fakeInstalledDir, { recursive: true });
    writeFileSync(join(root, 'config.json'), JSON.stringify({
      channels: {
        onebot: {
          wsUrl: 'ws://qqbot-latest:3001',
          accessToken: 'secret-token-xyz',
        },
      },
    }), 'utf8');

    const discovered = resolveOneBotEndpoint({ cwd: fakeInstalledDir, baseDir: fakeInstalledDir, env: {} });
    assert.equal(discovered.wsUrl, 'ws://qqbot-latest:3001');
    assert.equal(discovered.accessToken, 'secret-token-xyz');

    const overridden = resolveOneBotEndpoint({
      cwd: fakeInstalledDir,
      baseDir: fakeInstalledDir,
      env: { ONEBOT_WS_URL: 'ws://127.0.0.1:3999', ONEBOT_ACCESS_TOKEN: 'env-tok' },
    });
    assert.equal(overridden.wsUrl, 'ws://127.0.0.1:3999');
    assert.equal(overridden.accessToken, 'env-tok');

    const fullUrl = buildOneBotConnectUrl(overridden.wsUrl, overridden.accessToken);
    assert.ok(fullUrl.includes('access_token=env-tok'));
    const masked = maskWsUrl(fullUrl);
    assert.ok(!masked.includes('env-tok'));
    assert.ok(masked.includes('access_token=***'));
  });

  test('端点解析补读宿主 data/.keys.json 并按 env > config > keys 优先级合并', () => {
    const root = tempDirSync('linre-onebot-keys-');
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(root, 'config.json'), JSON.stringify({
      channels: {
        onebot: {
          wsUrl: 'ws://127.0.0.1:3101',
          tokenEnv: 'CUSTOM_OB_TOKEN',
        },
      },
    }), 'utf8');
    writeFileSync(join(dataDir, '.keys.json'), JSON.stringify({
      onebotToken: 'keys-secret-tok',
    }), 'utf8');

    // 1) 无环境变量且 config.json 未写明文 accessToken ⇒ 从 data/.keys.json 读取 onebotToken
    const fromKeys = resolveOneBotEndpoint({ cwd: root, baseDir: root, env: {} });
    assert.equal(fromKeys.wsUrl, 'ws://127.0.0.1:3101');
    assert.equal(fromKeys.accessToken, 'keys-secret-tok');

    // 2) config.json 显式明文 accessToken 优先于 .keys.json
    writeFileSync(join(root, 'config.json'), JSON.stringify({
      channels: {
        onebot: {
          wsUrl: 'ws://127.0.0.1:3101',
          tokenEnv: 'CUSTOM_OB_TOKEN',
          accessToken: 'cfg-direct-tok',
        },
      },
    }), 'utf8');
    const fromCfg = resolveOneBotEndpoint({ cwd: root, baseDir: root, env: {} });
    assert.equal(fromCfg.accessToken, 'cfg-direct-tok');

    // 3) 环境变量（含自定义 tokenEnv）压过 config.json 与 .keys.json
    const fromCustomEnv = resolveOneBotEndpoint({
      cwd: root,
      baseDir: root,
      env: { CUSTOM_OB_TOKEN: 'custom-env-tok' },
    });
    assert.equal(fromCustomEnv.accessToken, 'custom-env-tok');

    // 4) 自定义 dataDir 下的 .keys.json 也能命中
    const customRoot = tempDirSync('linre-onebot-custom-data-');
    const customData = join(customRoot, 'alt-data');
    mkdirSync(customData, { recursive: true });
    writeFileSync(join(customRoot, 'config.json'), JSON.stringify({
      dataDir: 'alt-data',
      channels: { onebot: { wsUrl: 'ws://127.0.0.1:3201' } },
    }), 'utf8');
    writeFileSync(join(customData, '.keys.json'), JSON.stringify({
      onebotToken: 'alt-data-key',
    }), 'utf8');
    const fromAltData = resolveOneBotEndpoint({ cwd: customRoot, baseDir: customRoot, env: {} });
    assert.equal(fromAltData.wsUrl, 'ws://127.0.0.1:3201');
    assert.equal(fromAltData.accessToken, 'alt-data-key');
  });

  test('OneBotWsClient 旧连接延迟 error/close 不会误杀新连接的在途请求', async () => {
    type WsEventListener = (event: Record<string, unknown>) => void;

    class MockWebSocket {
      static instances: MockWebSocket[] = [];
      readonly url: string;
      readyState = 0;
      sent: string[] = [];
      closeCalls = 0;
      private readonly listeners = new Map<string, Set<WsEventListener>>();

      constructor(url: string) {
        this.url = url;
        MockWebSocket.instances.push(this);
      }

      addEventListener(type: string, listener: WsEventListener): void {
        let bucket = this.listeners.get(type);
        if (!bucket) {
          bucket = new Set();
          this.listeners.set(type, bucket);
        }
        bucket.add(listener);
      }

      send(payload: string): void {
        this.sent.push(payload);
      }

      close(): void {
        this.closeCalls += 1;
        this.readyState = 3;
      }

      emit(type: string, event: Record<string, unknown> = {}): void {
        if (type === 'open') this.readyState = 1;
        if (type === 'close') this.readyState = 3;
        for (const listener of this.listeners.get(type) ?? []) {
          listener(event);
        }
      }
    }

    const client = new OneBotWsClient({
      WebSocketImpl: MockWebSocket,
      connectTimeoutMs: 25,
      actionTimeoutMs: 1000,
      idleCloseMs: 60_000,
      resolveEndpoint: () => ({ wsUrl: 'ws://127.0.0.1:3001', accessToken: '' }),
    });

    // 1) 第一次连接握手超时（settled=true，旧 ws1 尚未派发 error/close）
    await assert.rejects(
      () => client.callAction('get_login_info', {}),
      /连接 OneBot WebSocket 超时/u,
    );
    const staleWs = MockWebSocket.instances[0];
    assert.ok(staleWs !== undefined);
    assert.equal(staleWs.closeCalls, 1);

    // 2) 立刻发起第二次请求建立新连接 ws2
    const secondCall = client.callAction('get_stranger_info', { user_id: 42 });
    const freshWs = MockWebSocket.instances[1];
    assert.ok(freshWs !== undefined);
    freshWs.emit('open');

    // 等待 send 落到 freshWs
    await new Promise((resolveTick) => setTimeout(resolveTick, 10));
    assert.equal(freshWs.sent.length, 1);
    const req = JSON.parse(freshWs.sent[0]!) as { echo: string };

    // 3) 此时旧连接 staleWs 延迟触发 error 与 close，绝不能误杀 freshWs 的在途请求
    staleWs.emit('error', { message: 'stale socket error' });
    staleWs.emit('close', { code: 1006, reason: 'stale closed' });
    assert.equal(client.ws, freshWs);

    // 4) freshWs 正常返回响应，请求应成功 resolve
    freshWs.emit('message', {
      data: JSON.stringify({ status: 'ok', retcode: 0, data: { nickname: 'FreshOk' }, echo: req.echo }),
    });
    const res = await secondCall as { ok: boolean; data: { nickname: string } };
    assert.equal(res.ok, true);
    assert.equal(res.data.nickname, 'FreshOk');

    client.close();
  });

  test('动作目录支持中文同义检索、单条详情与读写权限判定', async () => {
    const catalog = await loadActionCatalog(REPO_ROOT);
    assert.ok(catalog.totalCount >= 40);

    const profileHits = searchActions(catalog, { query: '资料卡 年龄' });
    assert.ok(profileHits.some((item: { name: string }) => item.name === 'get_stranger_info'));

    const pokeHits = searchActions(catalog, { query: '戳一戳' });
    assert.ok(pokeHits.some((item: { name: string }) => item.name === 'send_poke'));

    const entry = getActionEntry(catalog, 'get_stranger_info');
    assert.equal(entry?.name, 'get_stranger_info');
    assert.equal(entry?.readOnly, true);

    assert.equal(isReadOnlyAction('get_stranger_info', catalog), true);
    assert.equal(isReadOnlyAction('send_poke', catalog), false);
    assert.equal(isReadOnlyAction('set_group_ban', catalog), false);
    assert.equal(isReadOnlyAction('get_custom_unknown', catalog), true);
    assert.equal(isReadOnlyAction('set_custom_unknown', catalog), false);
  });

  test('stdio MCP 服务端与假 OneBot WS 端到端闭环（查资料卡 + 只读拦截 + 写动作调用）', async (t) => {
    const fakeWs = await startFakeOneBotWs('tok-42');
    t.after(async () => { await fakeWs.close(); });

    const child = spawn(process.execPath, [SERVER_SCRIPT], {
      cwd: PLUGIN_DIR,
      env: {
        ...process.env,
        ONEBOT_WS_URL: fakeWs.url,
        ONEBOT_ACCESS_TOKEN: 'tok-42',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    t.after(() => {
      if (!child.killed) child.kill();
    });

    const pending = new Map<number, (msg: Record<string, unknown>) => void>();
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        const id = msg.id as number | undefined;
        if (id !== undefined && pending.has(id)) {
          const resolveMsg = pending.get(id)!;
          pending.delete(id);
          resolveMsg(msg);
        }
      }
    });

    let nextId = 1;
    const rpc = (method: string, params?: Record<string, unknown>) => new Promise<Record<string, unknown>>((resolveRpc, rejectRpc) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectRpc(new Error(`RPC ${method} timed out`));
      }, 8000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolveRpc(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`);
    });

    const init = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
    assert.equal((init.result as { serverInfo: { name: string } }).serverInfo.name, 'linre-onebot');

    const listed = await rpc('tools/list');
    const toolNames = ((listed.result as { tools: Array<{ name: string }> }).tools).map((x) => x.name);
    assert.deepEqual(toolNames, ['search_actions', 'get_action', 'query_action', 'invoke_action']);

    // 1) query_action 拒绝写动作，且不发 WS 请求
    const denied = await rpc('tools/call', { name: 'query_action', arguments: { action: 'send_poke', params: { user_id: 123 } } });
    const deniedRes = denied.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(deniedRes.isError, true);
    assert.match(deniedRes.content[0]!.text, /不是只读查询动作/);
    assert.equal(fakeWs.requests.length, 0);

    // 2) query_action 正常查询 get_stranger_info
    const query = await rpc('tools/call', { name: 'query_action', arguments: { action: 'get_stranger_info', params: { user_id: 3891958380, no_cache: true } } });
    const queryRes = query.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(queryRes.isError, true);
    const parsedQuery = JSON.parse(queryRes.content[0]!.text) as { ok: boolean; data: { nickname: string; age: number }; endpoint: string };
    assert.equal(parsedQuery.ok, true);
    assert.equal(parsedQuery.data.nickname, 'BerryTest');
    assert.equal(parsedQuery.data.age, 18);
    assert.ok(!parsedQuery.endpoint.includes('tok-42'));

    // 3) invoke_action 正常执行写动作 send_poke（复用同一条 WS 连接）
    const poke = await rpc('tools/call', { name: 'invoke_action', arguments: { action: 'send_poke', params: { group_id: 1082285662, user_id: 3891958380 } } });
    const pokeRes = poke.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.notEqual(pokeRes.isError, true);

    assert.equal(fakeWs.handshakes.length, 1);
    assert.equal(fakeWs.requests.length, 2);
    assert.equal(fakeWs.requests[0]!.action, 'get_stranger_info');
    assert.equal(fakeWs.requests[1]!.action, 'send_poke');

    child.stdin.end();
  });
});
