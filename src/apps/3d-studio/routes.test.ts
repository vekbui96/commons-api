import { afterEach, describe, expect, it } from "vitest";
import express from "express";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { DatabaseSync } from "node:sqlite";
import type { AppKv } from "../../core";
import type { AiJob, AiResult, AiRunner, RenderBackend, RenderJob, RenderResult } from "./bridges";
import { encodePng } from "./mesh";
import { createStudioRouter, PRIVATE_ORIGIN } from "./routes";
import { cubeStl } from "./testkit";

// The whole pipeline over HTTP with a stubbed AI runner and renderer: no model, no OpenSCAD.

const SCRIPT = `// Synthetic test block.
// Width (mm)
width = 20; // [5:60]
// Height
height = 10; // [2:40] mm
rounded = false;
module block() { cube([width, width, height]); }
block();
`;
const SPEC = {
  summary: "A synthetic block.",
  parts: [{ name: "block", notes: "" }],
  features: [],
  measurements: [
    { label: "width", value: 20, unit: "mm", source: "from-sketch", part: "block", notes: "" },
    { label: "height", value: null, unit: "mm", source: "missing", part: "block", notes: "" },
  ],
  questions: ["How tall?"],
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

type Responder = (job: AiJob) => Partial<AiResult>;

function stubAi(respond: Record<AiJob["type"], Responder>) {
  const jobs: AiJob[] = [];
  const pending = new Map<string, AiJob>();
  const ai: AiRunner & { jobs: AiJob[] } = {
    jobs,
    installed: () => true,
    submit: (job) => {
      jobs.push(job);
      pending.set(job.runId, job);
    },
    start: () => {},
    waiting: () => false,
    result: (runId) => {
      const job = pending.get(runId);
      if (!job) return null;
      return {
        outcome: "ok",
        started: true,
        provider: "stub",
        model: "stub-1",
        durationMs: 5,
        output: null,
        warnings: [],
        ...respond[job.type](job),
      };
    },
    remove: (runId) => void pending.delete(runId),
    withdraw: () => false,
    cancel: () => {},
  };
  return ai;
}

function stubRenderer(respond: (job: RenderJob) => Partial<RenderResult> = () => ({})) {
  const jobs: RenderJob[] = [];
  const pending = new Map<string, RenderJob>();
  const r: RenderBackend & { jobs: RenderJob[] } = {
    jobs,
    installed: () => ({ ok: true, openscad: "test" }),
    submit: (job) => {
      jobs.push(job);
      pending.set(job.renderId, job);
    },
    start: () => {},
    waiting: () => false,
    result: (id) => {
      const job = pending.get(id);
      if (!job) return null;
      return {
        outcome: "ok",
        message: null,
        durationMs: 12,
        stl: Buffer.from(cubeStl()),
        threemf: Buffer.from("synthetic 3mf"),
        ...respond(job),
      };
    },
    remove: (id) => void pending.delete(id),
    withdraw: () => false,
  };
  return r;
}

async function setup(ai: AiRunner, renderer: RenderBackend) {
  const root = mkdtempSync(path.join(tmpdir(), "studio-routes-"));
  dirs.push(root);
  const logs: string[] = [];
  const env: Record<string, string> = { COMMONS_STUDIO_DATA_DIR: path.join(root, "data") };
  const studio = createStudioRouter({
    db: new DatabaseSync(":memory:"),
    kv: memoryKv(),
    env: (n) => env[n],
    log: (m) => logs.push(m),
    ai,
    renderer,
    background: false,
  });
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.use("/", studio.router);
  const server = app.listen(0, "127.0.0.1");
  servers.push(server);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: {
        Origin: PRIVATE_ORIGIN,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const type = res.headers.get("content-type") ?? "";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test responses are checked field by field
    const json: any = type.includes("json") ? await res.json() : null;
    return { status: res.status, json, res };
  };
  /** Ticks until the project leaves the busy states (or gives up). */
  const settle = async (id: string) => {
    for (let i = 0; i < 40; i++) {
      studio.pipeline.tick();
      const p = studio.store.project(id)!;
      if (!["reading", "modelling", "rendering", "reviewing"].includes(p.state)) return p;
    }
    throw new Error("pipeline did not settle");
  };
  return { call, settle, logs, studio, base };
}

describe("3d-studio pipeline (stubbed runner and renderer)", () => {
  it("reads a picture into a checklist, models, renders, reviews, fixes once and passes", async () => {
    let reviews = 0;
    const ai = stubAi({
      "studio.spec": () => ({ output: SPEC }),
      "studio.cad": () => ({ output: { script: SCRIPT, notes: "made a block" } }),
      "studio.review": () =>
        ++reviews === 1
          ? { output: { verdict: "fix", fixes: [{ issue: "too short", fix: "raise height" }], notes: "" } }
          : { output: { verdict: "pass", fixes: [], notes: "matches" } },
    });
    const renderer = stubRenderer();
    const { call, settle, logs, base } = await setup(ai, renderer);

    const created = await call("POST", "/projects", {
      name: "Test Block!",
      description: "a synthetic block",
    });
    expect(created.status).toBe(201);
    const id: string = created.json.project.id;
    expect(id).toMatch(/^stp_[0-9a-f]{16}$/);

    const png = encodePng(new Uint8Array(8 * 6 * 3).fill(200), 8, 6);
    const up = await call("POST", `/projects/${id}/uploads`, undefined, { "Content-Type": "image/png" });
    expect(up.json).toMatchObject({ error: "invalid_image" }); // an empty body is not an image
    const upload = await fetch(`${base}/projects/${id}/uploads`, {
      method: "POST",
      headers: { Origin: PRIVATE_ORIGIN, "Content-Type": "image/png" },
      body: png,
    });
    expect(upload.status).toBe(201);

    expect((await call("POST", `/projects/${id}/read`)).status).toBe(202);
    let p = await settle(id);
    expect(p.state).toBe("spec_ready");
    expect(ai.jobs[0]!.type).toBe("studio.spec");
    expect(ai.jobs[0]!.images).toHaveLength(1);
    expect(p.spec!.measurements.map((m) => m.source)).toEqual(["from-sketch", "missing"]);

    // A missing measurement blocks generation until Ve fills it in.
    const blocked = await call("POST", `/projects/${id}/generate`, {});
    expect(blocked.status).toBe(409);
    expect(blocked.json).toMatchObject({ error: "spec_incomplete", field: "measurements.m2" });
    const spec = {
      ...p.spec!,
      measurements: p.spec!.measurements.map((m) => (m.value === null ? { ...m, value: 10 } : m)),
    };
    expect((await call("POST", `/projects/${id}/generate`, { spec })).status).toBe(202);
    p = await settle(id);
    expect(p.state).toBe("ready");
    expect(p.spec!.measurements[1]).toMatchObject({ value: 10, source: "from-user" });

    // cad -> render -> review(fix) -> cad round 1 -> render (cache hit, same script) -> review(pass)
    expect(ai.jobs.map((j) => j.type)).toEqual([
      "studio.spec",
      "studio.cad",
      "studio.review",
      "studio.cad",
      "studio.review",
    ]);
    expect(ai.jobs[2]!.images).toHaveLength(2); // the upload + the preview sheet
    expect(ai.jobs[3]!.input.fixes).toContain("raise height");
    expect(renderer.jobs).toHaveLength(1);

    const view = (await call("GET", `/projects/${id}`)).json.project;
    expect(view.versions).toHaveLength(2);
    expect(view.versions[1]).toMatchObject({
      n: 2,
      origin: "fix",
      round: 1,
      renderStatus: "ready",
      reviewVerdict: "pass",
    });
    const vid: string = view.currentVersionId;
    const version = (await call("GET", `/versions/${vid}`)).json.version;
    expect(version.params.map((x: { name: string }) => x.name)).toEqual(["width", "height", "rounded"]);
    expect(version.render.status).toBe("ready");
    expect(version.review).toMatchObject({ status: "pass" });

    // Downloads and previews.
    const rid: string = version.render.id;
    const stl = await call("GET", `/renders/${rid}/model.stl`);
    expect(stl.res.headers.get("content-disposition")).toBe('attachment; filename="test-block-v2.stl"');
    expect(Buffer.from(await stl.res.arrayBuffer()).length).toBe(84 + 12 * 50);
    const tmf = await call("GET", `/renders/${rid}/model.3mf`);
    expect(tmf.res.headers.get("content-disposition")).toBe('attachment; filename="test-block-v2.3mf"');
    for (const v of ["iso", "front", "side", "top", "sheet"]) {
      const r = await call("GET", `/renders/${rid}/preview/${v}.png`);
      expect(r.res.headers.get("content-type")).toBe("image/png");
    }
    expect((await call("GET", `/renders/${rid}/preview/back.png`)).status).toBe(404);

    // Logs carry ids and counts, never the description, spec text or script.
    const all = logs.join("\n");
    expect(all).not.toContain("synthetic block");
    expect(all).not.toContain("raise height");
    expect(all).not.toContain("cube(");
  });

  it("re-renders with slider values (validated, -D pairs, cached), and keeps presets", async () => {
    const renderer = stubRenderer();
    const { call, settle, studio } = await setup(stubAi({} as Record<AiJob["type"], Responder>), renderer);
    const id: string = (await call("POST", "/projects", { name: "Sliders", description: "" })).json.project
      .id;
    const made = await call("POST", `/projects/${id}/versions`, { script: SCRIPT });
    expect(made.status).toBe(201);
    const vid: string = made.json.version.id;
    expect(made.json.version.origin).toBe("manual");
    for (let i = 0; i < 3; i++) studio.pipeline.tick();
    expect(studio.store.render(made.json.version.render.id)!.status).toBe("ready");
    expect((await settle(id)).state).toBe("draft"); // a hand-written version does not move the project
    expect(renderer.jobs[0]!.defines).toEqual([]);

    // Bad values never reach the renderer.
    for (const [values, field] of [
      [{ width: 61 }, "width"],
      [{ width: "30" }, "width"],
      [{ rounded: "yes" }, "rounded"],
      [{ depth: 3 }, "depth"],
    ] as const) {
      const bad = await call("POST", `/versions/${vid}/render`, { values });
      expect(bad.status).toBe(400);
      expect(bad.json.field).toBe(field);
    }
    expect(renderer.jobs).toHaveLength(1);

    const first = await call("POST", `/versions/${vid}/render`, { values: { width: 35, rounded: true } });
    expect(first.status).toBe(202);
    for (let i = 0; i < 4; i++) studio.pipeline.tick();
    expect(studio.store.render(first.json.render.id)!.status).toBe("ready");
    expect(renderer.jobs[1]!.defines).toEqual([
      { name: "width", value: "35" },
      { name: "rounded", value: "true" },
    ]);
    const again = await call("POST", `/versions/${vid}/render`, { values: { width: 35, rounded: true } });
    expect(again.status).toBe(200); // cached and ready: no new render
    expect(again.json.render.id).toBe(first.json.render.id);
    expect(renderer.jobs).toHaveLength(2);
    const stl = await call("GET", `/renders/${again.json.render.id}/model.stl`);
    expect(stl.res.headers.get("content-disposition")).toMatch(
      /^attachment; filename="sliders-v1-[0-9a-f]{6}\.stl"$/,
    );

    const preset = await call("POST", `/projects/${id}/presets`, { name: "Wide", values: { width: 50 } });
    expect(preset.status).toBe(201);
    expect(preset.json.preset.values).toMatchObject({ width: 50, height: 10, rounded: false });
    expect(
      (await call("POST", `/projects/${id}/presets`, { name: "Bad", values: { width: 500 } })).status,
    ).toBe(400);
    expect((await call("DELETE", `/presets/${preset.json.preset.id}`)).status).toBe(200);
  });

  it("refuses forbidden scripts, and sends a forbidden AI script back for a fix round", async () => {
    let cad = 0;
    const ai = stubAi({
      "studio.spec": () => ({}),
      "studio.cad": () => ({
        output: { script: ++cad === 1 ? `include <x.scad>\n${SCRIPT}` : SCRIPT, notes: "" },
      }),
      "studio.review": () => ({ output: { verdict: "pass", fixes: [], notes: "" } }),
    });
    const { call, settle } = await setup(ai, stubRenderer());
    const id: string = (await call("POST", "/projects", { name: "Guard", description: "d" })).json.project.id;

    const manual = await call("POST", `/projects/${id}/versions`, { script: 'import("a.stl");' });
    expect(manual.status).toBe(400);
    expect(manual.json).toMatchObject({ error: "script_forbidden", statement: "import" });

    const spec = { summary: "s", parts: [{ name: "p", notes: "" }], measurements: [] };
    expect((await call("POST", `/projects/${id}/generate`, { spec })).status).toBe(202);
    const p = await settle(id);
    expect(p.state).toBe("ready");
    expect(ai.jobs.map((j) => j.type)).toEqual(["studio.cad", "studio.cad", "studio.review"]);
    expect(ai.jobs[1]!.input.fixes).toContain("`include`");
    expect((await call("GET", `/projects/${id}`)).json.project.versions).toHaveLength(1);
  });

  it("fails after the fix rounds run out, and waits on a daily cap", async () => {
    const ai = stubAi({
      "studio.spec": () => ({ outcome: "daily_cap", output: null }),
      "studio.cad": () => ({ output: { script: "cube(1);", notes: "" } }),
      "studio.review": () => ({ output: { verdict: "pass", fixes: [], notes: "" } }),
    });
    const renderer = stubRenderer(() => ({
      outcome: "openscad_error",
      message: "ERROR: synthetic",
      stl: null,
      threemf: null,
    }));
    const { call, settle, studio } = await setup(ai, renderer);
    const id: string = (await call("POST", "/projects", { name: "Broken", description: "d" })).json.project
      .id;
    const spec = { summary: "s", parts: [{ name: "p", notes: "" }], measurements: [] };
    expect((await call("POST", `/projects/${id}/generate`, { spec })).status).toBe(202);
    const p = await settle(id);
    expect(p).toMatchObject({ state: "failed", error: "openscad_error" });
    expect(ai.jobs.filter((j) => j.type === "studio.cad")).toHaveLength(3); // round 0 + 2 fix rounds
    expect(ai.jobs[1]!.input.fixes).toContain("ERROR: synthetic");

    const other: string = (await call("POST", "/projects", { name: "Capped", description: "d" })).json.project
      .id;
    expect((await call("POST", `/projects/${other}/read`)).status).toBe(202);
    for (let i = 0; i < 3; i++) studio.pipeline.tick();
    const view = (await call("GET", `/projects/${other}`)).json.project;
    expect(view.state).toBe("reading");
    expect(view.step.waitReason).toBe("daily_cap");
    expect((await call("POST", `/projects/${other}/cancel`)).status).toBe(200);
    expect((await call("GET", `/projects/${other}`)).json.project.state).toBe("draft");
  });

  it("checks origins, ids and limits", async () => {
    const { call } = await setup(stubAi({} as Record<AiJob["type"], Responder>), stubRenderer());
    expect((await call("GET", "/projects", undefined, { Origin: "https://vekbui96.github.io" })).status).toBe(
      403,
    );
    expect((await call("GET", "/projects", undefined, { Origin: "http://localhost:5173" })).status).toBe(200);
    expect((await call("GET", "/projects/stp_nope")).status).toBe(404);
    expect((await call("POST", "/projects", { name: "" })).status).toBe(400);
    const id: string = (await call("POST", "/projects", { name: "x" })).json.project.id;
    expect((await call("POST", `/projects/${id}/read`)).json).toMatchObject({ error: "nothing_to_read" });
    expect((await call("DELETE", `/projects/${id}`)).status).toBe(200);
    expect((await call("GET", `/projects/${id}`)).status).toBe(404);
  });
});
