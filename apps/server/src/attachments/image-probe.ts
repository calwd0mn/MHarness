import type { ImageMediaType } from "@mharness/session/contracts";

/** 图片魔数、格式声明或固有尺寸校验失败时抛出的错误。 */
export class AttachmentValidationError extends Error {
  readonly code: "attachment/invalid-image";

  constructor(message: string) {
    super(message);
    this.name = "AttachmentValidationError";
    this.code = "attachment/invalid-image";
  }
}

/** 从图片原始字节头解析出的真实媒体类型与固有像素尺寸。 */
export interface ImageMetadata {
  readonly mediaType: ImageMediaType;
  readonly width: number;
  readonly height: number;
}

const CONTROL_CHARS_GLOBAL = /[\u0000-\u001f\u007f]/g;
const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3,
  0xc5, 0xc6, 0xc7,
  0xc9, 0xca, 0xcb,
  0xcd, 0xce, 0xcf,
]);

function normalizeDeclaredImageType(raw: string): ImageMediaType | null {
  const mime = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime === "image/jpg") return "image/jpeg";
  if (mime === "image/png" || mime === "image/jpeg" || mime === "image/webp" || mime === "image/gif") {
    return mime;
  }
  return null;
}

function readUInt16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset]! << 8) | bytes[offset + 1]!) >>> 0;
}

function readUInt16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8)) >>> 0;
}

function readUInt32BE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! * 0x1000000) +
    ((bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!)
  ) >>> 0;
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(bytes[offset + i]!);
  }
  return out;
}

function parsePng(bytes: Uint8Array): ImageMetadata | null {
  if (bytes.byteLength < 8) return null;
  if (
    bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d || bytes[5] !== 0x0a || bytes[6] !== 0x1a || bytes[7] !== 0x0a
  ) {
    return null;
  }
  if (bytes.byteLength < 24 || asciiAt(bytes, 12, 4) !== "IHDR") {
    throw new AttachmentValidationError("PNG 文件头不完整或缺少 IHDR 块");
  }
  const width = readUInt32BE(bytes, 16);
  const height = readUInt32BE(bytes, 20);
  if (width <= 0 || height <= 0) {
    throw new AttachmentValidationError("PNG 固有尺寸无效");
  }
  return { mediaType: "image/png", width, height };
}

function parseGif(bytes: Uint8Array): ImageMetadata | null {
  if (bytes.byteLength < 6) return null;
  const sig = asciiAt(bytes, 0, 6);
  if (sig !== "GIF87a" && sig !== "GIF89a") return null;
  if (bytes.byteLength < 10) {
    throw new AttachmentValidationError("GIF 文件头不完整");
  }
  const width = readUInt16LE(bytes, 6);
  const height = readUInt16LE(bytes, 8);
  if (width <= 0 || height <= 0) {
    throw new AttachmentValidationError("GIF 固有尺寸无效");
  }
  return { mediaType: "image/gif", width, height };
}

function parseJpeg(bytes: Uint8Array): ImageMetadata | null {
  if (bytes.byteLength < 2 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 1 < bytes.byteLength) {
    // 跳过填充字节 0xFF
    while (offset < bytes.byteLength && bytes[offset] !== 0xff) offset++;
    while (offset < bytes.byteLength && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.byteLength) break;

    const marker = bytes[offset]!;
    offset++;

    // 无长度段（SOI/EOI/RST0-7/TEM）
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda) break;

    if (offset + 2 > bytes.byteLength) {
      throw new AttachmentValidationError("JPEG 段长度字段截断");
    }
    const segmentLength = readUInt16BE(bytes, offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.byteLength) {
      throw new AttachmentValidationError("JPEG 段长度无效或文件截断");
    }

    if (JPEG_SOF_MARKERS.has(marker)) {
      if (segmentLength < 7) {
        throw new AttachmentValidationError("JPEG SOF 段长度不足");
      }
      const height = readUInt16BE(bytes, offset + 3);
      const width = readUInt16BE(bytes, offset + 5);
      if (width <= 0 || height <= 0) {
        throw new AttachmentValidationError("JPEG 固有尺寸无效");
      }
      return { mediaType: "image/jpeg", width, height };
    }
    offset += segmentLength;
  }
  throw new AttachmentValidationError("JPEG 未包含有效的 SOF 尺寸段");
}

function parseWebp(bytes: Uint8Array): ImageMetadata | null {
  if (bytes.byteLength < 12) return null;
  if (asciiAt(bytes, 0, 4) !== "RIFF" || asciiAt(bytes, 8, 4) !== "WEBP") return null;
  if (bytes.byteLength < 20) {
    throw new AttachmentValidationError("WebP 块头不完整");
  }
  const chunkType = asciiAt(bytes, 12, 4);
  if (chunkType === "VP8 ") {
    if (bytes.byteLength < 30 || bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
      throw new AttachmentValidationError("WebP VP8 帧头无效或截断");
    }
    const width = readUInt16LE(bytes, 26) & 0x3fff;
    const height = readUInt16LE(bytes, 28) & 0x3fff;
    if (width <= 0 || height <= 0) {
      throw new AttachmentValidationError("WebP VP8 固有尺寸无效");
    }
    return { mediaType: "image/webp", width, height };
  }
  if (chunkType === "VP8L") {
    if (bytes.byteLength < 25 || bytes[20] !== 0x2f) {
      throw new AttachmentValidationError("WebP VP8L 帧头无效或截断");
    }
    const bits = (
      bytes[21]! |
      (bytes[22]! << 8) |
      (bytes[23]! << 16) |
      (bytes[24]! << 24)
    ) >>> 0;
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return { mediaType: "image/webp", width, height };
  }
  if (chunkType === "VP8X") {
    if (bytes.byteLength < 30) {
      throw new AttachmentValidationError("WebP VP8X 块头不完整");
    }
    const width = (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)) + 1;
    const height = (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) + 1;
    return { mediaType: "image/webp", width, height };
  }
  throw new AttachmentValidationError(`不支持的 WebP 子块类型: ${chunkType}`);
}

/**
 * 纯 JS 解析并校验图片原始字节头（支持 PNG/JPEG/WebP/GIF），显式拒绝 SVG 与伪造媒体类型。
 * @param bytes - 图片原始字节（完整文件或至少包含文件头与 SOF/IHDR/VP8 块的前缀）。
 * @param declaredMediaType - 可选的客户端声明 MIME；提供时必须与真实魔数解析结果一致。
 * @returns 核验后的真实 `mediaType` 及固有宽高像素。
 * @throws 当字节不是受支持图片格式、文件头截断损坏、或声明与真实类型不符时抛出 `AttachmentValidationError`。
 */
export function probeImageMetadata(bytes: Uint8Array, declaredMediaType?: string): ImageMetadata {
  if (declaredMediaType !== undefined) {
    const normalized = normalizeDeclaredImageType(declaredMediaType);
    if (!normalized) {
      throw new AttachmentValidationError(`不支持的图片媒体类型: ${declaredMediaType}`);
    }
  }

  const parsed = parsePng(bytes) ?? parseGif(bytes) ?? parseJpeg(bytes) ?? parseWebp(bytes);
  if (!parsed) {
    throw new AttachmentValidationError("文件内容不是受支持的 PNG/JPEG/WebP/GIF 图片");
  }

  if (declaredMediaType !== undefined) {
    const expected = normalizeDeclaredImageType(declaredMediaType);
    if (expected !== parsed.mediaType) {
      throw new AttachmentValidationError(`图片声明类型 (${declaredMediaType}) 与真实格式 (${parsed.mediaType}) 不一致`);
    }
  }

  return parsed;
}

/**
 * 净化客户端提交的附件文件名：剥离目录路径前缀与控制字符，避免路径穿越与显示异常。
 * @param raw - 原始文件名（可能含路径分隔符、控制字符或为空）。
 * @param fallback - 净化后为空或非法（如 `.` / `..`）时使用的默认文件名。
 * @returns 符合 `attachmentDisplayNameSchema` 的安全文件名。
 */
export function sanitizeAttachmentFilename(raw: string | undefined, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const segments = raw.split(/[\\/]+/);
  const base = segments.at(-1) ?? "";
  const cleaned = base.replace(CONTROL_CHARS_GLOBAL, "").trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return fallback;
  return cleaned.length > 255 ? cleaned.slice(0, 255) : cleaned;
}
