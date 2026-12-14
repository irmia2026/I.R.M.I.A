export const MIN_IMAGE_BYTES: number;
export const MAX_IMAGE_BYTES: number;
export const MIN_DIMENSION: number;
export const MIN_ASPECT: number;
export const MAX_ASPECT: number;

export type ImageFormat = 'png' | 'jpeg' | 'gif' | 'webp';

export interface ImageHeaderInfo {
  format: ImageFormat;
  mimeType: string;
  ext: string;
  width: number;
  height: number;
  animated: boolean;
  sizeBytes: number;
}

export interface ImageFingerprint {
  sha256: string;
  fp64: string;
}

export type ImageInspection = ImageHeaderInfo & ImageFingerprint;

export interface FingerprintEntry {
  sha256?: string | undefined;
  fp64?: string | null | undefined;
}

export type DuplicateOrBlockedResult<
  TItem extends FingerprintEntry = FingerprintEntry,
  TBlocked extends FingerprintEntry = TItem,
> =
  | { matched: true; kind: 'blocked'; entry: TBlocked }
  | { matched: true; kind: 'duplicate'; entry: TItem }
  | { matched: false; kind: null; entry: null };

export function parseImageHeader(buf: Buffer): ImageHeaderInfo | null;
export function computeFingerprint(buf: Buffer): ImageFingerprint;
export function inspectImageBuffer(buf: Buffer): ImageInspection | null;
export function hamming64(a: unknown, b: unknown): number;
export function isDuplicateOrBlocked<
  TItem extends FingerprintEntry = FingerprintEntry,
  TBlocked extends FingerprintEntry = TItem,
>(
  fp: FingerprintEntry | null | undefined,
  items: readonly TItem[] | null | undefined,
  blocked: readonly TBlocked[] | null | undefined,
  threshold?: number,
): DuplicateOrBlockedResult<TItem, TBlocked>;
