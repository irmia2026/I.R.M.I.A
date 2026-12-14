/**
 * Irmia Agent — AGY 多模态图片附件物化与提取
 *
 * 职责：
 * 1. 从本轮 `wake/manual`、`wake/channel`、`image/attached` 事件提取图片，
 *    物化为带真实扩展名（`.jpg` / `.png` / `.webp` / `.gif`）的本地文件至
 *    `<dataDir>/agy-runtime/attachments/`，供 AGY CLI（`--add-dir` + `read_file`）与
 *    AGY SDK（`Image.from_file(path)`）原生看图；
 * 2. 从 `DsClient.generate()` / `stream()` 的 `DsInputItem[]` 中提取 `input_image`
 *    （data URL 或本地受控路径）并物化为本地文件，使 `light` 车道同样具备多模态 VLM 能力。
 *
 * 安全纪律：
 * - 全部图片均经 `buildContextImage` 魔数校验（拒 SVG / 伪装扩展名）；
 * - 磁盘兜底读取严格执行 `realpathSync` 根目录越界检查；
 * - 文件名使用内容 sha256 前 16 位 + 权威扩展名，无路径穿越、天然去重。
 *
 * 零外部运行时依赖：只使用 node: 标准库。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';

import type { AppEvent, ContextImageChosen } from '../log/types.js';
import {
  buildContextImage,
  contextImageAdmission,
  contextImageMimeAllowed,
  isImageAttachment,
} from '../log/types.ts';
import type { DsInputItem } from '../model/ds-client.js';
import type { RenderImageRef } from '../model/render.js';

export interface AgyImageAttachment {
  readonly path: string;
  readonly mime: string;
  readonly name?: string;
}

export interface MaterializeTurnImagesOptions {
  readonly wakeEvents: readonly AppEvent[];
  /** 可选附加事件（例如本轮之前尚未被消费的 `image/attached`） */
  readonly extraEvents?: readonly AppEvent[];
  readonly dataDir: string;
  readonly workspaceRoot?: string;
  readonly loadImage?: ((ref: RenderImageRef) => ContextImageChosen | null) | null;
  readonly maxImages?: number;
}

const DEFAULT_MAX_IMAGES = 8;
const DATA_URL_IMAGE_RE = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/iu;

/** 将白名单 MIME 映射为真实文件扩展名 */
export function mimeToExtension(mime: string): string | null {
  const normalized = mime.trim().toLowerCase().split(';')[0]?.trim() ?? '';
  switch (normalized) {
    case 'image/jpeg':
    case 'image/jpg':
      return '.jpg';
    case 'image/png':
      return '.png';
    case 'image/webp':
      return '.webp';
    case 'image/gif':
      return '.gif';
    default:
      return null;
  }
}

/** 解析 `data:image/...;base64,...` 为原始字节与声明 MIME */
export function parseDataUrlImage(dataUrl: string): { mime: string; bytes: Uint8Array } | null {
  const m = DATA_URL_IMAGE_RE.exec(dataUrl.trim());
  if (m === null) return null;
  const mime = m[1]!.toLowerCase();
  const b64 = m[2]!.replace(/\s+/gu, '');
  if (b64.length === 0) return null;
  try {
    const buf = Buffer.from(b64, 'base64');
    if (buf.length === 0) return null;
    return { mime, bytes: buf };
  } catch {
    return null;
  }
}

/** 获取 AGY 多模态附件物化目录：`<dataDir>/agy-attachments`（独立于 `agy-runtime` 防轻车道向上扫出 `.agents/mcp_config.json`） */
export function agyAttachmentsDirOf(dataDir: string): string {
  return join(resolve(dataDir), 'agy-attachments');
}

function isInsideRoot(candidatePath: string, rootDir: string): boolean {
  return safeInsideRoot(candidatePath, rootDir) !== null;
}

function safeInsideRoot(candidatePath: string, rootDir: string): string | null {
  try {
    const realRoot = realpathSync(resolve(rootDir));
    const realCand = realpathSync(resolve(candidatePath));
    const rel = relative(realRoot, realCand);
    if (rel === '' || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`) || rel.includes(`${sep}..${sep}`)) {
      return null;
    }
    return realCand;
  } catch {
    return null;
  }
}

/**
 * 严格按真实文件头魔数识别白名单图片类型（PNG / JPEG / GIF / WEBP）。
 * 不信任外部声明的扩展名或 MIME，防止 SVG / HTML / 脚本文本伪装图片落盘。
 */
export function sniffImageMime(bytes: Uint8Array): string | null {
  if (bytes.byteLength < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  // GIF: GIF87a / GIF89a
  if (
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) {
    return 'image/gif';
  }
  // WEBP: RIFF....WEBP
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

/**
 * 将原始图片字节经魔数 + `buildContextImage` 双重校验后物化为带真实扩展名的本地文件至 `attachmentsDir`。
 * 若校验不通过（非白名单图片/伪装文件/SVG）返回 `null`。
 */
export function materializeImageBytes(
  bytes: Uint8Array,
  declaredMime: string,
  attachmentsDir: string,
  name?: string,
): AgyImageAttachment | null {
  if (bytes.byteLength === 0) return null;
  const sniffed = sniffImageMime(bytes);
  if (sniffed === null) return null;
  const chosen = buildContextImage(bytes, sniffed || declaredMime);
  if (chosen === null) return null;
  const ext = mimeToExtension(chosen.mediaType);
  if (ext === null) return null;

  mkdirSync(attachmentsDir, { recursive: true });
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  const filePath = join(attachmentsDir, `${hash}${ext}`);
  if (!existsSync(filePath)) {
    writeFileSync(filePath, bytes);
  }
  const cleanName = typeof name === 'string' && name.trim() !== '' ? basename(name.trim()) : undefined;
  return {
    path: filePath,
    mime: chosen.mediaType,
    ...(cleanName === undefined ? {} : { name: cleanName }),
  };
}

function materializeFromChosen(
  chosen: ContextImageChosen | null,
  attachmentsDir: string,
  name?: string,
): AgyImageAttachment | null {
  if (chosen === null) return null;
  const parsed = parseDataUrlImage(chosen.dataUrl);
  if (parsed === null) return null;
  return materializeImageBytes(parsed.bytes, chosen.mediaType || parsed.mime, attachmentsDir, name);
}

/**
 * 从本轮唤醒事件及附加 `image/attached` 事件中提取全部有效图片，
 * 并物化为带真实扩展名的本地文件至 `<dataDir>/agy-runtime/attachments/`。
 */
export function materializeTurnImages(options: MaterializeTurnImagesOptions): AgyImageAttachment[] {
  const maxImages = options.maxImages !== undefined && options.maxImages > 0
    ? Math.floor(options.maxImages)
    : DEFAULT_MAX_IMAGES;
  const attachmentsDir = agyAttachmentsDirOf(options.dataDir);
  const uploadsRoot = join(resolve(options.dataDir), 'media', 'uploads');
  const events: AppEvent[] = [...options.wakeEvents, ...(options.extraEvents ?? [])];

  const out: AgyImageAttachment[] = [];
  const seenPaths = new Set<string>();
  const pushUnique = (img: AgyImageAttachment | null): void => {
    if (img === null || seenPaths.has(img.path)) return;
    seenPaths.add(img.path);
    out.push(img);
  };

  for (const ev of events) {
    if (out.length >= maxImages) break;

    if (ev.type === 'wake/manual') {
      for (const att of ev.data.attachments ?? []) {
        if (out.length >= maxImages) break;
        if (att.kind !== 'image' && !isImageAttachment({ type: att.type })) continue;
        if (typeof att.localPath !== 'string' || att.localPath.trim() === '') continue;
        if (!contextImageMimeAllowed(att.type)) continue;

        let materialized: AgyImageAttachment | null = null;
        if (options.loadImage !== undefined && options.loadImage !== null) {
          const ref: RenderImageRef = {
            source: 'upload',
            key: att.localPath,
            mime: att.type,
            ...(att.name === '' ? {} : { name: att.name }),
          };
          materialized = materializeFromChosen(options.loadImage(ref), attachmentsDir, att.name);
        }
        if (materialized === null) {
          const safePath = safeInsideRoot(att.localPath, uploadsRoot);
          if (safePath !== null && existsSync(safePath)) {
            try {
              const bytes = readFileSync(safePath);
              materialized = materializeImageBytes(bytes, att.type, attachmentsDir, att.name || basename(safePath));
            } catch {
              materialized = null;
            }
          }
        }
        pushUnique(materialized);
      }
      continue;
    }

    if (ev.type === 'wake/channel') {
      for (const att of ev.data.attachments ?? []) {
        if (out.length >= maxImages) break;
        if (typeof att.url !== 'string' || att.url.trim() === '') continue;
        if (!isImageAttachment(att)) continue;
        if (!contextImageAdmission({ url: att.url, mime: att.type }).admitted) continue;
        if (options.loadImage === undefined || options.loadImage === null) continue;

        const ref: RenderImageRef = {
          source: 'remote',
          key: att.url,
          mime: att.type,
          ...(att.name === undefined ? {} : { name: att.name }),
        };
        const materialized = materializeFromChosen(options.loadImage(ref), attachmentsDir, att.name);
        pushUnique(materialized);
      }
      continue;
    }

    if (ev.type === 'image/attached') {
      if (!contextImageMimeAllowed(ev.data.mime)) continue;
      let materialized: AgyImageAttachment | null = null;
      if (options.loadImage !== undefined && options.loadImage !== null) {
        const ref: RenderImageRef = {
          source: 'file',
          key: ev.data.key,
          mime: ev.data.mime,
          ...(ev.data.name === undefined ? {} : { name: ev.data.name }),
        };
        materialized = materializeFromChosen(options.loadImage(ref), attachmentsDir, ev.data.name);
      }
      if (materialized === null && options.workspaceRoot !== undefined) {
        const cand = resolve(options.workspaceRoot, ev.data.key);
        const safePath = safeInsideRoot(cand, options.workspaceRoot);
        if (safePath !== null && existsSync(safePath)) {
          try {
            const bytes = readFileSync(safePath);
            materialized = materializeImageBytes(bytes, ev.data.mime, attachmentsDir, ev.data.name || basename(safePath));
          } catch {
            materialized = null;
          }
        }
      }
      pushUnique(materialized);
    }
  }

  return out;
}

/**
 * 扁平化 `DsInputItem[]` 为文本提示词，同时提取所有 `input_image` 载荷并物化为本地文件。
 * 供 `AgyDsClientAdapter.generate()` 与 `stream()` 使用，支持 light/heavy 双车道多模态 VLM。
 */
export function extractAndMaterializeDsInputImages(
  input: string | DsInputItem[],
  dataDir: string,
  maxImages = DEFAULT_MAX_IMAGES,
): { text: string; images: AgyImageAttachment[] } {
  if (typeof input === 'string') {
    return { text: input, images: [] };
  }

  const attachmentsDir = agyAttachmentsDirOf(dataDir);
  const lines: string[] = [];
  const images: AgyImageAttachment[] = [];
  const seenPaths = new Set<string>();

  for (const item of input) {
    if (item.type === 'function_call') {
      lines.push(`[tool_call ${item.name}] ${item.arguments}`);
      continue;
    }
    if (item.type === 'function_call_output') {
      lines.push(`[tool_result ${item.call_id}] ${item.output}`);
      continue;
    }
    if (item.type === 'reasoning') {
      continue;
    }

    const msg = item as { role?: string; content?: unknown };
    const role = typeof msg.role === 'string' ? msg.role : 'user';
    if (typeof msg.content === 'string') {
      lines.push(`[${role}]\n${msg.content}`);
    } else if (Array.isArray(msg.content)) {
      const parts: string[] = [];
      for (const part of msg.content) {
        if (part === null || typeof part !== 'object') continue;
        const p = part as Record<string, unknown>;
        if (typeof p['text'] === 'string') {
          parts.push(p['text']);
        } else if (p['type'] === 'input_image') {
          const rawUrl = typeof p['image_url'] === 'string' ? p['image_url'] : '';
          let materialized: AgyImageAttachment | null = null;
          if (rawUrl !== '' && images.length < maxImages) {
            const parsed = parseDataUrlImage(rawUrl);
            if (parsed !== null) {
              materialized = materializeImageBytes(parsed.bytes, parsed.mime, attachmentsDir);
            }
          }
          if (materialized !== null) {
            if (!seenPaths.has(materialized.path)) {
              seenPaths.add(materialized.path);
              images.push(materialized);
            }
            const idx = images.findIndex((x) => x.path === materialized!.path) + 1;
            parts.push(`[附件图片 #${idx}: ${basename(materialized.path)} (${materialized.mime})]`);
          } else {
            parts.push('[附件图片：未能解码或超出上限]');
          }
        }
      }
      if (parts.length > 0) lines.push(`[${role}]\n${parts.join('\n')}`);
    }
  }

  return { text: lines.join('\n\n'), images };
}

/** 构造标准化 `[本轮本地可读图片附件]` 文本块（与 `agy_cli.py` 约定一致） */
export function formatCliImageAttachmentBlock(images: readonly AgyImageAttachment[]): string {
  if (images.length === 0) return '';
  const rows = images.map((img, i) => {
    const label = img.name ? ` · 原名=${img.name}` : '';
    return `${i + 1}. \`${img.path}\` (${img.mime}${label})`;
  });
  return [
    '[本轮本地可读图片附件]',
    '以下图片已物化到本机可读目录，请直接调用 `read_file` 工具读取对应路径查看图像内容：',
    ...rows,
  ].join('\n');
}

// 保留内部辅助避免未使用检查告警（导出供测试使用）
export { isInsideRoot as _isInsideRootForTest, safeInsideRoot as _safeInsideRootForTest };
