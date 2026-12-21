import { hashOf } from './context-audit.ts';
import { itemTokens, imageDigests, type InputItem, type RenderedRequest } from './render.ts';

type Change = 'seed' | 'model' | 'protocol' | 'version' | 'instructions' | 'tools' | 'memory'
  | 'stable' | 'append' | 'insert' | 'remove' | 'move' | 'rewrite';
export interface PrefixAudit {
  change: Change;
  /** 从 1 开始，只数 input 中的历史与唤醒，含钉住的唤醒。 */
  firstItem?: number;
  before?: string;
  after?: string;
  /** 上一请求在差异点之后的历史文本规模，非实际计费量。 */
  suffixTextTokens?: number;
  largeHitGap?: number;
  observationTail?: true;
}

interface Entry { hash: string; kind: string; tokens: number }
interface Snapshot {
  model: string;
  protocol: string | undefined;
  version: string | undefined;
  instructions: string;
  tools: string;
  memory: string;
  entries: Entry[];
  inputTokens: number;
  tailTokens: number;
  observation: boolean;
}

// 进程内每个事件本只保留上一次成功请求的摘要。图片复用历史仓库校验过的摘要。
const previous = new WeakMap<object, Snapshot>();

function entry(item: InputItem): Entry {
  const value = item.type === 'message' && Array.isArray(item.content)
    ? { ...item, content: item.content.map(p => p.type === 'input_image'
      ? { type: p.type, digest: imageDigests.get(p) ?? hashOf(p.image_url) } : p) }
    : item;
  return {
    hash: hashOf(JSON.stringify(value)),
    kind: item.type === 'message' ? item.role : item.type,
    tokens: itemTokens(item),
  };
}

function compare(a: Snapshot, b: Snapshot): PrefixAudit {
  for (const key of ['model', 'protocol', 'version', 'instructions', 'tools', 'memory'] as const) {
    if (a[key] !== b[key]) return { change: key };
  }
  const x = a.entries, y = b.entries;
  let i = 0;
  while (i < x.length && x[i]!.hash === y[i]?.hash) i++;
  if (i === x.length) return { change: i === y.length ? 'stable' : 'append' };
  const shiftedRight = y.slice(i + 1).some(e => e.hash === x[i]!.hash);
  const shiftedLeft = x.slice(i + 1).some(e => e.hash === y[i]?.hash);
  return {
    change: shiftedRight && shiftedLeft ? 'move' : shiftedRight ? 'insert'
      : shiftedLeft || !y[i] ? 'remove' : 'rewrite',
    firstItem: i + 1, before: x[i]!.kind, ...(y[i] ? { after: y[i]!.kind } : {}),
    suffixTextTokens: x.slice(i).reduce((sum, e) => sum + e.tokens, 0),
  };
}

export function auditPrefix(scope: object, request: RenderedRequest, model: string,
  protocol: string | undefined, inputTokens: number, hit: number): PrefixAudit {
  const c = request.context;
  const start = c.memory.items ?? 0;
  const end = start + c.history.items + (c.wake.items ?? 0);
  const current: Snapshot = {
    model, protocol, version: c.renderVersion, inputTokens,
    instructions: c.instructions.hash, tools: c.tools.hash, memory: c.memory.hash,
    entries: request.input.slice(start, end).map(entry),
    tailTokens: (c.state?.tokens ?? 0) + c.now.tokens + c.hint.tokens,
    observation: request.input.slice(end).some(v => v.type === 'message'
      && Array.isArray(v.content) && v.content.some(p => p.type === 'input_image')),
  };
  const old = previous.get(scope);
  previous.set(scope, current);
  if (!old) return { change: 'seed' };
  const result = compare(old, current);
  if (old.observation || current.observation) result.observationTail = true;
  // 只记录有正数回报、前缀未改且远大于正常尾部的差值。不能据此断言服务端失效。
  const gap = old.inputTokens - hit;
  if ((result.change === 'stable' || result.change === 'append') && !old.observation
    && hit > 0 && gap > Math.max(8192, old.tailTokens * 3)) result.largeHitGap = gap;
  return result;
}
