/**
 * Uploaded pictures (sketches, photos, screenshots): the bytes must really be PNG, JPEG or WebP, and
 * their metadata goes before they are stored or sent anywhere. Removed: PNG text/EXIF/time chunks,
 * JPEG APP1 (EXIF, XMP) and other APPn/COM segments (APP0, Adobe APP14 and ICC APP2 stay: they only
 * describe pixels), WebP EXIF/XMP chunks (and their VP8X flags). Pure byte work, no decoder.
 */
export type ImageType = "image/png" | "image/jpeg" | "image/webp";
export const IMAGE_TYPES: readonly ImageType[] = ["image/png", "image/jpeg", "image/webp"];

export interface CleanImage {
  mimeType: ImageType;
  bytes: Buffer;
  width: number;
  height: number;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function sniff(buf: Buffer): ImageType | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG)) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP")
    return "image/webp";
  return null;
}

const PNG_DROP = new Set(["tEXt", "zTXt", "iTXt", "eXIf", "tIME"]);

function cleanPng(buf: Buffer): CleanImage | null {
  const parts: Buffer[] = [PNG_SIG];
  let off = 8;
  let width = 0;
  let height = 0;
  let sawEnd = false;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("latin1", off + 4, off + 8);
    const end = off + 12 + len;
    if (len > 0x7fffffff || end > buf.length || !/^[A-Za-z]{4}$/.test(type)) return null;
    if (type === "IHDR") {
      if (len < 8) return null;
      width = buf.readUInt32BE(off + 8);
      height = buf.readUInt32BE(off + 12);
    }
    if (!PNG_DROP.has(type)) parts.push(buf.subarray(off, end));
    off = end;
    if (type === "IEND") {
      sawEnd = true;
      break;
    }
  }
  if (!sawEnd || !width || !height) return null;
  return { mimeType: "image/png", bytes: Buffer.concat(parts), width, height };
}

const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const JPEG_KEEP_APP = new Set([0xe0, 0xe2, 0xee]);

function cleanJpeg(buf: Buffer): CleanImage | null {
  const parts: Buffer[] = [buf.subarray(0, 2)];
  let off = 2;
  let width = 0;
  let height = 0;
  while (off + 4 <= buf.length) {
    if (buf[off] !== 0xff) return null;
    const marker = buf[off + 1]!;
    if (marker === 0xff) {
      off++; // fill byte
      continue;
    }
    if (marker === 0xd9) {
      parts.push(buf.subarray(off, off + 2));
      break;
    }
    if (marker >= 0xd0 && marker <= 0xd7) return null; // restart markers only appear after SOS
    const len = buf.readUInt16BE(off + 2);
    const end = off + 2 + len;
    if (len < 2 || end > buf.length) return null;
    if (SOF.has(marker)) {
      if (len < 7) return null;
      height = buf.readUInt16BE(off + 5);
      width = buf.readUInt16BE(off + 7);
    }
    const isApp = marker >= 0xe0 && marker <= 0xef;
    const drop = (isApp && !JPEG_KEEP_APP.has(marker)) || marker === 0xfe;
    if (marker === 0xda) {
      // Start of scan: the entropy-coded data and everything after it go through unchanged.
      parts.push(buf.subarray(off));
      off = buf.length;
      break;
    }
    if (!drop) parts.push(buf.subarray(off, end));
    off = end;
  }
  if (!width || !height) return null;
  return { mimeType: "image/jpeg", bytes: Buffer.concat(parts), width, height };
}

function cleanWebp(buf: Buffer): CleanImage | null {
  const riffSize = buf.readUInt32LE(4);
  if (riffSize + 8 > buf.length || riffSize < 4) return null;
  const chunks: Buffer[] = [];
  let off = 12;
  let width = 0;
  let height = 0;
  const limit = 8 + riffSize;
  while (off + 8 <= limit) {
    const fourcc = buf.toString("latin1", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const padded = size + (size & 1);
    const end = off + 8 + padded;
    if (end > limit + 1) return null;
    const data = buf.subarray(off + 8, off + 8 + size);
    if (fourcc === "VP8X" && size >= 10) {
      width = 1 + data.readUIntLE(4, 3);
      height = 1 + data.readUIntLE(7, 3);
      const copy = Buffer.from(buf.subarray(off, Math.min(end, buf.length)));
      copy[8] = copy[8]! & ~0x0c; // clear the EXIF (0x08) and XMP (0x04) flags
      chunks.push(copy);
    } else if (fourcc === "EXIF" || fourcc === "XMP ") {
      // dropped
    } else {
      if (fourcc === "VP8 " && size >= 10 && !width) {
        if (data[3] !== 0x9d || data[4] !== 0x01 || data[5] !== 0x2a) return null;
        width = data.readUInt16LE(6) & 0x3fff;
        height = data.readUInt16LE(8) & 0x3fff;
      } else if (fourcc === "VP8L" && size >= 5 && !width) {
        if (data[0] !== 0x2f) return null;
        const bits = data.readUInt32LE(1);
        width = (bits & 0x3fff) + 1;
        height = ((bits >> 14) & 0x3fff) + 1;
      }
      chunks.push(buf.subarray(off, Math.min(end, buf.length)));
    }
    off = end;
  }
  if (!width || !height) return null;
  const body = Buffer.concat(chunks);
  const head = Buffer.alloc(12);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(body.length + 4, 4);
  head.write("WEBP", 8, "latin1");
  return { mimeType: "image/webp", bytes: Buffer.concat([head, body]), width, height };
}

/**
 * Checks the bytes are the declared type and strips metadata. null when they are not a
 * well-formed image of that type.
 */
export function cleanImage(buf: Buffer, declared: ImageType): CleanImage | null {
  if (sniff(buf) !== declared) return null;
  try {
    if (declared === "image/png") return cleanPng(buf);
    if (declared === "image/jpeg") return cleanJpeg(buf);
    return cleanWebp(buf);
  } catch {
    return null;
  }
}
