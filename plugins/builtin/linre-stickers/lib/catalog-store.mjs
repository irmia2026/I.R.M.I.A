import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';

import { atomicWriteFileSync, withFileLockSync } from './file-lock-atomic.mjs';
import { inspectImageBuffer, isDuplicateOrBlocked } from './image-fp.mjs';
import { EMOTIONS, intensityToLevel, normalizeEmotion, normalizeIntensityScore } from './picker.mjs';

export const EVENTS_RING_LIMIT = 500;
export const DEFAULT_REJECTED_RETENTION_DAYS = 14;
export const MAX_BLOCKED_ENTRIES = 2000;

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  autoSteal: true,
  harvestEnabled: true,
  taggingEnabled: true,
  harvestProbability: 1.0,
  onlyStickerTagged: true,
  autoApproveOwner: false,
  cooldownSec: 180,
  cooldownSeconds: 180,
  passiveProbability: 0.35,
  activeProbability: 1.0,
  groups: {},
  minTurnsBetween: 1,
  fallbackAfterSpeaks: 5,
  maxPending: 200,
});

export function resolvePluginDataDir(explicitDir = '', fallbackToHome = false) {
  if (typeof explicitDir === 'string' && explicitDir.trim() !== '') {
    return resolve(explicitDir.trim());
  }
  if (typeof process.env.LINRE_STICKERS_DATA_DIR === 'string' && process.env.LINRE_STICKERS_DATA_DIR.trim() !== '') {
    return resolve(process.env.LINRE_STICKERS_DATA_DIR.trim());
  }
  if (typeof process.env.LINRE_PLUGIN_DATA_DIR === 'string' && process.env.LINRE_PLUGIN_DATA_DIR.trim() !== '') {
    return resolve(process.env.LINRE_PLUGIN_DATA_DIR.trim());
  }
  if (typeof process.env.IRMIA_DATA_DIR === 'string' && process.env.IRMIA_DATA_DIR.trim() !== '') {
    return resolve(join(process.env.IRMIA_DATA_DIR.trim(), 'plugin-data', 'linre-stickers'));
  }
  if (fallbackToHome) {
    return process.env.LOCALAPPDATA
      ? resolve(join(process.env.LOCALAPPDATA, 'linre-stickers'))
      : resolve(join(homedir(), '.linre-stickers'));
  }
  return '';
}

export function createEmptyCatalog() {
  return {
    version: 2,
    items: [],
    blocked: [],
    settings: { ...DEFAULT_SETTINGS },
  };
}

export function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawCooldown = src.cooldownSeconds !== undefined ? Number(src.cooldownSeconds) : Number(src.cooldownSec);
  const cooldownSeconds = Number.isFinite(rawCooldown)
    ? Math.max(0, Math.min(3600, Math.round(rawCooldown)))
    : DEFAULT_SETTINGS.cooldownSeconds;
  const fallbackAfterSpeaks = Number(src.fallbackAfterSpeaks);
  const maxPending = Number(src.maxPending);
  const passiveProbability = Number(src.passiveProbability);
  const activeProbability = Number(src.activeProbability);
  const minTurnsBetween = Number(src.minTurnsBetween);
  const rawHarvestObj = src.harvest && typeof src.harvest === 'object' ? src.harvest : null;
  const rawTaggingObj = src.tagging && typeof src.tagging === 'object' ? src.tagging : null;
  const harvestEnabled = src.harvestEnabled !== undefined
    ? Boolean(src.harvestEnabled)
    : (rawHarvestObj && rawHarvestObj.enabled !== undefined
      ? Boolean(rawHarvestObj.enabled)
      : (src.autoSteal !== undefined ? Boolean(src.autoSteal) : DEFAULT_SETTINGS.harvestEnabled));
  const taggingEnabled = src.taggingEnabled !== undefined
    ? Boolean(src.taggingEnabled)
    : (rawTaggingObj && rawTaggingObj.enabled !== undefined
      ? Boolean(rawTaggingObj.enabled)
      : DEFAULT_SETTINGS.taggingEnabled);
  const rawHarvestProb = src.harvestProbability !== undefined
    ? Number(src.harvestProbability)
    : (rawHarvestObj && rawHarvestObj.probability !== undefined ? Number(rawHarvestObj.probability) : NaN);

  const groups = {};
  if (src.groups && typeof src.groups === 'object' && !Array.isArray(src.groups)) {
    for (const [key, value] of Object.entries(src.groups)) {
      const trimmed = String(key).trim();
      if (trimmed !== '') groups[trimmed] = Boolean(value);
    }
  }

  return {
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : DEFAULT_SETTINGS.enabled,
    autoSteal: harvestEnabled,
    harvestEnabled,
    taggingEnabled,
    harvestProbability: Number.isFinite(rawHarvestProb)
      ? Math.max(0, Math.min(1, Number(rawHarvestProb.toFixed(4))))
      : DEFAULT_SETTINGS.harvestProbability,
    onlyStickerTagged: src.onlyStickerTagged !== undefined ? Boolean(src.onlyStickerTagged) : DEFAULT_SETTINGS.onlyStickerTagged,
    autoApproveOwner: src.autoApproveOwner !== undefined ? Boolean(src.autoApproveOwner) : DEFAULT_SETTINGS.autoApproveOwner,
    cooldownSec: cooldownSeconds,
    cooldownSeconds,
    passiveProbability: Number.isFinite(passiveProbability)
      ? Math.max(0, Math.min(1, Number(passiveProbability.toFixed(4))))
      : DEFAULT_SETTINGS.passiveProbability,
    activeProbability: Number.isFinite(activeProbability)
      ? Math.max(0, Math.min(1, Number(activeProbability.toFixed(4))))
      : DEFAULT_SETTINGS.activeProbability,
    groups,
    minTurnsBetween: Number.isFinite(minTurnsBetween)
      ? Math.max(0, Math.min(50, Math.round(minTurnsBetween)))
      : DEFAULT_SETTINGS.minTurnsBetween,
    fallbackAfterSpeaks: Number.isFinite(fallbackAfterSpeaks)
      ? Math.max(1, Math.min(50, Math.round(fallbackAfterSpeaks)))
      : DEFAULT_SETTINGS.fallbackAfterSpeaks,
    maxPending: Number.isFinite(maxPending)
      ? Math.max(10, Math.min(2000, Math.round(maxPending)))
      : DEFAULT_SETTINGS.maxPending,
  };
}

export function resolveItemFilePath(itemPath) {
  if (typeof itemPath !== 'string' || itemPath.trim() === '') return '';
  if (existsSync(itemPath)) return itemPath;
  if (!isAbsolute(itemPath) && typeof process.env.IRMIA_DATA_DIR === 'string' && process.env.IRMIA_DATA_DIR.trim() !== '') {
    const joined = join(process.env.IRMIA_DATA_DIR.trim(), itemPath);
    if (existsSync(joined)) return joined;
  }
  return '';
}

function cleanTagsList(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const tag of raw) {
    if (typeof tag !== 'string') continue;
    const t = tag.trim().slice(0, 32);
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= 16) break;
  }
  return out;
}

export function normalizeItem(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const status = src.status === 'approved' || src.status === 'rejected' || src.status === 'disabled'
    ? src.status
    : 'pending';
  const intensityScore = normalizeIntensityScore(src.intensityScore ?? src.intensity, 3);
  const confidenceRaw = Number(src.tagConfidence ?? src.confidence);
  const useCountRaw = Number(src.useCount ?? src.stats?.sent);
  const sizeBytesRaw = Number(src.sizeBytes);
  const mimeType = typeof src.mimeType === 'string' ? src.mimeType : '';
  const path = typeof src.path === 'string' ? src.path : '';
  const animated = typeof src.animated === 'boolean'
    ? src.animated
    : (mimeType.toLowerCase() === 'image/gif' || path.toLowerCase().endsWith('.gif'));
  const createdAt = typeof src.createdAt === 'string' && src.createdAt !== ''
    ? src.createdAt
    : (typeof src.addedAt === 'string' && src.addedAt !== '' ? src.addedAt : new Date().toISOString());
  const lastUsedAt = typeof src.lastUsedAt === 'string'
    ? src.lastUsedAt
    : (typeof src.stats?.lastSentAt === 'string' ? src.stats.lastSentAt : null);
  const lastUsedMsRaw = Number(src.lastUsedMs);
  const lastUsedMs = Number.isFinite(lastUsedMsRaw)
    ? lastUsedMsRaw
    : (lastUsedAt && Number.isFinite(Date.parse(lastUsedAt)) ? Date.parse(lastUsedAt) : null);

  return {
    id: typeof src.id === 'string' && src.id.trim() !== '' ? src.id.trim() : randomUUID().slice(0, 16),
    sha256: typeof src.sha256 === 'string' ? src.sha256 : '',
    fp64: typeof src.fp64 === 'string' ? src.fp64 : (typeof src.phash === 'string' ? src.phash : ''),
    path,
    mediaUrl: typeof src.mediaUrl === 'string' ? src.mediaUrl : '',
    mimeType,
    sizeBytes: Number.isFinite(sizeBytesRaw) ? sizeBytesRaw : 0,
    animated,
    status,
    emotion: normalizeEmotion(src.emotion, '开心'),
    tags: cleanTagsList(src.tags),
    caption: typeof src.caption === 'string' ? src.caption.trim().slice(0, 120) : '',
    note: typeof src.note === 'string' ? src.note.trim().slice(0, 240) : '',
    intensity: intensityScore,
    confidence: Number.isFinite(confidenceRaw) ? Math.max(0, Math.min(1, confidenceRaw)) : 0.8,
    tagSource: typeof src.tagSource === 'string' && src.tagSource.trim() !== '' ? src.tagSource.trim() : 'vlm',
    packId: typeof src.packId === 'string' ? src.packId.trim().slice(0, 64) : '',
    packTitle: typeof src.packTitle === 'string' ? src.packTitle.trim().slice(0, 80) : '',
    source: typeof src.source === 'string' && src.source.trim() !== '' ? src.source.trim().slice(0, 40) : 'steal',
    sourceChatId: typeof src.sourceChatId === 'string' ? src.sourceChatId : '',
    sourcePerson: typeof src.sourcePerson === 'string' ? src.sourcePerson : '',
    sourceNickname: typeof src.sourceNickname === 'string' ? src.sourceNickname : '',
    sourceContext: typeof src.sourceContext === 'string' ? src.sourceContext.trim().slice(0, 360) : '',
    createdAt,
    reviewedAt: typeof src.reviewedAt === 'string' ? src.reviewedAt : null,
    rejectedAt: typeof src.rejectedAt === 'string' ? src.rejectedAt : (status === 'rejected' ? createdAt : null),
    useCount: Number.isFinite(useCountRaw) ? Math.max(0, Math.round(useCountRaw)) : 0,
    lastUsedAt,
    ...(lastUsedMs === null ? {} : { lastUsedMs }),
  };
}

export function toStickerView(item) {
  const norm = normalizeItem(item);
  const file = norm.path ? basename(norm.path) : '';
  return {
    id: norm.id,
    file,
    path: norm.path,
    tags: norm.tags,
    emotion: norm.emotion,
    caption: norm.caption,
    intensity: intensityToLevel(norm.intensity),
    intensityScore: norm.intensity,
    status: norm.status,
    sha256: norm.sha256,
    phash: norm.fp64,
    fp64: norm.fp64,
    addedAt: norm.createdAt,
    createdAt: norm.createdAt,
    reviewedAt: norm.reviewedAt,
    rejectedAt: norm.rejectedAt,
    tagSource: norm.tagSource,
    tagConfidence: norm.confidence,
    note: norm.note,
    stats: {
      sent: norm.useCount,
      lastSentAt: norm.lastUsedAt,
    },
    useCount: norm.useCount,
    lastUsedAt: norm.lastUsedAt,
    packId: norm.packId,
    packTitle: norm.packTitle,
    source: norm.source,
    sourceChatId: norm.sourceChatId,
    sourcePerson: norm.sourcePerson,
    sourceNickname: norm.sourceNickname,
    sourceContext: norm.sourceContext,
    animated: norm.animated,
    mimeType: norm.mimeType,
    sizeBytes: norm.sizeBytes,
    imageUrl: `/api/stickers/${encodeURIComponent(norm.id)}/image`,
  };
}

export function computeCatalogStats(catalog, nowMs = Date.now()) {
  const items = Array.isArray(catalog?.items) ? catalog.items : [];
  const blocked = Array.isArray(catalog?.blocked) ? catalog.blocked : [];
  const todayStart = new Date(nowMs);
  todayStart.setHours(0, 0, 0, 0);
  const todayStartMs = todayStart.getTime();

  const counts = {
    approved: 0,
    pending: 0,
    rejected: 0,
    disabled: 0,
    blocked: blocked.length,
    sentToday: 0,
    total: items.length,
  };

  const tags = {};
  for (const em of EMOTIONS) tags[em] = 0;

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.status === 'approved') counts.approved += 1;
    else if (item.status === 'rejected') counts.rejected += 1;
    else if (item.status === 'disabled') counts.disabled += 1;
    else counts.pending += 1;

    if (typeof item.lastUsedAt === 'string' && item.lastUsedAt !== '') {
      const parsed = Date.parse(item.lastUsedAt);
      if (Number.isFinite(parsed) && parsed >= todayStartMs) {
        counts.sentToday += 1;
      }
    }

    if (item.status === 'approved') {
      const counted = new Set();
      if (typeof item.emotion === 'string' && Object.prototype.hasOwnProperty.call(tags, item.emotion)) {
        tags[item.emotion] += 1;
        counted.add(item.emotion);
      }
      if (Array.isArray(item.tags)) {
        for (const rawTag of item.tags) {
          if (typeof rawTag !== 'string') continue;
          const mapped = Object.prototype.hasOwnProperty.call(tags, rawTag) ? rawTag : normalizeEmotion(rawTag, '');
          if (mapped && Object.prototype.hasOwnProperty.call(tags, mapped) && !counted.has(mapped)) {
            tags[mapped] += 1;
            counted.add(mapped);
          }
        }
      }
    }
  }

  return { counts, tags };
}

export function appendStickerEvent(dataDir, entry) {
  if (!dataDir) return;
  try {
    mkdirSync(dataDir, { recursive: true });
    const file = join(dataDir, 'events.jsonl');
    const record = {
      id: randomUUID().slice(0, 12),
      ts: new Date().toISOString(),
      atMs: Date.now(),
      ...entry,
    };
    withFileLockSync(file, () => {
      const lines = existsSync(file)
        ? readFileSync(file, 'utf8').split(/\r?\n/u).filter((l) => l.trim() !== '')
        : [];
      lines.push(JSON.stringify(record));
      const trimmed = lines.length > EVENTS_RING_LIMIT ? lines.slice(-EVENTS_RING_LIMIT) : lines;
      atomicWriteFileSync(file, `${trimmed.join('\n')}\n`, { encoding: 'utf8', durable: false });
    });
  } catch {
    // 忽略环形事件写入失败，不影响主流程
  }
}

export function readStickerEvents(dataDir, limit = 100) {
  if (!dataDir) return [];
  const file = join(dataDir, 'events.jsonl');
  if (!existsSync(file)) return [];
  const cap = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(EVENTS_RING_LIMIT, Math.round(Number(limit)))) : 100;
  try {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/u).filter((l) => l.trim() !== '');
    const items = [];
    for (let i = lines.length - 1; i >= 0 && items.length < cap; i -= 1) {
      try {
        const parsed = JSON.parse(lines[i]);
        if (parsed && typeof parsed === 'object') items.push(parsed);
      } catch {
        // 跳过损坏行
      }
    }
    return items;
  } catch {
    return [];
  }
}

export function purgeRejectedItems(dataDir, catalog, options = {}) {
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const idSet = new Set();
  if (typeof options.id === 'string' && options.id.trim() !== '') idSet.add(options.id.trim());
  if (Array.isArray(options.ids)) {
    for (const id of options.ids) {
      if (typeof id === 'string' && id.trim() !== '') idSet.add(id.trim());
    }
  }
  const purgeAll = options.all === true;
  const retentionDays = Number.isFinite(Number(options.olderThanDays))
    ? Math.max(0, Number(options.olderThanDays))
    : DEFAULT_REJECTED_RETENTION_DAYS;
  const cutoffMs = nowMs - retentionDays * 24 * 60 * 60 * 1000;

  const kept = [];
  const purged = [];
  for (const item of catalog.items) {
    let shouldPurge = false;
    if (idSet.size > 0) {
      shouldPurge = idSet.has(item.id);
    } else if (item.status === 'rejected') {
      if (purgeAll) {
        shouldPurge = true;
      } else {
        const rejMs = item.rejectedAt && Number.isFinite(Date.parse(item.rejectedAt))
          ? Date.parse(item.rejectedAt)
          : (item.createdAt && Number.isFinite(Date.parse(item.createdAt)) ? Date.parse(item.createdAt) : 0);
        shouldPurge = rejMs <= cutoffMs;
      }
    }
    if (shouldPurge) purged.push(item);
    else kept.push(item);
  }
  catalog.items = kept;

  // 尽力清理已彻底删除且不再被引用的插件自有图片文件
  if (dataDir && purged.length > 0) {
    const imagesDir = resolve(join(dataDir, 'images'));
    const referenced = new Set(kept.map((x) => resolve(x.path || '')));
    for (const item of purged) {
      if (!item.path) continue;
      const abs = resolve(item.path);
      if (referenced.has(abs)) continue;
      if (abs.startsWith(imagesDir) && existsSync(abs)) {
        try {
          rmSync(abs, { force: true });
        } catch {
          // 忽略删除文件失败
        }
      }
    }
  }

  return purged.map((item) => item.id);
}

function normalizeBlocked(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const b of raw) {
    if (!b || typeof b !== 'object' || typeof b.sha256 !== 'string' || b.sha256 === '') continue;
    if (seen.has(b.sha256)) continue;
    seen.add(b.sha256);
    out.push({
      sha256: b.sha256,
      fp64: typeof b.fp64 === 'string' ? b.fp64 : '',
      reason: typeof b.reason === 'string' ? b.reason : '已拉黑',
      blockedAt: typeof b.blockedAt === 'string' ? b.blockedAt : new Date().toISOString(),
    });
  }
  return out;
}

function inspectExistingFile(filePath) {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size <= 128) return null;
    const buf = readFileSync(filePath);
    if (buf.length <= 128) return null;
    const info = inspectImageBuffer(buf);
    if (!info) return null;
    return { stat, info };
  } catch {
    return null;
  }
}

export function loadCatalogRaw(dataDir) {
  if (!dataDir) return { catalog: createEmptyCatalog(), mtimeMs: 0, existed: false };
  const file = join(dataDir, 'catalog.json');
  if (!existsSync(file)) return { catalog: createEmptyCatalog(), mtimeMs: 0, existed: false };
  try {
    const stat = statSync(file);
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (Array.isArray(parsed)) {
      return {
        catalog: {
          version: 2,
          items: parsed.filter((x) => x && typeof x === 'object').map((x) => normalizeItem(x)),
          blocked: [],
          settings: { ...DEFAULT_SETTINGS },
        },
        mtimeMs: stat.mtimeMs,
        existed: true,
      };
    }
    if (parsed && typeof parsed === 'object') {
      const items = Array.isArray(parsed.items)
        ? parsed.items.filter((x) => x && typeof x === 'object').map((x) => normalizeItem(x))
        : [];
      return {
        catalog: {
          version: 2,
          items,
          blocked: normalizeBlocked(parsed.blocked),
          settings: normalizeSettings(parsed.settings),
        },
        mtimeMs: stat.mtimeMs,
        existed: true,
      };
    }
  } catch {
    return { catalog: createEmptyCatalog(), mtimeMs: 0, existed: true };
  }
  return { catalog: createEmptyCatalog(), mtimeMs: 0, existed: true };
}

export function saveCatalogAtomic(dataDir, catalog) {
  if (!dataDir) return 0;
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, 'catalog.json');
  const payload = {
    version: 2,
    items: Array.isArray(catalog.items) ? catalog.items : [],
    blocked: Array.isArray(catalog.blocked) ? catalog.blocked.slice(0, MAX_BLOCKED_ENTRIES) : [],
    settings: normalizeSettings(catalog.settings),
  };
  atomicWriteFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', durable: true });
  try {
    return statSync(file).mtimeMs;
  } catch {
    return Date.now();
  }
}

export function migrateAndLoadCatalog(dataDir) {
  if (!dataDir) return { catalog: createEmptyCatalog(), mtimeMs: 0, migratedCount: 0 };
  const file = join(dataDir, 'catalog.json');
  const loaded = loadCatalogRaw(dataDir);
  const catalog = loaded.catalog;
  let dirty = false;

  const validItems = [];
  for (const rawItem of catalog.items) {
    const resolvedPath = resolveItemFilePath(rawItem.path);
    if (!resolvedPath) {
      dirty = true;
      continue;
    }
    const inspected = inspectExistingFile(resolvedPath);
    if (!inspected) {
      dirty = true;
      continue;
    }
    const item = normalizeItem({
      ...rawItem,
      path: resolvedPath,
      sha256: rawItem.sha256 || inspected.info.sha256,
      fp64: rawItem.fp64 || inspected.info.fp64,
      mimeType: rawItem.mimeType || inspected.info.mimeType,
      sizeBytes: rawItem.sizeBytes || inspected.info.sizeBytes,
    });
    if (!rawItem.sha256 || !rawItem.fp64 || !rawItem.mimeType || !rawItem.sizeBytes) dirty = true;
    validItems.push(item);
  }
  catalog.items = validItems;

  const legacyDir = resolve(join(dataDir, '..', 'linre-meme-photo'));
  const legacyIndex = join(legacyDir, 'index.json');
  let migratedCount = 0;
  if (existsSync(legacyIndex)) {
    try {
      const legacyParsed = JSON.parse(readFileSync(legacyIndex, 'utf8'));
      if (Array.isArray(legacyParsed)) {
        const nowIso = new Date().toISOString();
        for (const entry of legacyParsed) {
          if (!entry || typeof entry !== 'object') continue;
          const entryPath = resolveItemFilePath(entry.path);
          if (!entryPath) continue;
          const inspected = inspectExistingFile(entryPath);
          if (!inspected) continue;
          const dup = isDuplicateOrBlocked(inspected.info, catalog.items, catalog.blocked);
          if (dup.matched) continue;
          const migratedItem = normalizeItem({
            id: typeof entry.id === 'string' && entry.id !== '' ? entry.id : inspected.info.sha256.slice(0, 16),
            sha256: inspected.info.sha256,
            fp64: inspected.info.fp64,
            path: entryPath,
            mediaUrl: '',
            mimeType: inspected.info.mimeType,
            sizeBytes: inspected.info.sizeBytes,
            status: 'approved',
            emotion: normalizeEmotion(entry.mood, '开心'),
            tags: cleanTagsList(entry.tags),
            caption: typeof entry.label === 'string' ? entry.label : '',
            intensity: 3,
            confidence: 0.9,
            sourceChatId: typeof entry.source === 'string' ? entry.source : '',
            sourcePerson: '',
            sourceNickname: '',
            createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : nowIso,
            reviewedAt: nowIso,
            useCount: Number.isFinite(Number(entry.useCount)) ? Number(entry.useCount) : 0,
            lastUsedAt: null,
          });
          catalog.items.push(migratedItem);
          migratedCount += 1;
          dirty = true;
        }
      }
    } catch {
      dirty = dirty || false;
    }
  }

  let mtimeMs = loaded.mtimeMs;
  if (dirty || !existsSync(file)) {
    mtimeMs = saveCatalogAtomic(dataDir, catalog);
  }
  return { catalog, mtimeMs, migratedCount };
}

export function readCatalogIfChanged(dataDir, knownMtimeMs, currentCatalog) {
  if (!dataDir) return { catalog: currentCatalog, mtimeMs: knownMtimeMs, changed: false };
  const file = join(dataDir, 'catalog.json');
  if (!existsSync(file)) return { catalog: currentCatalog, mtimeMs: knownMtimeMs, changed: false };
  try {
    const stat = statSync(file);
    if (stat.mtimeMs !== knownMtimeMs) {
      const loaded = loadCatalogRaw(dataDir);
      return { catalog: loaded.catalog, mtimeMs: loaded.mtimeMs, changed: true };
    }
  } catch {
    return { catalog: currentCatalog, mtimeMs: knownMtimeMs, changed: false };
  }
  return { catalog: currentCatalog, mtimeMs: knownMtimeMs, changed: false };
}

export function blockCatalogItem(catalog, item, reason = '审核拒绝') {
  if (!item || typeof item.sha256 !== 'string' || item.sha256 === '') return false;
  const exists = catalog.blocked.some((b) => b.sha256 === item.sha256);
  if (!exists) {
    catalog.blocked.unshift({
      sha256: item.sha256,
      fp64: typeof item.fp64 === 'string' ? item.fp64 : '',
      reason,
      blockedAt: new Date().toISOString(),
    });
    if (catalog.blocked.length > MAX_BLOCKED_ENTRIES) {
      catalog.blocked.length = MAX_BLOCKED_ENTRIES;
    }
  }
  catalog.items = catalog.items.filter((x) => x.id !== item.id && x.sha256 !== item.sha256);
  return true;
}
