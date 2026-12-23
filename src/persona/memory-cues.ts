import type { MemoryIndexEntry } from './memory-injection.ts';
import { memoryReference } from './memory-references.ts';
import {
  analyzeQuestion, isCalendarDay, parseFactShape, rangeCoversDay, rangeIntersects,
  type FactShape, type PreferenceIntent, type QuestionAnalysis, type TemporalTarget,
} from './memory-facts.ts';

/**
 * 一条事实的派生视图。它只属于当前不可变快照（WeakMap），不写回 INDEX.md，
 * 也不会把模型生成的猜测当成标签持久化。
 */
export interface Fact extends FactShape {
  start: string | null;
  end: string | null;
  invalid: boolean;
  invalidAt: string | null;
  dateError: boolean;
  stable: boolean;
  /** 写入/修订时间；索引从源文件时间戳带入，旧数据不明时为 null。 */
  recordedAt: string | null;
  /** 该事实的结构化检索线索（只绑定到条目版本；不进入请求文本）。 */
  cues: readonly string[];
}

export interface AutomaticMemoryOptions {
  today: string | undefined;
  localPreferences: boolean;
  /** 本轮受众：owner=本机主人；external=群聊/通道等外部受众（无共享授权记录时不发私人记忆）。 */
  audience?: 'owner' | 'external';
  /** 可选：离线对照时启用已绑定到事实版本的生成线索；默认关闭。 */
  generatedCues?: boolean;
  /** 当前问题原句；缺省时自动选择器取最后一条用户输入。 */
  currentText?: string;
}

export type FactUnavailableReason =
  | 'invalidated' | 'malformed-date' | 'outside-validity' | 'unknown-subject'
  | 'attribute-mismatch' | 'preference-not-applicable' | 'conflict' | 'weak-evidence'
  | 'missing-context';

type FactInput = Omit<Fact, keyof FactShape | 'cues'> & Partial<FactShape>
  & { body?: string; cues?: readonly string[] };
const facts = new WeakMap<MemoryIndexEntry, Fact>();
const occurrences = new WeakMap<MemoryIndexEntry, string>();

export function noteFact(entry: MemoryIndexEntry, fact: FactInput): void {
  const shape = parseFactShape(fact.body ?? entry.summary);
  facts.set(entry, {
    ...shape,
    start: fact.start, end: fact.end, invalid: fact.invalid, invalidAt: fact.invalidAt,
    dateError: fact.dateError, stable: fact.stable, recordedAt: fact.recordedAt ?? null,
    cues: [...(fact.cues ?? [])],
  });
}

export function factOf(entry: MemoryIndexEntry): Fact | undefined {
  return facts.get(entry);
}

/** 索引新建后把绑定到这一版本的生成线索挂到派生视图；不改变条目/摘要/编号。 */
export function setFactCues(entry: MemoryIndexEntry, cues: readonly string[]): void {
  const fact = facts.get(entry);
  if (fact && cues.length > 0) facts.set(entry, { ...fact, cues: [...cues] });
}

/** 挂上受管写路径记录的逐条事实时间；旧库没有记录时保留 null（未知）。 */
export function setFactRecordedAt(entry: MemoryIndexEntry, recordedAt: string | null): void {
  const fact = facts.get(entry);
  if (fact && recordedAt !== null) facts.set(entry, { ...fact, recordedAt });
}

/** 非 facts.md 的按日文件（episode/diary）用文件名日期作为事件发生日。 */
export function noteOccurredAt(entry: MemoryIndexEntry, date: string): void {
  if (isCalendarDay(date)) occurrences.set(entry, date);
}

export function occurredAtOf(entry: MemoryIndexEntry): string | null {
  return facts.get(entry)?.occurredAt ?? occurrences.get(entry) ?? null;
}

function active(fact: Pick<Fact, 'start' | 'end' | 'dateError'>, today: string): boolean {
  if (fact.dateError || !isCalendarDay(today)) return false;
  if (fact.start !== null && fact.start > today) return false;
  if (fact.end !== null && today > fact.end) return false;
  return true;
}

/**
 * 旧导出保留给兼容调用：只在询问“某个项目某属性的当前值”时给出硬过滤。
 * 新的自动选择器统一走 {@link eligibleFacts} / {@link analyzeQuestion}。
 */
export function currentQuestion(text: string, entries: readonly MemoryIndexEntry[]) {
  const analysis = analyzeQuestion(text, entries, undefined);
  if (analysis.subjects.length !== 1 || analysis.attribute === null || analysis.asksChange) return null;
  const project = analysis.subjects[0]!;
  if (!entries.some(e => facts.get(e)?.kind === 'project' && facts.get(e)?.subject === project)) return null;
  return { project, attribute: analysis.attribute };
}

/** 解析当前问题；只在 automatic 模式下使用，旧显式推荐保持原语义。 */
export function questionFor(entries: readonly MemoryIndexEntry[], text: string, today?: string): QuestionAnalysis {
  return analyzeQuestion(text, entries, today);
}

export function skipAutomaticFact(entry: MemoryIndexEntry, question: ReturnType<typeof currentQuestion>, _today?: string): boolean {
  const fact = facts.get(entry);
  if (!fact) return false;
  if (fact.invalid || fact.dateError) return true;
  if (!question) return false;
  return fact.kind === 'project'
    && (fact.subject !== question.project || fact.attribute !== question.attribute);
}

/** 过期、失效、非法日期的事实不能被自动推荐（包括 pinned）。 */
export function factUnavailable(entry: MemoryIndexEntry, today?: string): boolean {
  const fact = facts.get(entry);
  if (!fact) return false;
  if (fact.invalid || fact.dateError) return true;
  if (!today) return false;
  return !active(fact, today);
}

// ─────────────────────────── 统一可用性判定 ───────────────────────────

function structuredGroup(fact: Fact): string | null {
  if (fact.kind === 'project' && fact.subject && fact.attribute) return `${fact.subject}\u0000${fact.attribute}`;
  if (fact.kind === 'preference' && fact.topic) return `用户\u0000${fact.topic}`;
  return null;
}

function overlaps(a: Pick<Fact, 'start' | 'end' | 'dateError'>, b: Pick<Fact, 'start' | 'end' | 'dateError'>): boolean {
  if (a.dateError || b.dateError) return false;
  // 开放区间取正无穷/负无穷；未知起点按旧记录持续有效处理，和 dated 同时出现时交给冲突判定。
  const aStart = a.start ?? '0000-01-01';
  const aEnd = a.end ?? '9999-12-31';
  const bStart = b.start ?? '0000-01-01';
  const bEnd = b.end ?? '9999-12-31';
  return aStart <= bEnd && bStart <= aEnd;
}

function valueOf(fact: Fact): string {
  return (fact.value ?? '').trim().replace(/\s+/gu, ' ').toLowerCase();
}

function temporalQuestionMatches(fact: Fact, target: TemporalTarget, today?: string, explicitTime = false): boolean {
  if (fact.invalid || fact.dateError) return false;
  if (!today || !isCalendarDay(today)) return target.kind === 'any' || target.kind === 'unknown' || target.kind === 'change' || rangeCoversDay(fact, target.from ?? '');
  // 明确询问某个日期/月/年时，没有任何有效期边界的旧记录不能被当成那个时点的证据。
  // （change 问的是截至今天的演变，仍允许没写起始日的记录参与。）
  if (explicitTime && target.kind !== 'change' && fact.start === null && fact.end === null) return false;
  switch (target.kind) {
    case 'day': return target.from !== undefined && rangeCoversDay(fact, target.from);
    case 'month':
    case 'year': return target.from !== undefined && target.to !== undefined && rangeIntersects(fact, target.from, target.to);
    case 'change': return fact.start === null || fact.start <= today;
    case 'any': return true;
    case 'unknown': return false;
  }
}

/**
 * 计算某个问题的统一可用性结果。返回的 `blocked` 键用于把整组主体属性被冲突拦下：
 * 即便另一条经由 pinned、BM25 或线索进入，也不能绕过这层判断。
 */
export function eligibilityFor(
  entries: readonly MemoryIndexEntry[],
  analysis: QuestionAnalysis,
  options: Pick<AutomaticMemoryOptions, 'today' | 'localPreferences' | 'audience'>,
): { allowed: Set<number>; reasons: Map<number, FactUnavailableReason>; conflicts: string[] } {
  const allowed = new Set<number>();
  const reasons = new Map<number, FactUnavailableReason>();
  const blockedGroups = new Set<string>();
  const conflicts: string[] = [];
  const today = options.today && isCalendarDay(options.today) ? options.today : undefined;
  // 缺省调用不再等价“主人、今天、允许偏好”：没有明确的本人受众与有效本地日期，
  // 自动模式不下任何“现在可用”的结论（显式 memory_read 仍由调用方另行鉴权）。
  if (options.audience !== 'owner' || today === undefined) {
    for (let index = 0; index < entries.length; index++) reasons.set(index, 'missing-context');
    return { allowed, reasons, conflicts };
  }

  // 先按主体/属性分组，判断“所有相关版本”是否冲突。冲突检查先于排序与截取。
  const groups = new Map<string, Array<{ index: number; fact: Fact }>>();
  for (let index = 0; index < entries.length; index++) {
    const fact = facts.get(entries[index]!);
    if (!fact || fact.invalid || fact.dateError) continue;
    const key = structuredGroup(fact);
    if (!key) continue;
    const list = groups.get(key) ?? [];
    list.push({ index, fact });
    groups.set(key, list);
  }
  for (const [key, list] of groups) {
    const [subject, attribute] = key.split('\u0000') as [string, string];
    if (subject === '用户') {
      if (options.localPreferences !== true || analysis.preference === 'blocked' || analysis.preference === 'none') continue;
      if (analysis.preferenceTopic && attribute !== analysis.preferenceTopic) continue;
      const current = list.filter(item => item.fact.topic === attribute && active(item.fact, today));
      if (new Set(current.map(item => valueOf(item.fact))).size > 1) {
        blockedGroups.add(key); conflicts.push(key);
      }
      continue;
    }
    let relevant: typeof list;
    if (analysis.asksChange && (!analysis.attribute || analysis.attribute === attribute)
      && (analysis.subjects.length === 0 || analysis.subjects.includes(subject))) {
      relevant = list.filter(item => item.fact.start === null || item.fact.start <= today);
    } else if (analysis.temporal.kind === 'day' || analysis.temporal.kind === 'month' || analysis.temporal.kind === 'year') {
      relevant = list.filter(item => temporalQuestionMatches(item.fact, analysis.temporal, today, analysis.explicitTime));
    } else if (analysis.temporal.kind === 'any') {
      relevant = list;
    } else {
      relevant = list.filter(item => active(item.fact, today));
    }
    if (relevant.length <= 1) continue;
    // 任意两个不同值在重叠区间共存，或者同起始且值不同，都视为无法自动裁决的冲突。
    let conflict = false;
    for (let a = 0; a < relevant.length && !conflict; a++) {
      for (let b = a + 1; b < relevant.length; b++) {
        const left = relevant[a]!.fact;
        const right = relevant[b]!.fact;
        if (valueOf(left) === valueOf(right)) continue;
        if (overlaps(left, right) || (left.start !== null && left.start === right.start)) { conflict = true; break; }
      }
    }
    if (conflict) { blockedGroups.add(key); conflicts.push(key); }
  }

  for (let index = 0; index < entries.length; index++) {
    const fact = facts.get(entries[index]!);
    // 旧快照/手造条目没有派生元数据：不因缺少结构化字段而丢失原有 BM25 行为。
    if (!fact) { allowed.add(index); continue; }
    if (fact.invalid) { reasons.set(index, 'invalidated'); continue; }
    if (fact.dateError) { reasons.set(index, 'malformed-date'); continue; }
    if (!temporalQuestionMatches(fact, analysis.temporal, today, analysis.explicitTime)) {
      reasons.set(index, fact.invalid ? 'invalidated' : 'outside-validity'); continue;
    }
    const key = structuredGroup(fact);
    if (key && blockedGroups.has(key)) { reasons.set(index, 'conflict'); continue; }
    if (fact.kind === 'project') {
      if (analysis.subjects.length > 0 && !analysis.subjects.includes(fact.subject ?? '')) {
        reasons.set(index, 'unknown-subject'); continue;
      }
      if (analysis.attribute !== null && fact.attribute !== analysis.attribute) {
        reasons.set(index, 'attribute-mismatch'); continue;
      }
    }
    if (fact.kind === 'preference') {
      if (options.localPreferences !== true || analysis.preference === 'blocked' || analysis.preference === 'none') {
        reasons.set(index, 'preference-not-applicable'); continue;
      }
      if (analysis.preferenceTopic !== null && fact.topic !== analysis.preferenceTopic) {
        reasons.set(index, 'preference-not-applicable'); continue;
      }
    }
    allowed.add(index);
  }
  return { allowed, reasons, conflicts };
}

// ─────────────────────────── 偏好主动应用 ───────────────────────────

/**
 * 仅当本轮明确是本人、且是在请求一个与原文主题/条件相符的行动时，补一条偏好线索。
 * 与旧实现相比，这里不再依赖硬编码的“只有普通 BM25 完全无命中”才判断：
 * 所有候选先过同一层资格（时间、群体、否定、第三方、引述），才允许补位。
 */
export function preferenceCue(
  entries: readonly MemoryIndexEntry[], text: string, today: string,
  analysis?: QuestionAnalysis, options?: Pick<AutomaticMemoryOptions, 'localPreferences' | 'audience' | 'today'>,
): { index: number; excerpt: string } | null {
  const opts = options ?? { today, localPreferences: true };
  if (opts.audience !== undefined && opts.audience !== 'owner') return null;
  if (opts.localPreferences !== true) return null;
  const question = analysis ?? analyzeQuestion(text, entries, today);
  if (question.preference !== 'allowed' || question.preferenceTopic === null) return null;
  const eligibility = eligibilityFor(entries, question, {
    today, localPreferences: true,
    ...(opts.audience === undefined ? {} : { audience: opts.audience }),
  });
  let result: { index: number; excerpt: string } | null = null;
  for (const index of eligibility.allowed) {
    const entry = entries[index]!;
    const fact = facts.get(entry);
    if (!fact || fact.kind !== 'preference' || fact.topic !== question.preferenceTopic || !fact.stable) continue;
    if (!active(fact, today)) continue;
    // 取最短完整原文；长条目/带子行限定/归档/已截断条目不作为可直接应用的偏好。
    const ref = memoryReference(entry);
    if (!ref || ref.archived || ref.endLine !== entry.line || entry.summary.endsWith('…')) continue;
    if (/曾经|以前|过去|可能|猜|听说|朋友|同事|家人|父母|妈妈|爸爸|妻子|丈夫|孩子|客户|她|他/u.test(entry.summary)) continue;
    if (result !== null) return null; // 多余的竞争候选不猜
    result = { index, excerpt: entry.summary };
  }
  return result;
}
