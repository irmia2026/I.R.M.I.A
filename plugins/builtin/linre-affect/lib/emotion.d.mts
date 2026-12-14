export type DimensionKey =
  | 'joy'
  | 'sadness'
  | 'anger'
  | 'anxiety'
  | 'longing'
  | 'trust'
  | 'pride'
  | 'shame'
  | 'curiosity';

export type ReasonCode =
  | 'owner_care'
  | 'owner_tease'
  | 'owner_setback'
  | 'owner_success'
  | 'ignored_long'
  | 'unwelcome_advance'
  | 'curious_topic'
  | 'calm_chat';

export type ActorTier = 'owner' | 'trusted' | 'external';

export type EmotionDimensions = Record<DimensionKey, number>;

export interface AffectMood {
  valence: number;
  arousal: number;
}

export interface AffectCause {
  sourceSeq: number;
  reasonCode: ReasonCode;
  actorTier: ActorTier | string;
  weight: number;
  dominantDimension: DimensionKey;
  strength: number;
  evaluatedAtMs: number;
}

export interface AffectState {
  atMs: number;
  mood: AffectMood;
  dimensions: EmotionDimensions;
  causes: AffectCause[];
  lastSeq: number;
}

export interface AffectAppraisal {
  dimensions: EmotionDimensions;
  reasonCode: ReasonCode;
}

export interface ApplyAppraisalOptions {
  atMs: number;
  sourceSeq: number;
  weight?: number | undefined;
  actorTier?: ActorTier | string | undefined;
}

export interface SerializedAffectState {
  version: number;
  state: AffectState;
  history: unknown[];
}

export const DIMENSIONS: readonly DimensionKey[];
export const REASON_CODES: readonly ReasonCode[];
export const BASELINE: EmotionDimensions;
export const HALF_LIFE_MIN: EmotionDimensions;
export const DIMENSION_LABEL_CN: Readonly<Record<DimensionKey, string>>;
export const REASON_LABEL_CN: Readonly<Record<ReasonCode, string>>;
export const MAX_AFFECT_LINE_CHARS: number;

export function snap05(value: unknown): number;
export function emptyDimensions(): EmotionDimensions;
export function emptyState(atMs?: number): AffectState;
export function normalizeAppraisal(raw: unknown, actorTier?: ActorTier | string): AffectAppraisal | null;
export function affectAt(state: AffectState | Partial<AffectState> | null | undefined, nowMs: number): AffectState;
export function applyAppraisal(state: AffectState, appraisal: AffectAppraisal, options: ApplyAppraisalOptions): AffectState;
export function resetBaseline(state: AffectState | Partial<AffectState> | null | undefined, nowMs?: number): AffectState;
export function stepDecay(state: AffectState | Partial<AffectState> | null | undefined, stepMinutes?: number, nowMs?: number): AffectState;
export function dominantOf(dimensions: Partial<EmotionDimensions> | Record<string, number>): DimensionKey;
export function isNeutralState(state: AffectState, nowMs?: number): boolean;
export function renderLine(state: AffectState, nowMs?: number, maxChars?: number): string;
export function serializeState(state: AffectState, history?: unknown[]): SerializedAffectState;
export function deserializeState(raw: unknown, nowMs?: number): { state: AffectState; history: unknown[] } | null;
