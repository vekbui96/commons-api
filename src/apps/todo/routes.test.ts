import { afterEach, describe, expect, it } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { DatabaseSync } from "node:sqlite";
import type { AppKv } from "../../core";
import { dayBefore, fromMask, isDay, isoWeekday, LIMITS, toMask } from "./model";
import { createTodoRouter, PRIVATE_ORIGIN } from "./routes";
import type { Item, Occurrence, Repeat } from "./store";

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

function memoryKv(): AppKv {
  const m = new Map<string, string>();
  return {
    get: <T>(k: string) => (m.has(k) ? (JSON.parse(m.get(k)!) as T) : undefined),
    set: (k, v) => void m.set(k, JSON.stringify(v)),
    delete: (k) => m.delete(k),
    keys: () => [...m.keys()].sort(),
  };
}

interface Answer {
  status: number;
  ok: boolean;
  error?: string;
  field?: string;
  max?: number;
  duplicate?: boolean;
  item: Item;
  repeat: Repeat;
  occurrence: Occurrence;
  open: Item[];
  done: Item[];
  leftover: Item[];
  repeats: (Occurrence & Repeat)[];
  ignored: string[];
}

// 2026-12-27 is a Sunday, 2026-12-28 a Monday.
const SAT = "2026-12-26";
const SUN = "2026-12-27";
const MON = "2026-12-28";
const TUE = "2026-12-29";
const WED = "2026-12-30";

async function setup() {
  const db = new DatabaseSync(":memory:");
  const kv = memoryKv();
  const logs: string[] = [];
  const clock = { now: new Date("2026-12-27T20:00:00.000Z") };
  const { router } = createTodoRouter({ db, kv, log: (m) => logs.push(m), now: () => clock.now });
  const app = express();
  app.use("/t", express.json({ limit: "1mb" }), router);
  const listener = app.listen(0, "127.0.0.1");
  servers.push(listener);
  await new Promise((resolve) => listener.once("listening", resolve));
  const { port } = listener.address() as AddressInfo;
  const call = async (method: string, path: string, body?: unknown, origin = PRIVATE_ORIGIN) => {
    const r = await fetch(`http://127.0.0.1:${port}/t${path}`, {
      method,
      headers: { Origin: origin, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect(r.headers.get("cache-control")).toBe("no-store");
    return { ...((await r.json()) as object), status: r.status } as Answer;
  };
  let seq = 0;
  const add = async (text: string, day: string) => {
    const r = await call("POST", "/items", { id: `item-${String(++seq).padStart(4, "0")}`, text, day });
    expect(r.status).toBe(201);
    return r.item.id;
  };
  const addRepeat = async (text: string, weekdays: number[], startDay: string, endDay?: string) => {
    const id = `repeat-${String(++seq).padStart(4, "0")}`;
    const r = await call("POST", "/repeats", { id, text, weekdays, startDay, endDay });
    expect(r.status).toBe(201);
    return id;
  };
  const view = (day: string, today = day) => call("GET", `/day/${day}?today=${today}`);
  const occ = async (day: string) =>
    (await view(day)).repeats.map((o) => `${o.text}${o.done ? " x" : ""}${o.due ? "" : " (not due)"}`);
  return { db, kv, logs, clock, call, add, addRepeat, view, occ };
}
const texts = (items: Item[]) => items.map((i) => i.text);

describe("days", () => {
  it("accepts real calendar dates only", () => {
    for (const d of ["2028-02-29", "2000-02-29", "2026-12-31", "2100-12-31"]) expect(isDay(d)).toBe(true);
    for (const d of [
      "2027-02-29",
      "2100-02-29",
      "2026-04-31",
      "2026-13-01",
      "2026-00-10",
      "2026-1-01",
      "1999-12-31",
      "2101-01-01",
      "2026-12-27T00:00",
      " 2026-12-27",
      "2026-12-27\n",
      20261227,
      null,
    ])
      expect(isDay(d)).toBe(false);
  });

  it("knows the weekday and the day before across month, year, leap and clock-change days", () => {
    expect([SAT, SUN, MON].map(isoWeekday)).toEqual([6, 7, 1]);
    expect(isoWeekday("2028-02-29")).toBe(2);
    expect(dayBefore("2028-03-01")).toBe("2028-02-29");
    expect(dayBefore("2027-03-01")).toBe("2027-02-28");
    expect(dayBefore("2027-01-01")).toBe("2026-12-31");
    expect(dayBefore("2027-03-15")).toBe("2027-03-14");
    expect(fromMask(toMask([7, 1, 3, 1]))).toEqual([1, 3, 7]);
  });
});

describe("items", () => {
  it("shows a day's own items and carries unfinished ones over only on the client's today", async () => {
    const t = await setup();
    await t.add("old B", "2026-12-20");
    await t.add("older A", "2025-12-31");
    await t.add("old C", "2026-12-20");
    await t.add("today", SUN);
    await t.add("tomorrow", MON);

    const today = await t.view(SUN);
    expect(texts(today.open)).toEqual(["today"]);
    expect(texts(today.leftover)).toEqual(["older A", "old B", "old C"]);
    expect(today.leftover.map((i) => i.day)).toEqual(["2025-12-31", "2026-12-20", "2026-12-20"]);
    // Another day than today: no leftovers. The past day still shows its own open items.
    expect((await t.view(MON, SUN)).leftover).toEqual([]);
    const past = await t.view("2026-12-20", SUN);
    expect(texts(past.open)).toEqual(["old B", "old C"]);
    expect(past.leftover).toEqual([]);
    // The day after, today's item is a leftover too. The server clock plays no part.
    expect(texts((await t.view(MON)).leftover)).toEqual(["older A", "old B", "old C", "today"]);
  });

  it("shows an item on the day it was ticked, and back on its planned day when unticked", async () => {
    const t = await setup();
    const id = await t.add("late", SAT);
    const ticked = await t.call("PATCH", `/items/${id}`, { done: true, today: SUN });
    expect(ticked.item).toMatchObject({ day: SAT, done: true, doneDay: SUN });
    expect(texts((await t.view(SUN)).done)).toEqual(["late"]);
    expect((await t.view(SUN)).leftover).toEqual([]);
    const planned = await t.view(SAT, SUN);
    expect([planned.open, planned.done]).toEqual([[], []]);

    // A repeated tick, even from a later day, keeps the first one.
    t.clock.now = new Date("2026-12-28T20:00:00.000Z");
    const again = await t.call("PATCH", `/items/${id}`, { done: true, today: MON });
    expect(again.item).toEqual(ticked.item);

    const open = await t.call("PATCH", `/items/${id}`, { done: false });
    expect(open.item).toMatchObject({ day: SAT, done: false, doneDay: null, doneAt: null });
    expect(texts((await t.view(SUN)).leftover)).toEqual(["late"]);
  });

  it("edits, moves to the end of another day and refuses to move a done item", async () => {
    const t = await setup();
    const id = await t.add("a", SUN);
    await t.add("b", MON);
    const moved = await t.call("PATCH", `/items/${id}`, { text: "  a\n2 ", day: MON });
    expect(moved.item).toMatchObject({ text: "a 2", day: MON });
    expect(texts((await t.view(MON)).open)).toEqual(["b", "a 2"]);
    // The same move again changes nothing.
    await t.call("PUT", `/day/${MON}/order`, { ids: [id] });
    await t.call("PATCH", `/items/${id}`, { day: MON });
    expect(texts((await t.view(MON)).open)).toEqual(["a 2", "b"]);

    await t.call("PATCH", `/items/${id}`, { done: true, today: SUN });
    expect(await t.call("PATCH", `/items/${id}`, { day: TUE })).toMatchObject({
      status: 409,
      error: "item_done",
    });
    const both = await t.call("PATCH", `/items/${id}`, { day: TUE, done: false });
    expect(both.item).toMatchObject({ day: TUE, done: false });
  });

  it("reorders a day, keeps the unnamed ones after and reports ids that aren't there", async () => {
    const t = await setup();
    const [a, , c] = [await t.add("a", SUN), await t.add("b", SUN), await t.add("c", SUN)];
    const other = await t.add("other day", MON);
    const r = await t.call("PUT", `/day/${SUN}/order`, { ids: [c, other, "unknown-id"] });
    expect(texts(r.open)).toEqual(["c", "a", "b"]);
    expect(r.ignored).toEqual([other, "unknown-id"]);
    expect(texts((await t.view(MON)).open)).toEqual(["other day"]);
    await t.add("d", SUN);
    expect(texts((await t.view(SUN)).open)).toEqual(["c", "a", "b", "d"]);
    expect((await t.call("PUT", `/day/${SUN}/order`, { ids: [a, a] })).field).toBe("ids");
  });

  it("creates once per id, also after a delete", async () => {
    const t = await setup();
    const body = { id: "3f0c6a52-8a53-4e0e-9a59-0d6f1b8f4b11", text: "once", day: SUN };
    const first = await t.call("POST", "/items", body);
    expect([first.status, first.duplicate]).toEqual([201, false]);
    const retry = await t.call("POST", "/items", { ...body, text: "changed" });
    expect([retry.status, retry.duplicate]).toEqual([200, true]);
    expect(retry.item).toEqual(first.item);
    await t.call("DELETE", `/items/${body.id}`);
    const late = await t.call("POST", "/items", body);
    expect(late.duplicate).toBe(true);
    expect(late.item.deletedAt).not.toBeNull();
    expect((await t.view(SUN)).open).toEqual([]);
  });

  it("deletes, restores in place and purges after 30 days", async () => {
    const t = await setup();
    const id = await t.add("a", SUN);
    await t.add("b", SUN);
    const gone = await t.call("DELETE", `/items/${id}`);
    expect(gone.item.deletedAt).toBe("2026-12-27T20:00:00.000Z");
    expect(texts((await t.view(SUN)).open)).toEqual(["b"]);
    expect((await t.view(MON)).leftover).toHaveLength(1);
    expect((await t.call("PATCH", `/items/${id}`, { text: "x" })).status).toBe(404);
    t.clock.now = new Date("2026-12-28T20:00:00.000Z");
    expect((await t.call("DELETE", `/items/${id}`)).item).toEqual(gone.item);
    expect((await t.call("POST", `/items/${id}/restore`)).item.deletedAt).toBeNull();
    expect((await t.call("POST", `/items/${id}/restore`)).status).toBe(200);
    expect(texts((await t.view(SUN)).open)).toEqual(["a", "b"]);

    await t.call("DELETE", `/items/${id}`);
    const rows = () => t.db.prepare("SELECT COUNT(*) AS n FROM todo_items").get();
    t.clock.now = new Date("2027-01-27T19:59:00.000Z");
    await t.add("c", SUN);
    expect(rows()).toEqual({ n: 3 });
    t.clock.now = new Date("2027-01-27T20:01:00.000Z");
    await t.view(SUN); // a read purges nothing
    expect(rows()).toEqual({ n: 3 });
    expect((await t.call("POST", `/items/${id}/restore`)).status).toBe(404);
    expect(rows()).toEqual({ n: 2 });
  });

  it("caps a day's open items but never an undo", async () => {
    const t = await setup();
    const ids: string[] = [];
    for (let i = 0; i < LIMITS.items; i++) ids.push(await t.add(`n${i}`, SUN));
    const more = { id: "one-too-many", text: "x", day: SUN };
    const full = { status: 409, error: "too_many_items", max: 200 };
    expect(await t.call("POST", "/items", more)).toMatchObject(full);
    const other = await t.add("elsewhere", MON);
    expect(await t.call("PATCH", `/items/${other}`, { day: SUN })).toMatchObject(full);
    await t.call("DELETE", `/items/${ids[0]}`);
    expect((await t.call("POST", "/items", more)).status).toBe(201);
    expect((await t.call("POST", `/items/${ids[0]}/restore`)).status).toBe(200);
  });
});

describe("repeats", () => {
  it("is due on its weekdays between start and end, and a missed one is never a leftover", async () => {
    const t = await setup();
    await t.addRepeat("weekdays", [1, 2, 3, 4, 5], MON);
    await t.addRepeat("daily", [1, 2, 3, 4, 5, 6, 7], SAT, MON);
    await t.addRepeat("sundays", [7], "2026-12-01");
    expect(await t.occ("2026-12-25")).toEqual([]);
    expect(await t.occ(SAT)).toEqual(["daily"]);
    expect(await t.occ(SUN)).toEqual(["daily", "sundays"]);
    expect(await t.occ(MON)).toEqual(["weekdays", "daily"]);
    expect(await t.occ(TUE)).toEqual(["weekdays"]);
    expect(await t.occ("2028-02-29")).toEqual(["weekdays"]);
    expect((await t.view(WED)).leftover).toEqual([]);
  });

  it("keeps a tick per day and repeats safely", async () => {
    const t = await setup();
    const id = await t.addRepeat("stretch", [1, 2], MON);
    const url = (day: string) => `/repeats/${id}/days/${day}`;
    const tick = await t.call("PUT", url(MON), { done: true });
    expect(tick.occurrence).toMatchObject({ repeatId: id, day: MON, due: true, done: true });
    t.clock.now = new Date("2026-12-29T20:00:00.000Z");
    expect((await t.call("PUT", url(MON), { done: true })).occurrence).toEqual(tick.occurrence);
    expect(await t.occ(TUE)).toEqual(["stretch"]);
    for (const day of [WED, "2026-12-21"])
      expect(await t.call("PUT", url(day), { done: true })).toMatchObject({ status: 409, error: "not_due" });
    for (let i = 0; i < 2; i++)
      expect((await t.call("PUT", url(MON), { done: false })).occurrence).toMatchObject({ done: false });
    expect((await t.call("PUT", url("2026-12-21"), { done: false })).occurrence.due).toBe(false);
  });

  it("leaves earlier days alone when edited", async () => {
    const t = await setup();
    const id = await t.addRepeat("walk", [1, 2, 3], MON);
    await t.call("PUT", `/repeats/${id}/days/${MON}`, { done: true });
    await t.call("PUT", `/repeats/${id}/days/${WED}`, { done: true });
    const r = await t.call("PATCH", `/repeats/${id}`, { today: WED, text: "run", weekdays: [4] });
    expect(r.repeat).toMatchObject({ text: "run", weekdays: [4], startDay: MON });
    expect(await t.occ(MON)).toEqual(["walk x"]);
    expect(await t.occ(TUE)).toEqual(["walk"]); // missed, still shown as it was
    expect(await t.occ(WED)).toEqual(["run x (not due)"]);
    expect(await t.occ("2026-12-31")).toEqual(["run"]);
    // Unticked, the occurrence that is no longer due goes away; doing it again is fine.
    for (let i = 0; i < 2; i++)
      expect((await t.call("PUT", `/repeats/${id}/days/${WED}`, { done: false })).status).toBe(200);
    expect(await t.occ(WED)).toEqual([]);
    // Several edits on one day are one rule; an edit before the start replaces the first rule.
    await t.call("PATCH", `/repeats/${id}`, { today: WED, text: "swim" });
    const later = await t.addRepeat("later", [1], "2027-01-04");
    await t.call("PATCH", `/repeats/${later}`, { today: WED, text: "later 2" });
    expect(await t.occ("2027-01-04")).toEqual(["later 2"]);
    expect(await t.occ(MON)).toEqual(["walk x"]);
    expect(t.db.prepare("SELECT COUNT(*) AS n FROM todo_repeat_rules").get()).toEqual({ n: 3 });
  });

  it("stops without touching the past, and can be resumed only while no day was missed", async () => {
    const t = await setup();
    const id = await t.addRepeat("tea", [1, 2, 3, 4, 5, 6, 7], SAT);
    await t.call("PUT", `/repeats/${id}/days/${SAT}`, { done: true });
    const end = (today: string, endDay: string | null) =>
      t.call("PATCH", `/repeats/${id}`, { today, endDay });
    expect(await end(MON, SAT)).toMatchObject({ status: 400, field: "endDay" });
    expect((await end(MON, SUN)).repeat.endDay).toBe(SUN);
    expect(await t.occ(SAT)).toEqual(["tea x"]);
    expect(await t.occ(SUN)).toEqual(["tea"]);
    expect(await t.occ(MON)).toEqual([]);
    expect((await end(MON, null)).status).toBe(200);
    expect(await t.occ(MON)).toEqual(["tea"]);
    await end(MON, SUN);
    expect(await end(TUE, null)).toMatchObject({ status: 409, error: "repeat_ended" });
    expect((await t.call("GET", "/repeats")).repeats.map((r) => r.id)).toEqual([id]);
  });

  it("creates once per id, deletes, restores and purges with its history", async () => {
    const t = await setup();
    const id = await t.addRepeat("x", [7], SUN);
    await t.call("PUT", `/repeats/${id}/days/${SUN}`, { done: true });
    const again = await t.call("POST", "/repeats", { id, text: "y", weekdays: [1], startDay: MON });
    expect([again.status, again.duplicate, again.repeat.text]).toEqual([200, true, "x"]);
    await t.call("DELETE", `/repeats/${id}`);
    expect((await t.call("GET", "/repeats")).repeats).toEqual([]);
    expect(await t.occ(SUN)).toEqual([]);
    expect((await t.call("PUT", `/repeats/${id}/days/${SUN}`, { done: true })).status).toBe(404);
    expect((await t.call("POST", `/repeats/${id}/restore`)).repeat.deletedAt).toBeNull();
    expect(await t.occ(SUN)).toEqual(["x x"]);
    await t.call("DELETE", `/repeats/${id}`);
    t.clock.now = new Date("2027-02-01T00:00:00.000Z");
    expect((await t.call("POST", `/repeats/${id}/restore`)).status).toBe(404);
    for (const table of ["todo_repeats", "todo_repeat_rules", "todo_repeat_done"])
      expect(t.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
  });
});

describe("validation and privacy", () => {
  it("names the bad field", async () => {
    const t = await setup();
    const id = await t.add("a", SUN);
    const rep = await t.addRepeat("r", [1], SUN);
    const item = { id: "new-item-1", text: "ok", day: SUN };
    const repeat = { id: "new-repeat-1", text: "ok", weekdays: [1], startDay: SUN };
    const cases: [string, string, unknown, string][] = [
      ["GET", `/day/2027-02-29?today=${SUN}`, undefined, "day"],
      ["GET", `/day/${SUN}`, undefined, "today"],
      ["GET", `/day/${SUN}?today=${SUN}&today=${SUN}`, undefined, "today"],
      ["POST", "/items", [], "body"],
      ["POST", "/items", { ...item, id: "short" }, "id"],
      ["POST", "/items", { ...item, text: " \n\t " }, "text"],
      ["POST", "/items", { ...item, text: "x".repeat(501) }, "text"],
      ["POST", "/items", { ...item, text: 5 }, "text"],
      ["POST", "/items", { ...item, day: "2026-02-30" }, "day"],
      ["POST", "/items", { ...item, done: true }, "done"],
      ["PATCH", `/items/${id}`, {}, "body"],
      ["PATCH", `/items/${id}`, { today: SUN }, "body"],
      ["PATCH", `/items/${id}`, { done: true }, "today"],
      ["PATCH", `/items/${id}`, { done: "yes", today: SUN }, "done"],
      ["PUT", `/day/${SUN}/order`, { ids: "x" }, "ids"],
      ["POST", "/repeats", { ...repeat, weekdays: [] }, "weekdays"],
      ["POST", "/repeats", { ...repeat, weekdays: [0] }, "weekdays"],
      ["POST", "/repeats", { ...repeat, weekdays: [1.5] }, "weekdays"],
      ["POST", "/repeats", { ...repeat, startDay: undefined }, "startDay"],
      ["POST", "/repeats", { ...repeat, endDay: SAT }, "endDay"],
      ["PATCH", `/repeats/${rep}`, { text: "x" }, "today"],
      ["PATCH", `/repeats/${rep}`, { today: SUN }, "body"],
      ["PATCH", `/repeats/${rep}`, { today: SUN, startDay: MON }, "startDay"],
      ["PUT", `/repeats/${rep}/days/${MON}`, { done: 1 }, "done"],
      ["PUT", `/repeats/${rep}/days/2026-12-32`, { done: true }, "day"],
    ];
    for (const [method, path, body, field] of cases)
      expect(await t.call(method, path, body), `${method} ${path} ${field}`).toMatchObject({
        status: 400,
        ok: false,
        error: "invalid_field",
        field,
      });
    expect((await t.call("POST", "/items", { ...item, text: `  ${"x".repeat(500)}  ` })).status).toBe(201);
    for (const path of ["/items/unknown-id", "/items/..%2f", "/repeats/unknown-id"])
      expect((await t.call("DELETE", path)).status).toBe(404);
    expect((await t.call("GET", "/nope")).status).toBe(404);
  });

  it("refuses large bodies and other origins", async () => {
    const t = await setup();
    const big = { id: "new-item-1", text: "x".repeat(70_000), day: SUN };
    expect(await t.call("POST", "/items", big)).toMatchObject({ status: 413, error: "input_too_large" });
    expect(
      await t.call("GET", `/day/${SUN}?today=${SUN}`, undefined, "https://vekbui96.github.io"),
    ).toMatchObject({ status: 403, error: "origin_not_allowed" });
  });

  it("never logs text", async () => {
    const t = await setup();
    const id = await t.add("secret words", SUN);
    await t.call("PATCH", `/items/${id}`, { text: "secret edit" });
    const rep = await t.addRepeat("secret habit", [7], SUN);
    await t.call("PATCH", `/repeats/${rep}`, { today: SUN, text: "secret other" });
    await t.call("DELETE", `/items/${id}`);
    expect(t.logs).toHaveLength(5);
    expect(t.logs.join("\n")).not.toContain("secret");
  });
});
