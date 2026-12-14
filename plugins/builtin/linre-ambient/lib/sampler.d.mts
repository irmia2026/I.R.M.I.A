export const PRIVACY_TITLE_PATTERN: RegExp;
export const EVERYTHING_ES_PATH: string;

export interface ExecResult {
  ok: boolean;
  stdout: string;
}

export type ExecRunner = (command: string, args: string[], timeoutMs: number) => Promise<ExecResult>;

export interface WindowEntry {
  process: string;
  title: string;
}

export interface SampleWindowsOptions {
  platform?: string | undefined;
  hideWindowTitles?: boolean | undefined;
  disablePowerShell?: boolean | undefined;
  execRunner?: ExecRunner | undefined;
  timeoutMs?: number | undefined;
}

export interface SampleWindowsResult {
  fgProcess: string;
  fgTitle: string;
  idleSeconds: number | null;
  windows: WindowEntry[];
}

export type RecentFileDir = string | { label: string; path: string };

export interface CollectRecentFilesOptions {
  homedir?: string | undefined;
  dirs?: readonly RecentFileDir[] | undefined;
  nowMs?: number | undefined;
  maxAgeMs?: number | undefined;
  limit?: number | undefined;
}

export interface RecentFileEntry {
  name: string;
  dir: string;
  path: string;
  sizeBytes: number;
  mtimeMs: number;
  ageMs: number;
}

export interface StatfsLike {
  bavail: number | bigint;
  bsize: number | bigint;
}

export interface CollectStorageOptions {
  platform?: string | undefined;
  statfsFn?: ((path: string) => StatfsLike) | undefined;
  existsFn?: ((path: string) => boolean) | undefined;
  homedir?: string | undefined;
  tempDir?: string | undefined;
}

export interface StorageDriveInfo {
  drive: string;
  freeGb: number;
}

export interface StorageInfo {
  drives: StorageDriveInfo[];
  downloadsCount: number | null;
  tempCount: number | null;
}

export interface AmbientSample {
  fgProcess?: string | undefined;
  fgTitle?: string | undefined;
  idleSeconds?: number | null | undefined;
  windows?: ReadonlyArray<{ process?: string | undefined; title?: string | undefined }> | undefined;
  recentFiles?: ReadonlyArray<{ name: string }> | undefined;
  cFreeGb?: number | null | undefined;
  baselineCFreeGb?: number | null | undefined;
}

export interface AmbientFormatConfig {
  enabled?: boolean | undefined;
  hideWindowTitles?: boolean | undefined;
}

export interface SearchEverythingOptions {
  esPath?: string | undefined;
  existsFn?: ((path: string) => boolean) | undefined;
  execRunner?: ExecRunner | undefined;
  timeoutMs?: number | undefined;
}

export interface SearchEverythingResult {
  available: boolean;
  results: string[];
}

export function clipChars(text: unknown, max: number): string;
export function redactWindowTitle(title: unknown, hideAll?: boolean): string;
export function sampleWindows(options?: SampleWindowsOptions): Promise<SampleWindowsResult>;
export function collectRecentFiles(options?: CollectRecentFilesOptions): RecentFileEntry[];
export function readDriveFreeGb(drivePath: string, statfsFn?: (path: string) => StatfsLike): number | null;
export function collectStorage(options?: CollectStorageOptions): StorageInfo;
export function formatDiskSegment(freeGb: number | null | undefined, baselineGb?: number | null | undefined): string;
export function formatIdleText(idleSeconds: number | null | undefined): string;
export function formatAgeText(ageMs: number): string;
export function formatBytes(bytes: number): string;
export function topOpenApps(
  windows: ReadonlyArray<{ process?: string | undefined } | null | undefined> | null | undefined,
  fgProcess?: string | undefined,
  limit?: number,
): string[];
export function formatAmbientLine(
  sample: AmbientSample | null | undefined,
  config?: AmbientFormatConfig,
  maxChars?: number,
): string;
export function searchEverything(query: unknown, options?: SearchEverythingOptions): Promise<SearchEverythingResult>;
