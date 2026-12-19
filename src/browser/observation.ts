import { estimateTokens } from '../tools/registry.ts';
import type { ToolContext } from '../tools/types.ts';

export const MAX_BROWSER_NODES = 1200;
export const BROWSER_OBSERVATION_TOKENS = 6000;
export const BROWSER_CHECKPOINT_INTERVAL = 8;

export interface AxNode {
  nodeId: string;
  parentId?: string;
  frameId?: string;
  backendDOMNodeId?: number;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  properties?: Array<{ name: string; value?: { value?: unknown } }>;
}

export interface BrowserRow {
  key: string;
  line: string;
  parent: string;
  ref?: string;
  backendNodeId?: number;
}

export interface BrowserSnapshot {
  id: string;
  document: string;
  url: string;
  title: string;
  rows: BrowserRow[];
  lines: string[];
  truncated: boolean;
  dialog?: boolean;
}

const STATES = new Set(['disabled', 'checked', 'selected', 'expanded', 'pressed', 'readonly',
  'required', 'busy', 'invalid', 'focused']);
const EXPLICIT_FALSE = new Set(['checked', 'selected', 'expanded', 'pressed']);

/** One document only. Prune vanished nodes and never recycle their references. */
export class BrowserSnapshotBuilder {
  private refs = new Map<string, string>();
  private nextRef = 0;
  private revision = 0;
  readonly document: string;
  constructor(document: string) { this.document = document; }

  capture(nodes: readonly AxNode[], url: string, title: string): BrowserSnapshot {
    const refs = new Map<string, string>();
    const rows: BrowserRow[] = [];
    const duplicates = new Map<string, number>();
    let truncated = false;
    for (const node of nodes) {
      if (node.ignored) continue;
      const role = String(node.role?.value ?? '');
      const name = String(node.name?.value ?? '').replace(/\s+/gu, ' ').slice(0, 500);
      if (['none', 'generic', 'InlineTextBox'].includes(role) || (!name && role === 'StaticText')) continue;
      if (rows.length >= MAX_BROWSER_NODES) { truncated = true; break; }
      const identity = `${node.frameId ?? ''}:${node.backendDOMNodeId ? `d${node.backendDOMNodeId}` : `a${node.nodeId}`}:${role}`;
      const occurrence = duplicates.get(identity) ?? 0;
      duplicates.set(identity, occurrence + 1);
      const key = `${identity}:${occurrence}`;
      const ref = node.backendDOMNodeId ? this.refs.get(key) ?? `${this.document}_${++this.nextRef}` : undefined;
      if (ref) refs.set(key, ref);
      const protectedValue = node.properties?.some(p => p.name === 'protected' && p.value?.value === true);
      const value = protectedValue ? '[密码已隐藏]' : String(node.value?.value ?? '').slice(0, 300);
      const states = (node.properties ?? []).filter(p => {
        const value = p.value?.value;
        return STATES.has(p.name) && ['boolean', 'string', 'number'].includes(typeof value)
          && (EXPLICIT_FALSE.has(p.name) || (value !== false && value !== 'false'));
      }).map(p => {
        let value = p.value?.value;
        if (value === 'true') value = true;
        else if (value === 'false') value = false;
        return `${p.name}=${JSON.stringify(typeof value === 'string' ? value.slice(0, 80) : value)}`;
      }).sort();
      const line = `${ref ? `[${ref}] ` : ''}${role} ${JSON.stringify(name)}`
        + (node.value !== undefined || protectedValue ? ` value=${JSON.stringify(value)}` : '')
        + (states.length ? ` ${states.join(' ')}` : '');
      rows.push({ key, line, parent: node.parentId ?? '',
        ...(ref === undefined ? {} : { ref, backendNodeId: node.backendDOMNodeId! }) });
    }
    this.refs = refs;
    return { id: `${this.document}.${++this.revision}`, document: this.document,
      url, title, rows, lines: rows.map(row => row.line), truncated };
  }
}

interface ReceiptState {
  scope: string;
  snapshot: BrowserSnapshot;
  known: Map<string, BrowserRow>;
  deltas: number;
  needsFull?: boolean;
}

export interface BrowserReadOptions { offset?: number; limit?: number; text?: string }

/** Only the last bounded snapshot and delivered rows survive; no receipt history. */
export class BrowserObservations {
  private states = new Map<string, ReceiptState>();

  prune(tabIds: readonly string[]): void {
    const alive = new Set(tabIds);
    for (const id of this.states.keys()) if (!alive.has(id)) this.states.delete(id);
  }

  clear(tabId: string): void { this.states.delete(tabId); }

  /** A full paged checkpoint replaces the receiver's published reference set. */
  knowsReference(tab: string, ctx: ToolContext, ref: string): boolean | null {
    const state = this.states.get(tab);
    if (!state || state.scope !== this.scope(ctx)) return null;
    return [...state.known.values()].some(row => row.ref === ref);
  }

  private scope(ctx: ToolContext): string {
    return ctx.observationScope ?? `${ctx.workspaceRoot}:${ctx.turn}`;
  }

  private header(tab: string, snapshot: BrowserSnapshot): string {
    return `标签页 ${tab} · ${snapshot.title.slice(0, 200)}${snapshot.title.length > 200 ? '…' : ''}\n`
      + snapshot.url.slice(0, 2048) + (snapshot.url.length > 2048 ? ' …[URL已截断]' : '');
  }

  private window(tab: string, snapshot: BrowserSnapshot, options: BrowserReadOptions = {}): { text: string; rows: BrowserRow[] } {
    const all = options.text === undefined ? snapshot.rows
      : snapshot.rows.filter(row => row.line.toLowerCase().includes(options.text!));
    const offset = options.offset ?? 0;
    const rows: BrowserRow[] = [];
    const lines = [this.header(tab, snapshot), `[全量 ${snapshot.id}${options.text === undefined ? '' : ' · 查找结果'}]`];
    let tokens = estimateTokens(lines.join('\n'));
    for (const row of all.slice(offset, offset + (options.limit ?? 250))) {
      const cost = estimateTokens(row.line) + 1;
      if (tokens + cost > BROWSER_OBSERVATION_TOKENS - 120) break;
      rows.push(row); lines.push(row.line); tokens += cost;
    }
    if (offset + rows.length < all.length) lines.push(`[续读] 共 ${all.length} 项，已显示 ${offset}..${offset + rows.length}；browser_read offset=${offset + rows.length}。`);
    if (snapshot.truncated) lines.push('[采集上限] 页面超过 1200 项；此回执不是完整页面，不能据此判断未显示的元素已消失。');
    return { text: lines.join('\n'), rows };
  }

  read(tab: string, snapshot: BrowserSnapshot, ctx: ToolContext, options: BrowserReadOptions = {}): string {
    const view = this.window(tab, snapshot, options);
    const prior = this.states.get(tab);
    if (options.text !== undefined) {
      // A filtered read must not silently advance the baseline for other rows.
      if (prior?.scope === this.scope(ctx) && prior.snapshot.document === snapshot.document) {
        for (const row of view.rows) prior.known.set(row.key, row);
        // Keep memory bounded even across repeated finds on a changing document.
        const alive = new Set(snapshot.rows.map(row => row.key));
        for (const key of prior.known.keys()) if (!alive.has(key)) {
          prior.known.delete(key); prior.needsFull = true;
        }
      } else this.clear(tab);
      return view.text;
    }
    this.states.set(tab, { scope: this.scope(ctx), snapshot,
      known: new Map(view.rows.map(row => [row.key, row])), deltas: 0 });
    return view.text;
  }

  afterAction(tab: string, snapshot: BrowserSnapshot, ctx: ToolContext, forceFull = false): string {
    const prior = this.states.get(tab);
    const full = () => this.read(tab, snapshot, ctx);
    if (forceFull || !prior || prior.needsFull || prior.scope !== this.scope(ctx) || prior.snapshot.document !== snapshot.document
        || prior.snapshot.url !== snapshot.url || prior.snapshot.dialog || snapshot.dialog
        || prior.snapshot.truncated || snapshot.truncated || prior.deltas >= BROWSER_CHECKPOINT_INTERVAL) return full();
    const before = new Map(prior.snapshot.rows.map(row => [row.key, row]));
    const now = new Map(snapshot.rows.map(row => [row.key, row]));
    const oldOrder = prior.snapshot.rows.filter(row => now.has(row.key)).map(row => row.key);
    const newOrder = snapshot.rows.filter(row => before.has(row.key)).map(row => row.key);
    if (oldOrder.some((key, index) => key !== newOrder[index])) return full();
    const added = snapshot.rows.filter(row => !before.has(row.key));
    const removed = [...new Map([...prior.snapshot.rows, ...prior.known.values()]
      .filter(row => !now.has(row.key)).map(row => [row.key, row])).values()];
    const knownRemoved = removed.filter(row => prior.known.has(row.key));
    const changed = snapshot.rows.filter(row => {
      if (!before.has(row.key)) return false;
      const old = prior.known.get(row.key) ?? before.get(row.key);
      return old !== undefined && (old.line !== row.line || old.parent !== row.parent);
    });
    const lines = [`标签页 ${tab} · [增量 ${snapshot.id} ← ${prior.snapshot.id}]`];
    if (prior.snapshot.title !== snapshot.title) lines.push(`标题 ${JSON.stringify(snapshot.title.slice(0, 200))}`);
    if (!added.length && !removed.length && !changed.length) lines.push('无障碍内容未变化。已有引用继续有效；视觉结果需截图核对。');
    else {
      lines.push(`新增 ${added.length} · 移除 ${removed.length} · 变化 ${changed.length}；未列出的已知引用继续有效。`);
      for (const row of knownRemoved) lines.push(`- ${row.line}`);
      if (removed.length > knownRemoved.length) lines.push(`另有 ${removed.length - knownRemoved.length} 项未展示内容被移除。`);
      for (const row of added) lines.push(`+ ${row.line}`);
      for (const row of changed) lines.push(`~ ${row.line}${before.get(row.key)?.parent !== row.parent ? '（位置改变）' : ''}`);
    }
    const text = lines.join('\n');
    if (estimateTokens(text) > BROWSER_OBSERVATION_TOKENS - 120
        || estimateTokens(text) >= estimateTokens(this.window(tab, snapshot).text) * 0.8) return full();
    for (const row of removed) prior.known.delete(row.key);
    for (const row of [...added, ...changed]) prior.known.set(row.key, row);
    prior.snapshot = snapshot;
    prior.deltas++;
    return text;
  }
}
