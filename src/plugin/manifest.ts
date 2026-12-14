import { isAbsolute, posix, win32 } from 'node:path';

export interface PluginManifestV1 {
  readonly apiVersion: 1;
  readonly id: string;
  readonly version: string;
  readonly engine: { readonly irmia: string };
  readonly contributions: {
    readonly skills: readonly string[];
    readonly hooks?: string;
    readonly mcp?: string;
    readonly tools?: string;
    readonly events?: { readonly namespace: string };
  };
  /** v1 compatibility metadata; this is not an execution-time policy grant. */
  readonly permissions: readonly string[];
}

export interface AdapterCapabilityDeclaration {
  readonly capability: string;
}

export interface PluginAdapterContribution {
  readonly worker: string;
  readonly apiVersion: 2;
  readonly capabilities: readonly string[];
}

export interface PluginViewDeclaration {
  readonly id: string;
  readonly title: string;
  readonly icon?: string;
  readonly subtitle?: string;
}

export type PluginHttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';
export type PluginRouteBodyKind = 'json' | 'binary' | 'multipart' | 'any';
export type PluginRouteResponseMode = 'json' | 'binary' | 'auto';

export const DEFAULT_PLUGIN_ROUTE_MAX_BODY_BYTES = 64 * 1024;
export const MAX_PLUGIN_ROUTE_BODY_BYTES = 16 * 1024 * 1024;

export interface PluginRouteDeclaration {
  readonly path: string;
  readonly match: 'exact' | 'prefix';
  readonly methods: readonly PluginHttpMethod[];
  readonly maxBodyBytes?: number;
  readonly bodyKind?: PluginRouteBodyKind;
  readonly responseMode?: PluginRouteResponseMode;
  readonly confirm?: string | Readonly<Partial<Record<PluginHttpMethod, string>>>;
  readonly description?: string;
}

export interface PluginCommandDeclaration {
  readonly name: string;
  readonly method?: 'POST' | 'DELETE';
  readonly confirm: string | null;
  readonly description?: string;
}

export interface PluginManifestV2 {
  readonly apiVersion: 2;
  readonly id: string;
  readonly version: string;
  readonly engine: { readonly irmia: string };
  readonly contributions: {
    readonly skills: readonly string[];
    readonly hooks?: string;
    readonly mcp?: string;
    readonly tools?: string;
    readonly events?: { readonly namespace: string };
    readonly adapters: readonly PluginAdapterContribution[];
    readonly views?: readonly PluginViewDeclaration[];
    readonly routes?: readonly PluginRouteDeclaration[];
    readonly commands?: readonly PluginCommandDeclaration[];
  };
  /** Kept for compatibility; it is declaration input, not an authorization grant. */
  readonly permissions: readonly string[];
  /** Normalized compatibility view for the future capability policy layer. */
  readonly declaredCapabilities: readonly AdapterCapabilityDeclaration[];
}

export type PluginManifest = PluginManifestV1 | PluginManifestV2;

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;
const ID = /^[a-z0-9-]{1,64}$/;

function record(value: unknown, where: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${where}: expected an object`);
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`${where}: unsupported field ${key}`);
}

export function pluginContributionPath(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0') || value.includes('\\') || isAbsolute(value) || win32.isAbsolute(value)) {
    throw new Error(`${where}: expected a relative POSIX path`);
  }
  const normalized = posix.normalize(value);
  if (normalized !== value || value === '.' || value.startsWith('../') || value.endsWith('/')) throw new Error(`${where}: path escapes the package`);
  return value;
}

function parseVersion(value: string): { core: number[]; pre: (number | string)[] } {
  const match = VERSION.exec(value);
  if (!match) throw new Error(`Invalid semantic version: ${value}`);
  return {
    core: match.slice(1, 4).map(Number),
    pre: match[4]?.split('.').map((part) => /^\d+$/.test(part) ? Number(part) : part) ?? [],
  };
}

function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let i = 0; i < 3; i += 1) if (left.core[i] !== right.core[i]) return left.core[i]! - right.core[i]!;
  if (left.pre.length === 0 && right.pre.length > 0) return 1;
  if (left.pre.length > 0 && right.pre.length === 0) return -1;
  if (left.pre.length === 0 && right.pre.length === 0) return 0;
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i += 1) {
    const a = left.pre[i];
    const b = right.pre[i];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    if (a === b) continue;
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    if (typeof a === 'number') return -1;
    if (typeof b === 'number') return 1;
    return a < b ? -1 : a > b ? 1 : 0; // SemVer 规定 ASCII 码点序，不用 locale 排序
  }
  return 0;
}

export function isPluginEngineCompatible(requirement: string, currentVersion: string): boolean {
  const minimum = requirement.startsWith('>=') ? requirement.slice(2) : requirement;
  if (!VERSION.test(minimum) || (requirement.startsWith('>=') && requirement.length === 2)) throw new Error(`Invalid engine requirement: ${requirement}`);
  const comparison = compareVersions(currentVersion, minimum);
  return requirement.startsWith('>=') ? comparison >= 0 : comparison === 0;
}

export function parsePluginManifest(raw: unknown, where = 'plugin.json'): PluginManifest {
  const value = record(raw, where);
  if (value.apiVersion !== 1 && value.apiVersion !== 2) throw new Error(`${where}: apiVersion must be 1 or 2`);
  const apiVersion = value.apiVersion;
  const allowedKeys = ['apiVersion', 'id', 'version', 'engine', 'contributions', 'permissions'];
  exactKeys(value, allowedKeys, where);
  if (typeof value.id !== 'string' || !ID.test(value.id)) throw new Error(`${where}: invalid plugin id`);
  if (typeof value.version !== 'string' || !VERSION.test(value.version)) throw new Error(`${where}: invalid version`);
  const engine = record(value.engine, `${where}.engine`);
  exactKeys(engine, ['irmia'], `${where}.engine`);
  if (typeof engine.irmia !== 'string') throw new Error(`${where}.engine.irmia: expected a version requirement`);
  isPluginEngineCompatible(engine.irmia, '0.0.0');
  const contributions = record(value.contributions, `${where}.contributions`);
  const contributionKeys = apiVersion === 2
    ? ['skills', 'hooks', 'mcp', 'adapters', 'tools', 'events', 'views', 'routes', 'commands']
    : ['skills', 'hooks', 'mcp'];
  exactKeys(contributions, contributionKeys, `${where}.contributions`);
  if (!Array.isArray(contributions.skills)) throw new Error(`${where}.contributions.skills: expected an array`);
  const skills = Object.freeze(contributions.skills.map((path, i) => pluginContributionPath(path, `${where}.contributions.skills[${i}]`)));
  const legacy: { skills: readonly string[]; hooks?: string; mcp?: string; tools?: string } = { skills };
  for (const key of ['hooks', 'mcp', 'tools'] as const) {
    if (contributions[key] !== undefined) legacy[key] = pluginContributionPath(contributions[key], `${where}.contributions.${key}`);
  }
  if (!permissionsArray(value.permissions)) throw new Error(`${where}.permissions: expected a string array`);
  const permissions = Object.freeze([...value.permissions]);
  const engineResult = Object.freeze({ irmia: engine.irmia });
  if (apiVersion === 1) {
    return Object.freeze({
      apiVersion: 1,
      id: value.id,
      version: value.version,
      engine: engineResult,
      contributions: Object.freeze(legacy),
      permissions,
    });
  }
  const adapters = parseAdapterContributions(contributions.adapters, `${where}.contributions.adapters`);
  const eventsContribution = contributions.events === undefined
    ? undefined
    : parseEventsContribution(contributions.events, `${where}.contributions.events`);
  const viewsContribution = contributions.views === undefined
    ? undefined
    : parseViewsContribution(contributions.views, `${where}.contributions.views`);
  const routesContribution = contributions.routes === undefined
    ? undefined
    : parseRoutesContribution(contributions.routes, `${where}.contributions.routes`);
  const commandsContribution = contributions.commands === undefined
    ? undefined
    : parseCommandsContribution(contributions.commands, `${where}.contributions.commands`);
  return Object.freeze({
    apiVersion: 2,
    id: value.id,
    version: value.version,
    engine: engineResult,
    contributions: Object.freeze({
      ...legacy,
      adapters,
      ...(eventsContribution === undefined ? {} : { events: eventsContribution }),
      ...(viewsContribution === undefined ? {} : { views: viewsContribution }),
      ...(routesContribution === undefined ? {} : { routes: routesContribution }),
      ...(commandsContribution === undefined ? {} : { commands: commandsContribution }),
    }),
    permissions,
    declaredCapabilities: permissionsToCapabilityDeclarations(permissions),
  });
}

const CAPABILITY = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

function capabilityArray(value: unknown, where: string, requireNonEmpty: boolean): readonly string[] {
  if (!Array.isArray(value) || (requireNonEmpty && value.length === 0)) {
    throw new Error(`${where}: expected a non-empty string array`);
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string' || !CAPABILITY.test(item)) throw new Error(`${where}[${index}]: invalid capability`);
    if (seen.has(item)) throw new Error(`${where}[${index}]: duplicate capability ${item}`);
    seen.add(item);
    result.push(item);
  }
  return Object.freeze(result);
}

/** Convert legacy permissions into declaration-shaped input without granting anything. */
export function permissionsToCapabilityDeclarations(permissions: readonly string[]): readonly AdapterCapabilityDeclaration[] {
  return Object.freeze(permissions.map((capability) => Object.freeze({ capability })));
}

function parseAdapterContribution(value: unknown, where: string): PluginAdapterContribution {
  const adapter = record(value, where);
  exactKeys(adapter, ['worker', 'apiVersion', 'capabilities'], where);
  if (adapter.apiVersion !== 2) throw new Error(`${where}.apiVersion: expected adapter API version 2`);
  const worker = pluginContributionPath(adapter.worker, `${where}.worker`);
  const capabilities = capabilityArray(adapter.capabilities, `${where}.capabilities`, true);
  return Object.freeze({ worker, apiVersion: 2, capabilities });
}

const NAMESPACE = /^[a-z][a-z0-9-]{1,40}$/;

const VIEW_ID = /^[a-z][a-z0-9-]{0,31}$/;
const ICON_NAME = /^[a-z][a-z0-9_]{0,31}$/;

function optionalText(value: unknown, where: string, limit: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`${where}: expected a string`);
  const text = value.trim();
  if (text === '') throw new Error(`${where}: expected a non-empty string`);
  if ([...text].length > limit) throw new Error(`${where}: longer than ${limit} characters`);
  return text;
}

function parseViewsContribution(value: unknown, where: string): readonly PluginViewDeclaration[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${where}: expected a non-empty array`);
  const seen = new Set<string>();
  return Object.freeze(value.map((entry, index) => {
    const at = `${where}[${index}]`;
    const view = record(entry, at);
    exactKeys(view, ['id', 'title', 'icon', 'subtitle'], at);
    if (typeof view.id !== 'string' || !VIEW_ID.test(view.id)) throw new Error(`${at}.id: invalid view id`);
    if (seen.has(view.id)) throw new Error(`${at}.id: duplicate view id ${view.id}`);
    seen.add(view.id);
    const title = optionalText(view.title, `${at}.title`, 24);
    if (title === undefined) throw new Error(`${at}.title: required`);
    const icon = optionalText(view.icon, `${at}.icon`, 32);
    if (icon !== undefined && !ICON_NAME.test(icon)) throw new Error(`${at}.icon: invalid icon name`);
    const subtitle = optionalText(view.subtitle, `${at}.subtitle`, 80);
    return Object.freeze({ id: view.id, title, ...(icon === undefined ? {} : { icon }), ...(subtitle === undefined ? {} : { subtitle }) });
  }));
}

function parseEventsContribution(value: unknown, where: string): { readonly namespace: string } {
  const event = record(value, where);
  exactKeys(event, ['namespace'], where);
  if (typeof event.namespace !== 'string' || !NAMESPACE.test(event.namespace)) throw new Error(`${where}.namespace: invalid namespace`);
  return Object.freeze({ namespace: event.namespace });
}

function parseAdapterContributions(value: unknown, where: string): readonly PluginAdapterContribution[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${where}: expected a non-empty array`);
  return Object.freeze(value.map((adapter, index) => parseAdapterContribution(adapter, `${where}[${index}]`)));
}

const HTTP_METHODS: readonly PluginHttpMethod[] = ['GET', 'POST', 'PATCH', 'DELETE'];
const ROUTE_BODY_KINDS: readonly PluginRouteBodyKind[] = ['json', 'binary', 'multipart', 'any'];
const ROUTE_RESPONSE_MODES: readonly PluginRouteResponseMode[] = ['json', 'binary', 'auto'];
const ROUTE_PATH = /^\/api\/[A-Za-z0-9._~/-]+$/;
const CONFIRM_PHRASE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const COMMAND_NAME = /^[a-z][a-z0-9-]{1,47}$/;

function parseRoutePath(value: unknown, match: 'exact' | 'prefix', where: string): string {
  if (typeof value !== 'string' || !value.startsWith('/api/')) {
    throw new Error(`${where}: path must start with /api/`);
  }
  if (value.includes('\0') || value.includes('\\') || value.includes('*') || value.includes('?') || value.includes('#') || value.includes('//')) {
    throw new Error(`${where}: path contains disallowed characters`);
  }
  if (!ROUTE_PATH.test(value)) {
    throw new Error(`${where}: invalid route path`);
  }
  const segments = value.slice('/api/'.length).split('/');
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw new Error(`${where}: path escapes /api/`);
  }
  if (match === 'exact' && value.endsWith('/')) {
    throw new Error(`${where}: exact route path must not end with /`);
  }
  return value;
}

function parseConfirmPhrase(value: unknown, where: string): string {
  if (typeof value !== 'string') throw new Error(`${where}: expected a confirm phrase string`);
  const trimmed = value.trim();
  if (!CONFIRM_PHRASE.test(trimmed)) throw new Error(`${where}: invalid confirm phrase`);
  return trimmed;
}

function parseRouteConfirm(
  value: unknown,
  methods: readonly PluginHttpMethod[],
  where: string,
): string | Readonly<Partial<Record<PluginHttpMethod, string>>> | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return parseConfirmPhrase(value, where);
  const map = record(value, where);
  const keys = Object.keys(map);
  if (keys.length === 0) throw new Error(`${where}: expected a non-empty confirm object`);
  const parsed: Partial<Record<PluginHttpMethod, string>> = {};
  for (const key of keys) {
    if (!HTTP_METHODS.includes(key as PluginHttpMethod)) {
      throw new Error(`${where}.${key}: unsupported HTTP method`);
    }
    const method = key as PluginHttpMethod;
    if (!methods.includes(method)) {
      throw new Error(`${where}.${key}: method is not declared in methods`);
    }
    parsed[method] = parseConfirmPhrase(map[key], `${where}.${key}`);
  }
  return Object.freeze(parsed);
}

function parseRoutesContribution(value: unknown, where: string): readonly PluginRouteDeclaration[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${where}: expected a non-empty array`);
  const seen = new Set<string>();
  return Object.freeze(value.map((entry, index) => {
    const at = `${where}[${index}]`;
    const route = record(entry, at);
    exactKeys(route, ['path', 'match', 'methods', 'maxBodyBytes', 'bodyKind', 'responseMode', 'confirm', 'description'], at);
    if (route.match !== 'exact' && route.match !== 'prefix') {
      throw new Error(`${at}.match: expected "exact" or "prefix"`);
    }
    const match = route.match;
    const path = parseRoutePath(route.path, match, `${at}.path`);
    const dedupeKey = `${match}:${path}`;
    if (seen.has(dedupeKey)) throw new Error(`${at}: duplicate route declaration ${dedupeKey}`);
    seen.add(dedupeKey);

    if (!Array.isArray(route.methods) || route.methods.length === 0) {
      throw new Error(`${at}.methods: expected a non-empty array`);
    }
    const methodSet = new Set<PluginHttpMethod>();
    const methods: PluginHttpMethod[] = [];
    for (const [mIdx, rawMethod] of route.methods.entries()) {
      if (typeof rawMethod !== 'string' || !HTTP_METHODS.includes(rawMethod as PluginHttpMethod)) {
        throw new Error(`${at}.methods[${mIdx}]: unsupported HTTP method`);
      }
      const method = rawMethod as PluginHttpMethod;
      if (methodSet.has(method)) throw new Error(`${at}.methods[${mIdx}]: duplicate HTTP method ${method}`);
      methodSet.add(method);
      methods.push(method);
    }

    let maxBodyBytes: number | undefined;
    if (route.maxBodyBytes !== undefined) {
      if (typeof route.maxBodyBytes !== 'number' || !Number.isInteger(route.maxBodyBytes) || route.maxBodyBytes < 1 || route.maxBodyBytes > MAX_PLUGIN_ROUTE_BODY_BYTES) {
        throw new Error(`${at}.maxBodyBytes: expected an integer between 1 and ${MAX_PLUGIN_ROUTE_BODY_BYTES}`);
      }
      maxBodyBytes = route.maxBodyBytes;
    }

    let bodyKind: PluginRouteBodyKind | undefined;
    if (route.bodyKind !== undefined) {
      if (typeof route.bodyKind !== 'string' || !ROUTE_BODY_KINDS.includes(route.bodyKind as PluginRouteBodyKind)) {
        throw new Error(`${at}.bodyKind: unsupported bodyKind`);
      }
      bodyKind = route.bodyKind as PluginRouteBodyKind;
    }

    let responseMode: PluginRouteResponseMode | undefined;
    if (route.responseMode !== undefined) {
      if (typeof route.responseMode !== 'string' || !ROUTE_RESPONSE_MODES.includes(route.responseMode as PluginRouteResponseMode)) {
        throw new Error(`${at}.responseMode: unsupported responseMode`);
      }
      responseMode = route.responseMode as PluginRouteResponseMode;
    }

    const confirm = parseRouteConfirm(route.confirm, methods, `${at}.confirm`);
    const description = optionalText(route.description, `${at}.description`, 120);

    return Object.freeze({
      path,
      match,
      methods: Object.freeze(methods),
      ...(maxBodyBytes === undefined ? {} : { maxBodyBytes }),
      ...(bodyKind === undefined ? {} : { bodyKind }),
      ...(responseMode === undefined ? {} : { responseMode }),
      ...(confirm === undefined ? {} : { confirm }),
      ...(description === undefined ? {} : { description }),
    });
  }));
}

function parseCommandsContribution(value: unknown, where: string): readonly PluginCommandDeclaration[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${where}: expected a non-empty array`);
  const seen = new Set<string>();
  return Object.freeze(value.map((entry, index) => {
    const at = `${where}[${index}]`;
    const command = record(entry, at);
    exactKeys(command, ['name', 'method', 'confirm', 'description'], at);
    if (typeof command.name !== 'string' || !COMMAND_NAME.test(command.name)) {
      throw new Error(`${at}.name: invalid command name`);
    }
    if (seen.has(command.name)) throw new Error(`${at}.name: duplicate command ${command.name}`);
    seen.add(command.name);

    let method: 'POST' | 'DELETE' | undefined;
    if (command.method !== undefined) {
      if (command.method !== 'POST' && command.method !== 'DELETE') {
        throw new Error(`${at}.method: expected "POST" or "DELETE"`);
      }
      method = command.method;
    }

    let confirm: string | null;
    if (command.confirm === null) {
      confirm = null;
    } else if (typeof command.confirm === 'string') {
      confirm = parseConfirmPhrase(command.confirm, `${at}.confirm`);
    } else {
      throw new Error(`${at}.confirm: expected string or null`);
    }

    const description = optionalText(command.description, `${at}.description`, 120);
    return Object.freeze({
      name: command.name,
      ...(method === undefined ? {} : { method }),
      confirm,
      ...(description === undefined ? {} : { description }),
    });
  }));
}

function permissionsArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && item.length > 0);
}
