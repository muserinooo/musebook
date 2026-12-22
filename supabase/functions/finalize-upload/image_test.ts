// Unit tests for the pure image helpers in image.ts.
// No new dependencies: plain Deno.test with manual assertions.
// Minimal image headers are built as byte arrays in code — no
// binary blobs in the repo (AGENTS.md rule 4).

import { sniffImage, stripImage, scanImageText } from "./image.ts";

const enc = new TextEncoder();

function eq(actual: unknown, expected: unknown, label: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function eqBytes(a: Uint8Array, b: Uint8Array, label: string): void {
  if (a.length !== b.length) {
    throw new Error(`${label}: lengths differ (${a.length} vs ${b.length})`);
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) throw new Error(`${label}: byte ${i} differs (${a[i]} vs ${b[i]})`);
  }
}

function be16(n: number): Uint8Array {
  return new Uint8Array([(n >> 8) & 0xff, n & 0xff]);
}
function be32(n: number): Uint8Array {
  return new Uint8Array([(n >> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);
}
function le16(n: number): Uint8Array {
  return new Uint8Array([n & 0xff, (n >> 8) & 0xff]);
}
function le32(n: number): Uint8Array {
  return new Uint8Array([n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >> 24) & 0xff]);
}
function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

// Minimal PNG: signature + IHDR (w x h) + IEND. CRCs are zeros —
// sniff/strip do not verify them.
function png(w: number, h: number, extraChunks: Uint8Array[] = []): Uint8Array {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = concat(be32(13), enc.encode("IHDR"), be32(w), be32(h),
    new Uint8Array([8, 2, 0, 0, 0]), be32(0));
  const iend = concat(be32(0), enc.encode("IEND"), be32(0));
  return concat(sig, ihdr, ...extraChunks, iend);
}
function pngChunk(type: string, data: Uint8Array): Uint8Array {
  return concat(be32(data.length), enc.encode(type), data, be32(0));
}

// Minimal JPEG: SOI + APP0 + SOF0 (w x h) + SOS + fake scan data.
function jpeg(w: number, h: number, extraSegments: Uint8Array[] = []): Uint8Array {
  const soi = new Uint8Array([0xff, 0xd8]);
  const app0 = concat(new Uint8Array([0xff, 0xe0]), be16(16),
    enc.encode("JFIF\0"), new Uint8Array([1, 1, 0, 0, 1, 0, 1, 0, 0]));
  const sof0 = concat(new Uint8Array([0xff, 0xc0]), be16(17),
    new Uint8Array([8]), be16(h), be16(w), new Uint8Array([3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1]));
  const sos = concat(new Uint8Array([0xff, 0xda]), be16(8),
    new Uint8Array([1, 1, 0, 0, 63, 0]), new Uint8Array([0x11, 0x22, 0x33]),
    new Uint8Array([0xff, 0xd9]));
  return concat(soi, app0, ...extraSegments, sof0, sos);
}
function jpegSegment(marker: number, data: Uint8Array): Uint8Array {
  return concat(new Uint8Array([0xff, marker]), be16(data.length + 2), data);
}

// Minimal WebP (VP8X): RIFF + WEBP + VP8X chunk, then extra chunks.
function webp(w: number, h: number, extraChunks: Uint8Array[] = []): Uint8Array {
  const vp8xData = concat(new Uint8Array([0]), new Uint8Array([0, 0, 0]),
    new Uint8Array([(w - 1) & 0xff, ((w - 1) >> 8) & 0xff, ((w - 1) >> 16) & 0xff]),
    new Uint8Array([(h - 1) & 0xff, ((h - 1) >> 8) & 0xff, ((h - 1) >> 16) & 0xff]));
  const vp8x = concat(enc.encode("VP8X"), le32(10), vp8xData);
  const body = concat(enc.encode("WEBP"), vp8x, ...extraChunks);
  return concat(enc.encode("RIFF"), le32(body.length), body);
}
function webpChunk(type: string, data: Uint8Array): Uint8Array {
  const pad = data.length % 2 === 1 ? new Uint8Array([0]) : new Uint8Array([]);
  return concat(enc.encode(type), le32(data.length), data, pad);
}

Deno.test("sniffImage: PNG, JPEG, WebP, GIF", () => {
  eq(sniffImage(png(3, 2)), { type: "png", width: 3, height: 2 }, "png");
  eq(sniffImage(jpeg(4, 5)), { type: "jpeg", width: 4, height: 5 }, "jpeg");
  eq(sniffImage(webp(7, 9)), { type: "webp", width: 7, height: 9 }, "webp");
  eq(sniffImage(concat(enc.encode("GIF89a"), le16(10), le16(20), new Uint8Array([0, 0, 0]))),
    { type: "gif", width: 10, height: 20 }, "gif89a");
  eq(sniffImage(concat(enc.encode("GIF87a"), le16(1), le16(1), new Uint8Array([0, 0, 0]))),
    { type: "gif", width: 1, height: 1 }, "gif87a");
});

Deno.test("sniffImage: rejects non-images", () => {
  eq(sniffImage(enc.encode("this is not an image at all, just text")),
    null, "plain text");
  eq(sniffImage(enc.encode("<svg xmlns='http://www.w3.org/2000/svg'></svg>")),
    null, "svg text");
  eq(sniffImage(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])),
    null, "random bytes");
  eq(sniffImage(new Uint8Array([])), null, "empty");
});

Deno.test("stripImage: JPEG drops APP1 and COM, keeps the rest", () => {
  const app1 = jpegSegment(0xe1, concat(enc.encode("Exif\0\0"), new Uint8Array([1, 2, 3, 4])));
  const com = jpegSegment(0xfe, enc.encode("a comment"));
  const dirty = jpeg(4, 5, [app1, com]);
  const clean = jpeg(4, 5);
  eqBytes(stripImage(dirty, "jpeg"), clean, "jpeg strip");
  eqBytes(stripImage(clean, "jpeg"), clean, "clean jpeg unchanged");
});

Deno.test("stripImage: PNG drops text chunks, keeps the rest", () => {
  const text = pngChunk("tEXt", enc.encode("Comment\0hello"));
  const dirty = png(3, 2, [text]);
  const clean = png(3, 2);
  eqBytes(stripImage(dirty, "png"), clean, "png strip");
  eqBytes(stripImage(clean, "png"), clean, "clean png unchanged");
});

Deno.test("stripImage: WebP drops EXIF and fixes the RIFF size", () => {
  const exif = webpChunk("EXIF", enc.encode("Exif\0\0IIII"));
  const dirty = webp(7, 9, [exif]);
  const clean = webp(7, 9);
  eqBytes(stripImage(dirty, "webp"), clean, "webp strip");
  eqBytes(stripImage(clean, "webp"), clean, "clean webp unchanged");
});

Deno.test("stripImage: GIF passes through unchanged", () => {
  const gif = concat(enc.encode("GIF89a"), le16(10), le16(20), new Uint8Array([0, 0, 0]));
  eqBytes(stripImage(gif, "gif"), gif, "gif unchanged");
});

Deno.test("scanImageText: planted token is caught, clean bytes pass", () => {
  const token = pngChunk("tEXt", enc.encode("Key\0ghp_abcdefghij1234567890"));
  const dirty = png(3, 2, [token]);
  const hit = scanImageText(dirty);
  if (!hit || !hit.includes("GitHub token")) {
    throw new Error(`expected a GitHub token hit, got ${JSON.stringify(hit)}`);
  }
  eq(scanImageText(png(3, 2)), null, "clean png");
  eq(scanImageText(jpeg(4, 5)), null, "clean jpeg");
  eq(scanImageText(enc.encode("short")), null, "short runs ignored");
});
