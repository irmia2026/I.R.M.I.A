/**
 * 被拉黑会话的入站自动反射。
 *
 * 拉黑后的语义（2026-12-16 用户裁决）：不再唤醒模型，但**不是静默丢弃**——对方每发来一条
 * 消息，框架用原始投递口自动回同一条固定拉黑提示，让对话看起来仍在继续；入站只记进
 * 外部会话历史（`channel/message`，internal），不进模型上下文。首次拉黑时的通知由
 * 命令/管理页入口发；这里只管之后的每一条入站。
 *
 * 从 `main.ts` 抽出来是为了能直接测：记录入站、选对 actor（主人 / IRMIA）、通知失败只留痕。
 */

import type { UrgentBlockActor } from '../alert/urgent-notice.ts';
import type { WakeChannel } from '../log/types.ts';
import { sidOfChannelData } from './sessions.ts';

export interface BlockedPolicyView {
  blockedBy?: 'owner' | 'agent' | null;
}

export interface BlockedInboundSink {
  /** 记进外部会话历史（internal）。不唤醒、不进模型上下文。 */
  recordIncoming(data: WakeChannel['data']): void;
  /** 原始投递口：绕过 blocked / proactive 门，只发这一条固定拉黑提示。 */
  notifyBlocked(input: {
    sid: string; actor: UrgentBlockActor; channel: string; chatType: string; chatId: string;
  }): Promise<unknown>;
  onNotifyError?: (error: unknown) => void;
}

/** 旧拉黑记录没存 blockedBy 时按 agent 口径兜底（/session block 是 agent 最常用的入口）。 */
export function blockedNoticeActor(blockedBy: BlockedPolicyView['blockedBy']): UrgentBlockActor {
  return blockedBy === 'owner' ? 'owner' : 'agent';
}

export function reflectBlockedInbound(
  data: WakeChannel['data'], policy: BlockedPolicyView, sink: BlockedInboundSink,
): void {
  sink.recordIncoming(data);
  void sink.notifyBlocked({
    sid: sidOfChannelData(data),
    actor: blockedNoticeActor(policy.blockedBy),
    channel: data.channel,
    chatType: data.chatType,
    chatId: data.chatId,
  }).catch((error: unknown) => { sink.onNotifyError?.(error); });
}
