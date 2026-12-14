#!/usr/bin/env node
/**
 * linre-presence —— 「进频道」长轮询插件（Phase 1B Workpack C3 收口版）。
 *
 * ## 单一真相源约定
 *
 * 频道在场状态由宿主 `src/runtime/presence-state.ts`（`PresenceStateMachine`）统一维护，
 * 并同步落盘至 `<dataDir>/presence/session.json`（v2）。
 *
 * 本插件**不再**自行扫描 `tool/call` 猜测 `read_channel` 进场或 10 分钟过期，
 * 消除双状态机分叉；本进程只负责：
 * - `enter_channel`：拉取目标频道最近若干条历史消息并同步更新 v2 状态文件；
 * - `wait_messages`：直接读取宿主同步的 `session.json`（v2），在当前频道长轮询新消息
 *   （硬顶 120 秒，每 25 秒发一次 progress 保活），并推进 `cursorSeq`；
 * - `leave_channel`：清空当前在场状态并返回确认回执。
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
  watch,
} from 'node:fs';
import { join, resolve } from 'node:path';

import { atomicWriteFileSync, withFileLockSync } from './lib/file-lock-atomic.mjs';

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
const SESSION_VERSION = 2;
const DEFAULT_TTL_MINUTES = 10;
const MIN_TTL_MINUTES = 1;
const MAX_TTL_MINUTES = 120;
const WAIT_HARD_CAP_SECONDS = 120;
const DEFAULT_WAIT_SECONDS = 60;
const DEFAULT_ENTER_COUNT = 20;
const ENTER_COUNT_MAX = 50;
const FALLBACK_POLL_MS = 1500;
const GRACE_POLL_MS = 250;
const DEFAULT_WAIT_GRACE_BASE_MS = 1200;
const DEFAULT_WAIT_GRACE_EXTEND_MS = 600;
const DEFAULT_WAIT_GRACE_MAX_MS = 3500;
const MAX_READ_CHUNK_BYTES = 4 * 1024 * 1024;
const PROGRESS_EVERY_MS = 25 * 1000;

// ─────────────────────────── 数据目录 ───────────────────────────
/**
 * 插件 MCP 的 cwd 是插件包根（`contributions.ts`：`cwd = pkg.rootDir`），
 * 向上查找含 `events` 的数据目录，或优先使用 `IRMIA_DATA_DIR`。
 */
function findDataDir() {
  const fromEnv = process.env.IRMIA_DATA_DIR;
  if (typeof fromEnv === 'string' && fromEnv !== '' && existsSync(join(fromEnv, 'events'))) return resolve(fromEnv);
  if (typeof fromEnv === 'string' && fromEnv !== '' && existsSync(join(fromEnv, 'presence'))) return resolve(fromEnv);
  let dir = resolve(process.cwd());
  for (let step = 0; step < 10; step += 1) {
    if (existsSync(join(dir, 'events'))) return dir;
    if (existsSync(join(dir, 'data', 'events'))) return join(dir, 'data');
    const parent = resolve(dir, '..');
    if (parent === dir) break;
    dir = parent;
  }
  return typeof fromEnv === 'string' && fromEnv !== '' ? resolve(fromEnv) : join(process.cwd(), 'data');
}

const dataDir = findDataDir();
const eventsDir = join(dataDir, 'events');
const stateDir = join(dataDir, 'presence');
const statePath = join(stateDir, 'session.json');
const settingsCandidates = [
  join(dataDir, 'plugin-data', 'linre-presence', 'settings.json'),
  join(stateDir, 'settings.json'),
];

let cachedSettingsPath = null;
let cachedSettingsMtimeMs = -1;
let cachedTtlMinutes = DEFAULT_TTL_MINUTES;

function loadTtlMinutes() {
  let hitPath = null;
  let hitMtime = -1;
  for (const candidate of settingsCandidates) {
    try {
      const st = statSync(candidate);
      hitPath = candidate;
      hitMtime = st.mtimeMs;
      break;
    } catch {
      // 文件不存在看下一个候选
    }
  }
  if (hitPath === null) {
    cachedSettingsPath = null;
    cachedSettingsMtimeMs = -1;
    cachedTtlMinutes = DEFAULT_TTL_MINUTES;
    return DEFAULT_TTL_MINUTES;
  }
  if (cachedSettingsPath === hitPath && cachedSettingsMtimeMs === hitMtime) {
    return cachedTtlMinutes;
  }
  try {
    const parsed = JSON.parse(readFileSync(hitPath, 'utf8'));
    const raw = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.ttlMinutes : undefined;
    const ttl = typeof raw === 'number' && Number.isFinite(raw)
      ? Math.min(MAX_TTL_MINUTES, Math.max(MIN_TTL_MINUTES, Math.trunc(raw)))
      : DEFAULT_TTL_MINUTES;
    cachedSettingsPath = hitPath;
    cachedSettingsMtimeMs = hitMtime;
    cachedTtlMinutes = ttl;
    return ttl;
  } catch {
    return DEFAULT_TTL_MINUTES;
  }
}

// ─────────────────────────── 事件日志（只读新消息） ───────────────────────────
const SHARD_PEEK_BYTES = 64 * 1024;

function eventFiles() {
  try {
    return readdirSync(eventsDir)
      .filter((name) => name.endsWith('.jsonl'))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch {
    return [];
  }
}

function parseLines(chunk) {
  const out = [];
  for (const raw of chunk.split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && typeof parsed.seq === 'number') out.push(parsed);
    } catch {
      // 半行（正在写）：留给下一轮
    }
  }
  out.sort((a, b) => a.seq - b.seq);
  return out;
}

/** 轻量窥探分片首尾事件的 seq 上下界（仅读首尾各 ≤64KB），避免冷启动全量扫描历史分片 */
function peekShardSeqBounds(filePath, size) {
  if (size <= 0) return null;
  let fd = -1;
  try {
    fd = openSync(filePath, 'r');
    const headLen = Math.min(size, SHARD_PEEK_BYTES);
    const headBuf = Buffer.allocUnsafe(headLen);
    const headRead = readSync(fd, headBuf, 0, headLen, 0);
    const headEvents = parseLines(headBuf.subarray(0, headRead).toString('utf8'));

    let tailEvents = headEvents;
    if (size > SHARD_PEEK_BYTES) {
      const tailOffset = Math.max(0, size - SHARD_PEEK_BYTES);
      const tailLen = size - tailOffset;
      const tailBuf = Buffer.allocUnsafe(tailLen);
      const tailRead = readSync(fd, tailBuf, 0, tailLen, tailOffset);
      const tailSlice = tailBuf.subarray(0, tailRead);
      const firstNl = tailSlice.indexOf(0x0a);
      const cleanTail = firstNl >= 0 ? tailSlice.subarray(firstNl + 1) : tailSlice;
      tailEvents = parseLines(cleanTail.toString('utf8'));
    }

    if (headEvents.length === 0 || tailEvents.length === 0) return null;
    return {
      firstSeq: headEvents[0].seq,
      lastSeq: tailEvents[tailEvents.length - 1].seq,
    };
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch {}
    }
  }
}

/**
 * 为一次 wait_messages 构造按 cursorSeq 对齐的独立偏移表：
 * - cursorSeq > 0：倒序定位覆盖 cursorSeq 的分片（解决冷启动/空闲回收后 seedOffsets 快进至 EOF 漏消息问题）；
 * - cursorSeq <= 0：尚未有历史游标时，从当前 EOF 起监听新增消息。
 */
function buildInitialOffsetsForCursor(cursorSeq) {
  const localOffsets = new Map();
  const files = eventFiles();
  if (!(typeof cursorSeq === 'number' && Number.isFinite(cursorSeq) && cursorSeq > 0)) {
    for (const name of files) {
      try {
        localOffsets.set(name, statSync(join(eventsDir, name)).size);
      } catch {
        // 读不到就留给下一轮
      }
    }
    return localOffsets;
  }

  let reachedCursorShard = false;
  for (let i = files.length - 1; i >= 0; i -= 1) {
    const name = files[i];
    const filePath = join(eventsDir, name);
    let size = 0;
    try {
      size = statSync(filePath).size;
    } catch {
      continue;
    }
    if (reachedCursorShard) {
      localOffsets.set(name, size);
      continue;
    }
    const bounds = peekShardSeqBounds(filePath, size);
    if (bounds === null) {
      // 空文件或超长单行：保守从 0 开始扫，不漏消息
      localOffsets.set(name, 0);
      continue;
    }
    if (bounds.lastSeq <= cursorSeq) {
      // 本分片及所有更早分片均已不超过 cursorSeq，直接跳过
      localOffsets.set(name, size);
      reachedCursorShard = true;
      continue;
    }
    // 本分片包含 seq > cursorSeq 的未消费事件
    localOffsets.set(name, 0);
    if (bounds.firstSeq <= cursorSeq) {
      // cursorSeq 落在本分片内，更早分片无需回溯
      reachedCursorShard = true;
    }
  }
  return localOffsets;
}

/** 只读游标之后的新事件：按字节偏移 pread（readSync）真正增量读取，且清理已删除分片的 offsets 键 */
function readNewEvents(localOffsets) {
  const out = [];
  const files = eventFiles();
  const activeNames = new Set(files);

  // 清理已归档/删除的历史分片键，防止 offsets Map 长期运行泄漏
  for (const knownName of localOffsets.keys()) {
    if (!activeNames.has(knownName)) {
      localOffsets.delete(knownName);
    }
  }

  for (const name of files) {
    const filePath = join(eventsDir, name);
    let size = 0;
    try {
      size = statSync(filePath).size;
    } catch {
      localOffsets.delete(name);
      continue;
    }
    let from = localOffsets.get(name) ?? 0;
    if (size < from) from = 0; // 被轮转/截断过
    if (size === from) continue;

    let fd = -1;
    try {
      fd = openSync(filePath, 'r');
      while (from < size) {
        const toRead = Math.min(size - from, MAX_READ_CHUNK_BYTES);
        const buf = Buffer.allocUnsafe(toRead);
        const bytesRead = readSync(fd, buf, 0, toRead, from);
        if (bytesRead <= 0) break;
        const slice = buf.subarray(0, bytesRead);
        // 在字节级寻找最后一个 '\n' (0x0a)，避免多字节 UTF-8 字符被半行截断导致偏移错位
        const lastNewlineIdx = slice.lastIndexOf(0x0a);
        if (lastNewlineIdx < 0) {
          // 若单行异常超长超过块上限，跳过以免卡死游标；否则留给下一轮等待写入完成
          if (bytesRead >= MAX_READ_CHUNK_BYTES) {
            from += bytesRead;
            localOffsets.set(name, from);
            continue;
          }
          break;
        }
        const consumedBytes = lastNewlineIdx + 1;
        const complete = slice.subarray(0, consumedBytes).toString('utf8');
        from += consumedBytes;
        localOffsets.set(name, from);
        out.push(...parseLines(complete));
        if (bytesRead < toRead) break;
      }
    } catch {
      continue;
    } finally {
      if (fd >= 0) {
        try { closeSync(fd); } catch {}
      }
    }
  }
  out.sort((a, b) => a.seq - b.seq);
  return out;
}

// ─────────────────────────── 消息筛选 ───────────────────────────
function isChannelMessage(event) {
  if (event === null || typeof event !== 'object') return false;
  if (event.type !== 'channel/message' && event.type !== 'wake/channel') return false;
  const data = event.data;
  return data !== null && typeof data === 'object' && typeof data.chatId === 'string';
}

function isOneBotFamilyChannel(channel) {
  return typeof channel === 'string' && (channel === 'onebot' || channel.startsWith('onebot-'));
}

function sidNamespaceOf(channel) {
  return isOneBotFamilyChannel(channel) ? 'onebot' : 'qq';
}

function sidKindOf(chatType) {
  return chatType === 'group-at' ? 'group' : chatType;
}

/** `onebot:group:953245617` / `qq:group:xxx` → 三段；认不出来就 null */
function parseSid(sid) {
  const text = String(sid ?? '').trim();
  const first = text.indexOf(':');
  const second = text.indexOf(':', first + 1);
  if (first <= 0 || second <= first + 1 || second === text.length - 1) return null;
  const namespace = text.slice(0, first);
  const rawChatType = text.slice(first + 1, second);
  const chatId = text.slice(second + 1);
  if (chatId === '') return null;
  const chatType = sidKindOf(rawChatType);
  const channel = namespace === 'qq'
    ? 'qq-official'
    : (isOneBotFamilyChannel(namespace) ? 'onebot' : namespace);
  return { channel, chatType, chatId };
}

function normalizeSid(sid) {
  const text = String(sid ?? '').trim();
  const first = text.indexOf(':');
  const second = text.indexOf(':', first + 1);
  if (first <= 0 || second <= first + 1 || second === text.length - 1) return text;
  const namespace = text.slice(0, first);
  const rawChatType = text.slice(first + 1, second);
  const chatId = text.slice(second + 1);
  const chatType = sidKindOf(rawChatType);
  return `${namespace}:${chatType}:${chatId}`;
}

function matchesSid(data, match) {
  if (data === null || typeof data !== 'object' || match === null || typeof match !== 'object') return false;
  if (typeof data.chatId !== 'string' || data.chatId !== match.chatId) return false;
  if (typeof data.chatType !== 'string' || data.chatType === '') return false;
  if (typeof match.chatType !== 'string' || match.chatType === '') return false;
  if (sidKindOf(data.chatType) !== sidKindOf(match.chatType)) return false;
  if (data.channel === undefined) return true;
  if (typeof data.channel !== 'string' || data.channel === '') return false;
  if (typeof match.channel !== 'string' || match.channel === '') return false;
  return data.channel === match.channel || sidNamespaceOf(data.channel) === sidNamespaceOf(match.channel);
}

function clockOf(ts) {
  const at = new Date(ts);
  if (Number.isNaN(at.getTime())) return '--:--';
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
}

function flat(value, max = 400) {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 一行消息，行文与 read_channel 同一形状：`· 时:分 谁说：什么 ·m<id>` */
function lineOf(event) {
  const data = event.data ?? {};
  const who = flat(data.nickname ?? data.person ?? '?', 24);
  const body = flat(data.text ?? '', 400);
  const attachments = Array.isArray(data.attachments) ? data.attachments : [];
  const pictures = attachments.filter((item) => item !== null && typeof item === 'object' && item.type === 'image');
  const said = body === '' ? (pictures.length > 0 ? '［图］' : '（空消息）') : body;
  const id = typeof data.messageId === 'string' && data.messageId !== '' ? ` ·m${data.messageId}` : '';
  return `· ${clockOf(event.ts)} ${who}：${said}${id}`;
}

// ─────────────────────────── 状态（消费宿主 session.json v2） ───────────────────────────
function emptyState(cursorSeq = 0, mentionCursorSeq = 0) {
  return {
    version: SESSION_VERSION,
    sid: null,
    enteredAtMs: 0,
    lastActivityAtMs: 0,
    cursorSeq,
    mentionCursorSeq,
    silentStreak: 0,
  };
}

function loadState() {
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const sid = typeof parsed.sid === 'string' && parsed.sid.trim() !== '' ? normalizeSid(parsed.sid) : null;
      const enteredAtMs = typeof parsed.enteredAtMs === 'number' && Number.isFinite(parsed.enteredAtMs)
        ? parsed.enteredAtMs
        : 0;
      const lastActivityAtMs = typeof parsed.lastActivityAtMs === 'number' && Number.isFinite(parsed.lastActivityAtMs)
        ? parsed.lastActivityAtMs
        : enteredAtMs;
      const cursorSeq = typeof parsed.cursorSeq === 'number' && Number.isFinite(parsed.cursorSeq)
        ? parsed.cursorSeq
        : 0;
      const mentionCursorSeq = typeof parsed.mentionCursorSeq === 'number' && Number.isFinite(parsed.mentionCursorSeq) && parsed.mentionCursorSeq >= 0
        ? Math.trunc(parsed.mentionCursorSeq)
        : 0;
      const silentStreak = typeof parsed.silentStreak === 'number' && Number.isFinite(parsed.silentStreak) && parsed.silentStreak >= 0
        ? Math.trunc(parsed.silentStreak)
        : 0;
      const match = parsed.match && typeof parsed.match === 'object'
        ? parsed.match
        : (sid !== null ? parseSid(sid) : undefined);
      return {
        version: SESSION_VERSION,
        sid,
        ...(typeof parsed.label === 'string' && parsed.label.trim() !== '' ? { label: parsed.label.trim() } : {}),
        ...(match ? { match } : {}),
        enteredAtMs,
        lastActivityAtMs,
        ...(typeof parsed.enteredBy === 'string' && parsed.enteredBy !== '' ? { enteredBy: parsed.enteredBy } : {}),
        cursorSeq,
        mentionCursorSeq,
        silentStreak,
      };
    }
  } catch {
    // 没状态就是不在频道里
  }
  return emptyState();
}

function saveState(state) {
  try {
    mkdirSync(stateDir, { recursive: true });
    atomicWriteFileSync(statePath, JSON.stringify({ ...state, version: SESSION_VERSION }), {
      encoding: 'utf8',
      durable: false,
    });
  } catch {
    // 写不进去就退化成本次有效：不因为一个状态文件把工具调用弄失败
  }
}

function updateStateLocked(updater) {
  try {
    mkdirSync(stateDir, { recursive: true });
    return withFileLockSync(statePath, () => {
      const prev = loadState();
      const next = updater(prev);
      if (next !== null && next !== undefined) {
        saveState(next);
        return next;
      }
      return prev;
    });
  } catch {
    const prev = loadState();
    const next = updater(prev);
    if (next !== null && next !== undefined) {
      saveState(next);
      return next;
    }
    return prev;
  }
}

function isExpired(state, nowMs, ttlMinutes = loadTtlMinutes()) {
  if (state === null || typeof state.sid !== 'string' || state.sid === '') return false;
  const ref = Math.max(
    typeof state.lastActivityAtMs === 'number' ? state.lastActivityAtMs : 0,
    typeof state.enteredAtMs === 'number' ? state.enteredAtMs : 0,
  );
  if (ref <= 0) return false;
  return nowMs - ref > ttlMinutes * 60 * 1000;
}

function dropChannel() {
  return updateStateLocked((prev) => emptyState(prev.cursorSeq, prev.mentionCursorSeq ?? 0));
}

// ─────────────────────────── 工具 ───────────────────────────
const TOOLS = [
  {
    name: 'enter_channel',
    description: '显式进入一个频道停留：返回该会话最近消息。在场期间宿主 Hook 会自动推入该频道后续普通消息，其他会话 @/提及/私聊只弹窗不自动切窗；也可用 wait_messages 按需原地追等。',
    inputSchema: {
      type: 'object',
      properties: {
        sid: { type: 'string', description: '会话 id，例如 onebot:group:953245617 或 onebot:c2c:3652971137。' },
        count: { type: 'integer', minimum: 1, maximum: ENTER_COUNT_MAX, description: '进来先看多少条，默认 20。' },
      },
      required: ['sid'],
      additionalProperties: false,
    },
  },
  {
    name: 'wait_messages',
    description: `（按需自选）在当前停留频道原地阻塞等新消息（最多 ${WAIT_HARD_CAP_SECONDS} 秒）：常规场景宿主 Hook 已会在工具回执与新一轮中推入在场消息，仅需原地连等回复时调用。收到首条后会短暂聚合连发（默认约 1.2s，连发顺延至多 3.5s）再一并返回。`,
    inputSchema: {
      type: 'object',
      properties: {
        seconds: { type: 'integer', minimum: 1, maximum: WAIT_HARD_CAP_SECONDS, description: `等多久，默认 ${DEFAULT_WAIT_SECONDS}，硬顶 ${WAIT_HARD_CAP_SECONDS}。` },
        graceMs: { type: 'integer', minimum: 0, maximum: 5000, description: `收到首条消息后的连发聚合宽限（毫秒），默认 ${DEFAULT_WAIT_GRACE_BASE_MS}，0 表示立刻返回。` },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'leave_channel',
    description: '主动退出当前停留的频道（连续沉默达阈值或超时也会自动离场）。退出后普通群消息退回信箱，不再推入眼前。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

function textResult(text, isError = false) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

function clampInt(value, fallback, min, max) {
  const number = Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.min(max, Math.max(min, number));
}

function enterChannel(args) {
  const sid = normalizeSid(flat(args.sid, 200));
  const match = parseSid(sid);
  if (match === null) return textResult(`sid 认不出来：${sid || '（空）'}。要形如 onebot:group:953245617。`, true);
  const count = clampInt(args.count, DEFAULT_ENTER_COUNT, 1, ENTER_COUNT_MAX);
  const nowMs = Date.now();
  const ttlMinutes = loadTtlMinutes();
  const previous = loadState();
  const prevExpired = isExpired(previous, nowMs, ttlMinutes);
  const leftNote = typeof previous.sid === 'string' && previous.sid !== '' && previous.sid !== sid
    ? `已离开 ${previous.sid}${prevExpired ? `（超过 ${ttlMinutes} 分钟无频道活动，自动退出）` : '（换频道）'}`
    : null;

  const files = eventFiles();
  const reversedHits = [];
  let latestSeq = 0;
  for (let fi = files.length - 1; fi >= 0; fi -= 1) {
    let events;
    try {
      events = parseLines(readFileSync(join(eventsDir, files[fi]), 'utf8'));
    } catch {
      continue;
    }
    if (latestSeq === 0 && events.length > 0) {
      latestSeq = events[events.length - 1].seq;
    }
    for (let ei = events.length - 1; ei >= 0; ei -= 1) {
      const event = events[ei];
      if (isChannelMessage(event) && matchesSid(event.data, match)) {
        reversedHits.push(event);
        if (reversedHits.length >= count) break;
      }
    }
    if (reversedHits.length >= count) break;
  }
  const history = reversedHits.reverse();
  updateStateLocked((prev) => ({
    version: SESSION_VERSION,
    sid,
    ...(prev.sid === sid && typeof prev.label === 'string' && prev.label !== '' ? { label: prev.label } : {}),
    match,
    enteredAtMs: nowMs,
    lastActivityAtMs: nowMs,
    enteredBy: 'enter_channel',
    cursorSeq: latestSeq,
    mentionCursorSeq: prev.mentionCursorSeq ?? 0,
    silentStreak: 0,
  }));

  const lines = history.length === 0
    ? ['（这个频道我这边还没有消息记录）']
    : history.map(lineOf);
  const body = [
    leftNote,
    `已进频道 ${sid}`,
    history.length === 0 ? '刚才这屋在聊：' : `刚才这屋在聊（最近 ${history.length} 条）：`,
    ...lines,
    history.length === 0 ? null : '（更早的记录可用对应历史查询工具翻看）',
    '',
    '接下来三条路：',
    '· 直接用消息发送工具接话',
    '· 翻看更早的历史消息',
    `· wait_messages 等新消息（最多 ${WAIT_HARD_CAP_SECONDS} 秒；一次一个频道）`,
  ].filter((item) => item !== null);
  return textResult(body.join('\n'));
}

function createWatchHandle(dirs) {
  const watchers = [];
  let pendingResolve = null;
  let dirty = false;

  const notify = () => {
    if (pendingResolve) {
      const fn = pendingResolve;
      pendingResolve = null;
      dirty = false;
      fn();
    } else {
      dirty = true;
    }
  };

  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    try {
      // Windows 下 os.tmpdir() 等路径可能是 8.3 短路径（如 LAVEND~1），直接传给 fs.watch
      // 会在 libuv src/win/fs-event.c 触发断言崩溃（0xC0000409）；先展开真实长路径规避。
      const watchDir = typeof realpathSync.native === 'function' ? realpathSync.native(dir) : realpathSync(dir);
      const w = watch(watchDir, { persistent: false }, notify);
      w.on('error', () => {});
      watchers.push(w);
    } catch {
      // fs.watch 不可用时自动退化为低频轮询
    }
  }

  const waitNext = (timeoutMs, abortSignal) => new Promise((resolvePromise) => {
    if (abortSignal?.aborted || timeoutMs <= 0) {
      resolvePromise();
      return;
    }
    if (dirty) {
      dirty = false;
      resolvePromise();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (pendingResolve === finish) pendingResolve = null;
      if (abortSignal) abortSignal.removeEventListener('abort', finish);
      resolvePromise();
    };
    pendingResolve = finish;
    const timer = setTimeout(finish, timeoutMs);
    if (abortSignal) abortSignal.addEventListener('abort', finish, { once: true });
  });

  const close = () => {
    for (const w of watchers) {
      try { w.close(); } catch {}
    }
    watchers.length = 0;
  };

  return { waitNext, close };
}

async function waitMessages(args, progressToken, abortSignal) {
  const state = loadState();
  if (typeof state.sid !== 'string' || state.sid === '') {
    return textResult('你不在任何频道里。先用 enter_channel 进入目标频道后再调用 wait_messages。', true);
  }
  const ttlMinutes = loadTtlMinutes();
  if (isExpired(state, Date.now(), ttlMinutes)) {
    dropChannel();
    return textResult(`已自动退出 ${state.sid}（超过 ${ttlMinutes} 分钟无频道活动）。要再看就重新 enter_channel。`, true);
  }
  const match = state.match ?? parseSid(state.sid);
  if (match === null) {
    return textResult(`当前频道坐标无效：${state.sid}。`, true);
  }

  const seconds = clampInt(args.seconds, DEFAULT_WAIT_SECONDS, 1, WAIT_HARD_CAP_SECONDS);
  const rawEnvGrace = process.env.LINRE_PRESENCE_GRACE_MS;
  const envGrace = rawEnvGrace !== undefined && rawEnvGrace.trim() !== ''
    ? Number(rawEnvGrace)
    : Number.NaN;
  const defaultGraceBase = Number.isFinite(envGrace) && envGrace >= 0
    ? Math.min(5000, Math.trunc(envGrace))
    : DEFAULT_WAIT_GRACE_BASE_MS;
  const graceBaseMs = clampInt(args.graceMs, defaultGraceBase, 0, 5000);
  const graceExtendMs = Math.min(graceBaseMs, DEFAULT_WAIT_GRACE_EXTEND_MS);
  const graceMaxMs = Math.max(graceBaseMs, Math.min(5000, DEFAULT_WAIT_GRACE_MAX_MS));
  const deadline = Date.now() + seconds * 1000;
  let cursor = typeof state.cursorSeq === 'number' ? state.cursorSeq : 0;
  const localOffsets = buildInitialOffsetsForCursor(cursor);
  const collected = [];
  let firstHitAt = 0;
  let graceHardDeadline = 0;
  let graceUntil = 0;
  let lastProgress = Date.now();
  const watcher = createWatchHandle([eventsDir, stateDir]);

  try {
    while (Date.now() < deadline && !abortSignal?.aborted) {
      // 宿主状态机若在等待期间切换了频道或离场，立刻跟随宿主真源退出等待
      const current = loadState();
      if (current.sid !== state.sid) {
        if (typeof current.sid === 'string' && current.sid !== '') {
          return textResult([
            `已离开 ${state.sid}（换频道）`,
            `当前已在频道 ${current.sid}。`,
            '',
            '接下来：wait_messages 等新消息，或者直接回复。',
          ].join('\n'));
        }
        return textResult(`已离开 ${state.sid}，停止等待。`);
      }

      let added = 0;
      for (const event of readNewEvents(localOffsets)) {
        if (event.seq <= cursor) continue;
        cursor = event.seq;
        if (isChannelMessage(event) && matchesSid(event.data, match)) {
          collected.push(event);
          added += 1;
        }
      }
      const nowMs = Date.now();
      if (added > 0) {
        if (firstHitAt === 0) {
          firstHitAt = nowMs;
          graceHardDeadline = Math.min(deadline, firstHitAt + graceMaxMs);
          graceUntil = Math.min(graceHardDeadline, firstHitAt + graceBaseMs);
        } else if (graceExtendMs > 0) {
          graceUntil = Math.min(graceHardDeadline, nowMs + graceExtendMs);
        }
      }
      if (collected.length > 0 && (graceBaseMs <= 0 || nowMs >= graceUntil)) break;
      if (progressToken !== undefined && nowMs - lastProgress >= PROGRESS_EVERY_MS) {
        send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: 0, total: 1 } });
        lastProgress = nowMs;
      }
      const stepWaitMs = collected.length > 0
        ? Math.min(GRACE_POLL_MS, Math.max(0, graceUntil - Date.now()))
        : Math.min(FALLBACK_POLL_MS, Math.max(0, deadline - Date.now()));
      await watcher.waitNext(stepWaitMs, abortSignal);
    }
  } finally {
    watcher.close();
  }

  // 只更新游标与活跃时间，保留宿主写入的其余字段（加文件锁原子更新）
  updateStateLocked((latest) => {
    if (latest.sid !== state.sid) return null;
    return {
      ...latest,
      cursorSeq: Math.max(latest.cursorSeq, cursor),
      lastActivityAtMs: Math.max(latest.lastActivityAtMs, Date.now()),
    };
  });

  if (abortSignal?.aborted && collected.length === 0) {
    return textResult(`已取消等待 ${state.sid} 的新消息。`);
  }
  if (collected.length === 0) {
    return textResult(`这 ${seconds} 秒 ${state.sid} 没人说话。\n可以再 wait_messages，也可以直接回复，或者 leave_channel。`);
  }
  return textResult([
    `${state.sid} 来了 ${collected.length} 条：`,
    ...collected.map(lineOf),
    '',
    `可以再 wait_messages（最多 ${WAIT_HARD_CAP_SECONDS} 秒），也可以直接回复。`,
  ].join('\n'));
}

function leaveChannel() {
  const state = loadState();
  if (typeof state.sid !== 'string' || state.sid === '') return textResult('你本来就不在任何频道里。');
  dropChannel();
  return textResult(`已退出 ${state.sid}。之后这个频道的消息不会再送到你眼前（已经看到的不会被收回）。`);
}

async function callTool(name, args, progressToken, abortSignal) {
  if (args !== null && typeof args === 'object' && Array.isArray(args)) return textResult('工具参数必须是对象', true);
  const safeArgs = args !== null && typeof args === 'object' ? args : {};
  if (name === 'enter_channel') return enterChannel(safeArgs);
  if (name === 'wait_messages') return await waitMessages(safeArgs, progressToken, abortSignal);
  if (name === 'leave_channel') return leaveChannel();
  return textResult(`未知工具：${name}`, true);
}

// ─────────────────────────── MCP 主循环 ───────────────────────────
const activeRequests = new Map();

function send(message) {
  try {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'EPIPE') {
      process.exit(0);
    }
    throw err;
  }
}

async function handle(message) {
  if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    if (message && typeof message === 'object' && message.id !== undefined) {
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32600, message: 'Invalid Request' } });
    }
    return;
  }
  if (message.method === 'initialize') {
    const reqVersion = typeof message.params?.protocolVersion === 'string' ? message.params.protocolVersion : '';
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(reqVersion) ? reqVersion : DEFAULT_PROTOCOL_VERSION;
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'linre-presence', version: '0.4.0' },
      },
    });
    return;
  }
  if (message.method === 'notifications/cancelled') {
    const reqId = message.params?.requestId;
    if (reqId !== undefined && activeRequests.has(reqId)) {
      activeRequests.get(reqId).abort();
    }
    return;
  }
  if (message.method === 'notifications/initialized') return;
  if (message.id === undefined) return;
  if (message.method === 'ping') {
    send({ jsonrpc: '2.0', id: message.id, result: {} });
    return;
  }
  if (message.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: message.id, result: { tools: TOOLS } });
    return;
  }
  if (message.method === 'tools/call') {
    const params = message.params ?? {};
    const progressToken = params._meta?.progressToken;
    const ctrl = new AbortController();
    activeRequests.set(message.id, ctrl);
    try {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: await callTool(params.name, params.arguments ?? {}, progressToken, ctrl.signal),
      });
    } catch (error) {
      send({ jsonrpc: '2.0', id: message.id, result: textResult(`linre-presence: ${error instanceof Error ? error.message : String(error)}`, true) });
    } finally {
      activeRequests.delete(message.id);
    }
    return;
  }
  send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } });
}

process.stdout.on('error', (err) => {
  if (err && typeof err === 'object' && err.code === 'EPIPE') {
    process.exit(0);
  }
});

process.on('unhandledRejection', (reason) => {
  process.stderr.write(`linre-presence unhandledRejection: ${reason instanceof Error ? reason.message : String(reason)}\n`);
});

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
  let newline;
  while ((newline = input.indexOf('\n')) >= 0) {
    const line = input.slice(0, newline).trim();
    input = input.slice(newline + 1);
    if (line === '') continue;
    try {
      void handle(JSON.parse(line)).catch((error) => {
        process.stderr.write(`MCP handler error: ${error instanceof Error ? error.message : String(error)}\n`);
      });
    } catch (error) {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${error instanceof Error ? error.message : String(error)}` } });
    }
  }
});

const shutdown = () => {
  for (const ctrl of activeRequests.values()) {
    try { ctrl.abort(); } catch {}
  }
  activeRequests.clear();
  process.exit(0);
};
process.stdin.on('end', shutdown);
process.stdin.on('close', shutdown);
