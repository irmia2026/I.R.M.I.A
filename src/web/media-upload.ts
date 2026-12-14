/**
 * 媒体与附件上传处理（`POST /api/media/upload`）及 `wake/manual.attachments` 安全校验。
 *
 * 零外部依赖支持两种上传形态：
 *   1. `multipart/form-data`（浏览器 / Flutter GUI 文件表单）；
 *   2. `application/json`：`{ filename, contentType?, dataBase64 }`。
 *
 * 安全红线：
 *   · 图片严格走字节魔数校验（`buildContextImage(bytes, null)`），拒绝 SVG 与伪装扩展名；
 *   · 文本/代码走白名单扩展名或安全 `text/*` MIME，限制 2 MiB，经 `decodeText` 生成 ≤2000 字摘要；
 *   · 大图（>400KB）即时生成同址 `.ctx.jpg` 供模型上下文使用；
 *   · `validateManualAttachments` 强校验每项 `localPath` 经 `realpathSync` 严格落在
 *     `<dataDir>/media/uploads/` 内且真实存在，阻断路径穿越与伪造本地文件引用。
 */

import { createHash } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, realpathSync, renameSync, statSync, unlinkSync, writeSync,
} from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { sleepSync } from './atomic.ts';

import {
  CONTEXT_IMAGE_COMPRESS_ABOVE_BYTES,
  CONTEXT_IMAGE_JPEG_QUALITY,
  CONTEXT_IMAGE_MAX_EDGE,
  DEFAULT_COMPRESS_TIMEOUT_MS,
  compressWithGdiPlus,
  type ImageCompressor,
} from '../channel/attachment-store.ts';
import {
  buildContextImage,
  type ManualAttachment,
  type ManualAttachmentKind,
} from '../log/types.ts';
import { decodeText } from '../util/bytes-text.ts';

// ──────────────────────────────── 常量与白名单 ────────────────────────────────

/** 图片与通用文件（PDF）最大字节数：16 MiB */
export const MAX_IMAGE_UPLOAD_BYTES = 16 * 1024 * 1024;

/** 文本/代码类附件最大字节数：2 MiB */
export const MAX_TEXT_UPLOAD_BYTES = 2 * 1024 * 1024;

/** HTTP 原始请求体读上限（覆盖 16 MiB base64 JSON 膨胀 + multipart 头部余量） */
export const MAX_UPLOAD_RAW_BODY_BYTES = 24 * 1024 * 1024;

/** 文本/代码摘要最大字符数 */
export const MAX_TEXT_EXCERPT_CHARS = 2_000;

/** 单条 `wake/manual` 允许附带的最大附件数 */
export const MAX_MANUAL_ATTACHMENTS = 16;

/** 上传请求体读取超时（毫秒）：防慢速挂起连接耗尽连接槽 */
export const DEFAULT_UPLOAD_BODY_TIMEOUT_MS = 30_000;

const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp',
]);

const TEXT_EXTENSIONS: ReadonlyMap<string, string> = new Map([
  ['.txt', 'text/plain'],
  ['.md', 'text/markdown'],
  ['.markdown', 'text/markdown'],
  ['.json', 'application/json'],
  ['.jsonl', 'application/x-ndjson'],
  ['.yaml', 'text/yaml'],
  ['.yml', 'text/yaml'],
  ['.toml', 'text/plain'],
  ['.ini', 'text/plain'],
  ['.cfg', 'text/plain'],
  ['.conf', 'text/plain'],
  ['.csv', 'text/csv'],
  ['.tsv', 'text/tab-separated-values'],
  ['.log', 'text/plain'],
  ['.xml', 'application/xml'],
  ['.html', 'text/html'],
  ['.htm', 'text/html'],
  ['.css', 'text/css'],
  ['.js', 'text/javascript'],
  ['.mjs', 'text/javascript'],
  ['.cjs', 'text/javascript'],
  ['.ts', 'text/typescript'],
  ['.mts', 'text/typescript'],
  ['.cts', 'text/typescript'],
  ['.tsx', 'text/typescript'],
  ['.jsx', 'text/javascript'],
  ['.py', 'text/x-python'],
  ['.go', 'text/x-go'],
  ['.rs', 'text/x-rust'],
  ['.java', 'text/x-java-source'],
  ['.kt', 'text/x-kotlin'],
  ['.c', 'text/x-c'],
  ['.h', 'text/x-c'],
  ['.cpp', 'text/x-c++'],
  ['.cc', 'text/x-c++'],
  ['.hpp', 'text/x-c++'],
  ['.cs', 'text/x-csharp'],
  ['.rb', 'text/x-ruby'],
  ['.php', 'text/x-php'],
  ['.sh', 'text/x-shellscript'],
  ['.bash', 'text/x-shellscript'],
  ['.zsh', 'text/x-shellscript'],
  ['.ps1', 'text/plain'],
  ['.bat', 'text/plain'],
  ['.cmd', 'text/plain'],
  ['.sql', 'text/x-sql'],
  ['.dart', 'text/x-dart'],
  ['.vue', 'text/plain'],
  ['.svelte', 'text/plain'],
  ['.env', 'text/plain'],
  ['.gitignore', 'text/plain'],
  ['.dockerfile', 'text/plain'],
]);

const FORBIDDEN_EXTENSIONS: ReadonlySet<string> = new Set([
  '.svg', '.svgz',
]);

const MIME_TO_IMAGE_EXT: ReadonlyMap<string, string> = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/gif', '.gif'],
  ['image/webp', '.webp'],
]);

// ──────────────────────────────── 类型定义 ────────────────────────────────

export interface MediaUploadInput {
  filename: string;
  contentType?: string;
  bytes: Buffer;
}

export interface MediaUploadOptions {
  dataDir: string;
  now?: () => Date;
  /** 注入图片压缩器（测试替身）；缺省走系统 GDI+ */
  compressImage?: ImageCompressor;
  /** 图片超过多少字节触发压缩，缺省 400KB */
  compressAboveBytes?: number;
}

export type MediaUploadResult =
  | { ok: true; status: 201; attachment: ManualAttachment; compressed?: boolean }
  | { ok: false; status: 400 | 408 | 413 | 415; code: string; message: string };

export type ValidateManualAttachmentsResult =
  | { ok: true; attachments: ManualAttachment[] }
  | { ok: false; code: string; message: string };

// ──────────────────────────────── 路径与文件名清理 ────────────────────────────────

/** 返回 `<dataDir>/media/uploads` 的绝对路径 */
export function mediaUploadsRoot(dataDir: string): string {
  return resolve(dataDir, 'media', 'uploads');
}

function formatDateFolder(date: Date): string {
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * 清理上传文件名：剥离目录分量、控制字符、危险符号与 Windows 保留名，
 * 保留安全 ASCII / 常见字母数字、下划线、点、短横线。
 */
export function sanitizeUploadFilename(rawName: string, fallbackExt = ''): string {
  const leaf = basename(rawName.replace(/\\/gu, '/')).trim();
  const cleaned = leaf
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/gu, '_')
    .replace(/\s+/gu, '_')
    .replace(/^\.+/u, '')
    .replace(/\.+$/u, '');

  const rawExt = extname(cleaned).toLowerCase();
  const rawStem = rawExt === '' ? cleaned : cleaned.slice(0, -rawExt.length);
  const safeStem = (rawStem || 'upload').slice(0, 64).replace(/^\.+|\.+$/gu, '') || 'upload';
  const safeExt = (rawExt || fallbackExt).slice(0, 16);

  // 规避 Windows 设备保留名（CON/PRN/AUX/NUL/COM1..9/LPT1..9）
  const normalizedStem = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu.test(safeStem)
    ? `_${safeStem}`
    : safeStem;

  return `${normalizedStem}${safeExt}`;
}

function normalizeMime(raw: string | undefined): string {
  if (raw === undefined) return '';
  return raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
}

function isPdfBytes(bytes: Buffer): boolean {
  return bytes.length >= 5
    && bytes[0] === 0x25 // %
    && bytes[1] === 0x50 // P
    && bytes[2] === 0x44 // D
    && bytes[3] === 0x46 // F
    && bytes[4] === 0x2d; // -
}

function looksBinary(bytes: Buffer): boolean {
  const sampleLen = Math.min(bytes.length, 4096);
  let nulCount = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    if (bytes[i] === 0x00) nulCount += 1;
  }
  // UTF-16 BOM 允许含 NUL；其他情况有 NUL 视为二进制
  const hasUtf16Bom = bytes.length >= 2
    && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff));
  return !hasUtf16Bom && nulCount > 0;
}

// ──────────────────────────────── 核心上传处理 ────────────────────────────────

let uploadAtomicSeq = 0;

/** 原子写入二进制文件（tmp → fsync → rename + Windows EPERM/EBUSY 退避重试） */
function writeBytesAtomicSync(targetPath: string, bytes: Buffer): void {
  uploadAtomicSeq += 1;
  const tmp = `${targetPath}.tmp.${process.pid}.${uploadAtomicSeq}`;
  mkdirSync(dirname(targetPath), { recursive: true });
  const fd = openSync(tmp, 'w');
  try {
    let offset = 0;
    while (offset < bytes.byteLength) {
      const written = writeSync(fd, bytes, offset, bytes.byteLength - offset);
      if (written <= 0) break;
      offset += written;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(tmp, targetPath);
      return;
    } catch (err) {
      const code = (err as { code?: string }).code ?? '';
      const transient = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
      if (!transient || attempt >= 9) {
        try {
          unlinkSync(tmp);
        } catch {
          // 忽略临时文件清理失败
        }
        throw err;
      }
      sleepSync(Math.min(100, 10 * 2 ** attempt));
    }
  }
}

/**
 * 校验并落盘单份上传附件。
 */
export async function processMediaUpload(
  input: MediaUploadInput,
  options: MediaUploadOptions,
): Promise<MediaUploadResult> {
  const { bytes } = input;
  const declaredMime = normalizeMime(input.contentType);
  const rawName = (input.filename || '').trim();
  const ext = extname(basename(rawName.replace(/\\/gu, '/'))).toLowerCase();

  if (bytes.byteLength === 0) {
    return { ok: false, status: 400, code: 'empty-file', message: '上传文件不能为空' };
  }

  // 明确拒绝 SVG（XSS / 矢量脚本风险）
  if (FORBIDDEN_EXTENSIONS.has(ext) || declaredMime === 'image/svg+xml') {
    return { ok: false, status: 400, code: 'unsupported-media-type', message: '不支持 SVG 文件上传' };
  }

  // 分类判定：图片 / PDF / 文本代码
  const isDeclaredImage = IMAGE_EXTENSIONS.has(ext) || declaredMime.startsWith('image/');
  const isDeclaredPdf = ext === '.pdf' || declaredMime === 'application/pdf';
  const textMimeFromExt = TEXT_EXTENSIONS.get(ext);
  const isDeclaredText = textMimeFromExt !== undefined
    || declaredMime.startsWith('text/')
    || declaredMime === 'application/json'
    || declaredMime === 'application/xml';

  // 先尝试纯魔数嗅探（declaredMime 传 null，绝不信任声明头）
  const sniffedImage = buildContextImage(bytes, null);

  let kind: ManualAttachmentKind;
  let resolvedMime: string;
  let fallbackExt = '';
  let excerpt: string | undefined;
  let truncated: boolean | undefined;

  if (isDeclaredImage) {
    if (sniffedImage === null) {
      return {
        ok: false,
        status: 400,
        code: 'invalid-image',
        message: '图片魔数校验失败：文件内容不是有效的 PNG / JPEG / GIF / WebP 图片',
      };
    }
    if (bytes.byteLength > MAX_IMAGE_UPLOAD_BYTES) {
      return {
        ok: false,
        status: 413,
        code: 'payload-too-large',
        message: `图片大小超出上限（最大 ${MAX_IMAGE_UPLOAD_BYTES} 字节）`,
      };
    }
    kind = 'image';
    resolvedMime = sniffedImage.mediaType;
    fallbackExt = MIME_TO_IMAGE_EXT.get(resolvedMime) ?? '.bin';
  } else if (isDeclaredPdf) {
    if (!isPdfBytes(bytes)) {
      return {
        ok: false,
        status: 400,
        code: 'invalid-pdf',
        message: 'PDF 文件魔数校验失败',
      };
    }
    if (bytes.byteLength > MAX_IMAGE_UPLOAD_BYTES) {
      return {
        ok: false,
        status: 413,
        code: 'payload-too-large',
        message: `文件大小超出上限（最大 ${MAX_IMAGE_UPLOAD_BYTES} 字节）`,
      };
    }
    kind = 'file';
    resolvedMime = 'application/pdf';
    fallbackExt = '.pdf';
  } else if (isDeclaredText) {
    if (bytes.byteLength > MAX_TEXT_UPLOAD_BYTES) {
      return {
        ok: false,
        status: 413,
        code: 'payload-too-large',
        message: `文本/代码文件超出上限（最大 ${MAX_TEXT_UPLOAD_BYTES} 字节）`,
      };
    }
    if (looksBinary(bytes)) {
      return {
        ok: false,
        status: 400,
        code: 'binary-as-text',
        message: '文件包含二进制 NUL 字节，不能作为文本/代码附件上传',
      };
    }
    kind = 'text';
    resolvedMime = textMimeFromExt ?? (declaredMime || 'text/plain');
    fallbackExt = '.txt';
    const decoded = decodeText(bytes);
    if (decoded.text.length > MAX_TEXT_EXCERPT_CHARS) {
      excerpt = decoded.text.slice(0, MAX_TEXT_EXCERPT_CHARS);
      truncated = true;
    } else {
      excerpt = decoded.text;
      truncated = false;
    }
  } else if (sniffedImage !== null) {
    // 未给扩展名/MIME 但字节确实是合法图片
    if (bytes.byteLength > MAX_IMAGE_UPLOAD_BYTES) {
      return {
        ok: false,
        status: 413,
        code: 'payload-too-large',
        message: `图片大小超出上限（最大 ${MAX_IMAGE_UPLOAD_BYTES} 字节）`,
      };
    }
    kind = 'image';
    resolvedMime = sniffedImage.mediaType;
    fallbackExt = MIME_TO_IMAGE_EXT.get(resolvedMime) ?? '.bin';
  } else {
    return {
      ok: false,
      status: 415,
      code: 'unsupported-media-type',
      message: '不支持的文件类型（仅支持 PNG/JPEG/GIF/WebP 图片、常见文本/代码文件与 PDF）',
    };
  }

  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const sha16 = sha256.slice(0, 16);
  const safeName = sanitizeUploadFilename(rawName || `upload${fallbackExt}`, fallbackExt);
  const dateFolder = formatDateFolder((options.now ?? (() => new Date()))());
  const storedFileName = `${sha16}-${safeName}`;
  const uploadsRoot = mediaUploadsRoot(options.dataDir);
  const dayDir = join(uploadsRoot, dateFolder);
  mkdirSync(dayDir, { recursive: true });

  const localPath = join(dayDir, storedFileName);
  writeBytesAtomicSync(localPath, bytes);

  let compressed: boolean | undefined;
  const compressThreshold = options.compressAboveBytes ?? CONTEXT_IMAGE_COMPRESS_ABOVE_BYTES;
  if (kind === 'image' && bytes.byteLength > compressThreshold) {
    const dest = `${localPath}.ctx.jpg`;
    if (!existsSync(dest)) {
      const compressor = options.compressImage ?? compressWithGdiPlus;
      try {
        const res = await compressor(localPath, dest, {
          maxEdge: CONTEXT_IMAGE_MAX_EDGE,
          quality: CONTEXT_IMAGE_JPEG_QUALITY,
          timeoutMs: DEFAULT_COMPRESS_TIMEOUT_MS,
        });
        compressed = typeof res === 'boolean' ? res : res.ok;
      } catch {
        compressed = false;
      }
    } else {
      compressed = true;
    }
  }

  const url = `/api/media/uploads/${dateFolder}/${encodeURIComponent(storedFileName)}`;
  const attachment: ManualAttachment = {
    id: sha16,
    kind,
    type: resolvedMime,
    name: safeName,
    size: bytes.byteLength,
    sha256,
    url,
    localPath,
    ...(excerpt !== undefined ? { excerpt } : {}),
    ...(truncated !== undefined ? { truncated } : {}),
  };

  return {
    ok: true,
    status: 201,
    attachment,
    ...(compressed !== undefined ? { compressed } : {}),
  };
}

// ──────────────────────────────── 零依赖 Multipart & JSON 解析 ────────────────────────────────

/** 从 `Content-Type: multipart/form-data; boundary=...` 提取 boundary */
export function extractMultipartBoundary(contentType: string): string | null {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/iu.exec(contentType);
  const boundary = match?.[1] ?? match?.[2] ?? '';
  return boundary === '' ? null : boundary;
}

function parseContentDisposition(headerValue: string): { name?: string; filename?: string } {
  const result: { name?: string; filename?: string } = {};
  const nameMatch = /;\s*name="([^"]*)"/iu.exec(headerValue);
  if (nameMatch?.[1] !== undefined) result.name = nameMatch[1];

  // 优先 RFC 5987 filename*=UTF-8''...
  const extMatch = /;\s*filename\*=(?:UTF-8''|utf-8'')([^;\r\n]+)/u.exec(headerValue);
  if (extMatch?.[1] !== undefined) {
    try {
      result.filename = decodeURIComponent(extMatch[1].trim());
      return result;
    } catch {
      // 解码失败退回普通 filename=
    }
  }
  const fileMatch = /;\s*filename="([^"]*)"/iu.exec(headerValue);
  if (fileMatch?.[1] !== undefined) {
    result.filename = fileMatch[1];
  }
  return result;
}

/**
 * 零依赖解析 `multipart/form-data` 字节流，提取首个文件字段。
 */
export function parseMultipartUpload(body: Buffer, boundary: string): MediaUploadInput | null {
  const delimiter = Buffer.from(`--${boundary}`, 'latin1');
  const headerSep = Buffer.from('\r\n\r\n', 'latin1');

  let pos = body.indexOf(delimiter);
  if (pos < 0) return null;

  let filePart: MediaUploadInput | null = null;
  let fallbackFilename: string | undefined;
  let fallbackContentType: string | undefined;

  while (pos >= 0) {
    pos += delimiter.length;
    // 结束标记 `--`
    if (pos + 2 <= body.length && body[pos] === 0x2d && body[pos + 1] === 0x2d) {
      break;
    }
    // 跳过行尾 CRLF 或 LF
    if (pos + 2 <= body.length && body[pos] === 0x0d && body[pos + 1] === 0x0a) {
      pos += 2;
    } else if (pos + 1 <= body.length && body[pos] === 0x0a) {
      pos += 1;
    }

    const nextBoundary = body.indexOf(delimiter, pos);
    if (nextBoundary < 0) break;

    let partEnd = nextBoundary;
    if (partEnd >= 2 && body[partEnd - 2] === 0x0d && body[partEnd - 1] === 0x0a) {
      partEnd -= 2;
    } else if (partEnd >= 1 && body[partEnd - 1] === 0x0a) {
      partEnd -= 1;
    }

    const part = body.subarray(pos, partEnd);
    const sepIndex = part.indexOf(headerSep);
    if (sepIndex >= 0) {
      const headerText = part.subarray(0, sepIndex).toString('utf8');
      const content = part.subarray(sepIndex + headerSep.length);
      let disposition = '';
      let partContentType: string | undefined;
      for (const line of headerText.split(/\r?\n/u)) {
        const colon = line.indexOf(':');
        if (colon < 0) continue;
        const key = line.slice(0, colon).trim().toLowerCase();
        const val = line.slice(colon + 1).trim();
        if (key === 'content-disposition') disposition = val;
        else if (key === 'content-type') partContentType = val;
      }
      const disp = parseContentDisposition(disposition);
      if (disp.filename !== undefined) {
        if (filePart === null) {
          filePart = {
            filename: disp.filename,
            bytes: Buffer.from(content),
            ...(partContentType !== undefined ? { contentType: partContentType } : {}),
          };
        }
      } else if (disp.name === 'file' || disp.name === 'attachment') {
        if (filePart === null) {
          filePart = {
            filename: 'upload',
            bytes: Buffer.from(content),
            ...(partContentType !== undefined ? { contentType: partContentType } : {}),
          };
        }
      } else if (disp.name === 'filename') {
        fallbackFilename = content.toString('utf8').trim();
      } else if (disp.name === 'contentType') {
        fallbackContentType = content.toString('utf8').trim();
      }
    }

    pos = nextBoundary;
  }

  if (filePart === null) return null;
  if ((filePart.filename === '' || filePart.filename === 'upload') && fallbackFilename !== undefined && fallbackFilename !== '') {
    filePart.filename = fallbackFilename;
  }
  if (filePart.contentType === undefined && fallbackContentType !== undefined && fallbackContentType !== '') {
    filePart.contentType = fallbackContentType;
  }
  return filePart;
}

/**
 * 解析 JSON 上传载荷：`{ filename, contentType?, dataBase64 }`。
 */
export function parseJsonUpload(rawText: string): MediaUploadInput | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { error: '请求体不是合法 JSON' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { error: 'JSON 载荷必须是对象' };
  }
  const obj = parsed as Record<string, unknown>;
  const filename = typeof obj['filename'] === 'string' ? obj['filename'].trim() : '';
  if (filename === '') {
    return { error: '缺少有效的 filename 字段' };
  }
  const rawBase64 = typeof obj['dataBase64'] === 'string' ? obj['dataBase64'].trim() : '';
  if (rawBase64 === '') {
    return { error: '缺少有效的 dataBase64 字段' };
  }
  // 容忍 data:<mime>;base64,<payload> 形态
  let payload = rawBase64;
  let contentType = typeof obj['contentType'] === 'string' ? obj['contentType'].trim() : undefined;
  const dataUrlMatch = /^data:([^;,]+);base64,(.+)$/isu.exec(rawBase64);
  if (dataUrlMatch !== null) {
    if (contentType === undefined || contentType === '') {
      contentType = dataUrlMatch[1];
    }
    payload = dataUrlMatch[2] ?? '';
  }
  const normalized = payload.replace(/\s+/gu, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(normalized) || normalized.length % 4 !== 0) {
    return { error: 'dataBase64 不是合法的 base64 编码' };
  }
  const bytes = Buffer.from(normalized, 'base64');
  return {
    filename,
    bytes,
    ...(contentType !== undefined && contentType !== '' ? { contentType } : {}),
  };
}

type BoundedBodyReadResult =
  | { ok: true; body: Buffer }
  | { ok: false; reason: 'too-large' | 'timeout' };

/**
 * 读取 HTTP 原始请求体：
 *   · 声明或实际超过 `maxBytes` 时立即停止读取（不再无限排空大流），返回 `too-large`；
 *   · 超过 `timeoutMs` 仍未收完请求体时立即中止请求并返回 `timeout`，防止慢速连接挂死。
 */
async function readBoundedBody(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs: number,
): Promise<BoundedBodyReadResult> {
  const declared = Number(req.headers['content-length'] ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    req.pause();
    return { ok: false, reason: 'too-large' };
  }
  return await new Promise<BoundedBodyReadResult>((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finish = (outcome: BoundedBodyReadResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(outcome);
    };

    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    };

    const onData = (chunk: Buffer | string): void => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += buf.byteLength;
      if (total > maxBytes) {
        chunks.length = 0;
        req.pause();
        finish({ ok: false, reason: 'too-large' });
        return;
      }
      chunks.push(buf);
    };

    const onEnd = (): void => {
      finish({ ok: true, body: Buffer.concat(chunks, total) });
    };

    const onError = (err: Error): void => {
      fail(err);
    };

    const onAborted = (): void => {
      fail(new Error('上传连接在对端发送完请求体前已中止'));
    };

    const timer = setTimeout(() => {
      if (settled) return;
      chunks.length = 0;
      req.pause();
      req.destroy();
      finish({ ok: false, reason: 'timeout' });
    }, Math.max(1, timeoutMs));
    timer.unref?.();

    const cleanup = (): void => {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

/**
 * 面向 `server.ts` 的 `POST /api/media/upload` 薄入口：
 * 接收 `IncomingMessage`，自动区分 `multipart/form-data` 与 `application/json`，
 * 校验大小/类型并落盘返回结构化结果。
 */
export async function handleMediaUploadRequest(
  req: IncomingMessage,
  options: MediaUploadOptions & { maxRawBodyBytes?: number; bodyTimeoutMs?: number },
): Promise<MediaUploadResult> {
  const maxRaw = options.maxRawBodyBytes ?? MAX_UPLOAD_RAW_BODY_BYTES;
  const bodyTimeoutMs = options.bodyTimeoutMs ?? DEFAULT_UPLOAD_BODY_TIMEOUT_MS;
  const read = await readBoundedBody(req, maxRaw, bodyTimeoutMs);
  if (!read.ok) {
    if (read.reason === 'timeout') {
      return {
        ok: false,
        status: 408,
        code: 'upload-timeout',
        message: `读取上传请求体超时（${Math.round(bodyTimeoutMs / 1000)}s）`,
      };
    }
    return {
      ok: false,
      status: 413,
      code: 'payload-too-large',
      message: `上传请求体超出上限（最大 ${maxRaw} 字节）`,
    };
  }
  const body = read.body;

  const contentType = String(req.headers['content-type'] ?? '');
  const mime = normalizeMime(contentType);

  let uploadInput: MediaUploadInput | null = null;
  if (mime === 'multipart/form-data') {
    const boundary = extractMultipartBoundary(contentType);
    if (boundary === null) {
      return { ok: false, status: 400, code: 'invalid-multipart', message: '缺少 multipart boundary' };
    }
    uploadInput = parseMultipartUpload(body, boundary);
    if (uploadInput === null) {
      return { ok: false, status: 400, code: 'missing-file', message: 'multipart 表单中未找到上传文件字段' };
    }
  } else if (mime === 'application/json' || mime === '') {
    const parsed = parseJsonUpload(body.toString('utf8'));
    if ('error' in parsed) {
      return { ok: false, status: 400, code: 'invalid-json-upload', message: parsed.error };
    }
    uploadInput = parsed;
  } else {
    return {
      ok: false,
      status: 415,
      code: 'unsupported-content-type',
      message: `不支持的上传 Content-Type：${mime}（仅支持 multipart/form-data 或 application/json）`,
    };
  }

  return await processMediaUpload(uploadInput, options);
}

// ──────────────────────────────── wake/manual.attachments 校验 ────────────────────────────────

function isPathInsideDir(rootReal: string, targetReal: string): boolean {
  const rel = relative(rootReal, targetReal);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function isAttachmentKind(value: unknown): value is ManualAttachmentKind {
  return value === 'image' || value === 'text' || value === 'file';
}

/**
 * 强校验 `POST /api/commands/wake` 提交的 `attachments`：
 *   - 必须是数组（长度 ≤ `MAX_MANUAL_ATTACHMENTS`）；
 *   - 每项的 `localPath` 必须真实存在、为普通文件，且 `realpathSync` 严格位于
 *     `<dataDir>/media/uploads/` 内（彻底防 `..` 与符号链接逃逸）；
 *   - 字段类型完整、文本摘要长度不超限。
 */
export function validateManualAttachments(
  dataDir: string,
  attachments: unknown,
): ValidateManualAttachmentsResult {
  if (!Array.isArray(attachments)) {
    return { ok: false, code: 'invalid-attachments', message: 'attachments 必须是数组' };
  }
  if (attachments.length > MAX_MANUAL_ATTACHMENTS) {
    return {
      ok: false,
      code: 'too-many-attachments',
      message: `单次最多附带 ${MAX_MANUAL_ATTACHMENTS} 个附件`,
    };
  }
  if (attachments.length === 0) {
    return { ok: true, attachments: [] };
  }

  const uploadsDir = mediaUploadsRoot(dataDir);
  if (!existsSync(uploadsDir)) {
    return {
      ok: false,
      code: 'attachment-not-found',
      message: '上传目录不存在，附件路径无效',
    };
  }
  const uploadsRootReal = realpathSync(uploadsDir);

  const normalized: ManualAttachment[] = [];
  for (let i = 0; i < attachments.length; i += 1) {
    const raw = attachments[i];
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return { ok: false, code: 'invalid-attachment', message: `attachments[${i}] 必须是对象` };
    }
    const item = raw as Record<string, unknown>;
    const id = typeof item['id'] === 'string' ? item['id'].trim() : '';
    const kind = item['kind'];
    const type = typeof item['type'] === 'string' ? item['type'].trim() : '';
    const name = typeof item['name'] === 'string' ? item['name'].trim() : '';
    const sha256 = typeof item['sha256'] === 'string' ? item['sha256'].trim() : '';
    const url = typeof item['url'] === 'string' ? item['url'].trim() : '';
    const localPath = typeof item['localPath'] === 'string' ? item['localPath'].trim() : '';

    if (id === '' || !isAttachmentKind(kind) || type === '' || name === '' || sha256 === '' || url === '' || localPath === '') {
      return {
        ok: false,
        code: 'invalid-attachment',
        message: `attachments[${i}] 缺少必要字段（id/kind/type/name/sha256/url/localPath）`,
      };
    }

    if (!existsSync(localPath)) {
      return {
        ok: false,
        code: 'attachment-not-found',
        message: `attachments[${i}].localPath 指向的文件不存在`,
      };
    }

    let realFile: string;
    try {
      realFile = realpathSync(localPath);
      const stat = statSync(realFile);
      if (!stat.isFile()) {
        return {
          ok: false,
          code: 'attachment-invalid-path',
          message: `attachments[${i}].localPath 必须是普通文件`,
        };
      }
      if (!isPathInsideDir(uploadsRootReal, realFile)) {
        return {
          ok: false,
          code: 'attachment-path-outside-uploads',
          message: `attachments[${i}].localPath 必须位于 media/uploads/ 目录内`,
        };
      }

      const rawExcerpt = typeof item['excerpt'] === 'string' ? item['excerpt'] : undefined;
      const excerpt = rawExcerpt !== undefined && rawExcerpt.length > MAX_TEXT_EXCERPT_CHARS
        ? rawExcerpt.slice(0, MAX_TEXT_EXCERPT_CHARS)
        : rawExcerpt;
      const truncated = typeof item['truncated'] === 'boolean' ? item['truncated'] : undefined;

      normalized.push({
        id,
        kind,
        type,
        name,
        size: stat.size,
        sha256,
        url,
        localPath: realFile,
        ...(excerpt !== undefined ? { excerpt } : {}),
        ...(truncated !== undefined ? { truncated } : {}),
      });
    } catch {
      return {
        ok: false,
        code: 'attachment-invalid-path',
        message: `attachments[${i}].localPath 无法解析或不可访问`,
      };
    }
  }

  return { ok: true, attachments: normalized };
}
