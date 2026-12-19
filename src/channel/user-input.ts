import type { AppEvent } from '../log/types.js';
import { normalizeSid, sidOf } from './sessions.ts';

/** 用户输入的会话身份；框架通报、定时器和仅入信箱的消息不参与对话防抖。 */
export function userInputSession(event: AppEvent): string | null {
  if (event.type === 'wake/channel') {
    return normalizeSid(sidOf(event.data.channel, event.data.chatType, event.data.chatId));
  }
  if (event.type === 'wake/manual' && event.data.via === undefined) return 'local';
  return null;
}

/** Same session and speaker, for burst merging and early interruption of the current work. */
export function userInputSender(event: AppEvent): string | null {
  const session = userInputSession(event);
  return session === null ? null : `${session}\u0000${event.type === 'wake/channel' ? event.data.person : ''}`;
}

export interface NewUserInput {
  wakeSeq: number;
  text: string;
  /** 同一会话有一条开轮前已排队、且没纳入本轮批次的消息。 */
  queuedAtTurnStart?: true;
}

/** 只供打断回执说明；完整原文和附件仍从事件日志进入下一份请求。 */
export function userInputSummary(event: AppEvent): NewUserInput {
  const text = event.type === 'wake/channel' ? event.data.text.trim()
    : event.type === 'wake/manual' ? event.data.note.trim() : '';
  return {
    wakeSeq: event.seq,
    text: text === '' ? '（发来附件或空消息，请查看完整输入）'
      : text.length > 60 ? `${text.slice(0, 60)}…` : text,
  };
}

export interface MessageDebounce {
  quietMs: number;
  maxWaitMs: number;
}

/**
 * 消息先落日志，再等同会话短暂安静；没有额外消息队列，也不取消正在执行的工具。
 * 单次等待有硬上限，停止/关闭最多一片轮询即可退出。
 */
export async function settleMessageBurst(options: {
  settings: MessageDebounce | undefined;
  latest: () => AppEvent | null;
  signal?: AbortSignal;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}): Promise<void> {
  const settings = options.settings;
  if (settings === undefined || settings.quietMs <= 0 || settings.maxWaitMs <= 0) return;
  const now = options.now ?? Date.now;
  const wait = options.wait ?? (ms => new Promise(resolve => { setTimeout(resolve, ms); }));
  const deadline = now() + settings.maxWaitMs;
  while (options.signal?.aborted !== true) {
    const latest = options.latest();
    if (latest === null) return;
    const remaining = Math.min(
      deadline - now(),
      // 外部时间戳若超前，不得越过本次等待的硬上限。
      settings.quietMs - Math.max(0, now() - Date.parse(latest.ts)),
    );
    if (!Number.isFinite(remaining) || remaining <= 0) return;
    await wait(Math.min(remaining, 50));
  }
}
