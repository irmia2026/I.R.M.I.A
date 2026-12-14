export type ActorTier = 'owner' | 'trusted' | 'external';

export interface TriageConfig {
  ownerIds?: readonly (string | number)[] | ReadonlySet<string | number> | undefined;
  trustedIds?: readonly (string | number)[] | ReadonlySet<string | number> | undefined;
}

export interface TriageEventInput {
  seq?: number | undefined;
  type?: string | undefined;
  ts?: string | undefined;
  data?: unknown;
}

export interface TriageCandidate {
  seq: number;
  type: string;
  text: string;
  ts: string;
  actorTier: ActorTier;
  weight: number;
}

export const TRUST_WEIGHTS: Readonly<Record<ActorTier, number>>;

export function extractEventText(data: unknown): string;
export function isTrivialAck(text: unknown): boolean;
export function resolveActorTier(event: TriageEventInput | null | undefined, config?: TriageConfig): ActorTier;
export function triageEvent(event: TriageEventInput | null | undefined, config?: TriageConfig): TriageCandidate | null;
