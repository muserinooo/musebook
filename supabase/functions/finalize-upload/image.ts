// Musebook image helpers — pure functions for finalize-upload.
// No I/O, no Deno.serve, no Supabase calls: unit-testable in
// isolation (see image_test.ts). Used by finalize-upload only.

import { scanContent } from "../_shared/mod.ts";

export type ImageType = "png" | "jpeg" | "webp" | "gif";
export type ImageInfo = { type: ImageType; width: number; height: number };

function u16be(b: Uint8Array, o: number): number {
  return (b[o] << 8) | b[o + 1];
}
function u16le(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8);
}
function u24le(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8) | (b[o + 2] << 16);
}
function u32be(b: Uint8Array, o: number): number {
  return (b[o] * 0x1000000) + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]);
}
function u32le(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] * 0x1000000);
}
function ascii(b: Uint8Array, o: number, len: number): string {
  return String.fromCharCode(...b.slice(o, o + len));
}

// Sniff the magic bytes and parse width/height from the headers.
// Returns null when the bytes are not a supported image.
export function sniffImage(bytes: Uint8Array): ImageInfo | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR at 12, width/height at 16/20.
  if (bytes.length >= 24 && bytes[0] === 0x89 && ascii(bytes, 1, 3) === "PNG" && ascii(bytes, 12, 4) === "IHDR") {
    return { type: "png", width: u32be(bytes, 16), height: u32be(bytes, 20) };
  }
  // JPEG: FF D8, then scan markers for a Start Of Frame segment.
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let pos = 2;
    while (pos + 9 < bytes.length) {
      if (bytes[pos] !== 0xff) return null;
      const marker = bytes[pos + 1];
      if (marker === 0xd9 || marker === 0xda) return null; // EOI / SOS: no SOF found
      const len = u16be(bytes, pos + 2);
      if (len < 2 || pos + 2 + len > bytes.length) return null;
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
        return { type: "jpeg", width: u16be(bytes, pos + 7), height: u16be(bytes, pos + 5) };
      }
      pos += 2 + len;
    }
    return null;
  }
  // GIF: "GIF87a" / "GIF89a", width/height little-endian u16 at 6/8.
  if (bytes.length >= 10 && ascii(bytes, 0, 3) === "GIF" && (ascii(bytes, 3, 3) === "87a" || ascii(bytes, 3, 3) === "89a")) {
    return { type: "gif", width: u16le(bytes, 6), height: u16le(bytes, 8) };
  }
  // WebP: RIFF....WEBP, then VP8X / VP8 / VP8L chunk at offset 12.
  if (bytes.length >= 30 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") {
    const chunk = ascii(bytes, 12, 4);
    if (chunk === "VP8X") {
      return { type: "webp", width: u24le(bytes, 24) + 1, height: u24le(bytes, 27) + 1 };
    }
    if (chunk === "VP8 " && ascii(bytes, 23, 3) === "\x9d\x01\x2a") {
      return { type: "webp", width: u16le(bytes, 26) & 0x3fff, height: u16le(bytes, 28) & 0x3fff };
    }
    if (chunk === "VP8L" && bytes[20] === 0x2f) {
      const v = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24);
      return { type: "webp", width: (v & 0x3fff) + 1, height: ((v >> 14) & 0x3fff) + 1 };
    }
    return null;
  }
  return null;
}

// Strip EXIF, XMP, and text metadata from image bytes, server-side,
// in pure TypeScript (no image decoder dependency). All other bytes
// are preserved exactly. GIF has no metadata chunks to strip and
// passes through unchanged. Malformed input is returned with the
// unparseable tail copied verbatim — never corrupted, never
// truncated; validation (sniffImage) already rejected non-images.
export function stripImage(bytes: Uint8Array, type: ImageType): Uint8Array {
  if (type === "jpeg") return stripJpeg(bytes);
  if (type === "png") return stripPng(bytes);
  if (type === "webp") return stripWebp(bytes);
  return bytes;
}

const JPEG_DROP_MARKERS = new Set([0xe1, 0xfe]); // APP1 (EXIF/XMP), COM

function stripJpeg(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 2 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return bytes;
  const out: number[] = [0xff, 0xd8];
  let pos = 2;
  while (pos + 1 < bytes.length) {
    if (bytes[pos] !== 0xff) break; // not a marker: copy the rest verbatim
    let m = pos + 1;
    while (m < bytes.length && bytes[m] === 0xff) m++; // skip 0xff fill bytes
    if (m >= bytes.length) break;
    const marker = bytes[m];
    if (marker === 0xd9) { // EOI: keep it and stop
      out.push(...bytes.slice(pos, m + 1));
      pos = m + 1;
      break;
    }
    if (marker === 0xda) { // SOS: scan data follows — copy everything verbatim
      out.push(...bytes.slice(pos));
      return new Uint8Array(out);
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { // standalone markers, no length
      out.push(...bytes.slice(pos, m + 1));
      pos = m + 1;
      continue;
    }
    if (m + 2 >= bytes.length) break;
    const len = u16be(bytes, m + 1);
    if (len < 2 || m + 1 + len > bytes.length) break; // malformed: copy the rest verbatim
    if (!JPEG_DROP_MARKERS.has(marker)) {
      out.push(...bytes.slice(pos, m + 1 + len));
    }
    pos = m + 1 + len;
  }
  if (pos < bytes.length) out.push(...bytes.slice(pos));
  return new Uint8Array(out);
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_DROP_CHUNKS = new Set(["eXIf", "iTXt", "tEXt", "zTXt"]);

function stripPng(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 8 || !PNG_SIGNATURE.every((v, i) => bytes[i] === v)) return bytes;
  const out: number[] = [...bytes.slice(0, 8)];
  let pos = 8;
  while (pos + 8 <= bytes.length) {
    const len = u32be(bytes, pos);
    const chunkType = ascii(bytes, pos + 4, 4);
    if (pos + 12 + len > bytes.length) break; // malformed: copy the rest verbatim
    if (!PNG_DROP_CHUNKS.has(chunkType)) {
      out.push(...bytes.slice(pos, pos + 12 + len));
    }
    pos += 12 + len;
  }
  if (pos < bytes.length) out.push(...bytes.slice(pos));
  return new Uint8Array(out);
}

const WEBP_DROP_CHUNKS = new Set(["EXIF", "XMP "]);

function stripWebp(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 12 || ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WEBP") return bytes;
  const out: number[] = [...bytes.slice(0, 12)];
  let pos = 12;
  while (pos + 8 <= bytes.length) {
    const chunkType = ascii(bytes, pos, 4);
    const size = u32le(bytes, pos + 4);
    const total = 8 + size + (size % 2); // chunks are padded to even size
    if (pos + total > bytes.length) break; // malformed: copy the rest verbatim
    if (!WEBP_DROP_CHUNKS.has(chunkType)) {
      out.push(...bytes.slice(pos, pos + total));
    }
    pos += total;
  }
  if (pos < bytes.length) out.push(...bytes.slice(pos));
  const stripped = new Uint8Array(out);
  // Fix the RIFF size: total file length minus the 8-byte RIFF header.
  const riffSize = stripped.length - 8;
  stripped[4] = riffSize & 0xff;
  stripped[5] = (riffSize >> 8) & 0xff;
  stripped[6] = (riffSize >> 16) & 0xff;
  stripped[7] = (riffSize >> 24) & 0xff;
  return stripped;
}

// Scan the image's text for secrets and personal data, using the same
// rules as the text scan in _shared (scanContent). Printable ASCII
// runs of 8+ chars are joined and scanned; run on the ORIGINAL bytes,
// before stripping, so a smuggled secret rejects the upload even
// though the strip would have removed it. Returns the hit reason, or
// null when clean.
export function scanImageText(bytes: Uint8Array): string | null {
  const runs: string[] = [];
  let run = "";
  for (const b of bytes) {
    if (b >= 0x20 && b <= 0x7e) {
      run += String.fromCharCode(b);
      if (run.length >= 4096) { runs.push(run); run = ""; }
    } else {
      if (run.length >= 8) runs.push(run);
      run = "";
    }
  }
  if (run.length >= 8) runs.push(run);
  if (runs.length === 0) return null;
  return scanContent(runs.join(" "));
}
