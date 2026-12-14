import assert from 'node:assert/strict';

import type {
  DsInputContentPart,
  DsInputItem,
  DsInputMessage,
  DsRequest,
} from '../../src/model/ds-client.ts';
import {
  inputContentText,
  type InputContentPart,
  type InputItem,
} from '../../src/model/render.ts';

export { inputContentText };

export type MessageInputItem = Extract<InputItem, { type: 'message' }>;
export type ReasoningInputItem = Extract<InputItem, { type: 'reasoning' }>;

/**
 * 兼容 `InputContentPart` 与 `DsInputContentPart`（含 `output_text`）的纯文字视图。
 * 复用源码 `inputContentText` 语义，避免测试将多模态数组折算为空串导致否定断言假绿。
 */
export function contentText(
  content: string | readonly (InputContentPart | DsInputContentPart)[],
): string {
  if (typeof content === 'string') return content;
  return content
    .map((part) => (part.type === 'input_image' ? '[图片]' : part.text))
    .join('\n');
}

export function isMessageItem(item: InputItem): item is MessageInputItem {
  return item.type === 'message';
}

export function isDsMessageItem(item: DsInputItem): item is DsInputMessage {
  return item.type === undefined || item.type === 'message';
}

export function isReasoningItem(item: InputItem): item is ReasoningInputItem {
  return item.type === 'reasoning';
}

export function textOfInputItem(item: InputItem | DsInputItem): string {
  if (item.type === undefined || item.type === 'message') {
    return contentText(item.content);
  }
  if (item.type === 'reasoning') {
    return item.content.map((part) => part.text).join('');
  }
  return '';
}

/** 断言 DsRequest.input 为数组并返回强类型 DsInputItem[]（拒绝静默吞掉意外 string） */
export function assertDsInputItems(input: DsRequest['input'], message?: string): DsInputItem[] {
  assert.ok(Array.isArray(input), message ?? 'expected DsRequest.input to be DsInputItem[]');
  return input;
}

/** 宽松取 DsInputItem[]（调用方容忍 string 视为无 items 时使用） */
export function dsInputItems(input: DsRequest['input']): DsInputItem[] {
  return Array.isArray(input) ? input : [];
}
