import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import {
  DEFAULT_PLUGIN_ROUTE_MAX_BODY_BYTES,
  MAX_PLUGIN_ROUTE_BODY_BYTES,
  type PluginHttpMethod,
  type PluginRouteBodyKind,
  type PluginRouteResponseMode,
} from './manifest.ts';
import { compareCodePoint, type PluginPackage } from './package-store.ts';

/**
 * 主核保留路由前缀：任何插件声明（无论 exact 还是 prefix）都不得劫持或覆盖这些前缀。
 * 与 `src/web/server.ts` 物理分发顺序（插件路由恒置于全部主核路由之后）构成双保险。
 */
export const RESERVED_CORE_ROUTE_PREFIXES: readonly string[] = Object.freeze([
  '/api/health',
  '/api/auth',
  '/api/instance',
  '/api/commands',
  '/api/models',
  '/api/skills',
  '/api/media',
  '/api/plugin',
  '/api/plugins',
  '/api/protocol-side',
  '/api/update',
  '/api/channels',
  '/api/projection',
  '/api/stats',
  '/api/grants',
  '/api/events',
  '/api/budget',
  '/api/config',
  '/api/keys',
  '/api/webhook-secret',
  '/api/ingress-sources',
  '/api/deps',
  '/api/doctor',
  '/api/persona',
  '/api/replay',
  '/api/mcp',
  '/api/hooks',
  '/api/subagents',
  '/api/engine',
  '/api/dashboard',
  '/api/timers',
  '/api/review',
  '/api/alarms',
  '/api/alerts',
  '/api/contacts',
  '/api/sessions',
  '/api/tools',
  '/api/version',
  '/api/status',
  '/api/services',
  '/api/qq-bind',
  '/api/webhook',
]);

/**
 * 主核保留命令全集：涵盖现有 `CONFIRM_PHRASES`、`UNIMPLEMENTED_COMMANDS` 及 Phase 1B 主核命令。
 * 任何插件均不可注册同名命令。
 */
export const RESERVED_CORE_COMMANDS: ReadonlySet<string> = new Set([
  'wake',
  'stop',
  'review-resolve',
  'answer',
  'grant-decide',
  'requeue',
  'discard',
  'persona-approve',
  'persona-reject',
  'persona-edit',
  'config-update',
  'set-contact',
  'set-group-member',
  'set-warn-exempt',
  'set-group-scene',
  'set-compaction-threshold',
  'set-channel-debounce',
  'restart',
  'stop-instance',
  'set-mention-keywords',
  'tool-toggle',
  'reset-context',
  'dream',
  'timer-cancel',
  'timer-set',
  'webhook-test',
  'qq-token-test',
  'skill-confirm',
  'set-key',
  'skill-ignore',
  'skill-create',
  'skill-remove',
  'mcp-test',
  'mcp-save',
  'mcp-remove',
  'hook-save',
  'hook-remove',
  'dep-install',
  'regenerate-webhook-token',
  'plugin-install',
  'plugin-confirm',
  'plugin-enable',
  'plugin-disable',
  'plugin-reload',
  'export',
  'backup',
  'archive-now',
  'ping',
  'engine-switch',
  'subagent-cancel',
  'subagent-message',
  'subagent-resume',
  'subagent-install',
  'subagent-verify',
  'ingress-source-create',
  'ingress-source-rotate',
  'ingress-source-toggle',
  'ingress-source-delete',
]);

export interface PluginRouteEntry {
  readonly pluginId: string;
  readonly contentHash: string;
  readonly path: string;
  readonly match: 'exact' | 'prefix';
  readonly methods: readonly PluginHttpMethod[];
  readonly maxBodyBytes: number;
  readonly bodyKind: PluginRouteBodyKind;
  readonly responseMode: PluginRouteResponseMode;
  readonly confirm?: string | Readonly<Partial<Record<PluginHttpMethod, string>>>;
  readonly description?: string;
}

export interface PluginCommandEntry {
  readonly pluginId: string;
  readonly contentHash: string;
  readonly name: string;
  readonly method: 'POST' | 'DELETE';
  readonly confirm: string | null;
  readonly description?: string;
}

export type PluginRouteMatchResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'method-not-allowed'; readonly entry: PluginRouteEntry; readonly allowed: readonly PluginHttpMethod[] }
  | { readonly kind: 'matched'; readonly entry: PluginRouteEntry; readonly relativePath: string };

export type PluginCommandMatchResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'method-not-allowed'; readonly entry: PluginCommandEntry; readonly allowed: readonly ('POST' | 'DELETE')[] }
  | { readonly kind: 'matched'; readonly entry: PluginCommandEntry };

export interface PluginRouteTableSnapshot {
  readonly routes: readonly PluginRouteEntry[];
  readonly commands: readonly PluginCommandEntry[];
  readonly warnings: readonly string[];
}

export type ConfirmCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: 400; readonly code: 'confirm-required'; readonly message: string; readonly required: string };

export type BodySizeCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: 413; readonly code: 'payload-too-large'; readonly message: string };

function stripTrailingSlash(path: string): string {
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

function ensureTrailingSlash(path: string): string {
  return path.endsWith('/') ? path : `${path}/`;
}

function prefixMatchesPath(prefixPath: string, pathname: string): { matched: boolean; relativePath: string } {
  if (prefixPath.endsWith('/')) {
    if (pathname.startsWith(prefixPath)) {
      return { matched: true, relativePath: pathname.slice(prefixPath.length) };
    }
    return { matched: false, relativePath: '' };
  }
  if (pathname === prefixPath) {
    return { matched: true, relativePath: '' };
  }
  const withSlash = `${prefixPath}/`;
  if (pathname.startsWith(withSlash)) {
    return { matched: true, relativePath: pathname.slice(withSlash.length) };
  }
  return { matched: false, relativePath: '' };
}

export function isReservedCoreRoute(path: string, match: 'exact' | 'prefix'): boolean {
  const base = stripTrailingSlash(path);
  for (const reserved of RESERVED_CORE_ROUTE_PREFIXES) {
    if (base === reserved || base.startsWith(`${reserved}/`)) return true;
    if (match === 'prefix' && prefixMatchesPath(path, reserved).matched) return true;
  }
  return false;
}

export function isReservedCoreCommand(name: string): boolean {
  return RESERVED_CORE_COMMANDS.has(name);
}

function routesOverlap(a: Pick<PluginRouteEntry, 'path' | 'match'>, b: Pick<PluginRouteEntry, 'path' | 'match'>): boolean {
  if (a.match === 'exact' && b.match === 'exact') {
    return a.path === b.path;
  }
  if (a.match === 'exact' && b.match === 'prefix') {
    return prefixMatchesPath(b.path, a.path).matched;
  }
  if (a.match === 'prefix' && b.match === 'exact') {
    return prefixMatchesPath(a.path, b.path).matched;
  }
  const aSlash = ensureTrailingSlash(a.path);
  const bSlash = ensureTrailingSlash(b.path);
  return aSlash === bSlash || aSlash.startsWith(bSlash) || bSlash.startsWith(aSlash);
}

export class PluginRouteTable {
  readonly routes: readonly PluginRouteEntry[];
  readonly commands: readonly PluginCommandEntry[];
  readonly warnings: readonly string[];

  private readonly exactRoutes: ReadonlyMap<string, PluginRouteEntry>;
  private readonly prefixRoutes: readonly PluginRouteEntry[];
  private readonly commandMap: ReadonlyMap<string, PluginCommandEntry>;

  constructor(
    routes: readonly PluginRouteEntry[],
    commands: readonly PluginCommandEntry[],
    warnings: readonly string[],
  ) {
    this.routes = Object.freeze([...routes]);
    this.commands = Object.freeze([...commands]);
    this.warnings = Object.freeze([...warnings]);

    const exact = new Map<string, PluginRouteEntry>();
    const prefixes: PluginRouteEntry[] = [];
    for (const entry of this.routes) {
      if (entry.match === 'exact') exact.set(entry.path, entry);
      else prefixes.push(entry);
    }
    // 最长前缀优先匹配，同长度按路径码点序稳定排序
    prefixes.sort((a, b) => b.path.length - a.path.length || compareCodePoint(a.path, b.path));
    this.exactRoutes = exact;
    this.prefixRoutes = Object.freeze(prefixes);

    const commandsByName = new Map<string, PluginCommandEntry>();
    for (const command of this.commands) {
      commandsByName.set(command.name, command);
    }
    this.commandMap = commandsByName;
  }

  static empty(): PluginRouteTable {
    return new PluginRouteTable([], [], []);
  }

  matchRoute(pathname: string, method: string): PluginRouteMatchResult {
    const upperMethod = method.toUpperCase() as PluginHttpMethod;
    const exactEntry = this.exactRoutes.get(pathname);
    if (exactEntry !== undefined) {
      if (!exactEntry.methods.includes(upperMethod)) {
        return { kind: 'method-not-allowed', entry: exactEntry, allowed: exactEntry.methods };
      }
      return { kind: 'matched', entry: exactEntry, relativePath: '' };
    }
    for (const entry of this.prefixRoutes) {
      const matched = prefixMatchesPath(entry.path, pathname);
      if (!matched.matched) continue;
      if (!entry.methods.includes(upperMethod)) {
        return { kind: 'method-not-allowed', entry, allowed: entry.methods };
      }
      return { kind: 'matched', entry, relativePath: matched.relativePath };
    }
    return { kind: 'none' };
  }

  matchCommand(name: string, method: string): PluginCommandMatchResult {
    const entry = this.commandMap.get(name);
    if (entry === undefined) return { kind: 'none' };
    const upperMethod = method.toUpperCase();
    if (upperMethod !== entry.method) {
      return { kind: 'method-not-allowed', entry, allowed: Object.freeze([entry.method]) };
    }
    return { kind: 'matched', entry };
  }

  toJSON(): PluginRouteTableSnapshot {
    return {
      routes: this.routes,
      commands: this.commands,
      warnings: this.warnings,
    };
  }
}

export function composePluginRoutes(
  packages: readonly PluginPackage[],
  validAdapterPluginIds?: ReadonlySet<string>,
): PluginRouteTable {
  const routes: PluginRouteEntry[] = [];
  const commands: PluginCommandEntry[] = [];
  const warnings: string[] = [];

  const sorted = [...packages].sort(
    (a, b) => compareCodePoint(a.manifest.id, b.manifest.id) || compareCodePoint(a.contentHash, b.contentHash),
  );

  for (const pkg of sorted) {
    if (pkg.manifest.apiVersion !== 2) continue;
    const declaredRoutes = pkg.manifest.contributions.routes ?? [];
    const declaredCommands = pkg.manifest.contributions.commands ?? [];
    if (declaredRoutes.length === 0 && declaredCommands.length === 0) continue;

    const hasCoreRouteCap = pkg.manifest.contributions.adapters.some(
      (adapter) => adapter.capabilities.includes('core.route'),
    );
    const hasValidAdapter = validAdapterPluginIds === undefined || validAdapterPluginIds.has(pkg.manifest.id);
    if (!hasCoreRouteCap || !hasValidAdapter) {
      warnings.push(
        `${pkg.manifest.id}: 声明了 routes/commands 但缺少具备 core.route 能力的有效 adapter，已拒绝注册`,
      );
      continue;
    }

    for (const decl of declaredRoutes) {
      if (isReservedCoreRoute(decl.path, decl.match)) {
        warnings.push(
          `${pkg.manifest.id}: 路由 ${decl.match}:${decl.path} 命中主核保留路径，已拒绝注册`,
        );
        continue;
      }
      const conflict = routes.find(
        (existing) => existing.pluginId !== pkg.manifest.id && routesOverlap(existing, decl),
      );
      if (conflict !== undefined) {
        warnings.push(
          `${pkg.manifest.id}: 路由 ${decl.match}:${decl.path} 与插件 ${conflict.pluginId} 的 ${conflict.match}:${conflict.path} 冲突，先占胜出`,
        );
        continue;
      }
      routes.push(Object.freeze({
        pluginId: pkg.manifest.id,
        contentHash: pkg.contentHash,
        path: decl.path,
        match: decl.match,
        methods: decl.methods,
        maxBodyBytes: Math.min(decl.maxBodyBytes ?? DEFAULT_PLUGIN_ROUTE_MAX_BODY_BYTES, MAX_PLUGIN_ROUTE_BODY_BYTES),
        bodyKind: decl.bodyKind ?? 'json',
        responseMode: decl.responseMode ?? 'json',
        ...(decl.confirm === undefined ? {} : { confirm: decl.confirm }),
        ...(decl.description === undefined ? {} : { description: decl.description }),
      }));
    }

    for (const decl of declaredCommands) {
      if (isReservedCoreCommand(decl.name)) {
        warnings.push(
          `${pkg.manifest.id}: 命令 ${decl.name} 命中主核保留命令，已拒绝注册`,
        );
        continue;
      }
      const conflict = commands.find((existing) => existing.name === decl.name);
      if (conflict !== undefined) {
        warnings.push(
          `${pkg.manifest.id}: 命令 ${decl.name} 与插件 ${conflict.pluginId} 冲突，先占胜出`,
        );
        continue;
      }
      commands.push(Object.freeze({
        pluginId: pkg.manifest.id,
        contentHash: pkg.contentHash,
        name: decl.name,
        method: decl.method ?? 'POST',
        confirm: decl.confirm,
        ...(decl.description === undefined ? {} : { description: decl.description }),
      }));
    }
  }

  return new PluginRouteTable(routes, commands, warnings);
}

export function requiredConfirmPhrase(entry: PluginRouteEntry, method: PluginHttpMethod): string | null {
  if (entry.confirm === undefined) return null;
  if (typeof entry.confirm === 'string') return entry.confirm;
  return entry.confirm[method] ?? null;
}

export function checkConfirmHeader(
  required: string | null,
  headerValue: string | string[] | undefined,
): ConfirmCheckResult {
  if (required === null) return { ok: true };
  const raw = Array.isArray(headerValue) ? headerValue.join(';') : (headerValue ?? '');
  const tokens = raw.split(';').map((part) => part.trim()).filter((part) => part !== '');
  if (tokens.includes(required)) return { ok: true };
  return {
    ok: false,
    status: 400,
    code: 'confirm-required',
    message: `此操作需要确认头 X-Confirm: ${required}`,
    required,
  };
}

export function checkBodySizeLimit(byteLength: number, maxBodyBytes: number): BodySizeCheckResult {
  const effectiveMax = Math.min(Math.max(1, maxBodyBytes), MAX_PLUGIN_ROUTE_BODY_BYTES);
  if (byteLength <= effectiveMax) return { ok: true };
  return {
    ok: false,
    status: 413,
    code: 'payload-too-large',
    message: `请求体大小（${byteLength} 字节）超过上限（${effectiveMax} 字节）`,
  };
}

const SENSITIVE_REQUEST_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-confirm',
  'x-api-key',
]);

export function stripSensitiveHeaders(
  headers: Readonly<Record<string, string | string[] | undefined>>,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    if (rawValue === undefined) continue;
    const key = rawKey.toLowerCase();
    if (SENSITIVE_REQUEST_HEADERS.has(key)) continue;
    clean[key] = Array.isArray(rawValue) ? rawValue.join(', ') : rawValue;
  }
  return clean;
}

const ALLOWED_RESPONSE_HEADERS = new Set([
  'content-type',
  'cache-control',
  'etag',
  'last-modified',
  'content-disposition',
  'vary',
  'x-request-id',
]);

export function sanitizePluginResponseHeaders(
  headers?: Readonly<Record<string, unknown>>,
): Record<string, string> {
  const output: Record<string, string> = {
    'x-content-type-options': 'nosniff',
  };
  if (headers === undefined) return output;
  for (const [rawKey, rawValue] of Object.entries(headers)) {
    if (typeof rawValue !== 'string') continue;
    const key = rawKey.toLowerCase();
    if (!ALLOWED_RESPONSE_HEADERS.has(key)) continue;
    if (/[\r\n\0]/u.test(rawValue)) continue;
    output[key] = rawValue;
  }
  return output;
}

export class PluginFileSandboxError extends Error {
  readonly status = 403;
  readonly code = 'plugin-file-forbidden';

  constructor(message: string) {
    super(message);
    this.name = 'PluginFileSandboxError';
  }
}

function isPathInsideDir(rootDir: string, candidatePath: string): boolean {
  const normalizedRoot = process.platform === 'win32' ? rootDir.toLowerCase() : rootDir;
  const normalizedCandidate = process.platform === 'win32' ? candidatePath.toLowerCase() : candidatePath;
  const rel = relative(normalizedRoot, normalizedCandidate);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * 校验插件 `http/handle` 返回的受控 `filePath` 响应路径：
 * 使用 `realpathSync` 消除符号链接与 `..` 穿越，强制落在插件数据目录或 `<dataDir>/media/` 内且为普通文件。
 */
export function resolvePluginResponseFilePath(
  filePath: string,
  options: { readonly dataDir: string; readonly pluginId: string; readonly pluginDataDir?: string },
): string {
  if (typeof filePath !== 'string' || filePath.trim() === '' || filePath.includes('\0')) {
    throw new PluginFileSandboxError('插件返回的文件路径无效');
  }
  const candidate = resolve(filePath);
  let realTarget: string;
  try {
    realTarget = realpathSync(candidate);
  } catch {
    throw new PluginFileSandboxError('插件返回的文件不存在或不可访问');
  }
  let stat;
  try {
    stat = statSync(realTarget);
  } catch {
    throw new PluginFileSandboxError('插件返回的文件状态不可读');
  }
  if (!stat.isFile()) {
    throw new PluginFileSandboxError('插件返回的路径不是普通文件');
  }

  const allowedCandidates = [
    ...(options.pluginDataDir === undefined ? [] : [options.pluginDataDir]),
    join(options.dataDir, 'plugins', options.pluginId),
    join(options.dataDir, 'plugin-data', options.pluginId),
    join(options.dataDir, 'media'),
  ];

  const allowedRealRoots: string[] = [];
  for (const dir of allowedCandidates) {
    if (!existsSync(dir)) continue;
    try {
      allowedRealRoots.push(realpathSync(dir));
    } catch {
      // 忽略不可解析的候选目录
    }
  }

  if (!allowedRealRoots.some((root) => isPathInsideDir(root, realTarget))) {
    throw new PluginFileSandboxError(`插件 ${options.pluginId} 返回的文件路径越界，拒绝访问`);
  }
  return realTarget;
}
