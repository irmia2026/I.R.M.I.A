/** 交接摘要的当前视图选择：同一份事件在渲染、迁移和重放里必须选出同一条。 */
import type { AppEvent } from '../log/types.js';

export type CompactionSummaryEvent = Extract<AppEvent, { type: 'compaction/summary' }>;

export interface CompactionSummaryState {
  /** 所有摘要（含被替代的旧记录）提供的最大遮蔽点；旧事件仍然被遮住。 */
  coveredUpToSeq: number;
  /** 当前生效的摘要：未被 supersedes 指向，且覆盖点最大（同覆盖点取最早的一条）。 */
  latest: CompactionSummaryEvent | null;
  /** 被新记录替代的旧摘要 seq 集合。 */
  superseded: ReadonlySet<number>;
}

export function compactionSummaryState(events: readonly AppEvent[]): CompactionSummaryState {
  const superseded = new Set<number>();
  for (const event of events) {
    if (event.type !== 'compaction/summary') continue;
    const raw = event.data.supersedes;
    const targets = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
    for (const target of targets) {
      if (Number.isSafeInteger(target) && target > 0) superseded.add(target);
    }
  }
  let coveredUpToSeq = 0;
  let latest: CompactionSummaryEvent | null = null;
  for (const event of events) {
    if (event.type !== 'compaction/summary') continue;
    const covered = Number.isSafeInteger(event.data.coveredUpToSeq) ? event.data.coveredUpToSeq : 0;
    coveredUpToSeq = Math.max(coveredUpToSeq, covered);
    if (superseded.has(event.seq)) continue;
    if (latest === null || covered > latest.data.coveredUpToSeq) latest = event;
  }
  return { coveredUpToSeq, latest, superseded };
}
