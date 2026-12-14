import { existsSync, statSync } from 'node:fs';
import { isAbsolute, join, win32 } from 'node:path';

import { compareVersions, parseVersion } from '../update/check.ts';
import type {
  PluginAdapterContribution,
  PluginCommandDeclaration,
  PluginManifest,
  PluginRouteDeclaration,
} from './manifest.js';
import type { PluginManager, PluginView } from './manager.js';
import { scanPluginPackage } from './package-store.ts';
import type { PluginRouteTable } from './route-registry.js';

export interface PluginAuditSummary {
  readonly permissions: readonly string[];
  readonly capabilities: readonly string[];
  readonly routes: readonly PluginRouteDeclaration[];
  readonly commands: readonly PluginCommandDeclaration[];
  readonly hooks: string | null;
  readonly mcp: string | null;
  readonly adapters: readonly PluginAdapterContribution[];
}

export interface PluginListItem extends PluginView {
  readonly audit: PluginAuditSummary;
}

export function buildPluginAuditSummary(manifest: PluginManifest): PluginAuditSummary {
  if (manifest.apiVersion === 1) {
    return {
      permissions: manifest.permissions,
      capabilities: [],
      routes: [],
      commands: [],
      hooks: manifest.contributions.hooks ?? null,
      mcp: manifest.contributions.mcp ?? null,
      adapters: [],
    };
  }
  const capabilitySet = new Set<string>();
  for (const adapter of manifest.contributions.adapters) {
    for (const cap of adapter.capabilities) capabilitySet.add(cap);
  }
  return {
    permissions: manifest.permissions,
    capabilities: [...capabilitySet],
    routes: manifest.contributions.routes ?? [],
    commands: manifest.contributions.commands ?? [],
    hooks: manifest.contributions.hooks ?? null,
    mcp: manifest.contributions.mcp ?? null,
    adapters: manifest.contributions.adapters,
  };
}

export type PluginCommand = 'plugin-install' | 'plugin-confirm' | 'plugin-enable' | 'plugin-disable' | 'plugin-reload';
export interface PluginHttpResult {
  status: number;
  body: unknown;
}
/**
 * 启停/重载命令后的**热重组装**口：宿主把 `applyPluginRuntime` 递进来，enable/disable/reload 就不再
 * 以「重启后生效」收尾。confirm/install 不改变运行组合，不触发。
 *
 * 为什么 optional：缺省时维持旧行为（requiresRestart=true）——CLI 与测试里没装配运行面
 * 的宿主不该被强迫提供一个空重组装，更不该因此静默改变回执语义。
 */
export interface PluginCommandHooks {
  apply?: (() => Promise<void>) | undefined;
  /** 内置插件源目录（如 `<cwd>/plugins/builtin`），供 `plugin-reload` 仅传 `id` 时定位源码目录 */
  builtinPluginsDir?: string | undefined;
}

function unavailable(): PluginHttpResult {
  return { status: 501, body: { error: { code: 'not-implemented', message: '没有注入 PluginManager：这条实例不提供插件管理' } } };
}

function failure(code: string, error: unknown): PluginHttpResult {
  return { status: 400, body: { error: { code, message: error instanceof Error ? error.message : String(error) } } };
}

function text(payload: Record<string, unknown>, key: string): string {
  return typeof payload[key] === 'string' ? payload[key].trim() : '';
}

function isLocalAbsolutePath(value: string): boolean {
  if (process.platform === 'win32') return win32.isAbsolute(value) && /^[A-Za-z]:/.test(value);
  return isAbsolute(value);
}

function current(manager: PluginManager, view: PluginView): PluginView {
  return manager.list().find((item) => item.package.manifest.id === view.package.manifest.id
    && item.package.contentHash === view.package.contentHash) ?? view;
}

function stateRank(state: PluginView['state']): number {
  if (state === 'untrusted') return 4;
  if (state === 'enabled') return 3;
  if (state === 'probing') return 2;
  if (state === 'disabled') return 1;
  return 0;
}

function mtimeOf(rootDir: string): number {
  try { return statSync(rootDir).mtimeMs; } catch { return 0; }
}

function preferView(a: PluginView, b: PluginView): PluginView {
  const byState = stateRank(a.state) - stateRank(b.state);
  if (byState !== 0) return byState > 0 ? a : b;
  const left = parseVersion(a.package.manifest.version);
  const right = parseVersion(b.package.manifest.version);
  if (left !== null && right !== null) {
    const byVersion = compareVersions(left, right);
    if (byVersion !== 0) return byVersion > 0 ? a : b;
  }
  const leftMs = mtimeOf(a.package.rootDir);
  const rightMs = mtimeOf(b.package.rootDir);
  if (leftMs !== rightMs) return leftMs > rightMs ? a : b;
  return a.package.contentHash <= b.package.contentHash ? a : b;
}

export function listPlugins(manager: PluginManager | undefined): PluginHttpResult {
  if (manager === undefined) return unavailable();
  try {
    const byId = new Map<string, PluginView>();
    for (const view of manager.list()) {
      const id = view.package.manifest.id;
      const existing = byId.get(id);
      byId.set(id, existing === undefined ? view : preferView(existing, view));
    }
    const items: PluginListItem[] = [...byId.values()].map((view) => ({
      ...view,
      audit: buildPluginAuditSummary(view.package.manifest),
    }));
    return { status: 200, body: { items } };
  } catch (error) {
    return failure('plugin-error', error);
  }
}

export function listPluginRoutes(routeTable: PluginRouteTable | undefined): PluginHttpResult {
  if (routeTable === undefined) return unavailable();
  return { status: 200, body: routeTable.toJSON() };
}

export async function runPluginCommand(
  command: PluginCommand,
  payload: Record<string, unknown>,
  manager: PluginManager | undefined,
  hooks: PluginCommandHooks = {},
): Promise<PluginHttpResult> {
  if (manager === undefined) return unavailable();
  try {
    if (command === 'plugin-install') {
      const sourceDir = text(payload, 'sourceDir');
      if (!isLocalAbsolutePath(sourceDir)) {
        return failure('invalid-source', 'plugin-install 只接受绝对本地目录 sourceDir');
      }
      const installed = manager.install(sourceDir);
      return { status: 200, body: { ok: true, plugin: current(manager, {
        package: installed, state: 'untrusted', problems: [], requiresRestart: false,
      }) } };
    }

    if (command === 'plugin-reload') {
      const requestedId = text(payload, 'id');
      let sourceDir = text(payload, 'sourceDir');
      if (sourceDir !== '') {
        if (!isLocalAbsolutePath(sourceDir)) {
          return failure('invalid-source', 'plugin-reload 的 sourceDir 必须是绝对本地目录');
        }
      } else {
        if (requestedId === '') {
          return failure('bad-request', 'plugin-reload 需要提供 sourceDir（绝对路径）或内置插件 id');
        }
        if (!/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(requestedId)) {
          return failure('bad-request', `非法插件 id：${requestedId}`);
        }
        if (hooks.builtinPluginsDir === undefined || hooks.builtinPluginsDir.trim() === '') {
          return failure('invalid-source', '当前实例未配置内置插件目录，请直接传 sourceDir');
        }
        const candidate = join(hooks.builtinPluginsDir, requestedId);
        if (!existsSync(candidate)) {
          return failure('invalid-source', `内置插件目录不存在：${candidate}`);
        }
        sourceDir = candidate;
      }

      if (requestedId !== '') {
        const scanned = scanPluginPackage(sourceDir);
        if (scanned.manifest.id !== requestedId) {
          return failure('bad-request', `源目录插件 id 为「${scanned.manifest.id}」，与请求的「${requestedId}」不一致`);
        }
      }

      const installed = manager.install(sourceDir);
      const id = installed.manifest.id;
      const newHash = installed.contentHash;
      if (requestedId !== '' && requestedId !== id) {
        return failure('bad-request', `源目录插件 id 为「${id}」，与请求的「${requestedId}」不一致`);
      }

      manager.confirm(id, newHash);
      const previousHashes: string[] = [];
      for (const view of manager.list()) {
        if (view.package.manifest.id !== id) continue;
        if (view.package.contentHash === newHash) continue;
        if (view.state === 'enabled' || view.state === 'quarantined' || view.state === 'probing') {
          manager.setEnabled(id, view.package.contentHash, false);
          previousHashes.push(view.package.contentHash);
        }
      }
      manager.setEnabled(id, newHash, true);

      let applyError: string | undefined;
      if (hooks.apply !== undefined) {
        const snapshot = manager.appliedSnapshot();
        manager.markApplied();
        try {
          await hooks.apply();
        } catch (error) {
          manager.restoreApplied(snapshot);
          applyError = error instanceof Error ? error.message : String(error);
        }
      }

      const plugin = manager.list().find((item) => item.package.manifest.id === id && item.package.contentHash === newHash);
      if (plugin === undefined) return failure('plugin-error', `Plugin ${id}@${newHash} not found after reload`);
      return {
        status: 200,
        body: {
          ok: true,
          reloaded: true,
          previousHashes,
          plugin,
          restartRequired: plugin.requiresRestart,
          ...(applyError !== undefined ? { applyError } : {}),
        },
      };
    }

    const id = text(payload, 'id');
    const contentHash = text(payload, 'contentHash');
    if (id === '' || contentHash === '') return failure('bad-request', '缺少 id 或 contentHash');
    if (command === 'plugin-confirm') manager.confirm(id, contentHash);
    else manager.setEnabled(id, contentHash, command === 'plugin-enable');

    // 启停热重组装：先放行 `active()` 的门（markApplied），再走宿主递进来的 apply 管道
    // （与熔断器同一条）。装失败把快照还回去——requiresRestart 保持 true，重启兜底，
    // 回执里如实带 applyError，不假装生效。
    let applyError: string | undefined;
    if ((command === 'plugin-enable' || command === 'plugin-disable') && hooks.apply !== undefined) {
      const snapshot = manager.appliedSnapshot();
      manager.markApplied();
      try {
        await hooks.apply();
      } catch (error) {
        manager.restoreApplied(snapshot);
        applyError = error instanceof Error ? error.message : String(error);
      }
    }

    const plugin = manager.list().find((item) => item.package.manifest.id === id && item.package.contentHash === contentHash);
    if (plugin === undefined) return failure('plugin-error', `Plugin ${id}@${contentHash} not found after command`);
    return {
      status: 200,
      // 回执回答的是「这次命令之后，宿主还需要为它重启吗」——判据只能是插件自己的
      // requiresRestart（本次启停是否还没被装配过），不能对启停一律回答「要重启」：
      // 重复启用一条已生效的插件时运行面一点没变，说「要重启」就是自相矛盾。
      body: { ok: true, plugin, ...(command === 'plugin-confirm' ? {} : { restartRequired: plugin.requiresRestart }),
        ...(applyError !== undefined ? { applyError } : {}) },
    };
  } catch (error) {
    return failure('plugin-error', error);
  }
}
