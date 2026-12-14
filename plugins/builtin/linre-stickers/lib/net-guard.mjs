/**
 * shared/net-guard.mjs
 *
 * 完整安全防护基础设施：
 * 1. SSRF IPv4/IPv6 全覆盖拦截（含环回、RFC1918 私网、Link-Local 169.254/fe80、
 *    ULA fc00::/7、CGNAT 100.64/10、保留/文档/组播/NAT64/6to4/Teredo、IPv4-mapped ::ffff:0:0/96、
 *    RFC 2765 IPv4-translated ::ffff:0:0:0/96）。
 * 2. safeFetchBuffer：DNS 预检 + 自定义 lookup 钉死已检 IP（防 DNS Rebinding）+
 *    手动跟随最多 3 跳重定向并逐跳复检 + 全局 AbortController 共享超时预算 + 体积硬上限。
 * 3. 本地文件白名单校验器：阻断 UNC 路径、设备路径、目录遍历与 symlink/junction 逃逸。
 * 4. Token / 凭据脱敏过滤器：覆盖 URL Query、Basic Auth、Bearer Header 与任意已知明文密钥。
 */

import { lookup as dnsLookup } from 'node:dns/promises';
import { existsSync, lstatSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { resolve } from 'node:path';

import { hasSymlinkInChain, isPathWithinRoot, realpathNative } from './file-lock-atomic.mjs';

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata',
]);

const BLOCKED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.localdomain',
  '.home.arpa',
  '.arpa',
];

const SENSITIVE_QUERY_KEYS = new Set([
  'access_token',
  'token',
  'auth',
  'auth_token',
  'apikey',
  'api_key',
  'key',
  'secret',
  'password',
  'passwd',
  'pwd',
  'sig',
  'signature',
  'credential',
]);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// ─────────────────────────────── 1. IP 分类与 SSRF 拦截 ───────────────────────────────

/**
 * 将规范 IPv4 字符串解析为 32 位无符号整数；非法返回 null。
 * @param {string} ip
 * @returns {number | null}
 */
function parseIpv4ToUint32(ip) {
  if (typeof ip !== 'string' || !net.isIPv4(ip)) return null;
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/u.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

/**
 * 检查 32 位 IPv4 是否命中私网/环回/链路本地/CGNAT/保留地址段。
 * @param {number} n
 * @returns {boolean}
 */
function isPrivateOrReservedIpv4Int(n) {
  const a = (n >>> 24) & 0xff;
  const b = (n >>> 16) & 0xff;
  const c = (n >>> 8) & 0xff;

  if (a === 0) return true;                                // 0.0.0.0/8 本网/未指定
  if (a === 10) return true;                               // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true;       // 100.64.0.0/10 CGNAT (RFC6598)
  if (a === 127) return true;                              // 127.0.0.0/8 环回
  if (a === 169 && b === 254) return true;                 // 169.254.0.0/16 Link-Local & 云元数据
  if (a === 172 && b >= 16 && b <= 31) return true;        // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && c === 0) return true;        // 192.0.0.0/24 IETF 保留
  if (a === 192 && b === 0 && c === 2) return true;        // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true;      // 192.88.99.0/24 6to4 任播
  if (a === 192 && b === 168) return true;                 // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true;    // 198.18.0.0/15 基准测试
  if (a === 198 && b === 51 && c === 100) return true;     // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true;      // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true;                               // 224.0.0.0/4 组播 + 240.0.0.0/4 保留 + 广播
  return false;
}

/**
 * 将任意合法 IPv6 字符串（支持 :: 压缩、混合 IPv4 尾缀与 %zone）解析为 8 个 16-bit 整数。
 * @param {string} rawIp
 * @returns {number[] | null}
 */
export function parseIpv6ToHextets(rawIp) {
  if (typeof rawIp !== 'string') return null;
  const cleaned = rawIp.trim().replace(/^\[|\]$/gu, '').split('%')[0].toLowerCase();
  if (!cleaned || !net.isIPv6(cleaned)) return null;

  let ipv6Body = cleaned;
  let embeddedIpv4 = null;

  // 处理混合 IPv4 尾缀，如 ::ffff:127.0.0.1
  const lastColon = ipv6Body.lastIndexOf(':');
  if (lastColon !== -1 && ipv6Body.slice(lastColon + 1).includes('.')) {
    const v4Part = ipv6Body.slice(lastColon + 1);
    const v4Int = parseIpv4ToUint32(v4Part);
    if (v4Int === null) return null;
    embeddedIpv4 = [(v4Int >>> 16) & 0xffff, v4Int & 0xffff];
    ipv6Body = ipv6Body.slice(0, lastColon);
    if (ipv6Body === '' || ipv6Body === ':') {
      ipv6Body = '::';
    } else if (ipv6Body.endsWith(':')) {
      // 例如 "::" 原先是 "::127.0.0.1"，截取后剩 ":"，补足 "::"
      ipv6Body = `${ipv6Body}:`;
    }
  }

  const targetCount = embeddedIpv4 ? 6 : 8;
  const doubleColonParts = ipv6Body.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseGroupList = (segment) => {
    if (segment === '') return [];
    const items = segment.split(':');
    const nums = [];
    for (const item of items) {
      if (!/^[0-9a-f]{1,4}$/u.test(item)) return null;
      nums.push(Number.parseInt(item, 16));
    }
    return nums;
  };

  let hextets;
  if (doubleColonParts.length === 2) {
    const left = parseGroupList(doubleColonParts[0]);
    const right = parseGroupList(doubleColonParts[1]);
    if (!left || !right) return null;
    const fill = targetCount - (left.length + right.length);
    if (fill < 0) return null;
    hextets = [...left, ...new Array(fill).fill(0), ...right];
  } else {
    const single = parseGroupList(doubleColonParts[0]);
    if (!single || single.length !== targetCount) return null;
    hextets = single;
  }

  if (embeddedIpv4) {
    hextets.push(embeddedIpv4[0], embeddedIpv4[1]);
  }
  return hextets.length === 8 ? hextets : null;
}

/**
 * 判断 IPv4/IPv6 地址是否属于环回、私网、链路本地、ULA、CGNAT 或保留段。
 * 无法识别的非法格式按 fail-closed 原则返回 true（拦截）。
 * @param {string} rawIp
 * @returns {boolean}
 */
export function isPrivateOrReservedIp(rawIp) {
  if (typeof rawIp !== 'string' || rawIp.trim() === '') return true;
  const ip = rawIp.trim().replace(/^\[|\]$/gu, '').split('%')[0];

  const v4 = parseIpv4ToUint32(ip);
  if (v4 !== null) {
    return isPrivateOrReservedIpv4Int(v4);
  }

  const h = parseIpv6ToHextets(ip);
  if (!h) return true; // fail-closed

  const allZeroPrefix6 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
  // :: (未指定)、::1 (环回) 与 ::/96 (已废弃 IPv4-compatible IPv6，如 ::127.0.0.1)
  if (allZeroPrefix6) return true;

  // ::ffff:0:0:0/96 (RFC 2765 IPv4-translated / SIIT 保留段) — 整段判为保留/非公网拦截
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
    return true;
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6，如 ::ffff:127.0.0.1 / ::ffff:7f00:1)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    const embeddedV4 = ((h[6] << 16) | h[7]) >>> 0;
    return isPrivateOrReservedIpv4Int(embeddedV4);
  }

  // 64:ff9b::/96 & 64:ff9b:1::/48 (NAT64)
  if (h[0] === 0x0064 && h[1] === 0xff9b) {
    if (h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
      const embeddedV4 = ((h[6] << 16) | h[7]) >>> 0;
      return isPrivateOrReservedIpv4Int(embeddedV4);
    }
    if (h[2] === 1) return true;
  }

  // 100::/64 (Discard-Only RFC6666)
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
  // 2001:0000::/32 (Teredo) / 2001:2::/48 (Benchmarking) / 2001:db8::/32 (文档) / 2001:10::/28 / 2001:20::/28
  if (
    h[0] === 0x2001
    && (
      h[1] === 0x0000
      || (h[1] === 0x0002 && h[2] === 0x0000)
      || h[1] === 0x0db8
      || (h[1] & 0xfff0) === 0x0010
      || (h[1] & 0xfff0) === 0x0020
    )
  ) {
    return true;
  }
  // 2002::/16 (6to4，直接禁止或检测内嵌 IPv4；为了防隧道绕过，检测内嵌且高危段必拦)
  if (h[0] === 0x2002) {
    const embeddedV4 = ((h[1] << 16) | h[2]) >>> 0;
    return isPrivateOrReservedIpv4Int(embeddedV4);
  }
  // fc00::/7 (Unique Local Address: fc00:: ~ fdff::)
  if ((h[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (Link-Local: fe80:: ~ febf::)
  if ((h[0] & 0xffc0) === 0xfe80) return true;
  // fec0::/10 (Site-Local, deprecated)
  if ((h[0] & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (Multicast)
  if ((h[0] & 0xff00) === 0xff00) return true;

  return false;
}

/**
 * 校验外部 URL 是否安全可访问，并解析返回全部已校验公网 IP。
 * @param {string} rawUrl
 * @param {{ lookupFn?: Function, allowHttp?: boolean }} [options]
 * @returns {Promise<{ url: URL, safeIp: string, family: 4 | 6, allIps: Array<{ address: string, family: 4 | 6 }> }>}
 */
export async function assertSafePublicUrl(rawUrl, options = {}) {
  const allowHttp = options.allowHttp !== false;
  const lookupFn = options.lookupFn ?? dnsLookup;

  let url;
  try {
    url = new URL(String(rawUrl));
  } catch {
    throw new Error('SSRF 防护拦截：无效的 URL 格式');
  }

  if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) {
    throw new Error(`SSRF 防护拦截：禁止非 HTTP(S) 协议（${url.protocol}）`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error('SSRF 防护拦截：禁止 URL 携带内嵌账号或密码');
  }

  const rawHost = url.hostname.replace(/^\[|\]$/gu, '').toLowerCase();
  const normalizedHost = rawHost.replace(/\.+$/u, '');
  if (!normalizedHost) {
    throw new Error('SSRF 防护拦截：目标主机名为空');
  }

  if (
    BLOCKED_HOSTNAMES.has(normalizedHost)
    || BLOCKED_HOST_SUFFIXES.some((suffix) => normalizedHost.endsWith(suffix))
  ) {
    throw new Error(`SSRF 防护拦截：禁止访问本地或内网保留域名（${normalizedHost}）`);
  }

  // 若本身是 IP 字面量，直接判定，无需 DNS 查询
  const ipVersion = net.isIP(normalizedHost);
  if (ipVersion === 4 || ipVersion === 6) {
    if (isPrivateOrReservedIp(normalizedHost)) {
      throw new Error(`SSRF 防护拦截：禁止访问环回、内网或保留 IP（${normalizedHost}）`);
    }
    return {
      url,
      safeIp: normalizedHost,
      family: ipVersion,
      allIps: [{ address: normalizedHost, family: ipVersion }],
    };
  }

  let records;
  try {
    records = await lookupFn(normalizedHost, { all: true, verbatim: true });
  } catch (err) {
    throw new Error(`SSRF 防护拦截：DNS 解析失败（${normalizedHost}）：${err instanceof Error ? err.message : String(err)}`);
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`SSRF 防护拦截：DNS 未返回有效地址（${normalizedHost}）`);
  }

  for (const rec of records) {
    const addr = typeof rec?.address === 'string' ? rec.address : '';
    if (!addr || isPrivateOrReservedIp(addr)) {
      throw new Error(`SSRF 防护拦截：目标域名 ${normalizedHost} 解析到受禁内网/保留地址（${addr || '空'}）`);
    }
  }

  const preferred = records.find((r) => r.family === 4) || records[0];
  return {
    url,
    safeIp: preferred.address,
    family: preferred.family === 6 ? 6 : 4,
    allIps: records.map((r) => ({ address: r.address, family: r.family === 6 ? 6 : 4 })),
  };
}

// ─────────────────────────────── 2. 安全 HTTP(S) 下载器 ───────────────────────────────

function singleRequestWithBoundIp(target, { timeoutMs, maxBytes, headers, signal, redirectFollow }) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(new Error('请求已中止'));
      return;
    }
    const { url, safeIp, family } = target;
    const client = url.protocol === 'https:' ? https : http;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const doneResolve = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(val);
    };
    const doneReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    };

    const reqOptions = {
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: {
        Host: url.host,
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        ...headers,
      },
      // 钉死已校验公网 IP，彻底阻断 DNS Rebinding（兼容 Node 20/24 all:true 回调格式）
      lookup: (_hostname, opts, cb) => {
        if (typeof opts === 'function') {
          opts(null, safeIp, family);
          return;
        }
        if (opts && opts.all) {
          cb(null, [{ address: safeIp, family }]);
          return;
        }
        cb(null, safeIp, family);
      },
      ...(url.protocol === 'https:' ? { servername: url.hostname } : {}),
    };

    const req = client.request(reqOptions, (res) => {
      const status = res.statusCode || 0;
      if (REDIRECT_STATUSES.has(status) && res.headers.location && redirectFollow) {
        res.resume();
        doneResolve({ kind: 'redirect', status, location: res.headers.location });
        return;
      }
      if (status < 200 || status >= 300) {
        res.resume();
        doneReject(new Error(`HTTP ${status}`));
        return;
      }

      const cl = Number(res.headers['content-length'] || '0');
      if (Number.isFinite(cl) && cl > maxBytes) {
        res.destroy();
        doneReject(new Error(`响应体积超限（${cl} > ${maxBytes} bytes）`));
        return;
      }

      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          res.destroy();
          doneReject(new Error(`响应体积超限（>${maxBytes} bytes）`));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        doneResolve({
          kind: 'ok',
          status,
          headers: res.headers,
          buffer: Buffer.concat(chunks, total),
        });
      });
      res.on('error', (err) => doneReject(err));
    });

    const onAbort = () => {
      req.destroy(new Error('请求已被取消或超时'));
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      req.destroy(new Error(`下载超时（>${timeoutMs}ms）`));
    }, Math.max(50, timeoutMs));

    req.on('error', (err) => doneReject(err));
    req.end();
  });
}

/**
 * 带完整 SSRF 防护、手动逐跳重定向复查（最多 3 跳）、全局超时预算与体积上限的下载器。
 * @param {string} rawUrl
 * @param {{
 *   timeoutMs?: number,
 *   maxBytes?: number,
 *   maxRedirects?: number,
 *   headers?: Record<string, string>,
 *   signal?: AbortSignal,
 *   lookupFn?: Function,
 *   extraSecrets?: string[],
 *   _unsafeAllowPrivateTarget?: boolean,
 * }} [options]
 * @returns {Promise<{ ok: true, buffer: Buffer, finalUrl: string, status: number, headers: object } | { ok: false, error: string }>}
 */
export async function safeFetchBuffer(rawUrl, options = {}) {
  const timeoutMs = Math.max(100, Math.trunc(options.timeoutMs ?? 25_000));
  const maxBytes = Math.max(1, Math.trunc(options.maxBytes ?? 15 * 1024 * 1024));
  const maxRedirects = Math.max(0, Math.min(5, Math.trunc(options.maxRedirects ?? 3)));
  const extraSecrets = Array.isArray(options.extraSecrets) ? options.extraSecrets : [];
  const requestFn = typeof options.requestFn === 'function' ? options.requestFn : singleRequestWithBoundIp;

  const controller = new AbortController();
  const externalSignal = options.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      return { ok: false, error: '请求已被中止' };
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const deadlineMs = Date.now() + timeoutMs;
  const overallTimer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let currentUrl = String(rawUrl);
    let redirectsUsed = 0;

    while (true) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0 || controller.signal.aborted) {
        return { ok: false, error: `下载超时（总预算 >${timeoutMs}ms）` };
      }

      const target = await assertSafePublicUrl(currentUrl, { lookupFn: options.lookupFn });
      const res = await requestFn(target, {
        timeoutMs: remainingMs,
        maxBytes,
        headers: options.headers || {},
        signal: controller.signal,
        redirectFollow: true,
      });

      if (res.kind === 'redirect') {
        if (redirectsUsed >= maxRedirects) {
          return { ok: false, error: `重定向次数超过上限（最多 ${maxRedirects} 跳）` };
        }
        redirectsUsed += 1;
        let nextUrl;
        try {
          nextUrl = new URL(res.location, target.url).toString();
        } catch {
          return { ok: false, error: '重定向目标 Location URL 无效' };
        }
        currentUrl = nextUrl;
        continue;
      }

      return {
        ok: true,
        buffer: res.buffer,
        finalUrl: target.url.toString(),
        status: res.status,
        headers: res.headers,
      };
    }
  } catch (err) {
    return { ok: false, error: sanitizeErrorMessage(err, extraSecrets) };
  } finally {
    clearTimeout(overallTimer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

// ─────────────────────────────── 3. 本地文件白名单 + UNC / Symlink 阻断 ───────────────────────────────

/**
 * 判断原始输入是否为 Windows UNC 网络路径、设备命名空间路径或非法控制字符路径。
 * @param {string} rawPath
 * @returns {boolean}
 */
export function isUncOrDevicePath(rawPath) {
  if (typeof rawPath !== 'string') return true;
  const trimmed = rawPath.trim();
  if (trimmed === '' || /[\0\r\n]/u.test(trimmed)) return true;
  // 匹配 \\server\share, //server/share, \\?\..., \\.\..., //?/..., //./...
  if (/^[\\/]{2}/u.test(trimmed)) return true;
  // 匹配 Windows 盘符相对路径如 C:foo.png（缺少根斜杠，解析依赖隐式当前目录）
  if (/^[A-Za-z]:(?![\\/])/u.test(trimmed)) return true;
  return false;
}

/**
 * 校验本地文件路径是否位于显式白名单目录内，并彻底阻断 UNC、目录穿越与 symlink/junction 逃逸。
 * @param {string} rawPath
 * @param {string[]} allowedRoots
 * @param {{ maxBytes?: number, mustExist?: boolean }} [options]
 * @returns {{ ok: true, absPath: string, realPath: string, size: number } | { ok: false, error: string }}
 */
export function assertSafeLocalFilePath(rawPath, allowedRoots, options = {}) {
  const mustExist = options.mustExist !== false;
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    return { ok: false, error: '路径不能为空' };
  }
  const trimmed = rawPath.trim();
  if (isUncOrDevicePath(trimmed)) {
    return { ok: false, error: '安全策略拒绝 UNC 网络路径、设备路径或非法路径格式' };
  }

  const roots = (Array.isArray(allowedRoots) ? allowedRoots : [])
    .filter((r) => typeof r === 'string' && r.trim() !== '')
    .map((r) => resolve(r.trim()));
  if (roots.length === 0) {
    return { ok: false, error: '未配置允许访问的本地目录白名单' };
  }

  const absPath = resolve(trimmed);
  const matchedRoot = roots.find((root) => isPathWithinRoot(root, absPath));
  if (!matchedRoot) {
    return { ok: false, error: '安全策略拒绝读取白名单目录之外的本地文件' };
  }

  if (hasSymlinkInChain(matchedRoot, absPath)) {
    return { ok: false, error: '安全策略拒绝符号链接（symlink/junction）或路径逃逸' };
  }

  if (!existsSync(absPath)) {
    if (mustExist) {
      return { ok: false, error: `文件不存在：${trimmed}` };
    }
    return { ok: true, absPath, realPath: absPath, size: 0 };
  }

  let lst;
  try {
    lst = lstatSync(absPath);
  } catch (err) {
    return { ok: false, error: `无法读取文件属性：${err instanceof Error ? err.message : String(err)}` };
  }
  if (lst.isSymbolicLink()) {
    return { ok: false, error: '安全策略拒绝读取符号链接文件' };
  }
  if (!lst.isFile()) {
    return { ok: false, error: '目标不是常规文件' };
  }

  let realPath;
  let realRoot;
  try {
    realPath = realpathNative(absPath);
    realRoot = realpathNative(matchedRoot);
  } catch {
    return { ok: false, error: '无法解析目标真实路径' };
  }
  if (!isPathWithinRoot(realRoot, realPath)) {
    return { ok: false, error: '安全策略拒绝真实路径逃逸白名单目录' };
  }

  if (typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes) && lst.size > options.maxBytes) {
    return { ok: false, error: `文件超过体积限制（${lst.size} > ${options.maxBytes} bytes）` };
  }

  return { ok: true, absPath, realPath, size: lst.size };
}

// ─────────────────────────────── 4. Token 与凭据脱敏过滤器 ───────────────────────────────

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * 脱敏 URL 中的敏感查询参数与 Basic Auth（username/password）。
 * @param {string} rawUrl
 * @param {string[]} [extraSecrets]
 * @returns {string}
 */
export function maskUrlSecrets(rawUrl, extraSecrets = []) {
  let out;
  try {
    const parsed = new URL(String(rawUrl));
    if (parsed.password) parsed.password = '***';
    if (parsed.username) parsed.username = '***';
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, '***');
      }
    }
    out = parsed.toString();
  } catch {
    out = String(rawUrl ?? '');
  }
  return redactSecrets(out, extraSecrets);
}

/**
 * 对任意日志或报错文本进行全模式 Token/密码脱敏。
 * @param {string} text
 * @param {string[]} [extraSecrets]
 * @returns {string}
 */
export function redactSecrets(text, extraSecrets = []) {
  let out = String(text ?? '');
  if (out === '') return out;

  // 1. 精确替换已知明文密钥及其 URL 编码变体
  if (Array.isArray(extraSecrets)) {
    for (const secret of extraSecrets) {
      if (typeof secret !== 'string' || secret.length < 4) continue;
      out = out.replace(new RegExp(escapeRegex(secret), 'gu'), '***');
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret) {
        out = out.replace(new RegExp(escapeRegex(encoded), 'gu'), '***');
      }
    }
  }

  // 2. 替换 URL Basic Auth (ws://user:pass@host, https://user:pass@host)
  out = out.replace(/((?:https?|wss?):\/\/)([^/\s:@]+):([^/\s@]+)@/giu, '$1***:***@');

  // 3. 替换查询参数中的敏感键
  out = out.replace(
    /([?&](?:access_token|token|auth_token|auth|api_key|apikey|secret|password|passwd|pwd|sig|signature|credential)=)([^&#\s"']+)/giu,
    '$1***',
  );

  // 4. 替换 Authorization Bearer / Basic 头与常见 key=value 凭据模式
  out = out.replace(/(authorization\s*[:=]\s*(?:bearer|basic)\s+)([^\s,;'"`]+)/giu, '$1***');
  out = out.replace(/(bearer\s+)([A-Za-z0-9._~+/=-]{8,})/giu, '$1***');
  out = out.replace(/\b((?:access_token|api_key|apikey|secret_key|password|passwd)\s*[:=]\s*["']?)([^\s,"'&;]{4,})/giu, '$1***');

  return out;
}

/**
 * 安全格式化 Error 对象或异常值，保证 message/cause 中绝不回显明文 Token。
 * @param {unknown} err
 * @param {string[]} [extraSecrets]
 * @returns {string}
 */
export function sanitizeErrorMessage(err, extraSecrets = []) {
  let raw;
  if (err instanceof Error) {
    const causeMsg = err.cause instanceof Error
      ? ` (cause: ${err.cause.message})`
      : (typeof err.cause === 'string' && err.cause ? ` (cause: ${err.cause})` : '');
    raw = `${err.message}${causeMsg}`;
  } else {
    raw = String(err ?? '未知错误');
  }
  return redactSecrets(raw, extraSecrets);
}
