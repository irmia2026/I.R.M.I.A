import { argsRecord, errorResult, okResult, TOOL_ERROR_CODES, type ToolDefinition, type ToolHandlerResult } from '../tools/types.ts';
import {
  parseReplyUrlAny, replyUrlForWake, replyableWakeChannel, replyUrlOfResolvedSession,
  speakInterruptionLabel, SPEAK_TURN_DEFERRED,
} from '../tools/admin.ts';
import type { ReplyTarget } from '../tools/admin.js';
import type { NewUserInput } from '../channel/user-input.js';
import type { WakeChannel } from '../log/types.js';
import type { ShortRefs } from '../channel/short-refs.ts';
import { normalizeSid } from '../channel/sessions.ts';
import type { StickerRuntime } from './runtime.ts';
import { STICKER_TAGS } from './types.ts';

function targetOf(
  rawTo: string,
  current: WakeChannel['data'] | null,
  turn: number,
  shortRefs: ShortRefs | null,
): { target: ReplyTarget; channel: string; chatType: string } | null {
  let url = rawTo === '' ? current === null ? null : replyUrlForWake(current) : rawTo;
  if (url === null) return null;
  // 短引用由与正常 speak 同一份 ShortRefs 解析回原始 sid；否则带 text 的 speak 文字能发、
  // 贴纸却会因目标为 null 报 channel-unsupported。只处理 sN 形态，原始 sid 原样走旧解析。
  if (shortRefs !== null && /^s[1-9]\d*$/u.test(url)) {
    const found = shortRefs.resolveSession(url);
    if (!found.ok) return null;
    url = replyUrlOfResolvedSession(found);
  }
  const parsed = parseReplyUrlAny(url);
  if (!parsed.ok) return null;
  // 和普通 speak 用同一条被动回复判据：发回本轮叫她的会话时带 msg_id，不把群贴纸误走主动消息。
  const currentTarget = replyableWakeChannel(current);
  const atCurrent = currentTarget !== null
    && normalizeSid(replyUrlForWake(currentTarget)) === normalizeSid(url);
  const msgId = atCurrent ? currentTarget.messageId : '';
  return {
    target: { url, idempotencyKey: `sticker-${turn}`, ...(msgId === '' ? {} : { msgId }) },
    channel: parsed.channel, chatType: parsed.chatType,
  };
}

export function withStickerSpeak(
  base: ToolDefinition,
  runtime: StickerRuntime,
  currentWakeChannel: () => WakeChannel['data'] | null,
  shortRefs: ShortRefs | null = null,
): ToolDefinition {
  const baseProperties = base.parameters['properties'];
  const properties = typeof baseProperties === 'object' && baseProperties !== null && !Array.isArray(baseProperties)
    ? baseProperties as Record<string, unknown>
    : {};
  return {
    ...base,
    description: `${base.description} 可带 sticker 附一张表情；只发图就留空 text`,
    parameters: {
      ...base.parameters,
      properties: {
        ...properties,
        sticker: {
          type: 'string',
          enum: STICKER_TAGS,
          description: `可选表情标签：${STICKER_TAGS.join('/')}。未知标签话照发、图跳过`,
        },
        stickerPos: {
          type: 'string',
          enum: ['after', 'before', 'only'],
          description: 'after 默认（先话后图）| before（先图后话）| only（只发图）',
        },
      },
      // 纯贴纸可省略 text，但任何 speak 形态都必须显式给目标。
      required: ['to'],
    },
    handler: async (rawArgs, ctx): Promise<ToolHandlerResult> => {
      if (ctx.isTurnDeferred?.() === true) return okResult(SPEAK_TURN_DEFERRED);
      const args = argsRecord(rawArgs, 'speak');
      const rawTo = typeof args['to'] === 'string' ? args['to'].trim() : '';
      if (rawTo === '') {
        return errorResult('缺少必填参数 to：请填目标会话的 sid。', TOOL_ERROR_CODES.invalidArgs);
      }
      const rawSticker = args['sticker'];
      if (rawSticker === undefined) {
        runtime.noteSpeakWithoutSticker();
        return await base.handler(rawArgs, ctx);
      }
      const text = typeof args['text'] === 'string' ? args['text'] : '';
      const resolved = targetOf(rawTo, currentWakeChannel(), ctx.turn, shortRefs);
      const inputTarget = resolved?.target.url ?? rawTo;
      let input: NewUserInput | null = null;
      const canSend = (): boolean => {
        if (ctx.signal?.aborted || ctx.isTurnDeferred?.() === true) return false;
        input = ctx.newUserInput?.(inputTarget) ?? null;
        if (input === null) return true;
        ctx.deferTurn?.();
        return false;
      };
      const interruption = (): ToolHandlerResult => okResult(input === null ? SPEAK_TURN_DEFERRED
        : `${speakInterruptionLabel(input)} 文字和表情都未发送，留给下一轮处理。`);
      if (resolved !== null && !canSend()) return interruption();
      const selection = runtime.active(
        ctx.turn,
        resolved?.chatType ?? 'c2c',
        resolved?.channel ?? '',
        rawSticker,
      );
      const rawPosition = args['stickerPos'];
      const position = rawPosition === 'only' || text.trim() === ''
        ? 'only'
        : rawPosition === 'before' ? 'before' : 'after';
      const send = async (): Promise<boolean> => {
        if (selection === null) return false;
        return await runtime.deliver({
          ...selection,
          source: 'active',
          turn: ctx.turn,
          position,
          target: resolved?.target ?? null,
        }, canSend);
      };

      if (text.trim() === '') {
        const delivered = await send();
        if (!delivered && (input !== null || ctx.signal?.aborted)) return interruption();
        return okResult(delivered ? '已投递' : '未投递');
      }

      // 带文字时沿用文字回执，发言中断时补记已发出的置前表情。
      const before = position === 'before';
      const stickerSent = before && await send();
      if (before && !stickerSent && (input !== null || ctx.signal?.aborted)) return interruption();
      const result = await base.handler(rawArgs, ctx);
      if (ctx.isTurnDeferred?.() === true) {
        return stickerSent ? { ...result, content: `${result.content}\n- 置前的表情已经发出。` } : result;
      }
      if (!before && selection !== null) await send();
      return result;
    },
  };
}
