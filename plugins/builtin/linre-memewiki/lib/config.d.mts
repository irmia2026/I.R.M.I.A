export interface MemewikiConfig {
  autoLookup: boolean;
  trollEnabled: boolean;
  trollLevel: number;
  nickname: string;
  contact: string;
}

export interface MemewikiStats {
  hitCount: number;
  lastMatchedAt: string;
}

export interface TrollTierInfo {
  tier: string;
  shortLabel: string;
  guidance: string;
}

export const DEFAULT_CONFIG: Readonly<MemewikiConfig>;

export function normalizeConfig(raw: unknown, base?: MemewikiConfig): MemewikiConfig;
export function readConfig(pluginDataDir: string): MemewikiConfig;
export function writeConfig(
  pluginDataDir: string,
  patch: Partial<MemewikiConfig> | Record<string, unknown>,
): MemewikiConfig;
export function readStats(pluginDataDir: string): MemewikiStats;
export function recordHits(pluginDataDir: string, count: number): MemewikiStats;
export function trollTierInfo(level: unknown, enabled: unknown): TrollTierInfo;
