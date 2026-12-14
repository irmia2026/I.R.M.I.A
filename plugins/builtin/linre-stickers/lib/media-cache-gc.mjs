/**
 * shared/media-cache-gc.mjs
 *
 * 统一媒体缓存路径管理 + TTL/LRU/残留临时文件自动清理器。
 * 解决审计发现 P0-6：
 * - 废弃 ~/.gemini/config/sidecars/linre-qq-listener/.runtime/media-cache 双目录分裂；
 * - 统一收口至 Antigravity 标准 sidecar_data 目录（或显式 LINRE_MEDIA_CACHE_DIR）；
 * - 强制执行残留 .tmp 清理 + TTL 过期淘汰 + LRU 容量/文件数裁剪。
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, unlinkSync, utimesSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const DEFAULT_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;        // 24 小时 TTL
export const DEFAULT_CACHE_MAX_BYTES = 80 * 1024 * 1024;            // 80 MiB 上限
export const DEFAULT_CACHE_MAX_FILES = 500;                         // 500 个文件上限
export const DEFAULT_TMP_MAX_AGE_MS = 10 * 60 * 1000;               // 10 分钟以上残留 .tmp 必清

/**
 * 解析统一的媒体缓存目录（onebot-client / linre-qq-listener / linre-stickers 共享同一真相源）。
 * 优先级：explicitDir > LINRE_MEDIA_CACHE_DIR > ANTIGRAVITY_EXECUTABLE_DATA_DIR/media-cache > ~/.gemini/antigravity/sidecar_data/linre-qq-listener/data/media-cache
 * @param {{ explicitDir?: string, env?: NodeJS.ProcessEnv, homeDir?: string }} [options]
 * @returns {string}
 */
export function resolveUnifiedMediaCacheDir(options = {}) {
  const env = options.env ?? process.env;
  if (typeof options.explicitDir === 'string' && options.explicitDir.trim() !== '') {
    return resolve(options.explicitDir.trim());
  }
  const fromEnv = typeof env.LINRE_MEDIA_CACHE_DIR === 'string' ? env.LINRE_MEDIA_CACHE_DIR.trim() : '';
  if (fromEnv !== '') {
    return resolve(fromEnv);
  }
  const sidecarDataDir = typeof env.ANTIGRAVITY_EXECUTABLE_DATA_DIR === 'string'
    ? env.ANTIGRAVITY_EXECUTABLE_DATA_DIR.trim()
    : '';
  if (sidecarDataDir !== '') {
    return resolve(join(sidecarDataDir, 'media-cache'));
  }
  const home = options.homeDir || homedir();
  return resolve(join(home, '.gemini', 'antigravity', 'sidecar_data', 'linre-qq-listener', 'data', 'media-cache'));
}

/**
 * 缓存命中时刷新文件 mtime/atime，使高频复用表情/图片在 LRU 中保持活跃。
 * @param {string} filePath
 */
export function touchCacheFile(filePath) {
  try {
    const now = new Date();
    utimesSync(filePath, now, now);
  } catch {
    // 忽略只读或并发删除
  }
}

function isTempArtifact(name) {
  return name.includes('.tmp-') || name.endsWith('.tmp') || name.endsWith('.part');
}

/**
 * 执行一次完整的媒体缓存清理：
 * 阶段 1：删除超时残留 .tmp-* 与 0 字节损坏文件；
 * 阶段 2：按 TTL 淘汰超过 maxAgeMs 的过期文件；
 * 阶段 3：按 LRU（mtimeMs 升序，最老优先）裁剪至 maxTotalBytes 与 maxFiles 以内。
 *
 * 仅删除顶层常规文件，严格跳过子目录与符号链接。
 *
 * @param {string} cacheDir
 * @param {{
 *   maxAgeMs?: number,
 *   maxTotalBytes?: number,
 *   maxFiles?: number,
 *   tmpMaxAgeMs?: number,
 *   nowMs?: number,
 * }} [options]
 */
export function pruneMediaCache(cacheDir, options = {}) {
  const absDir = resolve(cacheDir);
  const nowMs = Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now();
  const maxAgeMs = Math.max(0, Number.isFinite(options.maxAgeMs) ? Number(options.maxAgeMs) : DEFAULT_CACHE_MAX_AGE_MS);
  const maxTotalBytes = Math.max(0, Number.isFinite(options.maxTotalBytes) ? Number(options.maxTotalBytes) : DEFAULT_CACHE_MAX_BYTES);
  const maxFiles = Math.max(0, Number.isFinite(options.maxFiles) ? Math.trunc(Number(options.maxFiles)) : DEFAULT_CACHE_MAX_FILES);
  const tmpMaxAgeMs = Math.max(0, Number.isFinite(options.tmpMaxAgeMs) ? Number(options.tmpMaxAgeMs) : DEFAULT_TMP_MAX_AGE_MS);

  const stats = {
    cacheDir: absDir,
    scanned: 0,
    removedTmp: 0,
    removedExpired: 0,
    removedLru: 0,
    remainingFiles: 0,
    remainingBytes: 0,
    freedBytes: 0,
    errors: 0,
  };

  if (!existsSync(absDir)) {
    return stats;
  }

  let entries;
  try {
    entries = readdirSync(absDir);
  } catch {
    stats.errors += 1;
    return stats;
  }

  const liveFiles = [];

  for (const name of entries) {
    const fullPath = join(absDir, name);
    let st;
    try {
      st = lstatSync(fullPath);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      continue;
    }

    stats.scanned += 1;
    const ageMs = Math.max(0, nowMs - st.mtimeMs);

    // 阶段 1：清理超时临时文件及 0 字节损坏文件
    if ((isTempArtifact(name) && ageMs >= tmpMaxAgeMs) || (st.size === 0 && ageMs >= 1000)) {
      try {
        unlinkSync(fullPath);
        stats.removedTmp += 1;
        stats.freedBytes += st.size;
      } catch {
        stats.errors += 1;
      }
      continue;
    }

    // 未超时的活跃 .tmp 不计入普通淘汰
    if (isTempArtifact(name)) {
      continue;
    }

    // 阶段 2：按 TTL 清理过期文件
    if (ageMs > maxAgeMs) {
      try {
        unlinkSync(fullPath);
        stats.removedExpired += 1;
        stats.freedBytes += st.size;
      } catch {
        stats.errors += 1;
      }
      continue;
    }

    liveFiles.push({
      name,
      path: fullPath,
      size: st.size,
      mtimeMs: st.mtimeMs,
    });
  }

  // 阶段 3：按 LRU（最老 mtimeMs 优先）裁剪容量与文件数
  liveFiles.sort((a, b) => (a.mtimeMs - b.mtimeMs) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  let totalBytes = liveFiles.reduce((acc, f) => acc + f.size, 0);
  let startIdx = 0;

  while (
    startIdx < liveFiles.length
    && (totalBytes > maxTotalBytes || (liveFiles.length - startIdx) > maxFiles)
  ) {
    const victim = liveFiles[startIdx];
    startIdx += 1;
    try {
      unlinkSync(victim.path);
      totalBytes -= victim.size;
      stats.removedLru += 1;
      stats.freedBytes += victim.size;
    } catch {
      stats.errors += 1;
    }
  }

  stats.remainingFiles = liveFiles.length - startIdx;
  stats.remainingBytes = Math.max(0, totalBytes);
  return stats;
}

/**
 * 为常驻服务创建周期 + 写入计数节流触发的媒体缓存 GC 控制器。
 * @param {string} cacheDir
 * @param {{
 *   intervalMs?: number,
 *   writeTriggerEvery?: number,
 *   maxAgeMs?: number,
 *   maxTotalBytes?: number,
 *   maxFiles?: number,
 *   onPruned?: (stats: ReturnType<typeof pruneMediaCache>) => void,
 * }} [options]
 */
export function createPeriodicMediaCacheGc(cacheDir, options = {}) {
  const absDir = resolve(cacheDir);
  const intervalMs = Math.max(60_000, Math.trunc(options.intervalMs ?? 60 * 60 * 1000));
  const writeTriggerEvery = Math.max(1, Math.trunc(options.writeTriggerEvery ?? 20));
  let writesSinceLastGc = 0;
  let timer = null;

  const runNow = () => {
    mkdirSync(absDir, { recursive: true });
    writesSinceLastGc = 0;
    const res = pruneMediaCache(absDir, options);
    if (typeof options.onPruned === 'function') {
      try { options.onPruned(res); } catch {}
    }
    return res;
  };

  const noteWrite = () => {
    writesSinceLastGc += 1;
    if (writesSinceLastGc >= writeTriggerEvery) {
      return runNow();
    }
    return null;
  };

  const start = () => {
    if (timer) return;
    runNow();
    timer = setInterval(runNow, intervalMs);
    timer.unref?.();
  };

  const stop = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  return { cacheDir: absDir, runNow, noteWrite, start, stop };
}
