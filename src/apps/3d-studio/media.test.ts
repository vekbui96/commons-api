import { describe, expect, it } from "vitest";
import { cleanImage, sniff } from "./images";
import { bbox, encodePng, MeshError, parseStl, previews, toBinaryStl } from "./mesh";
import { cubeStl } from "./testkit";

/** A synthetic 4x3 PNG (solid grey), drawn by the same encoder the previews use. */
const png = () => encodePng(new Uint8Array(4 * 3 * 3).fill(128), 4, 3);

function chunk(type: string, data: Buffer) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, data, Buffer.alloc(4)]); // CRC is not checked by the cleaner
}

describe("cleanImage", () => {
  it("keeps a clean PNG and reads its size", () => {
    const out = cleanImage(png(), "image/png");
    expect(out).toMatchObject({ mimeType: "image/png", width: 4, height: 3 });
  });

  it("strips PNG text, EXIF and time chunks", () => {
    const base = png();
    const ihdrEnd = 8 + 12 + 13;
    const dirty = Buffer.concat([
      base.subarray(0, ihdrEnd),
      chunk("tEXt", Buffer.from("Comment\0synthetic", "latin1")),
      chunk("eXIf", Buffer.from("MM\0*synthetic", "latin1")),
      chunk("tIME", Buffer.alloc(7)),
      base.subarray(ihdrEnd),
    ]);
    const out = cleanImage(dirty, "image/png");
    expect(out?.bytes.equals(base)).toBe(true);
  });

  it("strips JPEG APP1 and comments but keeps APP0", () => {
    const seg = (marker: number, data: Buffer) => {
      const h = Buffer.from([0xff, marker, 0, 0]);
      h.writeUInt16BE(data.length + 2, 2);
      return Buffer.concat([h, data]);
    };
    const sof = Buffer.from([8, 0, 3, 0, 4, 1, 1, 0x11, 0]); // 4x3, one component
    const app0 = seg(0xe0, Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "latin1"));
    const jpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      app0,
      seg(0xe1, Buffer.from("Exif\0\0synthetic", "latin1")),
      seg(0xfe, Buffer.from("synthetic comment", "latin1")),
      seg(0xc0, sof),
      seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])),
      Buffer.from([0x12, 0x34, 0xff, 0xd9]),
    ]);
    const out = cleanImage(jpeg, "image/jpeg");
    expect(out).toMatchObject({ width: 4, height: 3 });
    expect(out!.bytes.includes(Buffer.from("Exif"))).toBe(false);
    expect(out!.bytes.includes(Buffer.from("synthetic comment"))).toBe(false);
    expect(out!.bytes.includes(Buffer.from("JFIF"))).toBe(true);
  });

  it("refuses bytes that are not the declared type", () => {
    expect(sniff(Buffer.from("not an image"))).toBeNull();
    expect(cleanImage(png(), "image/jpeg")).toBeNull();
    expect(cleanImage(Buffer.from("not an image"), "image/png")).toBeNull();
    expect(cleanImage(png().subarray(0, 30), "image/png")).toBeNull();
  });
});

describe("mesh", () => {
  it("parses ASCII and binary STL and measures the box", () => {
    const mesh = parseStl(Buffer.from(cubeStl(20)));
    expect(mesh.count).toBe(12);
    expect(bbox(mesh)).toMatchObject({ min: [0, 0, 0], max: [20, 20, 20], size: [20, 20, 20] });
    const bin = toBinaryStl(mesh);
    expect(bin.length).toBe(84 + 12 * 50);
    expect(parseStl(bin).count).toBe(12);
  });

  it("refuses empty or broken STL", () => {
    expect(() => parseStl(Buffer.from("solid x\nendsolid x\n"))).toThrow(MeshError);
    expect(() => parseStl(Buffer.from("garbage"))).toThrow(MeshError);
  });

  it("draws the four previews and the sheet as PNGs", () => {
    const pv = previews(parseStl(Buffer.from(cubeStl())));
    for (const name of ["iso", "front", "side", "top"] as const) {
      expect(cleanImage(pv[name], "image/png")).toMatchObject({ width: 640, height: 480 });
    }
    expect(cleanImage(pv.sheet, "image/png")).toMatchObject({ width: 1280, height: 960 });
    // The cube is drawn: the iso view is not one flat colour.
    expect(pv.iso.length).toBeGreaterThan(2000);
  });
});
