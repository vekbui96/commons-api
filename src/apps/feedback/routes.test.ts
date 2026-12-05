import { afterEach, describe, expect, it } from "vitest";
import express from "express";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { DatabaseSync } from "node:sqlite";
import type { AppKv } from "../../core";
import { createFeedbackRouter, PRIVATE_ORIGIN } from "./routes";
import { APP_MIGRATIONS } from "./store";

/** A 1x1 transparent PNG. */
export const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const ITEM = {
  note: "Sample note A",
  area: { app: "sample-app", part: "header" },
  route: "#/apps/sample-app",
  viewport: "desktop",
};

const servers: Server[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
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

async function setup({ spoolReady = true, db = new DatabaseSync(":memory:"), kv = memoryKv() } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "feedback-routes-"));
  dirs.push(root);
  const spool = path.join(root, "spool");
  if (spoolReady)
    for (const d of ["outbox", "processed", "status"]) mkdirSync(path.join(spool, d), { recursive: true });
  const env: Record<string, string> = {
    COMMONS_FEEDBACK_SPOOL_DIR: spool,
    COMMONS_FEEDBACK_DATA_DIR: path.join(root, "data", "feedback"),
  };
  const logs: string[] = [];
  const { router } = createFeedbackRouter({
    db,
    kv,
    env: (n) => env[n],
    log: (m) => logs.push(m),
  });
  const app = express();
  app.use("/api/apps/feedback", express.json({ limit: "1mb" }), router);
  app.use(((err, _req, res, _next) => {
    res.status(err.type === "entity.too.large" ? 413 : 500).json({ error: "x" });
  }) as express.ErrorRequestHandler);
  const listener = app.listen(0, "127.0.0.1");
  servers.push(listener);
  await new Promise((resolve) => listener.once("listening", resolve));
  const { port } = listener.address() as AddressInfo;
  const call = (
    method: string,
    p: string,
    body?: unknown,
    { origin = PRIVATE_ORIGIN as string | null, type = "application/json" } = {},
  ) =>
    fetch(`http://127.0.0.1:${port}/api/apps/feedback${p}`, {
      method,
      headers: {
        ...(origin ? { Origin: origin } : {}),
        ...(body !== undefined ? { "Content-Type": type } : {}),
      },
      body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
  const json = async (r: Response) => (await r.json()) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  return { call, json, logs, spool, root };
}

describe("feedback routes", () => {
  it("refuses the Pages origin and never caches", async () => {
    const { call } = await setup();
    const r = await call("GET", "/batches", undefined, { origin: "https://vekbui96.github.io" });
    expect(r.status).toBe(403);
    const ok = await call("GET", "/batches");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
  });

  it("creates a draft, adds, updates and deletes items", async () => {
    const { call, json } = await setup();
    const created = await call("POST", "/batches", {});
    expect(created.status).toBe(201);
    const id = (await json(created)).batch.id as string;
    expect(id).toMatch(/^fbb_[0-9a-f]{16}$/);

    const add = await call("POST", `/batches/${id}/items`, ITEM);
    expect(add.status).toBe(201);
    const item = (await json(add)).item;
    expect(item).toMatchObject({ position: 1, note: "Sample note A", area: ITEM.area, screenshot: null });

    const patched = await json(
      await call("PATCH", `/batches/${id}/items/${item.id}`, { viewport: "mobile" }),
    );
    expect(patched.item).toMatchObject({ viewport: "mobile", note: "Sample note A" });

    const bad = await call("POST", `/batches/${id}/items`, { ...ITEM, viewport: "tablet" });
    expect(bad.status).toBe(400);
    expect(await json(bad)).toEqual({ ok: false, error: "invalid_field", field: "viewport" });
    expect((await call("POST", `/batches/${id}/items`, { ...ITEM, extra: 1 })).status).toBe(400);
    expect((await call("POST", `/batches/${id}/items`, { ...ITEM, area: { app: "Not An Id" } })).status).toBe(
      400,
    );

    expect((await call("DELETE", `/batches/${id}/items/${item.id}`)).status).toBe(200);
    expect((await json(await call("GET", `/batches/${id}`))).batch.items).toEqual([]);
    expect((await call("GET", "/batches/fbb_0000000000000000")).status).toBe(404);
    expect((await call("GET", "/batches/../x")).status).toBe(404);
  });

  it("stores PNG screenshots only, with a size cap", async () => {
    const { call, json, root } = await setup();
    const id = (await json(await call("POST", "/batches", {}))).batch.id as string;
    const itemId = (await json(await call("POST", `/batches/${id}/items`, ITEM))).item.id as string;
    const url = `/batches/${id}/items/${itemId}/screenshot`;

    expect((await call("PUT", url, Buffer.from("not a png"), { type: "image/png" })).status).toBe(400);
    expect((await call("PUT", url, TINY_PNG, { type: "image/jpeg" })).status).toBe(415);
    const big = Buffer.alloc(4 * 1024 * 1024 + 1);
    expect((await call("PUT", url, big, { type: "image/png" })).status).toBe(413);

    const put = await call("PUT", url, TINY_PNG, { type: "image/png" });
    expect(put.status).toBe(200);
    expect((await json(put)).item.screenshot).toMatchObject({ bytes: TINY_PNG.length, width: 1, height: 1 });
    expect(existsSync(path.join(root, "data", "feedback", id, `${itemId}.png`))).toBe(true);

    const got = await call("GET", url);
    expect(got.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await got.arrayBuffer()).equals(TINY_PNG)).toBe(true);

    const del = await json(await call("DELETE", url));
    expect(del.item.screenshot).toBeNull();
    expect((await call("GET", url)).status).toBe(404);
  });

  it("caps items per batch", async () => {
    const { call, json } = await setup();
    const id = (await json(await call("POST", "/batches", {}))).batch.id as string;
    for (let i = 0; i < 30; i++) expect((await call("POST", `/batches/${id}/items`, ITEM)).status).toBe(201);
    const over = await call("POST", `/batches/${id}/items`, ITEM);
    expect(over.status).toBe(409);
    expect(await json(over)).toEqual({ ok: false, error: "too_many_items", max: 30 });
  });

  it("submits to the spool atomically, then the batch is read-only", async () => {
    const { call, json, spool, logs } = await setup();
    const id = (await json(await call("POST", "/batches", {}))).batch.id as string;
    expect((await call("POST", `/batches/${id}/submit`)).status).toBe(409); // empty
    const a = (await json(await call("POST", `/batches/${id}/items`, ITEM))).item.id as string;
    const b = (
      await json(
        await call("POST", `/batches/${id}/items`, {
          ...ITEM,
          note: "Sample note B",
          area: { app: "other-app" },
        }),
      )
    ).item.id as string;
    await call("PUT", `/batches/${id}/items/${a}/screenshot`, TINY_PNG, { type: "image/png" });

    const sub = await call("POST", `/batches/${id}/submit`);
    expect(sub.status).toBe(200);
    const batch = (await json(sub)).batch;
    expect(batch).toMatchObject({
      status: "submitted",
      inbox: { state: "submitted", spool: "outbox", refs: [] },
    });

    const dir = path.join(spool, "outbox", id);
    expect(readdirSync(dir).sort()).toEqual(["batch.json", `${a}.png`]);
    expect(readdirSync(path.join(spool, "outbox")).filter((n) => n.startsWith(".tmp"))).toEqual([]);
    const file = JSON.parse(readFileSync(path.join(dir, "batch.json"), "utf8"));
    expect(file).toMatchObject({
      schema: 1,
      kind: "commons-feedback-batch",
      batchKind: "feedback",
      batchId: id,
      itemCount: 2,
    });
    expect(file).not.toHaveProperty("proposal");
    expect(file.items[0]).toMatchObject({
      id: a,
      position: 1,
      viewport: "desktop",
      screenshot: { file: `${a}.png`, width: 1 },
    });
    expect(file.items[1]).toMatchObject({ id: b, area: { app: "other-app", part: null }, screenshot: null });

    for (const [m, p] of [
      ["POST", `/batches/${id}/items`],
      ["PATCH", `/batches/${id}/items/${a}`],
      ["DELETE", `/batches/${id}/items/${a}`],
      ["DELETE", `/batches/${id}`],
      ["POST", `/batches/${id}/submit`],
    ] as const) {
      const r = await call(m, p, m === "DELETE" || p.endsWith("submit") ? undefined : ITEM);
      expect(r.status).toBe(409);
    }
    expect(
      (await call("PUT", `/batches/${id}/items/${a}/screenshot`, TINY_PNG, { type: "image/png" })).status,
    ).toBe(409);
    // The screenshot of a submitted batch can still be viewed.
    expect((await call("GET", `/batches/${id}/items/${a}/screenshot`)).status).toBe(200);

    // Logs carry ids and sizes, never the text.
    expect(logs.join("\n")).not.toContain("Sample note");
    expect(logs.join("\n")).not.toContain("sample-app");
    expect(logs.some((l) => l.startsWith(`batch.submit batch=${id} kind=feedback items=2`))).toBe(true);
  });

  it("keeps the batch a draft when the spool is not set up", async () => {
    const { call, json } = await setup({ spoolReady: false });
    const id = (await json(await call("POST", "/batches", {}))).batch.id as string;
    await call("POST", `/batches/${id}/items`, ITEM);
    const r = await call("POST", `/batches/${id}/submit`);
    expect(r.status).toBe(503);
    expect(await json(r)).toEqual({ ok: false, error: "spool_not_ready" });
    expect((await json(await call("GET", `/batches/${id}`))).batch.status).toBe("draft");
    expect((await json(await call("GET", "/inbox"))).spoolReady).toBe(false);
  });

  it("shows the loop's status file in the inbox, ignoring bad ones", async () => {
    const { call, json, spool } = await setup();
    const id = (await json(await call("POST", "/batches", {}))).batch.id as string;
    await call("POST", `/batches/${id}/items`, ITEM);
    await call("POST", `/batches/${id}/submit`);
    const status = path.join(spool, "status", `${id}.json`);

    let inbox = await json(await call("GET", "/inbox"));
    expect(inbox.counts).toMatchObject({ submitted: 1, planned: 0 });

    writeFileSync(
      status,
      JSON.stringify({
        schema: 1,
        batchId: id,
        state: "planned",
        updatedAt: "2026-01-02T03:04:05Z",
        refs: ["owner/repo#12", "bad ref"],
      }),
    );
    inbox = await json(await call("GET", "/inbox"));
    expect(inbox.counts).toMatchObject({ submitted: 0, planned: 1 });
    expect(inbox.batches[0]).toMatchObject({
      id,
      itemCount: 1,
      inbox: { state: "planned", refs: ["owner/repo#12"] },
    });

    // Moved to processed: still tracked.
    const { renameSync } = await import("node:fs");
    renameSync(path.join(spool, "outbox", id), path.join(spool, "processed", id));
    expect((await json(await call("GET", "/inbox"))).batches[0].inbox.spool).toBe("processed");

    writeFileSync(
      status,
      JSON.stringify({
        schema: 1,
        batchId: "fbb_ffffffffffffffff",
        state: "done",
        updatedAt: "2026-01-02T03:04:05Z",
      }),
    );
    expect((await json(await call("GET", "/inbox"))).batches[0].inbox.state).toBe("submitted");
  });

  it("shows failed and rejected batches with the loop's reason and note", async () => {
    const { call, json, spool } = await setup();
    const submit = async () => {
      const id = (await json(await call("POST", "/batches", {}))).batch.id as string;
      await call("POST", `/batches/${id}/items`, ITEM);
      await call("POST", `/batches/${id}/submit`);
      return id;
    };
    const failed = await submit();
    const rejected = await submit();
    const status = (id: string, extra: Record<string, unknown>) =>
      writeFileSync(
        path.join(spool, "status", `${id}.json`),
        JSON.stringify({ schema: 1, batchId: id, updatedAt: "2026-01-02T03:04:05Z", refs: [], ...extra }),
      );
    status(failed, {
      state: "failed",
      reason: "needs-ve",
      note: "planning failed: 2 tries\u0007 " + "x".repeat(300),
    });
    status(rejected, { state: "rejected", reason: "something-new", note: 42 });

    const inbox = await json(await call("GET", "/inbox"));
    expect(inbox.counts).toMatchObject({ submitted: 0, failed: 1, rejected: 1 });
    type Row = { id: string; inbox: { note: string } };
    const byId = Object.fromEntries((inbox.batches as Row[]).map((b) => [b.id, b]));
    const f = byId[failed]!.inbox;
    expect(f).toMatchObject({ state: "failed", reason: "needs-ve" });
    expect(f.note.startsWith("planning failed: 2 tries")).toBe(true);
    expect(f.note).toHaveLength(200);
    expect(f.note).toMatch(/^[ -~]+$/);
    // An unknown reason or a non-string note is dropped; the state still counts.
    expect(byId[rejected]!.inbox).toMatchObject({ state: "rejected", reason: null, note: null });
    // The batch view carries the same status.
    expect((await json(await call("GET", `/batches/${failed}`))).batch.inbox).toMatchObject({
      state: "failed",
      reason: "needs-ve",
    });
  });
});

const PROPOSAL = {
  visibility: "private",
  name: "Sample app",
  summary: "Sample summary line.",
  audience: "me",
  mustHaves: ["Sample must A", "Sample must B"],
};

describe("app proposals", () => {
  it("defaults to feedback, rejects bad kinds and a proposal on a feedback batch", async () => {
    const { call, json } = await setup();
    const fb = (await json(await call("POST", "/batches", {}))).batch;
    expect(fb).toMatchObject({ kind: "feedback", proposal: null });
    expect((await json(await call("POST", "/batches", { kind: "feedback" }))).batch.kind).toBe("feedback");
    const bad = await call("POST", "/batches", { kind: "other" });
    expect(await json(bad)).toEqual({ ok: false, error: "invalid_field", field: "kind" });
    expect((await call("POST", "/batches", { proposal: PROPOSAL })).status).toBe(400);
    expect((await call("POST", "/batches", { kind: "app-proposal", extra: 1 })).status).toBe(400);
    // PATCH /batches/:id is for proposals only.
    const p = await call("PATCH", `/batches/${fb.id}`, { proposal: PROPOSAL });
    expect(await json(p)).toEqual({ ok: false, error: "not_a_proposal" });
  });

  it("validates proposal fields and saves half-filled drafts", async () => {
    const { call, json } = await setup();
    const created = await call("POST", "/batches", {
      kind: "app-proposal",
      proposal: { name: "  Sample  app " },
    });
    expect(created.status).toBe(201);
    const batch = (await json(created)).batch;
    expect(batch).toMatchObject({ kind: "app-proposal", proposal: { name: "Sample app" }, items: [] });

    const cases: [unknown, string, string][] = [
      [{ visibility: "secret" }, "invalid_field", "proposal.visibility"],
      [{ audience: "everyone" }, "invalid_field", "proposal.audience"],
      [{ name: "x".repeat(61) }, "too_long", "proposal.name"],
      [{ summary: "x".repeat(1001) }, "too_long", "proposal.summary"],
      [{ mustHaves: "one" }, "invalid_field", "proposal.mustHaves"],
      [{ mustHaves: ["x".repeat(201)] }, "too_long", "proposal.mustHaves"],
      [{ mustHaves: Array.from({ length: 11 }, (_, i) => `m${i}`) }, "too_many", "proposal.mustHaves"],
      [{ extra: 1 }, "invalid_field", "proposal"],
    ];
    for (const [proposal, error, field] of cases) {
      const r = await call("PATCH", `/batches/${batch.id}`, { proposal });
      expect(r.status).toBe(400);
      expect(await json(r)).toEqual({ ok: false, error, field });
    }
    expect((await call("PATCH", `/batches/${batch.id}`, { proposal: PROPOSAL, x: 1 })).status).toBe(400);

    // PATCH replaces the whole proposal; empty must-haves are dropped; 1000 chars is fine.
    const ok = await call("PATCH", `/batches/${batch.id}`, {
      proposal: { ...PROPOSAL, summary: "y".repeat(1000), mustHaves: ["Sample must A", "  "] },
    });
    expect(ok.status).toBe(200);
    expect((await json(ok)).batch.proposal).toEqual({
      ...PROPOSAL,
      summary: "y".repeat(1000),
      mustHaves: ["Sample must A"],
    });
  });

  it("submit needs a complete proposal, not items, and spools kind + proposal", async () => {
    const { call, json, spool, logs } = await setup();
    const id = (await json(await call("POST", "/batches", { kind: "app-proposal" }))).batch.id as string;
    const empty = await call("POST", `/batches/${id}/submit`);
    expect(empty.status).toBe(409);
    expect(await json(empty)).toEqual({
      ok: false,
      error: "proposal_incomplete",
      field: "proposal.visibility",
    });
    await call("PATCH", `/batches/${id}`, { proposal: { ...PROPOSAL, audience: undefined } });
    expect(await json(await call("POST", `/batches/${id}/submit`))).toMatchObject({
      error: "proposal_incomplete",
      field: "proposal.audience",
    });

    // A proposal with no must-haves and no sketches is complete.
    const { mustHaves: _m, ...noMust } = PROPOSAL;
    await call("PATCH", `/batches/${id}`, { proposal: noMust });
    const sub = await call("POST", `/batches/${id}/submit`);
    expect(sub.status).toBe(200);
    expect((await json(sub)).batch).toMatchObject({ kind: "app-proposal", status: "submitted" });
    const file = JSON.parse(readFileSync(path.join(spool, "outbox", id, "batch.json"), "utf8"));
    expect(file).toMatchObject({
      schema: 1,
      kind: "commons-feedback-batch",
      batchKind: "app-proposal",
      itemCount: 0,
      items: [],
      proposal: { ...noMust, mustHaves: [] },
    });
    expect((await call("PATCH", `/batches/${id}`, { proposal: PROPOSAL })).status).toBe(409);
    expect(logs.join("\n")).not.toContain("Sample");
  });

  it("takes sketches without area or note, and spools them with area null", async () => {
    const { call, json, spool } = await setup();
    const id = (await json(await call("POST", "/batches", { kind: "app-proposal", proposal: PROPOSAL })))
      .batch.id as string;
    const sketch = await call("POST", `/batches/${id}/items`, { route: "#/", viewport: "mobile" });
    expect(sketch.status).toBe(201);
    const item = (await json(sketch)).item;
    expect(item).toMatchObject({ area: null, note: "", viewport: "mobile" });
    await call("PUT", `/batches/${id}/items/${item.id}/screenshot`, TINY_PNG, { type: "image/png" });
    const withNote = await json(
      await call("PATCH", `/batches/${id}/items/${item.id}`, { note: "Sample sketch note", area: null }),
    );
    expect(withNote.item).toMatchObject({ note: "Sample sketch note", area: null });
    // Route and viewport stay required; an area, if sent, must be valid.
    expect((await call("POST", `/batches/${id}/items`, { viewport: "mobile" })).status).toBe(400);
    expect(
      (await call("POST", `/batches/${id}/items`, { route: "#/", viewport: "mobile", area: {} })).status,
    ).toBe(400);

    expect((await call("POST", `/batches/${id}/submit`)).status).toBe(200);
    const dir = path.join(spool, "outbox", id);
    expect(readdirSync(dir).sort()).toEqual(["batch.json", `${item.id}.png`]);
    const file = JSON.parse(readFileSync(path.join(dir, "batch.json"), "utf8"));
    expect(file.items[0]).toMatchObject({ id: item.id, area: null, screenshot: { file: `${item.id}.png` } });
  });

  it("feedback items still need a note and an area", async () => {
    const { call, json } = await setup();
    const id = (await json(await call("POST", "/batches", {}))).batch.id as string;
    expect(await json(await call("POST", `/batches/${id}/items`, { ...ITEM, area: null }))).toMatchObject({
      field: "area",
    });
    expect(await json(await call("POST", `/batches/${id}/items`, { ...ITEM, note: "" }))).toMatchObject({
      error: "required",
    });
  });

  it("inbox shows kind, and only name + visibility of a proposal", async () => {
    const { call, json } = await setup();
    const fb = (await json(await call("POST", "/batches", {}))).batch.id as string;
    await call("POST", `/batches/${fb}/items`, ITEM);
    await call("POST", `/batches/${fb}/submit`);
    const ap = (await json(await call("POST", "/batches", { kind: "app-proposal", proposal: PROPOSAL })))
      .batch.id as string;
    await call("POST", `/batches/${ap}/submit`);
    const inbox = await json(await call("GET", "/inbox"));
    const byId = Object.fromEntries((inbox.batches as { id: string }[]).map((b) => [b.id, b]));
    expect(byId[fb]).toMatchObject({ kind: "feedback" });
    expect(byId[fb]).not.toHaveProperty("proposal");
    expect(byId[ap]).toEqual({
      id: ap,
      kind: "app-proposal",
      submittedAt: expect.any(String),
      itemCount: 0,
      proposal: { name: "Sample app", visibility: "private" },
      inbox: expect.objectContaining({ state: "submitted" }),
    });
    expect(inbox.counts.submitted).toBe(2);
  });

  it("migrates a schema-1 database: existing batches become feedback", async () => {
    const db = new DatabaseSync(":memory:");
    const kv = memoryKv();
    db.exec(APP_MIGRATIONS[0]!);
    kv.set("schemaVersion", 1);
    const t = "2026-01-01T00:00:00.000Z";
    db.prepare(
      "INSERT INTO feedback_batches (id, status, created_at, updated_at) VALUES (?, 'draft', ?, ?)",
    ).run("fbb_00000000000000aa", t, t);
    db.prepare(
      `INSERT INTO feedback_items (id, batch_id, position, note, area_app, area_part, route, viewport, created_at, updated_at)
       VALUES ('fbi_00000000000000aa', 'fbb_00000000000000aa', 1, 'Sample note', 'sample-app', NULL, '#/', 'desktop', ?, ?)`,
    ).run(t, t);
    const { call, json } = await setup({ db, kv });
    expect(kv.get("schemaVersion")).toBe(APP_MIGRATIONS.length);
    const batch = (await json(await call("GET", "/batches/fbb_00000000000000aa"))).batch;
    expect(batch).toMatchObject({ kind: "feedback", proposal: null, status: "draft" });
    expect(batch.items[0]).toMatchObject({ area: { app: "sample-app", part: null } });
    expect(() =>
      db.prepare("UPDATE feedback_batches SET kind = 'other' WHERE id = 'fbb_00000000000000aa'").run(),
    ).toThrow();
  });
});
