import { resolve } from 'node:path';
import type { MemoryIndexEntry } from './memory-injection.ts';
import { memoryHash, readMemoryDocument, type MemoryDocument } from './memory-source.ts';

export interface MemoryReference {
  id: string;
  path: string;
  line: number;
  endLine: number;
  lineHash: string;
  /** 完整条目（含子行）的内容指纹；结构化线索绑定到这一版。 */
  entryHash: string;
  fileHash: string;
  archived: boolean;
}
type Detail = MemoryReference & { absolute: string; root: string };
const details = new WeakMap<MemoryIndexEntry, Detail>();
const archiveSections = new WeakMap<MemoryDocument, Array<{ line: number; archived: boolean }>>();
type View = { entries: readonly MemoryReference[]; turns: Map<number, readonly MemoryReference[]> };
const views = new Map<string, View>();
const MAX_ROOTS = 4;
const MAX_TURNS = 2;
// 显式查询/推荐共用的有界索引。由 5000 提到 20000：保留原前 5000 条的编号不变，
// 同时让 5001+ 条单文件不再必然漏掉末条；超过上限仍由 incomplete 如实报告。
export const MAX_MEMORY_INDEX_ENTRIES = 20_000;

function rootKey(root: string): string {
  const key = resolve(root);
  return process.platform === 'win32' ? key.toLowerCase() : key;
}

export function attachMemoryReference(entry: MemoryIndexEntry, doc: MemoryDocument, endLine: number): void {
  while (endLine > entry.line && !doc.lines[endLine - 1]?.trim()) endLine--;
  const text = doc.lines.slice(entry.line - 1, endLine).join('\n');
  let sections = archiveSections.get(doc);
  if (!sections) {
    sections = doc.lines.flatMap((line, index) => /^##\s/u.test(line)
      ? [{ line: index + 1, archived: /^##\s+归档/u.test(line) }] : []);
    archiveSections.set(doc, sections);
  }
  let archived = entry.path.split('/').some(part => part.toLowerCase() === 'archive');
  if (entry.path === 'MEMORIES/facts.md') {
    for (const section of sections) { if (section.line > entry.line) break; archived = section.archived; }
  }
  details.set(entry, {
    id: memoryHash(`${entry.path}\0${text}`).slice(0, 20), path: entry.path,
    line: entry.line, endLine, lineHash: memoryHash(doc.lines[entry.line - 1] ?? ''),
    entryHash: memoryHash(text), fileHash: doc.hash, absolute: doc.path,
    root: resolve(doc.path, ...Array(entry.path.split('/').length - 1).fill('..')),
    archived,
  });
}

export function memoryReference(entry: MemoryIndexEntry): MemoryReference | null {
  const detail = details.get(entry);
  if (!detail) return null;
  const { absolute: _absolute, root: _root, ...reference } = detail;
  return reference;
}

export function memorySearchText(entry: MemoryIndexEntry): string {
  const detail = details.get(entry);
  const doc = detail ? readMemoryDocument(detail.absolute, detail.root) : null;
  return searchText(entry, detail, doc);
}

function searchText(entry: MemoryIndexEntry, detail: Detail | undefined, doc: MemoryDocument | null): string {
  const text = doc && detail && doc.hash === detail.fileHash
    ? doc.lines.slice(entry.line - 1, detail.endLine).join('\n') : entry.summary;
  return `${entry.path}\n${text}`;
}

/** A lazy corpus holds at most the current document, rather than all note bodies. */
export function memorySearchDocuments(entries: readonly MemoryIndexEntry[]): { length: number; textAt: (index: number) => string } {
  let previous: MemoryDocument | null = null;
  return { length: entries.length, textAt(index) {
    const entry = entries[index]!;
    const detail = details.get(entry);
    if (!detail) return `${entry.path}\n${entry.summary}`;
    if (!previous || previous.path !== detail.absolute || previous.hash !== detail.fileHash) {
      previous = readMemoryDocument(detail.absolute, detail.root);
    }
    return searchText(entry, detail, previous);
  } };
}

/** Views keep fingerprints only, never note bodies. A turn retains the numbers it was shown. */
export function rememberMemoryView(root: string, entries: readonly MemoryIndexEntry[], turn?: number): void {
  const key = rootKey(root);
  const references = entries.slice(0, MAX_MEMORY_INDEX_ENTRIES).map(memoryReference).filter((ref): ref is MemoryReference => ref !== null);
  const old = views.get(key);
  const view: View = old ?? { entries: [], turns: new Map() };
  view.entries = references;
  if (turn !== undefined && !view.turns.has(turn)) {
    view.turns.set(turn, references);
    while (view.turns.size > MAX_TURNS) view.turns.delete(view.turns.keys().next().value!);
  }
  views.delete(key); views.set(key, view);
  while (views.size > MAX_ROOTS) views.delete(views.keys().next().value!);
}

export function memoryView(root: string, turn?: number): readonly MemoryReference[] | null {
  const view = views.get(rootKey(root));
  if (!view) return null;
  if (turn === undefined) return view.entries;
  const pinned = view.turns.get(turn);
  if (pinned !== undefined) return pinned;
  // 已有轮次快照时，缺失/被淘汰的轮次不能回退到最新视图冒充旧编号。
  // 仅兼容离线/旧装配：从未记录过任何轮次时，整份构建就是当前视图。
  return view.turns.size === 0 ? view.entries : null;
}

export function pinMemoryTurn(root: string, turn: number, references: readonly MemoryReference[]): void {
  const view = views.get(rootKey(root));
  if (!view || view.turns.has(turn)) return;
  view.turns.set(turn, references);
  while (view.turns.size > MAX_TURNS) view.turns.delete(view.turns.keys().next().value!);
}

export function memoryMatchLine(entry: MemoryIndexEntry, terms: readonly string[]): { line: number; excerpt: string; lineHash: string } {
  const detail = details.get(entry);
  let best = { line: entry.line, excerpt: entry.summary, lineHash: detail?.lineHash ?? '' };
  if (!detail) return best;
  let score = 0;
  const doc = readMemoryDocument(detail.absolute, detail.root);
  if (!doc || doc.hash !== detail.fileHash) return best;
  for (let line = entry.line; line <= detail.endLine; line++) {
    const text = doc.lines[line - 1] ?? '';
    const lower = text.toLowerCase();
    const matches = terms.map(term => ({ offset: lower.indexOf(term.toLowerCase()), size: term.length }))
      .filter(match => match.offset >= 0);
    const found = matches.reduce((n, match) => n + match.size, 0);
    if (found <= score) continue;
    const strong = matches.filter(match => match.size >= 2);
    const offset = Math.max(0, Math.min(...(strong.length ? strong : matches).map(match => match.offset)) - 30);
    best = { line, excerpt: `${offset ? '…' : ''}${text.slice(offset, offset + 150).trim()}${offset + 150 < text.length ? '…' : ''}`,
      lineHash: memoryHash(text) };
    score = found;
  }
  return best;
}
