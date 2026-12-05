import { describe, expect, it } from "vitest";
import {
  checkValues,
  guardScript,
  isDefault,
  parseParams,
  parseRangeComment,
  scadLiteral,
  toDefines,
} from "./scad";

const SAMPLE = `// A synthetic test model.
/* [Size] */
// Box width (mm)
width = 40; // [10:100]
// Depth
depth = 30; // [10:5:80] mm
height = 12.5; // [50]
/* [Options] */
// Rounded corners
rounded = true;
// Lid style
lid = "snap"; // [snap:Snap fit, slide:Sliding, none:No lid]
holes = 2; // [0, 2, 4]
label = "Box";
/* [Hidden] */
$fn = 48;
wall = 2;
module body() { cube([width, depth, height]); }
after_module = 5;
body();
`;

describe("guardScript", () => {
  it("accepts plain geometry and the words in comments or strings", () => {
    expect(guardScript("cube(10);")).toEqual({ ok: true });
    expect(guardScript('// include <x.scad>\n/* use <y> */\necho("import surface");\ncube(1);')).toEqual({
      ok: true,
    });
    expect(guardScript("included = 1; user = 2; importer = 3; file_count = 1; cube(included);")).toEqual({
      ok: true,
    });
    expect(guardScript("if (file == 1) cube(1);")).toEqual({ ok: true });
  });

  it("refuses statements that read files, in any spacing", () => {
    for (const [script, stmt] of [
      ["include <MCAD/boxes.scad>\ncube(1);", "include"],
      ["  use\t<lib.scad>;", "use"],
      ['import("x.stl");', "import"],
      ['surface(file = "h.dat");', "surface"],
      ['linear_extrude(1) import_dxf("a.dxf");', "import_dxf"],
      ['x = dxf_dim(file="a.dxf", name="w");', "dxf_dim"],
      ['m = foo(file = "a");', "file="],
      ["cube(1);\ninclude<x>", "include"],
    ] as const) {
      expect(guardScript(script)).toEqual({ ok: false, error: "script_forbidden", statement: stmt });
    }
  });

  it("refuses empty, oversized and untokenizable scripts", () => {
    expect(guardScript("   \n")).toMatchObject({ ok: false, error: "script_empty" });
    expect(guardScript(`cube(1);${" ".repeat(100_001)}`)).toMatchObject({
      ok: false,
      error: "script_too_long",
    });
    expect(guardScript('echo("open string);')).toMatchObject({ ok: false, error: "script_invalid" });
    expect(guardScript("/* never closed")).toMatchObject({ ok: false, error: "script_invalid" });
  });
});

describe("parseRangeComment", () => {
  it("reads ranges, steps, max-only and option lists with units", () => {
    expect(parseRangeComment("[10:100]")).toMatchObject({ min: 10, max: 100, step: null, options: null });
    expect(parseRangeComment("[10:5:80] mm")).toMatchObject({ min: 10, step: 5, max: 80, unit: "mm" });
    expect(parseRangeComment("[50]")).toMatchObject({ min: 0, max: 50 });
    expect(parseRangeComment("[0, 2, 4]")?.options).toEqual([
      { value: 0, label: "0" },
      { value: 2, label: "2" },
      { value: 4, label: "4" },
    ]);
    expect(parseRangeComment("[a:Alpha, b:Beta]")?.options).toEqual([
      { value: "a", label: "Alpha" },
      { value: "b", label: "Beta" },
    ]);
    expect(parseRangeComment("just a note")).toBeNull();
  });
});

describe("parseParams", () => {
  const params = parseParams(SAMPLE);
  const by = (n: string) => params.find((p) => p.name === n);

  it("takes top-level literal assignments before the first module, skipping $ vars and Hidden", () => {
    expect(params.map((p) => p.name)).toEqual([
      "width",
      "depth",
      "height",
      "rounded",
      "lid",
      "holes",
      "label",
    ]);
    expect(by("wall")).toBeUndefined();
    expect(by("after_module")).toBeUndefined();
  });

  it("reads types, ranges, units, labels and groups", () => {
    expect(by("width")).toMatchObject({
      type: "number",
      default: 40,
      min: 10,
      max: 100,
      unit: "mm",
      label: "Box width (mm)",
      group: "Size",
    });
    expect(by("depth")).toMatchObject({ min: 10, step: 5, max: 80, unit: "mm", label: "Depth" });
    expect(by("height")).toMatchObject({ default: 12.5, min: 0, max: 50 });
    expect(by("rounded")).toMatchObject({ type: "boolean", default: true, group: "Options" });
    expect(by("lid")).toMatchObject({ type: "choice", default: "snap" });
    expect(by("lid")?.options?.map((o) => o.value)).toEqual(["snap", "slide", "none"]);
    expect(by("holes")).toMatchObject({ type: "choice", default: 2 });
    expect(by("label")).toMatchObject({ type: "string", default: "Box", label: null });
  });

  it("widens a range that does not hold its own default, and reads negatives", () => {
    const [p] = parseParams("tilt = -15; // [0:90] deg\ncube(1);");
    expect(p).toMatchObject({ default: -15, min: -15, max: 90, unit: "deg" });
  });

  it("ignores expressions, nested assignments and broken scripts", () => {
    expect(parseParams("a = 2 * 3;\nb = [1, 2];\nif (true) { c = 4; }\ncube(a);")).toEqual([]);
    expect(parseParams('x = "never closed;')).toEqual([]);
  });
});

describe("slider values", () => {
  const params = parseParams(SAMPLE);

  it("fills defaults and accepts values in range", () => {
    const r = checkValues(params, { width: 55, rounded: false, lid: "none", holes: 4 });
    expect(r).toEqual({
      ok: true,
      values: { width: 55, depth: 30, height: 12.5, rounded: false, lid: "none", holes: 4, label: "Box" },
    });
  });

  it("refuses unknown names, wrong types, out-of-range numbers and bad strings", () => {
    expect(checkValues(params, { nope: 1 })).toEqual({ ok: false, error: "unknown_param", field: "nope" });
    expect(checkValues(params, { width: "55" })).toMatchObject({ error: "invalid_value", field: "width" });
    expect(checkValues(params, { width: 101 })).toMatchObject({ error: "invalid_value", field: "width" });
    expect(checkValues(params, { width: 9.99 })).toMatchObject({ error: "invalid_value", field: "width" });
    expect(checkValues(params, { width: Number.NaN })).toMatchObject({ error: "invalid_value" });
    expect(checkValues(params, { rounded: 1 })).toMatchObject({ error: "invalid_value", field: "rounded" });
    expect(checkValues(params, { lid: "hinge" })).toMatchObject({ error: "invalid_value", field: "lid" });
    expect(checkValues(params, { holes: 3 })).toMatchObject({ error: "invalid_value", field: "holes" });
    expect(checkValues(params, { label: 'a"; import("x' })).toMatchObject({
      error: "invalid_value",
      field: "label",
    });
    expect(checkValues(params, { label: "line\nbreak" })).toMatchObject({
      error: "invalid_value",
      field: "label",
    });
    expect(checkValues(params, [1])).toMatchObject({ error: "invalid_field", field: "values" });
  });

  it("turns non-default values into -D pairs with OpenSCAD literals", () => {
    const r = checkValues(params, { width: 55, rounded: false, label: "Lid A" });
    if (!r.ok) throw new Error("expected ok");
    expect(toDefines(params, r.values)).toEqual([
      { name: "width", value: "55" },
      { name: "rounded", value: "false" },
      { name: "label", value: '"Lid A"' },
    ]);
    expect(isDefault(params, r.values)).toBe(false);
    const d = checkValues(params, {});
    expect(d.ok && toDefines(params, d.values)).toEqual([]);
    expect(d.ok && isDefault(params, d.values)).toBe(true);
    expect(() => scadLiteral('x"y')).toThrow();
    expect(() => scadLiteral(Number.POSITIVE_INFINITY)).toThrow();
  });
});
