import { performance } from 'node:perf_hooks';
import { join } from 'node:path';

import { BM25_B, BM25_K1, BM25_MAX_DF_RATIO, rankScored, scoreBm25Texts, tokenizeBm25 } from './bm25.ts';
import { buildMemoryIndex, iterateMemorySourceEntries, type MemoryIndexEntry, type MemorySourceEntry } from './memory-injection.ts';
import {
  attachMemoryReference, memoryMatchLine, memoryReference, memorySearchDocuments,
  type MemoryReference,
} from './memory-references.ts';
import { readMemoryDocument } from './memory-source.ts';

export const MEMORY_SEARCH_MAX_QUERY_CHARS = 1000;

export interface MemorySearchResult {
  index: number | null;
  entry: MemoryIndexEntry;
  score: number;
  reference: MemoryReference | null;
  match: { line: number; excerpt: string; lineHash: string };
}

export interface MemorySearchCoverage {
  mode: 'index' | 'segmented';
  /** 已进入本轮编号视图的条目数。 */
  indexed: number;
  /** 显式检索实际扫描到的条目数。 */
  scanned: number;
  complete: boolean;
  elapsedMs: number;
}

export function rankMemoryEntries(entries: readonly MemoryIndexEntry[], query: string, retainFrequentCjk = true) {
  return rankScored(scoreBm25Texts(memorySearchDocuments(entries), query, retainFrequentCjk),
    index => `${entries[index]!.path}:${entries[index]!.line}`);
}

// ───────────────────── 自动推荐的证据门槛（真实库噪声修） ─────────────────────

/**
 * 问候、礼貌语、亲属/第三人称称谓、通用疑问词、动作/量词，不应单独构成“相关记忆”的证据。
 * 只在自动推荐里用于计算查询的信息词；显式 `memory_read query` 不受影响。
 */
const AUTO_STOP_PHRASES = [
  '晚上好','早上好','下午好','辛苦了','晚安','早安','午安','回见','再见','拜拜','谢谢','感谢','你好','您好','在吗','睡了吗','哈哈','嘿嘿','嗯嗯','好的','好吧','没事','没关系','继续','收到','没错','可以','行吧',
  '请问','麻烦','帮我','给我','替我','为我','帮忙','一下','能不能','可不可以','是否','有没有','是不是','是什么','有什么','有哪些','是谁','是哪天','是哪位','在哪里','在哪儿','在哪个','哪个','哪些','哪里','哪儿','多少','多久','怎么','怎样','如何','为什么','什么时候','什么','现在','目前','当前','如今','今天','明天','昨天','这个','那个','这些','那些','我们','你们','他们','她们','咱们','自己','准备','打算','想要','需要','预订','预定','想去','想做',
  '买张','买一','买杯','订个','订一','来杯','来一','来点','点杯','点个','点一','一张','一个','一杯','一些','一点','一份','下个','这次','这趟','上次',
  '老婆','老公','丈夫','妻子','女友','男友','女朋友','男朋友','对象','室友','舍友','闺蜜','兄弟','姐妹','同事','同学','老师','老板','领导','亲戚','叔叔','阿姨','舅舅','姑姑','爷爷','奶奶','外公','外婆','表哥','表姐','堂哥','堂姐','朋友','家人','父母','妈妈','爸爸','儿子','女儿','孩子','别人',
  '然后','就是','还是','但是','不过','因为','所以','已经','正在','如果','那么','其实','另外','而且','或者','以及','关于','对于','通过','按照',
  '知道','告诉我','说一下','聊聊','随便','干嘛','在干嘛','日子','去吃饭','吃饭了','先去','我先','先走了',
].sort((a, b) => b.length - a.length);
const AUTO_FUNCTION_CHARS = /[我你他她的了是在也这那吗呢啊吧呀嘛与和及就都还很把被着过]/gu;
const AUTO_EN_STOP = new Set([
  'a','an','the','is','are','am','was','be','and','or','for','of','in','on','at','to','with','by','this','that',
  'what','how','where','why','which','it','some','any','would','could','should','can','do','does','have','has',
  'like','get','want','looking','recommend','suggest','please','my','me','i','you','your','we','our',
]);
export const AUTO_MIN_EVIDENCE_COVERAGE = 0.28;

/**
 * 自动模式只拿“去问候/去除礼貌语与泛称谓后的信息词”作证据。
 * 单字中文、通用词和跨停用词的巧合双字不再能独立触发私人记忆。
 */
export function automaticEvidenceTerms(query: string): string[] {
  let text = query.toLowerCase();
  for (const phrase of AUTO_STOP_PHRASES) text = text.split(phrase).join(' ');
  text = text.replace(AUTO_FUNCTION_CHARS, ' ').replace(/[，。；：！？、,.!?;:()（）\[\]【】“”"'‘’]/gu, ' ');
  const out: string[] = [];
  for (const token of new Set(tokenizeBm25(text))) {
    if (CJK_TWO.test(token)) { out.push(token); continue; }
    if (/^[a-z][a-z0-9_.\/-]+$/u.test(token) && token.length >= 2 && !AUTO_EN_STOP.has(token)) out.push(token);
  }
  return out;
}

/** Weak overlap remains useful for an explicit search, but is noisy in automatic recommendations. */
export function hasMemoryEvidence(terms: readonly string[], query: string): boolean {
  // 纯英文查询沿用旧的英文实词门槛；中文自动模式才启用去问候/覆盖度门槛。
  // 这样英文公开偏好对照（PrefEval）与原行为保持一致，不被中文噪声调参牵动。
  if (!/[\u3400-\u9fff]/u.test(query)) {
    return terms.some(term => /^[a-z][a-z0-9_.\/-]{2,}$/iu.test(term));
  }
  const wanted = automaticEvidenceTerms(query);
  if (wanted.length === 0) return false;
  const wantedSet = new Set(wanted);
  const matched = new Set(terms.filter(term => wantedSet.has(term)));
  if (matched.size === 0) return false;
  // 保留显式英文偏好题的原有词面口径（PrefEval：一个英文实词命中即可），
  // 中文自动模式才要求多信息词覆盖，防止“晚安”“电脑睡眠”之类泛词噪声。
  if ([...matched].some(term => /^[a-z][a-z0-9_.\/-]{2,}$/u.test(term))) return true;
  if (wanted.length === 1) return true;
  // 一个足够长的英文/型号/路径型信息词本身就可作为实体锚点（如 MiniCPM5、osr6），
  // 但单个 CJK 双字词仍不足以触发（避免“电脑、多久”之类泛词命中）。
  if (matched.size === 1) return [...matched].some(term => /^[a-z0-9][a-z0-9_.\/-]{3,}$/u.test(term));
  if (matched.size < 2) return false;
  return matched.size / wanted.length >= AUTO_MIN_EVIDENCE_COVERAGE;
}

// ─────────────────────────── 大库显式分段检索 ───────────────────────────

const MEANINGFUL = /[A-Za-z0-9\u3400-\u9fff]/u;
const CONVERSATIONAL = new Set('我你他她它的了是在也这那什么吗呢啊吧与和及就都还很把被着过'.split(''));
const CJK_TWO = /^[\u3400-\u9fff]{2}$/u;

function wantedTerms(query: string): Set<string> {
  return new Set(tokenizeBm25(query).filter(token => MEANINGFUL.test(token) && !CONVERSATIONAL.has(token)));
}

function docStats(text: string, wanted: ReadonlySet<string>): { length: number; terms: Map<string, number> } {
  const terms = new Map<string, number>();
  let length = 0;
  for (const token of tokenizeBm25(text)) {
    if (!MEANINGFUL.test(token) || CONVERSATIONAL.has(token)) continue;
    length++;
    if (wanted.has(token)) terms.set(token, (terms.get(token) ?? 0) + 1);
  }
  return { length, terms };
}

interface StreamCandidate {
  score: number;
  key: string;
  doc: MemorySourceEntry;
  matched: string[];
  strong: boolean;
}

function considerCandidate(list: StreamCandidate[], candidate: StreamCandidate, keep: number): void {
  list.push(candidate);
  list.sort((a, b) => (b.score - a.score) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  if (list.length > keep) list.length = keep;
}

/**
 * 只为显式检索启用的补齐路径：按文件/条目分页扫描，不建立完整索引对象；
 * 两遍统计全局 df 与长度，再以同一个 BM25 公式排序，视图外结果不给假编号。
 */
function segmentedSearch(
  dataDir: string, query: string, limit: number, options: { includeArchive: boolean },
  index: { entries: MemoryIndexEntry[]; incomplete?: boolean },
): { results: MemorySearchResult[]; total: number; incomplete: boolean; coverage: MemorySearchCoverage } {
  const started = performance.now();
  const wanted = wantedTerms(query);
  const state = { incomplete: false };
  const keep = Math.max(20, Math.min(200, limit * 4));
  const bestStrong: StreamCandidate[] = [];
  const bestAny: StreamCandidate[] = [];
  if (wanted.size === 0) {
    return {
      results: [], total: index.entries.length, incomplete: index.incomplete === true,
      coverage: { mode: 'segmented', indexed: index.entries.length, scanned: 0,
        complete: index.incomplete !== true, elapsedMs: performance.now() - started },
    };
  }
  const df = new Map<string, number>();
  let docs = 0, totalLength = 0;
  for (const doc of iterateMemorySourceEntries(dataDir, { includeArchive: options.includeArchive, state })) {
    docs++;
    const stats = docStats(doc.text, wanted);
    totalLength += stats.length;
    for (const term of stats.terms.keys()) df.set(term, (df.get(term) ?? 0) + 1);
  }
  if (docs === 0) {
    return {
      results: [], total: 0, incomplete: state.incomplete,
      coverage: { mode: 'segmented', indexed: index.entries.length, scanned: 0,
        complete: !state.incomplete, elapsedMs: performance.now() - started },
    };
  }
  const average = totalLength / docs || 1;
  let ordinal = 0;
  for (const doc of iterateMemorySourceEntries(dataDir, { includeArchive: options.includeArchive, state })) {
    const stats = docStats(doc.text, wanted);
    let score = 0;
    const matched: string[] = [];
    for (const [term, frequency] of stats.terms) {
      const count = df.get(term)!;
      // 与显式检索的现有 rankMemoryEntries 默认 retainFrequentCjk=true 同口径。
      const keepFrequent = CJK_TWO.test(term);
      if (!keepFrequent && docs >= 3 && count > docs * BM25_MAX_DF_RATIO) continue;
      const idf = Math.log(1 + (docs - count + 0.5) / (count + 0.5));
      score += idf * frequency * (BM25_K1 + 1)
        / (frequency + BM25_K1 * (1 - BM25_B + BM25_B * stats.length / average));
      matched.push(term);
    }
    if (score > 0) {
      const strong = matched.some(term => /[A-Za-z0-9]/u.test(term) || (term.length > 1 && CJK_TWO.test(term)));
      const candidate: StreamCandidate = {
        score, key: `${doc.entry.path}:${doc.entry.line}`, doc, matched, strong,
      };
      considerCandidate(bestAny, candidate, keep);
      if (strong) considerCandidate(bestStrong, candidate, keep);
    }
    ordinal++;
  }
  void ordinal;
  const winners = (bestStrong.length > 0 ? bestStrong : bestAny).slice(0, limit);
  const entries = index.entries;
  const results: MemorySearchResult[] = winners.map(hit => {
    const at = entries.findIndex(entry => entry.path === hit.doc.entry.path && entry.line === hit.doc.entry.line);
    let entry = at >= 0 ? entries[at]! : hit.doc.entry;
    if (at < 0) {
      const root = entry.path.startsWith('diary/')
        ? join(dataDir, 'workspace', 'diary') : join(dataDir, 'workspace', 'MEMORIES');
      const document = readMemoryDocument(join(dataDir, 'workspace', entry.path), root);
      if (document) {
        attachMemoryReference(entry, document, hit.doc.endLine);
        // 生成 reference 后依然以命中的原条目为准；引用只服务 id/path:line 回读。
      }
    }
    return {
      index: at >= 0 ? at + 1 : null,
      entry, score: hit.score, reference: memoryReference(entry),
      match: memoryMatchLine(entry, hit.matched),
    };
  });
  return {
    results, total: docs, incomplete: state.incomplete,
    coverage: {
      mode: 'segmented', indexed: entries.length, scanned: docs,
      complete: !state.incomplete, elapsedMs: performance.now() - started,
    },
  };
}

export function searchMemory(dataDir: string, query: string, options: { limit: number; includeArchive?: boolean }) {
  const started = performance.now();
  const index = buildMemoryIndex(dataDir, { full: true, trackView: false, includeArchive: options.includeArchive === true });
  if (index.incomplete === true) return segmentedSearch(dataDir, query, options.limit, {
    includeArchive: options.includeArchive === true,
  }, index);
  const results: MemorySearchResult[] = rankMemoryEntries(index.entries, query).slice(0, options.limit).map(hit => {
    const entry = index.entries[hit.index]!;
    return {
      index: hit.index + 1, entry, score: hit.score, reference: memoryReference(entry),
      match: memoryMatchLine(entry, hit.matched),
    };
  });
  return {
    results, total: index.entries.length, incomplete: false,
    coverage: { mode: 'index' as const, indexed: index.entries.length, scanned: index.entries.length,
      complete: true, elapsedMs: performance.now() - started },
  };
}
