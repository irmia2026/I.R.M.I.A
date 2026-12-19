import { rankScored, scoreBm25Texts } from './bm25.ts';
import { buildMemoryIndex, type MemoryIndexEntry } from './memory-injection.ts';
import { memoryMatchLine, memoryReference, memorySearchDocuments } from './memory-references.ts';

export const MEMORY_SEARCH_MAX_QUERY_CHARS = 1000;

export function rankMemoryEntries(entries: readonly MemoryIndexEntry[], query: string, retainFrequentCjk = true) {
  return rankScored(scoreBm25Texts(memorySearchDocuments(entries), query, retainFrequentCjk),
    index => `${entries[index]!.path}:${entries[index]!.line}`);
}

/** Weak overlap remains useful for an explicit search, but is noisy in automatic recommendations. */
export function hasMemoryEvidence(terms: readonly string[], query: string): boolean {
  const cjk = terms.filter(term => /^[\u3400-\u9fff]{2}$/u.test(term));
  if (cjk.length >= 2 || terms.some(term => /^[a-z][a-z0-9_.\/-]{2,}$/iu.test(term))) return true;
  const exact = query.trim();
  return cjk.length > 0 && /^[\u3400-\u9fff]{2}$/u.test(exact) && cjk.includes(exact)
    && !/^(?:好啊|好的|好呀|知道|是的|可以|行吧|在吗|谢谢|哈哈|嗯嗯|没事|没错|继续|收到)$/u.test(exact);
}

export function searchMemory(dataDir: string, query: string, options: { limit: number; includeArchive?: boolean }) {
  const index = buildMemoryIndex(dataDir, { full: true, trackView: false, includeArchive: options.includeArchive === true });
  const results = rankMemoryEntries(index.entries, query).slice(0, options.limit).map(hit => {
    const entry = index.entries[hit.index]!;
    return { index: hit.index + 1, entry, score: hit.score, reference: memoryReference(entry),
      match: memoryMatchLine(entry, hit.matched) };
  });
  return { results, total: index.entries.length, incomplete: index.incomplete === true };
}
