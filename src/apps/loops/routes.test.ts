import { afterEach, describe, expect, it } from "vitest";
import express from "express";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createLoopsRouter, MAX_BYTES, scrub, STALE_MS } from "./routes";

const GENERATED = "2026-12-02T22:00:00.000Z";
const T0 = Date.parse(GENERATED);

const VALID = {
  schema: 1,
  generatedAt: GENERATED,
  budget: { verdict: "normal", detail: "weekly 15%" },
  queue: { mode: "off", jobs: [] },
  loops: [
    {
      name: "cardlens",
      repo: "vekbui96/cardlens",
      task: "innovation-loop-cardlens",
      state: "idle",
      needsVe: false,
      current: null,
      lastRun: { runId: "20261202-224500", result: "OK", endedAt: GENERATED, costUsd: 1.08 },
      proposals: { awaitingReview: 3, cap: 5, approvedBuildable: 2, failed: 1 },
      alerts: [],
    },
  ],
  recent: [],
  events: [],
  futureField: { kept: true },
};

const servers: Server[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function setup(now = T0) {
  const dir = mkdtempSync(path.join(tmpdir(), "loops-"));
  dirs.push(dir);
  const file = path.join(dir, "work-view.json");
  const clock = { now };
  const app = express();
  app.use(
    "/api/apps/loops",
    createLoopsRouter(
      () => file,
      () => clock.now,
    ),
  );
  const listener = app.listen(0, "127.0.0.1");
  servers.push(listener);
  await new Promise((resolve) => listener.once("listening", resolve));
  const { port } = listener.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}/api/apps/loops`;
  const get = (suffix = "/view") => fetch(`${base}${suffix}`);
  return { dir, file, get, clock };
}

type View = { stale: boolean; budget: { verdict: string } };
const viewOf = async (res: Promise<Response>) => (await (await res).json()) as View;

function touch(file: string) {
  const t = new Date(Date.now() + Math.random() * 1e6);
  utimesSync(file, t, t);
}

async function expectError(res: Response, status: number, error: string, dir: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const text = await res.text();
  expect(JSON.parse(text)).toEqual({ ok: false, error });
  expect(text).not.toContain(dir);
  expect(text).not.toMatch(/work-view\.json|ENOENT|EACCES|[A-Z]:\\|\//);
}

describe("GET /api/apps/loops/view", () => {
  it("returns the file's JSON with stale: false when fresh", async () => {
    const { file, get } = await setup(T0 + 60_000);
    writeFileSync(file, JSON.stringify(VALID, null, 2));
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ ...VALID, stale: false });
  });

  it("passes through autoApproveAt and approval (additive 2026-12-03) unchanged", async () => {
    const { file, get } = await setup(T0 + 60_000);
    const view = {
      ...VALID,
      loops: [
        {
          ...VALID.loops[0],
          current: { runId: "20261203-071353", mode: "build", issue: 93, step: "ci", approval: "auto" },
        },
      ],
      recent: [
        { loop: "portfolio", runId: "r1", issue: 93, outcome: "deployed", approval: "auto" },
        { loop: "cardlens", runId: "r2", issue: 385, outcome: "killed at step ci", approval: "via-policy" },
        { loop: "cardlens", runId: "r3", issue: 12, outcome: "proposed", approval: null },
      ],
      inbox: [
        {
          id: "inb_autoapprove01",
          kind: "review",
          autoApproveAt: "2026-12-04T10:00:00-08:00",
          options: [{ action: "hold", label: "Hold", needsText: false }],
        },
      ],
    };
    writeFileSync(file, JSON.stringify(view));
    expect(await (await get()).json()).toEqual({ ...view, stale: false });
  });

  it("flags stale when generatedAt is older than 10 minutes", async () => {
    const { file, get, clock } = await setup(T0 + STALE_MS);
    writeFileSync(file, JSON.stringify(VALID));
    expect((await viewOf(get())).stale).toBe(false);
    clock.now = T0 + STALE_MS + 1;
    expect((await viewOf(get())).stale).toBe(true);
  });

  it("falls back to the file's mtime when generatedAt is missing or bad", async () => {
    const { file, get, clock } = await setup();
    writeFileSync(file, JSON.stringify({ ...VALID, generatedAt: "not a date" }));
    const mtime = new Date(T0);
    utimesSync(file, mtime, mtime);
    clock.now = T0 + 1000;
    expect((await viewOf(get())).stale).toBe(false);
    clock.now = T0 + STALE_MS + 1000;
    expect((await viewOf(get())).stale).toBe(true);
  });

  it("answers 200 { schema: 1, missing: true } when the file does not exist", async () => {
    const { get } = await setup();
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ schema: 1, missing: true });
  });

  it("answers 502 view_invalid for bad JSON, a wrong schema, or a non-object", async () => {
    const { dir, file, get } = await setup();
    for (const bad of [
      "{ not json",
      JSON.stringify({ ...VALID, schema: 2 }),
      JSON.stringify([VALID]),
      "null",
    ]) {
      writeFileSync(file, bad);
      touch(file);
      await expectError(await get(), 502, "view_invalid", dir);
    }
  });

  it("answers 502 view_invalid for a file over 1 MB", async () => {
    const { dir, file, get } = await setup();
    writeFileSync(file, JSON.stringify({ ...VALID, pad: "x".repeat(MAX_BYTES) }));
    await expectError(await get(), 502, "view_invalid", dir);
  });

  it("answers 502 view_invalid when the path is a directory", async () => {
    const { dir, file, get } = await setup();
    mkdirSync(file);
    await expectError(await get(), 502, "view_invalid", dir);
  });

  it("picks up a rewritten file", async () => {
    const { file, get } = await setup();
    writeFileSync(file, JSON.stringify(VALID));
    expect((await viewOf(get())).budget.verdict).toBe("normal");
    writeFileSync(file, JSON.stringify({ ...VALID, budget: { verdict: "hold", detail: "weekly 95%" } }));
    touch(file);
    expect((await viewOf(get())).budget.verdict).toBe("hold");
  });

  it("drops secret-looking keys at any depth", async () => {
    const { file, get } = await setup();
    writeFileSync(
      file,
      JSON.stringify({
        ...VALID,
        githubToken: "ghp_x",
        loops: [{ ...VALID.loops[0], env: { API_KEY: "k", password: "p", inputTokens: 12 } }],
        events: [{ ts: GENERATED, detail: "ok", authorization: "Bearer y", clientSecret: "z" }],
      }),
    );
    const text = await (await get()).text();
    expect(text).not.toMatch(/ghp_x|Bearer y|"k"|"p"|"z"/);
    const body = JSON.parse(text);
    expect(body.loops[0].env).toEqual({ inputTokens: 12 });
    expect(body.events[0]).toEqual({ ts: GENERATED, detail: "ok" });
  });

  it("serves only the one configured file: no request input changes the path", async () => {
    const { dir, file, get } = await setup();
    writeFileSync(file, JSON.stringify(VALID));
    // A tempting neighbour that must never be served.
    const other = path.join(dir, "other.json");
    writeFileSync(other, JSON.stringify({ schema: 1, secretThing: "leak", marker: "OTHER" }));
    for (const suffix of [
      `/view?path=${encodeURIComponent(other)}`,
      "/view?file=other.json",
      "/view/../other.json",
      "/view/%2e%2e%2fother.json",
    ]) {
      const res = await get(suffix);
      const text = await res.text();
      expect(text).not.toContain("OTHER");
      if (res.status === 200) expect(JSON.parse(text).generatedAt).toBe(GENERATED);
    }
    for (const suffix of ["/other.json", "/view/other.json", "/architecture", "/"]) {
      expect((await get(suffix)).status).toBe(404);
    }
  });
});

describe("scrub", () => {
  it("keeps plain data and plural counts", () => {
    expect(scrub({ a: [1, { tokens: 3, outputTokens: 4, title: "t" }], b: null })).toEqual({
      a: [1, { tokens: 3, outputTokens: 4, title: "t" }],
      b: null,
    });
  });
});
