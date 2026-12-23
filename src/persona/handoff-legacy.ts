/**
 * 旧版交接摘要的识别与一次性迁移（v3.1）。
 *
 * 旧代码写出的摘要没有 handoffRuleVersion/reset 边界证明。只有存在重置、且能确认是框架
 * 生成时，才从原事件按 (reset, covered] 重建一份替代摘要；确认是用户手写交接的保留；
 * 框架来源但证据缺失/重建失败的用中性替代记录暂停注入，原始日志一个字不改。
 */
import type { AppEvent } from '../log/types.js';
import {
  HANDOFF_RULE_VERSION, handoffWindow, mechanicalSummaryText, renderHandoffNote,
  resetCoveredThrough, type HandoffOptions,
} from './handoff-note.ts';
import { compactionSummaryState, type CompactionSummaryEvent } from './handoff-selection.ts';

export type LegacyHandoffKind = 'current' | 'auto' | 'slash-default' | 'user-handoff' | 'unknown' | 'foreign';

export interface LegacyHandoffPlan {
  target: CompactionSummaryEvent;
  kind: 'framework' | 'unknown';
  reset: number;
  covered: number;
  supersedes: number[];
  action: 'rebuild' | 'quarantine';
}

export const LEGACY_EMPTY_SUMMARY = '# 交接笔记\n'
  + '（旧版交接摘要已按重置边界重建；重置之后没有可收录的往来，原文仍在事件日志中。）\n';

export const LEGACY_QUARANTINE_SUMMARY = '# 交接笔记\n'
  + '（旧版交接摘要缺少可确认的来源或重建失败，已暂停自动注入；它可能包含重置前的内容。'
  + '原文仍在事件日志里，如需恢复请重新压缩或查看日志。）\n';

export function isCurrentHandoffSummary(summary: CompactionSummaryEvent): boolean {
  const version = summary.data.handoffRuleVersion;
  return typeof version === 'number' && Number.isSafeInteger(version) && version >= HANDOFF_RULE_VERSION;
}

export function classifyLegacyCompactionSummary(
  summary: CompactionSummaryEvent,
  events: readonly AppEvent[],
): LegacyHandoffKind {
  if (isCurrentHandoffSummary(summary)) return 'current';
  if (summary.visibility !== 'model' || summary.parentCallId !== undefined) return 'foreign';
  const covered = summary.data.coveredUpToSeq;
  if (!Number.isSafeInteger(covered) || covered <= 0) return 'unknown';
  if (summary.origin === 'runtime/agent-loop') {
    const proved = events.some((event) => {
      if (event.seq <= summary.seq || event.type !== 'compaction/decision' || event.parentCallId !== undefined) return false;
      if (event.origin !== 'runtime/agent-loop') return false;
      return event.data.reason === 'wrote' && event.data.coveredUpToSeq === covered;
    });
    return proved ? 'auto' : 'unknown';
  }
  if (summary.origin === 'runtime/real-loop') {
    const receipt = [...events].reverse().find((event) => {
      if (event.seq >= summary.seq || event.type !== 'slash/handled' || event.parentCallId !== undefined) return false;
      if (event.origin !== 'runtime/real-loop') return false;
      const name = String(event.data.name);
      const kind = String(event.data.kind);
      return (name === 'compact' || name === 'handoff' || kind === 'compact' || kind === 'handoff')
        && event.data.outcome === 'compacted'
        && event.data.coveredUpToSeq === covered;
    }) as (AppEvent & { type: 'slash/handled' }) | undefined;
    if (receipt === undefined) return 'unknown';
    const argument = typeof receipt.data.argument === 'string' ? receipt.data.argument.trim() : '';
    if (argument === '') return 'slash-default';
    return argument === summary.data.summary ? 'user-handoff' : 'unknown';
  }
  // 非框架 origin（测试台、插件或未来来源）不归这次迁移处理。
  return 'foreign';
}

/**
 * 只看当前生效的摘要。返回 null 表示不需要（或不应该）由这次迁移处理：
 * 没有重置、新规则摘要、已确认的用户手写交接、非框架来源。
 */
export function planLegacyHandoffRepair(events: readonly AppEvent[]): LegacyHandoffPlan | null {
  const state = compactionSummaryState(events);
  const target = state.latest;
  if (target === null) return null;
  const kind = classifyLegacyCompactionSummary(target, events);
  if (kind === 'current' || kind === 'user-handoff' || kind === 'foreign') return null;
  const reset = resetCoveredThrough(events);
  if (reset <= 0) return null;
  const covered = target.data.coveredUpToSeq;
  const supersedes = [target.seq];
  for (const event of events) {
    if (event.type !== 'compaction/summary' || event.seq === target.seq || state.superseded.has(event.seq)) continue;
    if (event.data.coveredUpToSeq !== covered) continue;
    const other = classifyLegacyCompactionSummary(event, events);
    if (other === 'auto' || other === 'slash-default' || other === 'unknown') supersedes.push(event.seq);
  }
  return {
    target,
    kind: kind === 'auto' || kind === 'slash-default' ? 'framework' : 'unknown',
    reset,
    covered,
    supersedes,
    action: kind !== 'unknown' && reset < covered ? 'rebuild' : 'quarantine',
  };
}

function countMasked(events: readonly AppEvent[], fromSeq: number, toSeq: number): number {
  let count = 0;
  for (const event of events) {
    if (event.seq <= fromSeq || event.seq > toSeq) continue;
    if (event.visibility !== 'model' || event.type === 'compaction/summary') continue;
    count += 1;
  }
  return count;
}

export function rebuildLegacyHandoff(
  events: readonly AppEvent[],
  reset: number,
  covered: number,
  options: HandoffOptions = {},
): string {
  const note = renderHandoffNote(handoffWindow(events, reset, covered), options);
  const masked = countMasked(events, reset, covered);
  if (note.included === 0 || note.text.trim() === '') {
    return masked > 0 ? mechanicalSummaryText(masked) : LEGACY_EMPTY_SUMMARY;
  }
  return note.text;
}
