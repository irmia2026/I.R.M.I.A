import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const PLUGIN_ID = 'linre-presence';
const SESSION_VERSION = 2;

const DEFAULT_SETTINGS = {
  inChannelMaxItems: 15,
  outChannelMentionMaxItems: 5,
  ttlMinutes: 10,
  maxSilentTurns: 3,
};

const BOUNDS = {
  inChannelMaxItems: { min: 1, max: 50, divisions: 49 },
  outChannelMentionMaxItems: { min: 0, max: 20, divisions: 20 },
  ttlMinutes: { min: 1, max: 120, divisions: 119 },
  maxSilentTurns: { min: 0, max: 20, divisions: 20 },
};

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const SYNC_SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

let pluginDataDir = '';
let rootDataDir = '';

function sleepSync(ms) {
  const wait = Math.max(0, Math.trunc(Number(ms) || 0));
  if (wait <= 0) return;
  Atomics.wait(SYNC_SLEEP_ARRAY, 0, 0, wait);
}

function atomicWriteFileSync(targetPath, text) {
  const absTarget = resolve(targetPath);
  const dir = dirname(absTarget);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`);
  const buf = Buffer.from(text, 'utf8');
  let fd = -1;
  try {
    fd = openSync(tmpPath, 'wx', 0o600);
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    closeSync(fd);
    fd = -1;

    const maxRetries = 6;
    const baseDelayMs = 15;
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      try {
        renameSync(tmpPath, absTarget);
        return;
      } catch (err) {
        const code = err && typeof err === 'object' ? err.code : '';
        if (!RETRYABLE_RENAME_CODES.has(code) || attempt === maxRetries - 1) {
          throw err;
        }
        sleepSync(Math.min(300, baseDelayMs * (2 ** attempt)));
      }
    }
  } catch (err) {
    if (fd >= 0) {
      try { closeSync(fd); } catch {}
    }
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function clampInt(raw, fallback, min, max) {
  const num = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(Math.round(num))));
}

function normalizeSettings(raw, fallback = DEFAULT_SETTINGS) {
  const rec = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const fb = fallback && typeof fallback === 'object' ? fallback : DEFAULT_SETTINGS;
  return {
    inChannelMaxItems: clampInt(
      rec.inChannelMaxItems,
      fb.inChannelMaxItems ?? DEFAULT_SETTINGS.inChannelMaxItems,
      BOUNDS.inChannelMaxItems.min,
      BOUNDS.inChannelMaxItems.max,
    ),
    outChannelMentionMaxItems: clampInt(
      rec.outChannelMentionMaxItems,
      fb.outChannelMentionMaxItems ?? DEFAULT_SETTINGS.outChannelMentionMaxItems,
      BOUNDS.outChannelMentionMaxItems.min,
      BOUNDS.outChannelMentionMaxItems.max,
    ),
    ttlMinutes: clampInt(
      rec.ttlMinutes,
      fb.ttlMinutes ?? DEFAULT_SETTINGS.ttlMinutes,
      BOUNDS.ttlMinutes.min,
      BOUNDS.ttlMinutes.max,
    ),
    maxSilentTurns: clampInt(
      rec.maxSilentTurns,
      fb.maxSilentTurns ?? DEFAULT_SETTINGS.maxSilentTurns,
      BOUNDS.maxSilentTurns.min,
      BOUNDS.maxSilentTurns.max,
    ),
  };
}

function settingsFilePath() {
  return pluginDataDir ? join(pluginDataDir, 'settings.json') : '';
}

function sessionFilePath() {
  if (rootDataDir) return join(rootDataDir, 'presence', 'session.json');
  if (pluginDataDir) return join(resolve(pluginDataDir, '..', '..'), 'presence', 'session.json');
  return '';
}

function loadSettings() {
  const filePath = settingsFilePath();
  if (!filePath || !existsSync(filePath)) return { ...DEFAULT_SETTINGS };
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return normalizeSettings(parsed, DEFAULT_SETTINGS);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(next) {
  const filePath = settingsFilePath();
  if (!filePath) throw new Error('插件数据目录未初始化，无法保存设置');
  const normalized = normalizeSettings(next, loadSettings());
  atomicWriteFileSync(filePath, `${JSON.stringify(normalized, null, 2)}\n`);
  return normalized;
}

function loadSession() {
  const filePath = sessionFilePath();
  const empty = {
    version: SESSION_VERSION,
    sid: null,
    enteredAtMs: 0,
    lastActivityAtMs: 0,
    cursorSeq: 0,
    mentionCursorSeq: 0,
    silentStreak: 0,
  };
  if (!filePath || !existsSync(filePath)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
    const sid = typeof parsed.sid === 'string' && parsed.sid.trim() !== '' ? parsed.sid.trim() : null;
    const enteredAtMs = typeof parsed.enteredAtMs === 'number' && Number.isFinite(parsed.enteredAtMs)
      ? parsed.enteredAtMs
      : 0;
    const lastActivityAtMs = typeof parsed.lastActivityAtMs === 'number' && Number.isFinite(parsed.lastActivityAtMs)
      ? parsed.lastActivityAtMs
      : enteredAtMs;
    const cursorSeq = typeof parsed.cursorSeq === 'number' && Number.isFinite(parsed.cursorSeq) && parsed.cursorSeq >= 0
      ? Math.trunc(parsed.cursorSeq)
      : 0;
    const mentionCursorSeq = typeof parsed.mentionCursorSeq === 'number' && Number.isFinite(parsed.mentionCursorSeq) && parsed.mentionCursorSeq >= 0
      ? Math.trunc(parsed.mentionCursorSeq)
      : 0;
    const silentStreak = typeof parsed.silentStreak === 'number' && Number.isFinite(parsed.silentStreak) && parsed.silentStreak >= 0
      ? Math.trunc(parsed.silentStreak)
      : 0;
    return {
      version: SESSION_VERSION,
      sid,
      ...(typeof parsed.label === 'string' && parsed.label.trim() !== '' ? { label: parsed.label.trim() } : {}),
      ...(typeof parsed.enteredBy === 'string' && parsed.enteredBy.trim() !== '' ? { enteredBy: parsed.enteredBy.trim() } : {}),
      enteredAtMs,
      lastActivityAtMs,
      cursorSeq,
      mentionCursorSeq,
      silentStreak,
    };
  } catch {
    return empty;
  }
}

function leaveSessionNow() {
  const filePath = sessionFilePath();
  if (!filePath) throw new Error('在场会话路径未初始化，无法执行离场');
  const prev = loadSession();
  const next = {
    version: SESSION_VERSION,
    sid: null,
    enteredAtMs: 0,
    lastActivityAtMs: 0,
    cursorSeq: prev.cursorSeq,
    mentionCursorSeq: prev.mentionCursorSeq,
    silentStreak: 0,
  };
  atomicWriteFileSync(filePath, JSON.stringify(next));
  return { prevSid: prev.sid, next };
}

function applyInitParams(params) {
  const cfg = params && typeof params === 'object'
    ? (params.config && typeof params.config === 'object' ? params.config : params)
    : {};
  if (typeof cfg.dataDir === 'string' && cfg.dataDir.trim() !== '') {
    pluginDataDir = resolve(cfg.dataDir.trim());
  }
  if (typeof cfg.rootDataDir === 'string' && cfg.rootDataDir.trim() !== '') {
    rootDataDir = resolve(cfg.rootDataDir.trim());
  } else if (pluginDataDir && !rootDataDir) {
    rootDataDir = resolve(pluginDataDir, '..', '..');
  }
}

function displayTarget(session) {
  if (!session.sid) return '未停留（后台）';
  if (session.label) return `${session.label}（${session.sid}）`;
  return session.sid;
}

function buildUiDocument(nowMs) {
  const settings = loadSettings();
  const session = loadSession();
  const ttlMs = settings.ttlMinutes * 60_000;
  const refActivityMs = Math.max(session.lastActivityAtMs, session.enteredAtMs);
  const expired = session.sid !== null && refActivityMs > 0 && nowMs - refActivityMs > ttlMs;
  const inChannel = session.sid !== null && !expired;
  const stayMinutes = inChannel && session.enteredAtMs > 0
    ? Math.max(0, Math.floor((nowMs - session.enteredAtMs) / 60_000))
    : 0;

  let badge = '闲';
  let tone = 'primary';
  let heroTitle = '当前未停留在任何 QQ 窗口（后台仅 @/提及/私聊弹窗）';
  let heroSubtitle = '在场机制：进场频道由主动查看/回复触发；被 @、提及或私聊仅弹窗提醒，不自动切窗';

  if (inChannel) {
    badge = '在';
    tone = 'ok';
    heroTitle = `当前停留在 ${displayTarget(session)}`;
    heroSubtitle = `普通群消息通过 Hook 增量实时推入；已停留 ${stayMinutes} 分钟（触发源：${session.enteredBy ?? '未知'}）`;
  } else if (expired) {
    badge = '超';
    tone = 'warn';
    heroTitle = `上一次停留窗口 ${displayTarget(session)} 已超过 ${settings.ttlMinutes} 分钟无活动`;
    heroSubtitle = '下次有频道或宿主动作时将自动结算离场，也可直接点击下方「立即离场」';
  }

  const windowMetric = inChannel
    ? (session.label ?? session.sid)
    : (expired ? `${session.label ?? session.sid}（已超时）` : '未停留');
  const stayMetric = inChannel ? `${stayMinutes} 分钟` : '0 分钟';
  const silentMetric = settings.maxSilentTurns > 0
    ? `${session.silentStreak} / ${settings.maxSilentTurns} 轮`
    : '已关闭';

  return {
    title: '在场频道',
    blocks: [
      {
        type: 'hero',
        badge,
        tone,
        title: heroTitle,
        subtitle: heroSubtitle,
        chips: [
          { label: '频道内推送', value: `≤ ${settings.inChannelMaxItems} 条` },
          { label: '跨窗提及', value: settings.outChannelMentionMaxItems > 0 ? `≤ ${settings.outChannelMentionMaxItems} 条` : '已关闭' },
          { label: '离场 TTL', value: `${settings.ttlMinutes} 分钟` },
        ],
      },
      {
        type: 'metrics',
        title: '实时在场状态',
        items: [
          { label: '当前停留窗口', value: windowMetric, tone: inChannel ? 'ok' : (expired ? 'warn' : 'muted') },
          { label: '已停留时长', value: stayMetric, tone: inChannel ? 'primary' : 'muted' },
          { label: '连续沉默计数', value: silentMetric, tone: session.silentStreak > 0 ? 'warn' : 'primary' },
        ],
      },
      {
        type: 'actions',
        items: [
          {
            label: '立即离场',
            tone: 'warn',
            kind: 'post',
            action: 'leave_now',
            confirm: session.sid ? `确定立即离开当前在场窗口 ${displayTarget(session)}？` : '当前未在场，确定重置在场会话状态？',
          },
          { label: '刷新状态', kind: 'refresh' },
        ],
      },
      {
        type: 'form',
        title: 'Hook 增量推送与离场设置',
        kind: 'post',
        action: 'save_settings',
        submitLabel: '保存设置',
        fields: [
          {
            key: 'inChannelMaxItems',
            label: '当前在场频道单次增量上限（条）',
            type: 'slider',
            min: BOUNDS.inChannelMaxItems.min,
            max: BOUNDS.inChannelMaxItems.max,
            divisions: BOUNDS.inChannelMaxItems.divisions,
            value: settings.inChannelMaxItems,
          },
          {
            key: 'outChannelMentionMaxItems',
            label: '其他会话 @/提及/私聊弹窗上限（条，0=关闭）',
            type: 'slider',
            min: BOUNDS.outChannelMentionMaxItems.min,
            max: BOUNDS.outChannelMentionMaxItems.max,
            divisions: BOUNDS.outChannelMentionMaxItems.divisions,
            value: settings.outChannelMentionMaxItems,
          },
          {
            key: 'ttlMinutes',
            label: '无本人频道活动自动离场 TTL（分钟）',
            type: 'slider',
            min: BOUNDS.ttlMinutes.min,
            max: BOUNDS.ttlMinutes.max,
            divisions: BOUNDS.ttlMinutes.divisions,
            value: settings.ttlMinutes,
          },
          {
            key: 'maxSilentTurns',
            label: '纯在场连续沉默自动离场阈值（轮，0=关闭）',
            type: 'slider',
            min: BOUNDS.maxSilentTurns.min,
            max: BOUNDS.maxSilentTurns.max,
            divisions: BOUNDS.maxSilentTurns.divisions,
            value: settings.maxSilentTurns,
          },
        ],
      },
    ],
  };
}

function handleInvoke(params) {
  const body = params && typeof params === 'object' ? params : {};
  const action = typeof body.action === 'string' ? body.action : '';

  if (action === 'leave_now') {
    const { prevSid } = leaveSessionNow();
    return {
      ok: true,
      message: prevSid ? `已离开在场窗口 ${prevSid}` : '当前本就未停留在任何频道（已清理状态）',
      refresh: true,
    };
  }

  if (action === 'save_settings') {
    const saved = saveSettings({
      inChannelMaxItems: body.inChannelMaxItems,
      outChannelMentionMaxItems: body.outChannelMentionMaxItems,
      ttlMinutes: body.ttlMinutes,
      maxSilentTurns: body.maxSilentTurns,
    });
    return {
      ok: true,
      message: `设置已保存（群内 ${saved.inChannelMaxItems} 条 / 跨窗 ${saved.outChannelMentionMaxItems} 条 / TTL ${saved.ttlMinutes} 分 / 沉默 ${saved.maxSilentTurns} 轮）`,
      refresh: true,
    };
  }

  return { ok: false, message: `未知操作：${action || '（空）'}` };
}

function reply(id, body) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...body })}\n`);
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });

input.on('line', (line) => {
  const raw = line.trim();
  if (raw === '') return;
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    process.stderr.write(`[${PLUGIN_ID}] 非 JSON 输入，丢弃\n`);
    return;
  }
  if (message === null || typeof message !== 'object') return;
  const id = message.id;
  if (typeof message.method !== 'string' || id === undefined) return;

  if (message.method === 'initialize') {
    applyInitParams(message.params);
    reply(id, { result: { ok: true, pluginId: PLUGIN_ID, protocol: 'linre.adapter.v2' } });
    return;
  }

  if (message.method === 'adapter/init') {
    applyInitParams(message.params);
    reply(id, { result: { ok: true, settings: loadSettings() } });
    return;
  }

  if (message.method === 'ui/handle') {
    const params = message.params ?? {};
    const path = typeof params.path === 'string' ? params.path : '';
    if (
      path !== '/ui/presence'
      && path !== '/ui/presence/'
      && path !== '/state'
      && path !== '/state/'
      && path !== ''
      && path !== '/'
    ) {
      reply(id, { error: { code: -32601, message: `未知视图路径: ${path}` } });
      return;
    }
    reply(id, { result: buildUiDocument(Date.now()) });
    return;
  }

  if (message.method === 'ui/invoke') {
    try {
      reply(id, { result: handleInvoke(message.params) });
    } catch (error) {
      reply(id, {
        result: {
          ok: false,
          message: error instanceof Error ? error.message : String(error),
          refresh: false,
        },
      });
    }
    return;
  }

  reply(id, { error: { code: -32601, message: `Method not found: ${String(message.method)}` } });
});

input.on('close', () => {
  process.exit(0);
});

process.stderr.write(`[${PLUGIN_ID}] worker 已启动\n`);
