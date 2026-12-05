/**
 * Meshes from the renderer: OpenSCAD writes an STL (ASCII); here it becomes a binary STL for the
 * download, its bounding box, and four shaded preview PNGs (iso, front, side, top) plus a 2x2
 * sheet of them for the review step. Previews are drawn in software (orthographic, z-buffer,
 * flat shading): server-pc has no OpenGL that OpenSCAD's own PNG export can use in a service
 * session, and this keeps them identical everywhere.
 */
import { crc32, deflateSync } from "node:zlib";

export type Vec3 = [number, number, number];
/** Triangles as a flat array: 9 numbers (3 vertices) each. */
export interface Mesh {
  tris: Float32Array;
  count: number;
}
export interface BBox {
  min: Vec3;
  max: Vec3;
  size: Vec3;
}

export const MAX_TRIANGLES = 3_000_000;

export class MeshError extends Error {
  constructor(readonly code: "empty_geometry" | "invalid_stl" | "too_many_triangles") {
    super(code);
  }
}

function isAscii(buf: Buffer): boolean {
  if (buf.length < 84) return true;
  if (buf.toString("latin1", 0, 5).toLowerCase() !== "solid") return false;
  const count = buf.readUInt32LE(80);
  // A binary STL whose header happens to start with "solid": its size matches the count exactly.
  return 84 + count * 50 !== buf.length;
}

/** Parses an ASCII or binary STL. Throws MeshError on garbage, an empty mesh or too many triangles. */
export function parseStl(buf: Buffer): Mesh {
  if (isAscii(buf)) {
    const text = buf.toString("latin1");
    const re = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/g;
    const nums: number[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const x = Number(m[1]);
      const y = Number(m[2]);
      const z = Number(m[3]);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z))
        throw new MeshError("invalid_stl");
      nums.push(x, y, z);
      if (nums.length > MAX_TRIANGLES * 9) throw new MeshError("too_many_triangles");
    }
    if (nums.length % 9 !== 0) throw new MeshError("invalid_stl");
    if (nums.length === 0) throw new MeshError("empty_geometry");
    return { tris: Float32Array.from(nums), count: nums.length / 9 };
  }
  const count = buf.readUInt32LE(80);
  if (84 + count * 50 > buf.length) throw new MeshError("invalid_stl");
  if (count > MAX_TRIANGLES) throw new MeshError("too_many_triangles");
  if (count === 0) throw new MeshError("empty_geometry");
  const tris = new Float32Array(count * 9);
  for (let i = 0; i < count; i++) {
    const base = 84 + i * 50 + 12;
    for (let j = 0; j < 9; j++) tris[i * 9 + j] = buf.readFloatLE(base + j * 4);
  }
  return { tris, count };
}

function normalOf(t: Float32Array, i: number): Vec3 {
  const o = i * 9;
  const ux = t[o + 3]! - t[o]!;
  const uy = t[o + 4]! - t[o + 1]!;
  const uz = t[o + 5]! - t[o + 2]!;
  const vx = t[o + 6]! - t[o]!;
  const vy = t[o + 7]! - t[o + 1]!;
  const vz = t[o + 8]! - t[o + 2]!;
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  const len = Math.hypot(nx, ny, nz) || 1;
  return [nx / len, ny / len, nz / len];
}

/** A binary STL (normals recomputed from the vertices). */
export function toBinaryStl(mesh: Mesh): Buffer {
  const out = Buffer.alloc(84 + mesh.count * 50);
  out.write("Commons 3D studio (OpenSCAD)", 0, "latin1");
  out.writeUInt32LE(mesh.count, 80);
  for (let i = 0; i < mesh.count; i++) {
    const base = 84 + i * 50;
    const n = normalOf(mesh.tris, i);
    out.writeFloatLE(n[0], base);
    out.writeFloatLE(n[1], base + 4);
    out.writeFloatLE(n[2], base + 8);
    for (let j = 0; j < 9; j++) out.writeFloatLE(mesh.tris[i * 9 + j]!, base + 12 + j * 4);
  }
  return out;
}

export function bbox(mesh: Mesh): BBox {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  const t = mesh.tris;
  for (let i = 0; i < t.length; i += 3) {
    for (let a = 0; a < 3; a++) {
      const v = t[i + a]!;
      if (v < min[a]!) min[a] = v;
      if (v > max[a]!) max[a] = v;
    }
  }
  const r = (x: number) => Math.round(x * 1000) / 1000;
  return {
    min: [r(min[0]), r(min[1]), r(min[2])],
    max: [r(max[0]), r(max[1]), r(max[2])],
    size: [r(max[0] - min[0]), r(max[1] - min[1]), r(max[2] - min[2])],
  };
}

// ---------------------------------------------------------------------------------- previews

export type View = "iso" | "front" | "side" | "top";
export const VIEWS: readonly View[] = ["iso", "front", "side", "top"];

/** Camera basis per view: right, up, and toward-the-viewer, in model coordinates (Z up). */
const BASIS: Record<View, { right: Vec3; up: Vec3; toward: Vec3 }> = (() => {
  const norm = (v: Vec3): Vec3 => {
    const l = Math.hypot(v[0], v[1], v[2]);
    return [v[0] / l, v[1] / l, v[2] / l];
  };
  const cross = (a: Vec3, b: Vec3): Vec3 => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
  const look = (toward: Vec3, worldUp: Vec3) => {
    const t = norm(toward);
    const right = norm(cross(worldUp, t));
    const up = cross(t, right);
    return { right, up, toward: t };
  };
  return {
    iso: look([1, -1, 0.8], [0, 0, 1]),
    front: look([0, -1, 0], [0, 0, 1]),
    side: look([1, 0, 0], [0, 0, 1]),
    top: look([0, 0, 1], [0, 1, 0]),
  };
})();

const BG = [243, 244, 246];
const BASE = [232, 176, 48];

/** Draws one view as RGB pixels (w*h*3), 2x supersampled. */
export function renderView(mesh: Mesh, view: View, w: number, h: number): Uint8Array {
  const S = 2;
  const W = w * S;
  const H = h * S;
  const { right, up, toward } = BASIS[view];
  const box = bbox(mesh);
  const c: Vec3 = [
    (box.min[0] + box.max[0]) / 2,
    (box.min[1] + box.max[1]) / 2,
    (box.min[2] + box.max[2]) / 2,
  ];
  const t = mesh.tris;
  // Projected extent, to fit the model with a margin.
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  const proj = new Float32Array(t.length);
  for (let i = 0; i < t.length; i += 3) {
    const x = t[i]! - c[0];
    const y = t[i + 1]! - c[1];
    const z = t[i + 2]! - c[2];
    const px = x * right[0] + y * right[1] + z * right[2];
    const py = x * up[0] + y * up[1] + z * up[2];
    const pz = x * toward[0] + y * toward[1] + z * toward[2];
    proj[i] = px;
    proj[i + 1] = py;
    proj[i + 2] = pz;
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (py > maxY) maxY = py;
  }
  const spanX = Math.max(maxX - minX, 1e-6);
  const spanY = Math.max(maxY - minY, 1e-6);
  const scale = 0.86 * Math.min(W / spanX, H / spanY);
  const ox = W / 2 - ((minX + maxX) / 2) * scale;
  const oy = H / 2 + ((minY + maxY) / 2) * scale;

  const color = new Uint8Array(W * H * 3);
  for (let p = 0; p < W * H; p++) {
    color[p * 3] = BG[0]!;
    color[p * 3 + 1] = BG[1]!;
    color[p * 3 + 2] = BG[2]!;
  }
  const depth = new Float32Array(W * H).fill(-Infinity);
  const light: Vec3 = (() => {
    const l: Vec3 = [
      toward[0] + 0.4 * up[0] - 0.3 * right[0],
      toward[1] + 0.4 * up[1] - 0.3 * right[1],
      toward[2] + 0.4 * up[2] - 0.3 * right[2],
    ];
    const n = Math.hypot(l[0], l[1], l[2]);
    return [l[0] / n, l[1] / n, l[2] / n];
  })();

  for (let i = 0; i < mesh.count; i++) {
    const o = i * 9;
    const x0 = ox + proj[o]! * scale;
    const y0 = oy - proj[o + 1]! * scale;
    const z0 = proj[o + 2]!;
    const x1 = ox + proj[o + 3]! * scale;
    const y1 = oy - proj[o + 4]! * scale;
    const z1 = proj[o + 5]!;
    const x2 = ox + proj[o + 6]! * scale;
    const y2 = oy - proj[o + 7]! * scale;
    const z2 = proj[o + 8]!;
    const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
    if (Math.abs(area) < 1e-9) continue;
    const n = normalOf(t, i);
    const lambert = Math.abs(n[0] * light[0] + n[1] * light[1] + n[2] * light[2]);
    const shade = 0.28 + 0.72 * lambert;
    const r = Math.min(255, Math.round(BASE[0]! * shade));
    const g = Math.min(255, Math.round(BASE[1]! * shade));
    const b = Math.min(255, Math.round(BASE[2]! * shade));
    const bx0 = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
    const bx1 = Math.min(W - 1, Math.ceil(Math.max(x0, x1, x2)));
    const by0 = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
    const by1 = Math.min(H - 1, Math.ceil(Math.max(y0, y1, y2)));
    for (let py = by0; py <= by1; py++) {
      const sy = py + 0.5;
      for (let px = bx0; px <= bx1; px++) {
        const sx = px + 0.5;
        const w0 = ((x1 - sx) * (y2 - sy) - (x2 - sx) * (y1 - sy)) / area;
        const w1 = ((x2 - sx) * (y0 - sy) - (x0 - sx) * (y2 - sy)) / area;
        const w2 = 1 - w0 - w1;
        if (w0 < -1e-6 || w1 < -1e-6 || w2 < -1e-6) continue;
        const z = w0 * z0 + w1 * z1 + w2 * z2;
        const idx = py * W + px;
        if (z <= depth[idx]!) continue;
        depth[idx] = z;
        color[idx * 3] = r;
        color[idx * 3 + 1] = g;
        color[idx * 3 + 2] = b;
      }
    }
  }
  // Downsample 2x2 -> 1.
  const outPx = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let ch = 0; ch < 3; ch++) {
        const a = (y * S * W + x * S) * 3 + ch;
        const sum = color[a]! + color[a + 3]! + color[a + W * 3]! + color[a + W * 3 + 3]!;
        outPx[(y * w + x) * 3 + ch] = Math.round(sum / 4);
      }
  return outPx;
}

/** An 8-bit RGB PNG. */
export function encodePng(rgb: Uint8Array, w: number, h: number): Buffer {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    Buffer.from(rgb.buffer, rgb.byteOffset + y * w * 3, w * 3).copy(raw, y * (w * 3 + 1) + 1);
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 6 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

export const PREVIEW_W = 640;
export const PREVIEW_H = 480;

/** The four views and the 2x2 sheet (iso, front / side, top), as PNGs. */
export function previews(mesh: Mesh): Record<View | "sheet", Buffer> {
  const w = PREVIEW_W;
  const h = PREVIEW_H;
  const px: Record<View, Uint8Array> = {
    iso: renderView(mesh, "iso", w, h),
    front: renderView(mesh, "front", w, h),
    side: renderView(mesh, "side", w, h),
    top: renderView(mesh, "top", w, h),
  };
  const sheet = new Uint8Array(w * 2 * h * 2 * 3);
  VIEWS.forEach((v, k) => {
    const ox = (k % 2) * w;
    const oy = Math.floor(k / 2) * h;
    for (let y = 0; y < h; y++)
      sheet.set(px[v].subarray(y * w * 3, (y + 1) * w * 3), ((oy + y) * w * 2 + ox) * 3);
  });
  // Thin divider lines between the four views.
  for (let y = 0; y < h * 2; y++) for (const x of [w - 1, w]) sheet.set([180, 180, 186], (y * w * 2 + x) * 3);
  for (let x = 0; x < w * 2; x++) for (const y of [h - 1, h]) sheet.set([180, 180, 186], (y * w * 2 + x) * 3);
  return {
    iso: encodePng(px.iso, w, h),
    front: encodePng(px.front, w, h),
    side: encodePng(px.side, w, h),
    top: encodePng(px.top, w, h),
    sheet: encodePng(sheet, w * 2, h * 2),
  };
}
