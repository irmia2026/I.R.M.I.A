export const DEFAULT_COOLDOWN_MS: number;
export const DEFAULT_FALLBACK_AFTER_SPEAKS: number;

export type StickerStatus = 'pending' | 'approved' | 'rejected' | 'disabled';
export type IntensityLevel = 'mild' | 'obvious' | 'strong';
export type StickerEmotion = '开心' | '难过' | '担心' | '生气' | '亲近' | '好奇' | '无语' | '得意' | '害羞';

export const STICKER_STATUSES: readonly StickerStatus[];
export const INTENSITY_LEVELS: readonly IntensityLevel[];
export const EMOTIONS: readonly StickerEmotion[];

export interface StickerCatalogEntry {
  id?: string | undefined;
  path?: string | undefined;
  status?: StickerStatus | string | undefined;
  tags?: readonly string[] | undefined;
  emotion?: string | undefined;
  caption?: string | undefined;
  intensity?: number | string | undefined;
  useCount?: number | undefined;
  lastUsedMs?: number | undefined;
  lastUsedAt?: string | undefined;
}

export interface PickStickerContext {
  nowMs: number;
  cooldownMs?: number | undefined;
  keywords?: readonly string[] | undefined;
  emotion?: string | undefined;
  recentIds?: readonly string[] | undefined;
  speaksWithoutSticker?: number | undefined;
  fallbackAfterSpeaks?: number | undefined;
  strictTag?: boolean | undefined;
}

export interface PickedSticker {
  id: string;
  path: string;
  tags: string[];
  emotion: string;
  caption: string;
  fallback: boolean;
}

export interface RenderStickerInput {
  id?: string | undefined;
  path?: string | undefined;
  tags?: readonly string[] | undefined;
  emotion?: string | undefined;
  caption?: string | undefined;
  fallback?: boolean | undefined;
}

export function normalizeEmotion(raw: unknown, fallback?: string): string;
export function intensityToLevel(value: unknown): IntensityLevel;
export function normalizeIntensityScore(value: unknown, fallback?: number): number;
export function isSeriousContext(
  context?: { recentToolFailure?: boolean | undefined; lastReasonCode?: string | undefined } | null,
): boolean;
export function pickSticker(
  catalog: readonly (StickerCatalogEntry | null | undefined)[] | null | undefined,
  context: PickStickerContext | null | undefined,
): PickedSticker | null;
export function renderStickerLine(sticker: RenderStickerInput | null | undefined, maxChars?: number): string;
export function keywordsOf(text: unknown, limit?: number): string[];
