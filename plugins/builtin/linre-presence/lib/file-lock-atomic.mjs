/**
 * shared/file-lock-atomic.mjs
 *
 * 跨进程文件锁 + Windows 兼容原子写入 + 大小写安全的符号链接逃逸检测。
 * 零外部依赖，仅使用 Node.js 内置模块（支持 Node >= 20 / 实测 Node v24.16.0）。
 *
 * 核心能力：
 * 1. withFileLock / withFileLockSync：基于 O_EXCL ('wx') 的跨进程互斥文件锁，
 *    支持持锁者 PID 存活校验、mtime 过期破锁（rename 原子摘除，防误删新锁）、
 *    指数退避 + 随机抖动、长操作异步自动续期，以及 token 校验安全释放。
 * 2. atomicWriteFile / atomicWriteFileSync：唯一临时文件 + fsync + Windows
 *    EPERM/EACCES/EBUSY 退避重试 rename，杜绝半写损坏与杀毒软件锁句柄报错。
 * 3. createExclusiveFileSync：基于 O_EXCL ('wx') 生成唯一事件/看门文件，消除 TOCTOU。
 * 4. hasSymlinkInChain：修复 Windows 盘符/路径大小写差异导致的误拦截问题。
 */

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  utimesSync,
  writeSync,
} from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
  utimes,
} from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const SYNC_SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

/**
 * 同步非忙等休眠（依赖 Atomics.wait，零 CPU 占用）。
 * @param {number} ms
 */
export function sleepSync(ms) {
  const wait = Math.max(0, Math.trunc(Number(ms) || 0));
  if (wait <= 0) return;
  Atomics.wait(SYNC_SLEEP_ARRAY, 0, 0, wait);
}

/**
 * 异步休眠。
 * @param {number} ms
 */
export function sleepAsync(ms) {
  const wait = Math.max(0, Math.trunc(Number(ms) || 0));
  return wait > 0 ? new Promise((r) => setTimeout(r, wait)) : Promise.resolve();
}

/**
 * 判断进程 PID 是否仍然存活。
 * EPERM 说明进程存在但无权发信号，应判定为存活。
 * @param {number} pid
 * @returns {boolean}
 */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'EPERM') {
      return true;
    }
    return false;
  }
}

/**
 * Windows 下做大小写不敏感路径规范化比较，POSIX 下保持精确大小写。
 * @param {string} p
 * @returns {string}
 */
export function normalizePathForCompare(p) {
  const resolved = resolve(String(p));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * 判断 targetPath 是否位于 rootDir 内部（或相等），Windows 下大小写不敏感。
 * @param {string} rootDir
 * @param {string} targetPath
 * @returns {boolean}
 */
export function isPathWithinRoot(rootDir, targetPath) {
  const normRoot = normalizePathForCompare(rootDir).replace(/[\\/]+$/u, '');
  const normTarget = normalizePathForCompare(targetPath).replace(/[\\/]+$/u, '');
  if (normTarget === normRoot) return true;
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normTarget.startsWith(prefix);
}

/**
 * 优先使用 fs.realpathSync.native 解析真实物理路径（Windows 下正确展开 8.3 短路径与 NTFS Junction），
 * 不存在时回退至 fs.realpathSync。
 * @param {string} p
 * @returns {string}
 */
export function realpathNative(p) {
  const fn = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;
  return fn(p);
}

function makeLockSymlinkError(targetPath, kind = 'lockPath') {
  const err = new Error(
    kind === 'parent'
      ? `安全策略拒绝在符号链接/Junction 父目录中操作文件锁（ERR_LOCK_SYMLINK）：${targetPath}`
      : `安全策略拒绝符号链接文件锁路径（ERR_LOCK_SYMLINK）：${targetPath}`,
  );
  err.code = 'ERR_LOCK_SYMLINK';
  return err;
}

function isDarwinSystemSymlinkRoot(dirPath) {
  return process.platform === 'darwin' && (dirPath === '/tmp' || dirPath === '/var' || dirPath === '/etc');
}

function assertSafeLockParentSync(lockPath) {
  let cur = dirname(resolve(lockPath));
  while (true) {
    if (!isDarwinSystemSymlinkRoot(cur)) {
      try {
        if (lstatSync(cur).isSymbolicLink()) {
          throw makeLockSymlinkError(cur, 'parent');
        }
      } catch (err) {
        if (err && typeof err === 'object' && err.code === 'ERR_LOCK_SYMLINK') {
          throw err;
        }
        if (!(err && typeof err === 'object' && err.code === 'ENOENT')) {
          throw err;
        }
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

async function assertSafeLockParent(lockPath) {
  let cur = dirname(resolve(lockPath));
  while (true) {
    if (!isDarwinSystemSymlinkRoot(cur)) {
      try {
        if ((await lstat(cur)).isSymbolicLink()) {
          throw makeLockSymlinkError(cur, 'parent');
        }
      } catch (err) {
        if (err && typeof err === 'object' && err.code === 'ERR_LOCK_SYMLINK') {
          throw err;
        }
        if (!(err && typeof err === 'object' && err.code === 'ENOENT')) {
          throw err;
        }
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

/**
 * 同步校验锁路径及其已存在父目录链均非符号链接/Junction（含悬空符号链接）。
 * @param {string} lockPath
 */
export function assertSafeLockPathSync(lockPath) {
  const absLock = resolve(lockPath);
  assertSafeLockParentSync(absLock);
  try {
    if (lstatSync(absLock).isSymbolicLink()) {
      throw makeLockSymlinkError(absLock, 'lockPath');
    }
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ERR_LOCK_SYMLINK') {
      throw err;
    }
    if (!(err && typeof err === 'object' && err.code === 'ENOENT')) {
      throw err;
    }
  }
}

/**
 * 异步校验锁路径及其已存在父目录链均非符号链接/Junction（含悬空符号链接）。
 * @param {string} lockPath
 */
export async function assertSafeLockPath(lockPath) {
  const absLock = resolve(lockPath);
  await assertSafeLockParent(absLock);
  try {
    if ((await lstat(absLock)).isSymbolicLink()) {
      throw makeLockSymlinkError(absLock, 'lockPath');
    }
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ERR_LOCK_SYMLINK') {
      throw err;
    }
    if (!(err && typeof err === 'object' && err.code === 'ENOENT')) {
      throw err;
    }
  }
}

/**
 * 检查从 rootDir 到 targetPath 的路径链上是否存在符号链接或越界逃逸。
 * 修复了原 linre-bridge 在 Windows 下小写盘符（c:\...）与 realpathNative（C:\...）不匹配的误拦截 Bug。
 * @param {string} rootDir
 * @param {string} targetPath
 * @returns {boolean} true 表示存在符号链接或越界风险，应拒绝操作
 */
export function hasSymlinkInChain(rootDir, targetPath) {
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(targetPath);
  if (!isPathWithinRoot(resolvedRoot, resolvedTarget)) {
    return true;
  }

  const rel = resolvedTarget.slice(resolvedRoot.length).replace(/^[\\/]+/u, '');
  const parts = rel === '' ? [] : rel.split(/[\\/]+/u);
  let current = resolvedRoot;

  try {
    if (lstatSync(current).isSymbolicLink()) return true;
  } catch (err) {
    if (!(err && typeof err === 'object' && err.code === 'ENOENT')) return true;
  }

  for (const part of parts) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch (err) {
      if (err && typeof err === 'object' && err.code === 'ENOENT') break;
      return true;
    }
  }

  if (existsSync(resolvedRoot)) {
    let probe = resolvedTarget;
    while (true) {
      try {
        lstatSync(probe);
        break;
      } catch (err) {
        if (!(err && typeof err === 'object' && err.code === 'ENOENT')) return true;
      }
      const parent = dirname(probe);
      if (parent === probe) return true;
      probe = parent;
    }
    try {
      const realRoot = realpathNative(resolvedRoot);
      const realProbe = realpathNative(probe);
      if (!isPathWithinRoot(realRoot, realProbe)) {
        return true;
      }
    } catch {
      return true;
    }
  }

  return false;
}

function makeTempPath(targetPath) {
  const dir = dirname(targetPath);
  const base = `.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;
  return join(dir, base);
}

/**
 * 同步原子写入文件：唯一临时文件 ('wx') + 可选 fsync + Windows EBUSY/EPERM 退避重试 rename。
 * @param {string} targetPath
 * @param {string | Uint8Array | Buffer} data
 * @param {{ encoding?: BufferEncoding, durable?: boolean, renameRetries?: number, renameBaseDelayMs?: number }} [options]
 */
export function atomicWriteFileSync(targetPath, data, options = {}) {
  const absTarget = resolve(targetPath);
  const dir = dirname(absTarget);
  const encoding = options.encoding ?? 'utf8';
  const durable = options.durable !== false;
  const maxRetries = Math.max(1, Math.trunc(options.renameRetries ?? 6));
  const baseDelayMs = Math.max(5, Math.trunc(options.renameBaseDelayMs ?? 15));

  mkdirSync(dir, { recursive: true });
  const tmpPath = makeTempPath(absTarget);
  const buf = typeof data === 'string' ? Buffer.from(data, encoding) : Buffer.from(data);

  let fd = -1;
  try {
    fd = openSync(tmpPath, 'wx', 0o600);
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    if (durable) {
      try {
        fsyncSync(fd);
      } catch {
        // 部分虚拟文件系统不支持 fsync，忽略降级
      }
    }
    closeSync(fd);
    fd = -1;

    let lastErr = null;
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      try {
        renameSync(tmpPath, absTarget);
        return;
      } catch (err) {
        lastErr = err;
        const code = err && typeof err === 'object' ? err.code : '';
        if (!RETRYABLE_RENAME_CODES.has(code) || attempt === maxRetries - 1) {
          throw err;
        }
        const waitMs = Math.min(300, baseDelayMs * (2 ** attempt));
        sleepSync(waitMs);
      }
    }
    throw lastErr;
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

/**
 * 异步原子写入文件：唯一临时文件 ('wx') + fsync + Windows EBUSY/EPERM 退避重试 rename。
 * @param {string} targetPath
 * @param {string | Uint8Array | Buffer} data
 * @param {{ encoding?: BufferEncoding, durable?: boolean, renameRetries?: number, renameBaseDelayMs?: number }} [options]
 */
export async function atomicWriteFile(targetPath, data, options = {}) {
  const absTarget = resolve(targetPath);
  const dir = dirname(absTarget);
  const encoding = options.encoding ?? 'utf8';
  const durable = options.durable !== false;
  const maxRetries = Math.max(1, Math.trunc(options.renameRetries ?? 6));
  const baseDelayMs = Math.max(5, Math.trunc(options.renameBaseDelayMs ?? 15));

  await mkdir(dir, { recursive: true });
  const tmpPath = makeTempPath(absTarget);
  const buf = typeof data === 'string' ? Buffer.from(data, encoding) : Buffer.from(data);

  let handle = null;
  try {
    handle = await open(tmpPath, 'wx', 0o600);
    await handle.writeFile(buf);
    if (durable) {
      try {
        await handle.sync();
      } catch {
        // 忽略不支持 fsync 的文件系统
      }
    }
    await handle.close();
    handle = null;

    let lastErr = null;
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
      try {
        await rename(tmpPath, absTarget);
        return;
      } catch (err) {
        lastErr = err;
        const code = err && typeof err === 'object' ? err.code : '';
        if (!RETRYABLE_RENAME_CODES.has(code) || attempt === maxRetries - 1) {
          throw err;
        }
        const waitMs = Math.min(300, baseDelayMs * (2 ** attempt));
        await sleepAsync(waitMs);
      }
    }
    throw lastErr;
  } catch (err) {
    if (handle) {
      try { await handle.close(); } catch {}
    }
    try {
      await unlink(tmpPath);
    } catch {}
    throw err;
  }
}

export function atomicWriteJsonSync(targetPath, value, options = {}) {
  const indent = options.indent ?? 2;
  const body = `${JSON.stringify(value, null, indent)}\n`;
  atomicWriteFileSync(targetPath, body, { ...options, encoding: 'utf8' });
}

export async function atomicWriteJson(targetPath, value, options = {}) {
  const indent = options.indent ?? 2;
  const body = `${JSON.stringify(value, null, indent)}\n`;
  await atomicWriteFile(targetPath, body, { ...options, encoding: 'utf8' });
}

/**
 * 消除 existsSync + renameSync TOCTOU 的独占文件创建器（用于 watch/wake-*.json 等）。
 * @param {string} dir
 * @param {string} prefix
 * @param {string} ext
 * @param {string | Buffer} content
 * @returns {{ fileName: string, filePath: string }}
 */
export function createExclusiveFileSync(dir, prefix, ext, content) {
  const absDir = resolve(dir);
  mkdirSync(absDir, { recursive: true });
  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);

  for (let attempt = 0; attempt < 32; attempt += 1) {
    const fileName = `${prefix}${Date.now()}-${process.pid}-${randomUUID().slice(0, 6)}${ext}`;
    const filePath = join(absDir, fileName);
    let fd = -1;
    try {
      fd = openSync(filePath, 'wx', 0o600);
      let offset = 0;
      while (offset < buf.length) {
        offset += writeSync(fd, buf, offset, buf.length - offset);
      }
      try { fsyncSync(fd); } catch {}
      closeSync(fd);
      return { fileName, filePath };
    } catch (err) {
      if (fd >= 0) {
        try { closeSync(fd); } catch {}
      }
      if (err && typeof err === 'object' && err.code === 'EEXIST') {
        continue;
      }
      throw err;
    }
  }
  throw new Error(`无法在 ${absDir} 中创建唯一独占文件（冲突过多）`);
}

function parseLockMeta(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return {
        pid: Number.isInteger(parsed.pid) ? parsed.pid : -1,
        token: typeof parsed.token === 'string' ? parsed.token : '',
        createdAt: Number.isFinite(parsed.createdAt) ? parsed.createdAt : 0,
        host: typeof parsed.host === 'string' ? parsed.host : '',
      };
    }
  } catch {
    // 可能另一进程刚 open('wx') 尚未 write 完毕
  }
  return null;
}

function isLockStale(meta, statInfo, nowMs, staleMs, deadPidGraceMs) {
  const mtimeMs = statInfo?.mtimeMs ?? 0;
  const ageByMtime = Math.max(0, nowMs - mtimeMs);
  if (ageByMtime >= staleMs) {
    return { stale: true, reason: 'mtime_expired' };
  }
  if (meta && meta.pid > 0) {
    const sameHost = !meta.host || meta.host === hostname();
    const ageByCreated = meta.createdAt > 0 ? Math.max(0, nowMs - meta.createdAt) : ageByMtime;
    if (sameHost && ageByCreated >= deadPidGraceMs && !isProcessAlive(meta.pid)) {
      return { stale: true, reason: 'dead_pid' };
    }
  }
  // 无效空锁文件超过 deadPidGraceMs 也视作崩溃残留
  if (!meta && ageByMtime >= Math.max(deadPidGraceMs * 2, 1500)) {
    return { stale: true, reason: 'corrupt_empty' };
  }
  return { stale: false, reason: '' };
}

function computeBackoffMs(attempt, initialDelayMs, maxDelayMs) {
  const exp = Math.min(maxDelayMs, initialDelayMs * (1.6 ** attempt));
  const jitter = 0.75 + Math.random() * 0.5;
  return Math.max(5, Math.round(exp * jitter));
}

function tryEvictStaleLockSync(lockPath) {
  assertSafeLockPathSync(lockPath);
  const graveyard = `${lockPath}.stale-${process.pid}-${randomUUID().slice(0, 8)}`;
  try {
    renameSync(lockPath, graveyard);
    try { unlinkSync(graveyard); } catch {}
    return true;
  } catch {
    return false;
  }
}

async function tryEvictStaleLockAsync(lockPath) {
  await assertSafeLockPath(lockPath);
  const graveyard = `${lockPath}.stale-${process.pid}-${randomUUID().slice(0, 8)}`;
  try {
    await rename(lockPath, graveyard);
    try { await unlink(graveyard); } catch {}
    return true;
  } catch {
    return false;
  }
}

/**
 * 同步获取跨进程文件锁。返回释放句柄 `{ lockPath, token, release }`。
 * @param {string} targetPath
 * @param {{ timeoutMs?: number, staleMs?: number, deadPidGraceMs?: number, initialDelayMs?: number, maxDelayMs?: number }} [options]
 */
export function acquireFileLockSync(targetPath, options = {}) {
  const absTarget = resolve(targetPath);
  const lockPath = `${absTarget}.lock`;
  const timeoutMs = Math.max(200, Math.trunc(options.timeoutMs ?? 10_000));
  const staleMs = Math.max(1000, Math.trunc(options.staleMs ?? 15_000));
  const deadPidGraceMs = Math.max(50, Math.trunc(options.deadPidGraceMs ?? 400));
  const initialDelayMs = Math.max(5, Math.trunc(options.initialDelayMs ?? 15));
  const maxDelayMs = Math.max(initialDelayMs, Math.trunc(options.maxDelayMs ?? 200));

  assertSafeLockPathSync(lockPath);
  mkdirSync(dirname(lockPath), { recursive: true });
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;

  while (true) {
    assertSafeLockPathSync(lockPath);
    let fd = -1;
    try {
      fd = openSync(lockPath, 'wx', 0o600);
      const payload = JSON.stringify({
        pid: process.pid,
        token,
        createdAt: Date.now(),
        host: hostname(),
      });
      const buf = Buffer.from(payload, 'utf8');
      writeSync(fd, buf, 0, buf.length);
      closeSync(fd);
      fd = -1;

      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        try {
          assertSafeLockPathSync(lockPath);
          const current = parseLockMeta(readFileSync(lockPath, 'utf8'));
          if (current && current.token === token) {
            assertSafeLockPathSync(lockPath);
            unlinkSync(lockPath);
          }
        } catch (err) {
          if (err && typeof err === 'object' && err.code === 'ERR_LOCK_SYMLINK') {
            throw err;
          }
          // 锁已被移除或接管
        }
      };
      return { lockPath, token, release };
    } catch (err) {
      if (fd >= 0) {
        try { closeSync(fd); } catch {}
      }
      if (err && typeof err === 'object' && err.code === 'ERR_LOCK_SYMLINK') {
        throw err;
      }
      const code = err && typeof err === 'object' ? err.code : '';
      if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EACCES') {
        throw err;
      }

      // 检查是否过期或死进程残留锁（严禁跟随符号链接）
      try {
        assertSafeLockParentSync(lockPath);
        const st = lstatSync(lockPath);
        if (st.isSymbolicLink()) {
          throw makeLockSymlinkError(lockPath, 'lockPath');
        }
        let meta = null;
        try {
          assertSafeLockPathSync(lockPath);
          meta = parseLockMeta(readFileSync(lockPath, 'utf8'));
        } catch (readErr) {
          if (readErr && typeof readErr === 'object' && readErr.code === 'ERR_LOCK_SYMLINK') {
            throw readErr;
          }
        }
        const check = isLockStale(meta, st, Date.now(), staleMs, deadPidGraceMs);
        if (check.stale) {
          if (tryEvictStaleLockSync(lockPath)) {
            continue;
          }
        }
      } catch (statErr) {
        if (statErr && typeof statErr === 'object' && statErr.code === 'ERR_LOCK_SYMLINK') {
          throw statErr;
        }
        // 读取间隙旧锁已被释放，立即重试拿锁
        continue;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`获取文件锁超时（>${timeoutMs}ms）：${lockPath}`);
      }
      const delay = Math.min(remaining, computeBackoffMs(attempt, initialDelayMs, maxDelayMs));
      attempt += 1;
      sleepSync(delay);
    }
  }
}

/**
 * 异步获取跨进程文件锁（支持长操作自动续期心跳）。
 * @param {string} targetPath
 * @param {{ timeoutMs?: number, staleMs?: number, deadPidGraceMs?: number, initialDelayMs?: number, maxDelayMs?: number, autoRenew?: boolean }} [options]
 */
export async function acquireFileLock(targetPath, options = {}) {
  const absTarget = resolve(targetPath);
  const lockPath = `${absTarget}.lock`;
  const timeoutMs = Math.max(200, Math.trunc(options.timeoutMs ?? 10_000));
  const staleMs = Math.max(1000, Math.trunc(options.staleMs ?? 15_000));
  const deadPidGraceMs = Math.max(50, Math.trunc(options.deadPidGraceMs ?? 400));
  const initialDelayMs = Math.max(5, Math.trunc(options.initialDelayMs ?? 15));
  const maxDelayMs = Math.max(initialDelayMs, Math.trunc(options.maxDelayMs ?? 200));
  const autoRenew = options.autoRenew !== false;

  await assertSafeLockPath(lockPath);
  await mkdir(dirname(lockPath), { recursive: true });
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;

  while (true) {
    await assertSafeLockPath(lockPath);
    let handle = null;
    try {
      handle = await open(lockPath, 'wx', 0o600);
      const payload = JSON.stringify({
        pid: process.pid,
        token,
        createdAt: Date.now(),
        host: hostname(),
      });
      await handle.writeFile(payload, 'utf8');
      await handle.close();
      handle = null;

      let renewTimer = null;
      if (autoRenew) {
        const renewInterval = Math.max(500, Math.floor(staleMs / 3));
        renewTimer = setInterval(() => {
          const now = new Date();
          lstat(lockPath)
            .then((st) => {
              if (!st.isSymbolicLink()) {
                return utimes(lockPath, now, now);
              }
              return undefined;
            })
            .catch(() => {});
        }, renewInterval);
        renewTimer.unref?.();
      }

      let released = false;
      const release = async () => {
        if (released) return;
        released = true;
        if (renewTimer) {
          clearInterval(renewTimer);
          renewTimer = null;
        }
        try {
          await assertSafeLockPath(lockPath);
          const raw = await readFile(lockPath, 'utf8');
          const current = parseLockMeta(raw);
          if (current && current.token === token) {
            await assertSafeLockPath(lockPath);
            await unlink(lockPath);
          }
        } catch (err) {
          if (err && typeof err === 'object' && err.code === 'ERR_LOCK_SYMLINK') {
            throw err;
          }
          // 锁已被移除或接管
        }
      };
      return { lockPath, token, release };
    } catch (err) {
      if (handle) {
        try { await handle.close(); } catch {}
      }
      if (err && typeof err === 'object' && err.code === 'ERR_LOCK_SYMLINK') {
        throw err;
      }
      const code = err && typeof err === 'object' ? err.code : '';
      if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EACCES') {
        throw err;
      }

      try {
        await assertSafeLockParent(lockPath);
        const st = await lstat(lockPath);
        if (st.isSymbolicLink()) {
          throw makeLockSymlinkError(lockPath, 'lockPath');
        }
        let meta = null;
        try {
          await assertSafeLockPath(lockPath);
          meta = parseLockMeta(await readFile(lockPath, 'utf8'));
        } catch (readErr) {
          if (readErr && typeof readErr === 'object' && readErr.code === 'ERR_LOCK_SYMLINK') {
            throw readErr;
          }
        }
        const check = isLockStale(meta, st, Date.now(), staleMs, deadPidGraceMs);
        if (check.stale) {
          if (await tryEvictStaleLockAsync(lockPath)) {
            continue;
          }
        }
      } catch (statErr) {
        if (statErr && typeof statErr === 'object' && statErr.code === 'ERR_LOCK_SYMLINK') {
          throw statErr;
        }
        continue;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`获取文件锁超时（>${timeoutMs}ms）：${lockPath}`);
      }
      const delay = Math.min(remaining, computeBackoffMs(attempt, initialDelayMs, maxDelayMs));
      attempt += 1;
      await sleepAsync(delay);
    }
  }
}

/**
 * 在跨进程文件锁保护下执行同步临界区回调。
 * @template T
 * @param {string} targetPath
 * @param {() => T} fn
 * @param {object} [options]
 * @returns {T}
 */
export function withFileLockSync(targetPath, fn, options = {}) {
  const lock = acquireFileLockSync(targetPath, options);
  try {
    return fn();
  } finally {
    lock.release();
  }
}

/**
 * 在跨进程文件锁保护下执行异步临界区回调。
 * @template T
 * @param {string} targetPath
 * @param {() => Promise<T> | T} fn
 * @param {object} [options]
 * @returns {Promise<T>}
 */
export async function withFileLock(targetPath, fn, options = {}) {
  const lock = await acquireFileLock(targetPath, options);
  try {
    return await fn();
  } finally {
    await lock.release();
  }
}
