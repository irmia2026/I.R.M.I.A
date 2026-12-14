import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_WS_URL = 'ws://127.0.0.1:3001';
const DEFAULT_ACTION_TIMEOUT_MS = 12_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 8_000;
const DEFAULT_IDLE_CLOSE_MS = 60_000;

function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function collectSearchRoots(startDirs) {
  const seen = new Set();
  const ordered = [];
  for (const raw of startDirs) {
    if (!raw) continue;
    let current = resolve(raw);
    for (let depth = 0; depth < 9; depth += 1) {
      if (!seen.has(current)) {
        seen.add(current);
        ordered.push(current);
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return ordered;
}

function extractOneBotFromConfig(cfg, env) {
  const onebot = cfg?.channels?.onebot;
  if (!onebot || typeof onebot !== 'object') return null;
  const wsUrl = typeof onebot.wsUrl === 'string' && onebot.wsUrl.trim() ? onebot.wsUrl.trim() : '';
  const directToken = typeof onebot.accessToken === 'string' && onebot.accessToken.trim() ? onebot.accessToken.trim() : '';
  const tokenEnvName = typeof onebot.tokenEnv === 'string' && onebot.tokenEnv.trim()
    ? onebot.tokenEnv.trim()
    : typeof onebot.accessTokenEnv === 'string' && onebot.accessTokenEnv.trim()
      ? onebot.accessTokenEnv.trim()
      : 'ONEBOT_ACCESS_TOKEN';
  const namedEnvToken = typeof env[tokenEnvName] === 'string' && env[tokenEnvName].trim()
    ? env[tokenEnvName].trim()
    : '';
  if (!wsUrl) return null;
  return {
    wsUrl,
    directToken,
    namedEnvToken,
  };
}

function readOneBotTokenFromKeys(candidatePaths) {
  const seen = new Set();
  for (const filePath of candidatePaths) {
    if (!filePath) continue;
    const resolved = resolve(filePath);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const doc = readJsonSafe(resolved);
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) continue;
    const token = typeof doc.onebotToken === 'string' ? doc.onebotToken.trim() : '';
    if (token) return token;
  }
  return '';
}

function collectKeysPaths(options, searchRoots, repoRoot, configMeta = null) {
  const candidates = [];
  if (typeof options.keysPath === 'string' && options.keysPath.trim()) {
    candidates.push(options.keysPath.trim());
  }
  if (configMeta) {
    const configDir = dirname(resolve(configMeta.filePath));
    const configuredDataDir = typeof configMeta.cfg?.dataDir === 'string' ? configMeta.cfg.dataDir.trim() : '';
    if (configuredDataDir) {
      candidates.push(join(resolve(configDir, configuredDataDir), '.keys.json'));
    }
    candidates.push(join(configDir, 'data', '.keys.json'));
    candidates.push(join(configDir, '.keys.json'));
  }
  if (repoRoot) {
    candidates.push(join(repoRoot, 'data', '.keys.json'));
  }
  for (const dir of searchRoots) {
    candidates.push(join(dir, 'data', '.keys.json'));
    candidates.push(join(dir, '.keys.json'));
  }
  return candidates;
}

function extractOneBotFromSnowLumaConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return null;
  const wsServers = Array.isArray(cfg.wsServers)
    ? cfg.wsServers
    : Array.isArray(cfg.network?.websocketServers)
      ? cfg.network.websocketServers
      : [];
  const enabled = wsServers.find((item) => item && item.enable !== false && (item.port || item.url));
  if (!enabled) return null;
  const host = typeof enabled.host === 'string' && enabled.host && enabled.host !== '0.0.0.0'
    ? enabled.host
    : '127.0.0.1';
  const wsUrl = typeof enabled.url === 'string' && enabled.url.trim()
    ? enabled.url.trim()
    : `ws://${host}:${Number(enabled.port) || 3001}`;
  const accessToken = typeof enabled.token === 'string'
    ? enabled.token.trim()
    : typeof enabled.accessToken === 'string'
      ? enabled.accessToken.trim()
      : '';
  return { wsUrl, accessToken };
}

export function locateRepoRoot(options = {}) {
  const roots = collectSearchRoots([
    options.cwd ?? process.cwd(),
    options.baseDir ?? MODULE_DIR,
  ]);
  for (const dir of roots) {
    if (
      existsSync(join(dir, 'package.json')) &&
      (existsSync(join(dir, 'config.json')) || existsSync(join(dir, 'data', 'config.json')) || existsSync(join(dir, 'plugins', 'builtin')))
    ) {
      return dir;
    }
  }
  return null;
}

export function resolveOneBotEndpoint(options = {}) {
  const env = options.env ?? process.env;
  const envUrl = typeof env.ONEBOT_WS_URL === 'string' ? env.ONEBOT_WS_URL.trim() : '';
  const envToken = typeof env.ONEBOT_ACCESS_TOKEN === 'string' ? env.ONEBOT_ACCESS_TOKEN.trim() : '';
  const repoRoot = locateRepoRoot(options);
  const searchRoots = collectSearchRoots([
    options.cwd ?? process.cwd(),
    options.baseDir ?? MODULE_DIR,
  ]);

  if (envUrl) {
    const keysToken = envToken
      ? ''
      : readOneBotTokenFromKeys(collectKeysPaths(options, searchRoots, repoRoot));
    return {
      wsUrl: envUrl,
      accessToken: envToken || keysToken,
      source: 'env:ONEBOT_WS_URL',
      repoRoot,
    };
  }

  const explicitConfigPath = options.configPath ?? env.IRMIA_CONFIG_PATH;
  if (explicitConfigPath) {
    const cfg = readJsonSafe(explicitConfigPath);
    const parsed = extractOneBotFromConfig(cfg, env);
    if (parsed) {
      const mergedEnvToken = parsed.namedEnvToken || envToken;
      const keysToken = (mergedEnvToken || parsed.directToken)
        ? ''
        : readOneBotTokenFromKeys(collectKeysPaths(options, searchRoots, repoRoot, { filePath: explicitConfigPath, cfg }));
      return {
        wsUrl: parsed.wsUrl,
        accessToken: mergedEnvToken || parsed.directToken || keysToken,
        source: explicitConfigPath,
        repoRoot,
      };
    }
  }

  for (const dir of searchRoots) {
    for (const candidate of [join(dir, 'config.json'), join(dir, 'data', 'config.json')]) {
      const cfg = readJsonSafe(candidate);
      const parsed = extractOneBotFromConfig(cfg, env);
      if (parsed) {
        const effectiveRoot = repoRoot ?? dir;
        const mergedEnvToken = parsed.namedEnvToken || envToken;
        const keysToken = (mergedEnvToken || parsed.directToken)
          ? ''
          : readOneBotTokenFromKeys(collectKeysPaths(options, searchRoots, effectiveRoot, { filePath: candidate, cfg }));
        return {
          wsUrl: parsed.wsUrl,
          accessToken: mergedEnvToken || parsed.directToken || keysToken,
          source: candidate,
          repoRoot: effectiveRoot,
        };
      }
    }
  }

  for (const dir of searchRoots) {
    const snowlumaPath = join(dir, 'data', 'services', 'snowluma', 'config', 'onebot.json');
    const parsed = extractOneBotFromSnowLumaConfig(readJsonSafe(snowlumaPath));
    if (parsed) {
      const effectiveRoot = repoRoot ?? dir;
      const keysToken = (envToken || parsed.accessToken)
        ? ''
        : readOneBotTokenFromKeys(collectKeysPaths(options, searchRoots, effectiveRoot));
      return {
        wsUrl: parsed.wsUrl,
        accessToken: envToken || parsed.accessToken || keysToken,
        source: snowlumaPath,
        repoRoot: effectiveRoot,
      };
    }
  }

  const keysToken = envToken
    ? ''
    : readOneBotTokenFromKeys(collectKeysPaths(options, searchRoots, repoRoot));
  return {
    wsUrl: DEFAULT_WS_URL,
    accessToken: envToken || keysToken,
    source: 'default',
    repoRoot,
  };
}

export function buildOneBotConnectUrl(wsUrl, accessToken) {
  const url = new URL(wsUrl);
  if (accessToken && !url.searchParams.has('access_token')) {
    url.searchParams.set('access_token', accessToken);
  }
  return url.toString();
}

export function maskWsUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.searchParams.has('access_token')) {
      url.searchParams.set('access_token', '***');
    }
    if (url.password) url.password = '***';
    return url.toString();
  } catch {
    return String(rawUrl).replace(/(access_token=)[^&\s]+/gi, '$1***');
  }
}

export class OneBotWsClient {
  constructor(options = {}) {
    this.options = options;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.actionTimeoutMs = options.actionTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
    this.idleCloseMs = options.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS;
    this.WebSocketImpl = options.WebSocketImpl ?? globalThis.WebSocket;
    this.ws = null;
    this.connecting = null;
    this.seq = 0;
    this.pending = new Map();
    this.idleTimer = null;
    this.lastEndpoint = null;
  }

  getEndpoint() {
    const endpoint = typeof this.options.resolveEndpoint === 'function'
      ? this.options.resolveEndpoint()
      : resolveOneBotEndpoint(this.options);
    this.lastEndpoint = endpoint;
    return endpoint;
  }

  _clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  _armIdleTimer() {
    this._clearIdleTimer();
    if (this.idleCloseMs <= 0 || this.pending.size > 0 || !this.ws) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pending.size === 0) this.close();
    }, this.idleCloseMs);
    if (typeof this.idleTimer.unref === 'function') this.idleTimer.unref();
  }

  _failAllPending(reason) {
    for (const [echo, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(echo);
      entry.reject(new Error(reason));
    }
  }

  async _ensureConnected() {
    if (this.ws && this.ws.readyState === 1) {
      this._clearIdleTimer();
      return this.ws;
    }
    if (this.connecting) return this.connecting;

    if (typeof this.WebSocketImpl !== 'function') {
      throw new Error('当前 Node 运行时缺少原生 WebSocket 支持（需要 Node 22+）');
    }

    const endpoint = this.getEndpoint();
    const connectUrl = buildOneBotConnectUrl(endpoint.wsUrl, endpoint.accessToken);
    const masked = maskWsUrl(connectUrl);

    this.connecting = new Promise((resolveConn, rejectConn) => {
      let settled = false;
      const ws = new this.WebSocketImpl(connectUrl);

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch { /* ignore */ }
        if (this.ws === ws) this.ws = null;
        rejectConn(new Error(`连接 OneBot WebSocket 超时（${this.connectTimeoutMs}ms）：${masked}`));
      }, this.connectTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      const onOpen = () => {
        if (settled) {
          try { ws.close(); } catch { /* ignore */ }
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.ws = ws;
        resolveConn(ws);
      };

      const onError = (event) => {
        const detail = event?.message || event?.error?.message || 'WebSocket handshake/transport error';
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (this.ws === ws) this.ws = null;
          rejectConn(new Error(`连接 OneBot WebSocket 失败（${masked}）：${detail}`));
          return;
        }
        if (this.ws !== ws) return;
        this._failAllPending(`OneBot WebSocket 异常中断：${detail}`);
      };

      const onClose = (event) => {
        const code = event?.code ?? 1006;
        const reason = event?.reason ? ` ${event.reason}` : '';
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (this.ws === ws) this.ws = null;
          rejectConn(new Error(`OneBot WebSocket 握手被关闭（code=${code}${reason}）：${masked}`));
          return;
        }
        if (this.ws !== ws) return;
        this.ws = null;
        this._clearIdleTimer();
        this._failAllPending(`OneBot WebSocket 已断开（code=${code}${reason}）`);
      };

      const onMessage = (event) => {
        if (this.ws !== ws) return;
        const raw = typeof event?.data === 'string'
          ? event.data
          : event?.data instanceof ArrayBuffer
            ? Buffer.from(event.data).toString('utf8')
            : Buffer.isBuffer(event?.data)
              ? event.data.toString('utf8')
              : String(event?.data ?? '');
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== 'object' || typeof parsed.echo !== 'string') return;
        const entry = this.pending.get(parsed.echo);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(parsed.echo);
        entry.resolve(parsed);
        this._armIdleTimer();
      };

      ws.addEventListener('open', onOpen);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);
      ws.addEventListener('message', onMessage);
    }).finally(() => {
      this.connecting = null;
    });

    return this.connecting;
  }

  async callAction(action, params = {}, timeoutMs = this.actionTimeoutMs) {
    if (typeof action !== 'string' || !action.trim()) {
      throw new Error('action 必须是非空字符串');
    }
    if (params !== undefined && (params === null || typeof params !== 'object' || Array.isArray(params))) {
      throw new Error('params 必须是 JSON 对象');
    }

    const ws = await this._ensureConnected();
    const echo = `linre-onebot:${++this.seq}:${Date.now().toString(36)}`;
    const payload = JSON.stringify({
      action: action.trim(),
      params: params ?? {},
      echo,
    });

    const response = await new Promise((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        this.pending.delete(echo);
        this._armIdleTimer();
        rejectCall(new Error(`OneBot 动作 ${action} 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      this.pending.set(echo, {
        resolve: resolveCall,
        reject: rejectCall,
        timer,
      });

      try {
        ws.send(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(echo);
        rejectCall(new Error(`发送 OneBot 动作 ${action} 失败：${err instanceof Error ? err.message : String(err)}`));
      }
    });

    const retcode = typeof response.retcode === 'number' ? response.retcode : -1;
    const status = typeof response.status === 'string' ? response.status : (retcode === 0 ? 'ok' : 'failed');
    const ok = status === 'ok' || retcode === 0;
    return {
      ok,
      action: action.trim(),
      status,
      retcode,
      data: response.data ?? null,
      ...(response.message ? { message: String(response.message) } : {}),
      ...(response.wording ? { wording: String(response.wording) } : {}),
    };
  }

  close() {
    this._clearIdleTimer();
    const ws = this.ws;
    this.ws = null;
    this._failAllPending('OneBot WebSocket 客户端已关闭');
    if (ws) {
      try { ws.close(1000, 'shutdown'); } catch { /* ignore */ }
    }
  }
}
