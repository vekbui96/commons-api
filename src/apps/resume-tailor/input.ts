/**
 * Small input-validation helpers shared by model.ts and structure.ts. Pure.
 * They throw InputError; model.ts turns it into the 400/413 answer with `field` and `max`.
 */

export class InputError extends Error {
  constructor(
    readonly status: 400 | 413,
    readonly code: string,
    readonly field?: string,
    readonly max?: number,
  ) {
    super(code);
  }
}

export const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Removes control characters except tab and newline; normalises line ends. */
export function cleanText(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}

export function str(v: unknown, field: string, max: number, { min = 0, optional = false } = {}): string {
  if (v === undefined || v === null) {
    if (optional) return "";
    throw new InputError(400, "bad_request", field);
  }
  if (typeof v !== "string") throw new InputError(400, "bad_request", field);
  const s = cleanText(v).trim();
  if (s.length > max) throw new InputError(413, "input_too_large", field, max);
  if (s.length < min) throw new InputError(400, "bad_request", field);
  return s;
}

export function strList(v: unknown, field: string, maxItems: number, maxLen: number): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new InputError(400, "bad_request", field);
  if (v.length > maxItems) throw new InputError(413, "input_too_large", field, maxItems);
  return v.map((x, i) => str(x, `${field}[${i}]`, maxLen, { min: 1 }));
}

/** An array field: undefined is empty, anything else must be an array of at most `max`. */
export function arr(v: unknown, field: string, max: number): unknown[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new InputError(400, "bad_request", field);
  if (v.length > max) throw new InputError(413, "input_too_large", field, max);
  return v;
}
