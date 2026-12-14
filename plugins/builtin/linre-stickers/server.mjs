import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

import {
  atomicWriteFileSync,
  isPathWithinRoot,
  withFileLockSync,
} from './lib/file-lock-atomic.mjs';
import { resolveUnifiedMediaCacheDir } from './lib/media-cache-gc.mjs';
import { assertSafeLocalFilePath } from './lib/net-guard.mjs';
import {
  createEmptyCatalog,
  loadCatalogRaw,
  normalizeItem,
  readCatalogIfChanged,
  resolveItemFilePath,
  resolvePluginDataDir,
  saveCatalogAtomic,
} from './lib/catalog-store.mjs';
import { inspectImageBuffer, isDuplicateOrBlocked, MAX_IMAGE_BYTES } from './lib/image-fp.mjs';
import { EMOTIONS, keywordsOf, normalizeEmotion } from './lib/picker.mjs';

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';

let cachedCatalogDir = '';
let cachedCatalogMtimeMs = -1;
let cachedCatalogObj = createEmptyCatalog();

const TOOLS = [
  {
    name: 'sticker_find',
    description: '检索已审核入库的表情包，返回本地文件路径、标签与情绪元数据。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键词或描述。' },
        emotion: {
          type: 'string',
          enum: EMOTIONS,
          description: '按情绪分类筛选。',
        },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: '返回数量上限，默认 5。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'sticker_steal',
    description: '把本地图片收录进表情包待审核库（默认 pending，审核通过后才会被推荐）。',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: '本机图片文件路径。' },
        caption: { type: 'string', description: '简短描述。' },
        emotion: {
          type: 'string',
          enum: EMOTIONS,
          description: '情绪分类。',
        },
        tags: { type: 'array', items: { type: 'string' }, description: '检索标签列表。' },
      },
      additionalProperties: false,
    },
  },
];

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

function textResult(text, isError = false) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

function fail(message) {
  return textResult(`linre-stickers: ${message}`, true);
}

function dataDirPath() {
  return resolvePluginDataDir('', true);
}

function resolveAllowedStealRoots() {
  const home = homedir();
  const roots = [
    resolveUnifiedMediaCacheDir(),
    dataDirPath(),
    join(home, 'Downloads'),
    join(home, 'Desktop'),
    join(home, 'Pictures'),
  ];
  if (typeof process.env.IRMIA_DATA_DIR === 'string' && process.env.IRMIA_DATA_DIR.trim() !== '') {
    roots.push(resolve(process.env.IRMIA_DATA_DIR.trim()));
  }
  const extraRaw = (process.env.LINRE_STICKERS_ALLOWED_DIRS || '').trim();
  if (extraRaw) {
    for (const part of extraRaw.split(delimiter)) {
      if (part.trim()) roots.push(resolve(part.trim()));
    }
  }
  return [...new Set(roots.filter(Boolean))];
}

function readCatalogCached() {
  const dir = dataDirPath();
  if (!dir) return { dir: '', catalog: createEmptyCatalog() };
  if (dir !== cachedCatalogDir || cachedCatalogMtimeMs < 0) {
    const loaded = loadCatalogRaw(dir);
    cachedCatalogDir = dir;
    cachedCatalogMtimeMs = loaded.mtimeMs;
    cachedCatalogObj = loaded.catalog;
    return { dir, catalog: cachedCatalogObj };
  }
  const checked = readCatalogIfChanged(dir, cachedCatalogMtimeMs, cachedCatalogObj);
  cachedCatalogMtimeMs = checked.mtimeMs;
  cachedCatalogObj = checked.catalog;
  return { dir, catalog: cachedCatalogObj };
}

function readCatalogFresh() {
  const dir = dataDirPath();
  if (!dir) return { dir: '', catalog: createEmptyCatalog() };
  const loaded = loadCatalogRaw(dir);
  cachedCatalogDir = dir;
  cachedCatalogMtimeMs = loaded.mtimeMs;
  cachedCatalogObj = loaded.catalog;
  return { dir, catalog: loaded.catalog };
}

function stickerFind(args) {
  const { catalog } = readCatalogCached();
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  const emotion = typeof args.emotion === 'string' && args.emotion.trim() !== ''
    ? normalizeEmotion(args.emotion, '')
    : '';
  const limit = Math.min(20, Math.max(1, Number.isInteger(args.limit) ? args.limit : 5));
  const qTokens = keywordsOf(query.toLowerCase(), 16);

  const approved = [];
  for (const item of catalog.items) {
    if (!item || item.status !== 'approved') continue;
    const resolvedPath = resolveItemFilePath(item.path);
    if (!resolvedPath) continue;
    if (emotion !== '' && item.emotion !== emotion) continue;

    let score = 0;
    const tags = Array.isArray(item.tags) ? item.tags : [];
    const fields = [item.caption || '', item.emotion || '', ...tags].map((s) => s.toLowerCase());
    if (emotion !== '' && item.emotion === emotion) score += 3;
    for (const tok of qTokens) {
      if (fields.some((f) => f.includes(tok) || tok.includes(f))) score += 2;
    }
    if (qTokens.length > 0 && score === 0) continue;
    score += (Number(item.intensity) || 3) * 0.1;
    approved.push({
      item,
      resolvedPath,
      score,
    });
  }

  approved.sort((a, b) => (
    (b.score - a.score)
    || String(b.item.createdAt).localeCompare(String(a.item.createdAt))
  ));

  const results = approved.slice(0, limit).map(({ item, resolvedPath, score }) => ({
    id: item.id,
    path: resolvedPath,
    mediaUrl: item.mediaUrl || '',
    emotion: item.emotion,
    caption: item.caption,
    tags: item.tags,
    intensity: item.intensity,
    useCount: item.useCount,
    score: Number(score.toFixed(3)),
  }));

  return textResult(JSON.stringify({ count: approved.length, results }, null, 2));
}

function stickerSteal(args) {
  const rawPath = typeof args.filePath === 'string' ? args.filePath.trim() : '';
  if (!rawPath) return fail('需要提供 filePath');

  // 白名单目录校验 + 阻断 UNC / 设备路径 / symlink 越权读取
  const safePath = assertSafeLocalFilePath(rawPath, resolveAllowedStealRoots(), {
    maxBytes: MAX_IMAGE_BYTES,
    mustExist: true,
  });
  if (!safePath.ok) return fail(safePath.error);

  const buf = readFileSync(safePath.realPath);
  const info = inspectImageBuffer(buf);
  if (!info) return fail('图片格式不受支持或尺寸/比例不符合表情包要求');

  const dir = dataDirPath();
  if (!dir) return fail('未解析到有效表情包数据目录');
  const catalogPath = join(dir, 'catalog.json');

  return withFileLockSync(catalogPath, () => {
    const { catalog } = readCatalogFresh();
    const dup = isDuplicateOrBlocked(info, catalog.items, catalog.blocked);
    if (dup.matched) {
      if (dup.kind === 'blocked') return fail('该图片已被拉黑，禁止收录');
      return textResult(JSON.stringify({
        ok: true,
        duplicate: true,
        id: dup.entry.id,
        status: dup.entry.status,
        path: dup.entry.path,
      }, null, 2));
    }

    const imagesDir = resolve(join(dir, 'images'));
    mkdirSync(imagesDir, { recursive: true });
    const storedPath = join(imagesDir, `${info.sha256}${info.ext}`);
    if (!existsSync(storedPath)) {
      atomicWriteFileSync(storedPath, buf, { durable: false });
    }

    const maxPending = catalog.settings.maxPending || 200;
    const evicted = [];
    let pendingList = catalog.items.filter((x) => x.status === 'pending');
    while (pendingList.length >= maxPending) {
      pendingList.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      const victim = pendingList[0];
      if (!victim) break;
      evicted.push(victim);
      catalog.items = catalog.items.filter((x) => x.id !== victim.id);
      pendingList = pendingList.slice(1);
    }

    const caption = typeof args.caption === 'string' ? args.caption.trim().slice(0, 80) : '';
    const emotion = normalizeEmotion(args.emotion, '开心');
    const tags = Array.isArray(args.tags)
      ? args.tags.filter((t) => typeof t === 'string' && t.trim() !== '').map((t) => t.trim().slice(0, 24)).slice(0, 12)
      : [];

    const item = normalizeItem({
      id: info.sha256.slice(0, 16),
      sha256: info.sha256,
      fp64: info.fp64,
      path: storedPath,
      mediaUrl: '',
      mimeType: info.mimeType,
      sizeBytes: info.sizeBytes,
      status: 'pending',
      emotion,
      tags: tags.length > 0 ? tags : [emotion],
      caption: caption || emotion,
      intensity: 3,
      confidence: 1,
      sourceChatId: 'mcp-steal',
      createdAt: new Date().toISOString(),
      reviewedAt: null,
    });

    catalog.items.unshift(item);
    cachedCatalogMtimeMs = saveCatalogAtomic(dir, catalog);
    cachedCatalogObj = catalog;

    // 清理被淘汰 pending 条目的孤儿图片文件（前提是不再被其余条目引用且位于自有 images/ 目录内）
    if (evicted.length > 0) {
      const stillReferenced = new Set(
        catalog.items.map((x) => (x?.path ? resolve(x.path).toLowerCase() : '')).filter(Boolean),
      );
      for (const victim of evicted) {
        if (!victim?.path) continue;
        const absVictim = resolve(victim.path);
        if (stillReferenced.has(absVictim.toLowerCase())) continue;
        if (isPathWithinRoot(imagesDir, absVictim) && existsSync(absVictim)) {
          try { rmSync(absVictim, { force: true }); } catch {}
        }
      }
    }

    return textResult(JSON.stringify({
      ok: true,
      duplicate: false,
      id: item.id,
      status: item.status,
      path: item.path,
      emotion: item.emotion,
      caption: item.caption,
      tags: item.tags,
    }, null, 2));
  });
}

function callTool(name, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return fail('工具参数必须是对象');
  if (name === 'sticker_find') return stickerFind(args);
  if (name === 'sticker_steal') return stickerSteal(args);
  return fail(`未知工具：${name}`);
}

function handle(message) {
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
        serverInfo: { name: 'linre-stickers', version: '0.3.0' },
      },
    });
    return;
  }
  if (message.method === 'notifications/initialized' || message.method === 'notifications/cancelled') return;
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
    try {
      send({ jsonrpc: '2.0', id: message.id, result: callTool(params.name, params.arguments ?? {}) });
    } catch (error) {
      send({ jsonrpc: '2.0', id: message.id, result: fail(error instanceof Error ? error.message : String(error)) });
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
  process.stderr.write(`linre-stickers unhandledRejection: ${reason instanceof Error ? reason.message : String(reason)}\n`);
});

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
  let newline;
  while ((newline = input.indexOf('\n')) >= 0) {
    const line = input.slice(0, newline).trim();
    input = input.slice(newline + 1);
    if (!line) continue;
    try {
      handle(JSON.parse(line));
    } catch (error) {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${error instanceof Error ? error.message : String(error)}` } });
    }
  }
});

process.stdin.on('end', () => process.exit(0));
process.stdin.on('close', () => process.exit(0));
