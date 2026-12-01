import assert from "node:assert/strict";
import test from "node:test";
import {
  AttachmentValidationError,
  probeImageMetadata,
  sanitizeAttachmentFilename,
} from "./image-probe.ts";

function makePngHeader(width: number, height: number): Uint8Array {
  const buf = Buffer.alloc(24);
  // PNG signature
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  // IHDR length = 13
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeGifHeader(width: number, height: number): Uint8Array {
  const buf = Buffer.alloc(10);
  buf.write("GIF89a", 0, "ascii");
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

function makeJpegHeader(width: number, height: number, sofMarker: 0xc0 | 0xc2): Uint8Array {
  // SOI + APP0 (length 4: 2 bytes len + 2 bytes payload) + SOF (length 11) + EOI
  const buf = Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
    0xff, sofMarker, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ]);
  return buf;
}

function makeWebpVp8(width: number, height: number): Uint8Array {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8 ", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  // 3-byte frame tag (keyframe bit0=0) + 3-byte start code 9d 01 2a
  buf[20] = 0x10;
  buf[21] = 0x00;
  buf[22] = 0x00;
  buf[23] = 0x9d;
  buf[24] = 0x01;
  buf[25] = 0x2a;
  buf.writeUInt16LE(width & 0x3fff, 26);
  buf.writeUInt16LE(height & 0x3fff, 28);
  return buf;
}

function makeWebpVp8L(width: number, height: number): Uint8Array {
  const buf = Buffer.alloc(25);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(17, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8L", 12, "ascii");
  buf.writeUInt32LE(5, 16);
  buf[20] = 0x2f; // signature
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  buf.writeUInt32LE(bits >>> 0, 21);
  return buf;
}

function makeWebpVp8X(width: number, height: number): Uint8Array {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8X", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  const w = width - 1;
  const h = height - 1;
  buf[24] = w & 0xff;
  buf[25] = (w >> 8) & 0xff;
  buf[26] = (w >> 16) & 0xff;
  buf[27] = h & 0xff;
  buf[28] = (h >> 8) & 0xff;
  buf[29] = (h >> 16) & 0xff;
  return buf;
}

test("probeImageMetadata 准确解析 PNG/JPEG(SOF0/SOF2)/WebP(VP8/VP8L/VP8X)/GIF89a 尺寸与类型", () => {
  assert.deepEqual(probeImageMetadata(makePngHeader(640, 480), "image/png"), {
    mediaType: "image/png",
    width: 640,
    height: 480,
  });
  assert.deepEqual(probeImageMetadata(makeGifHeader(32, 24), "image/gif"), {
    mediaType: "image/gif",
    width: 32,
    height: 24,
  });
  assert.deepEqual(probeImageMetadata(makeJpegHeader(800, 600, 0xc0), "image/jpeg"), {
    mediaType: "image/jpeg",
    width: 800,
    height: 600,
  });
  assert.deepEqual(probeImageMetadata(makeJpegHeader(1024, 768, 0xc2), "image/jpg"), {
    mediaType: "image/jpeg",
    width: 1024,
    height: 768,
  });
  assert.deepEqual(probeImageMetadata(makeWebpVp8(300, 200), "image/webp"), {
    mediaType: "image/webp",
    width: 300,
    height: 200,
  });
  assert.deepEqual(probeImageMetadata(makeWebpVp8L(128, 96)), {
    mediaType: "image/webp",
    width: 128,
    height: 96,
  });
  assert.deepEqual(probeImageMetadata(makeWebpVp8X(1920, 1080), "image/webp"), {
    mediaType: "image/webp",
    width: 1920,
    height: 1080,
  });
});

test("probeImageMetadata 拒绝 SVG、截断头与声明不符的伪造图片", () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>');
  assert.throws(() => probeImageMetadata(svg, "image/svg+xml"), AttachmentValidationError);
  assert.throws(() => probeImageMetadata(svg), AttachmentValidationError);

  const plainText = Buffer.from("not a png at all");
  assert.throws(() => probeImageMetadata(plainText, "image/png"), AttachmentValidationError);

  // 真实为 PNG 但声明为 image/jpeg
  assert.throws(() => probeImageMetadata(makePngHeader(10, 10), "image/jpeg"), AttachmentValidationError);

  // 截断 PNG 头
  assert.throws(() => probeImageMetadata(makePngHeader(10, 10).subarray(0, 12), "image/png"), AttachmentValidationError);
});

test("sanitizeAttachmentFilename 剥离路径前缀、控制字符并对非法值回退", () => {
  assert.equal(sanitizeAttachmentFilename("../dir/sub\\报告\u0000final.pdf", "file.bin"), "报告final.pdf");
  assert.equal(sanitizeAttachmentFilename("   ", "unnamed.bin"), "unnamed.bin");
  assert.equal(sanitizeAttachmentFilename("..", "unnamed.bin"), "unnamed.bin");
  assert.equal(sanitizeAttachmentFilename("中文截图.png", "image.png"), "中文截图.png");
});
