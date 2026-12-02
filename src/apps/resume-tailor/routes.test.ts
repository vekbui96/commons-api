import { afterEach, describe, expect, it } from "vitest";
import express from "express";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { DatabaseSync } from "node:sqlite";
import type { AppKv } from "../../core";
import { sampleJob } from "./model.test";
import { createResumeRouter, PRIVATE_ORIGIN } from "./routes";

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

async function setup() {
  const root = mkdtempSync(path.join(tmpdir(), "resume-routes-"));
  dirs.push(root);
  for (const d of ["bin", "queue", "out"]) mkdirSync(path.join(root, d));
  writeFileSync(path.join(root, "bin", "run-job.ps1"), "# installed");
  const env: Record<string, string> = {
    COMMONS_RESUME_AI_DIR: root,
    COMMONS_PLAN_BUDGET_PATH: path.join(root, "missing-budget.json"),
  };
  const logs: string[] = [];
  const { router } = createResumeRouter({
    db: new DatabaseSync(":memory:"),
    kv: memoryKv(),
    env: (n) => env[n],
    startTask: () => {},
    background: false,
    log: (m) => logs.push(m),
  });
  const app = express();
  app.use("/api/apps/resume-tailor", express.json({ limit: "1mb" }), router);
  const listener = app.listen(0, "127.0.0.1");
  servers.push(listener);
  await new Promise((resolve) => listener.once("listening", resolve));
  const { port } = listener.address() as AddressInfo;
  const call = (method: string, p: string, body?: unknown, origin: string | null = PRIVATE_ORIGIN) =>
    fetch(`http://127.0.0.1:${port}/api/apps/resume-tailor${p}`, {
      method,
      headers: {
        ...(origin ? { Origin: origin } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { call, logs };
}

describe("resume-tailor routes", () => {
  it("refuses the Pages origin on every route, and never caches", async () => {
    const { call } = await setup();
    for (const [m, p] of [
      ["GET", "/status"],
      ["GET", "/jobs"],
      ["GET", "/facts"],
      ["POST", "/jobs"],
    ] as const) {
      const res = await call(
        m,
        p,
        m === "POST" ? { jobs: [sampleJob()] } : undefined,
        "https://vekbui96.github.io",
      );
      expect(res.status).toBe(403);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({ ok: false, error: "origin_not_allowed" });
    }
  });

  it("creates jobs, lists them, shows status, and maps errors", async () => {
    const { call, logs } = await setup();
    const created = await call("POST", "/jobs", { jobs: [sampleJob(), sampleJob({ company: "B" })] });
    expect(created.status).toBe(201);
    const { jobs } = (await created.json()) as {
      jobs: { id: string; state: string; queuePosition: number }[];
    };
    expect(jobs.map((j) => [j.state, j.queuePosition])).toEqual([
      ["queued", 1],
      ["queued", 2],
    ]);

    const list = (await (await call("GET", "/jobs", undefined, null)).json()) as {
      jobs: unknown[];
      counts: unknown;
    };
    // the write kicked the scheduler: the first job is already dispatched
    expect(list).toMatchObject({ counts: { analysing: 1, queued: 1 } });
    expect(list.jobs).toHaveLength(2);

    const status = (await (await call("GET", "/status")).json()) as Record<string, unknown>;
    expect(status).toMatchObject({
      ok: true,
      runner: { installed: true },
      budget: { verdict: "unknown" },
      model: "claude-sonnet-5-5", // budget file missing: Sonnet
      today: { runs: 0, cap: 10 },
    });

    const detail = (await (await call("GET", `/jobs/${jobs[0]!.id}`)).json()) as { job: { input: unknown } };
    expect(detail.job.input).toBeTruthy();
    expect((await call("GET", "/jobs/j_nope")).status).toBe(404);
    expect(await (await call("POST", `/jobs/${jobs[1]!.id}/rewrite-now`, {})).json()).toEqual({
      ok: false,
      error: "invalid_state",
      state: "queued",
    });
    expect((await call("POST", "/jobs", { jobs: [] })).status).toBe(400);
    const big = await call("POST", "/jobs", { jobs: [sampleJob({ posting: "x".repeat(15001) })] });
    expect(big.status).toBe(413);
    expect(await big.json()).toMatchObject({ error: "input_too_large", field: "jobs[0].posting" });
    expect((await call("GET", "/facts")).status).toBe(200);
    expect((await call("DELETE", `/jobs/${jobs[1]!.id}`)).status).toBe(200);
    expect((await call("GET", `/jobs/${jobs[1]!.id}`)).status).toBe(404);

    // My context: add by hand, alias-aware conflict, edit, delete
    const added = await call("POST", "/facts", {
      topic: "Kubernetes",
      aliases: ["k8s"],
      has: true,
      text: "EKS at Acme",
    });
    expect(added.status).toBe(201);
    const { fact } = (await added.json()) as { fact: { id: string; key: string; sourceJobId: null } };
    expect(fact).toMatchObject({ key: "kubernetes", sourceJobId: null });
    const dup = await call("POST", "/facts", { topic: "K8s", has: false });
    expect(dup.status).toBe(409);
    expect(await dup.json()).toEqual({ ok: false, error: "fact_conflict", factId: fact.id });
    expect((await call("POST", "/facts", { topic: "Go" })).status).toBe(400);
    expect(await (await call("PATCH", `/facts/${fact.id}`, { text: "EKS and GKE" })).json()).toMatchObject({
      fact: { text: "EKS and GKE" },
    });
    // re-keying onto another fact's key names that fact; hyphens normalise to spaces
    const other = (await (await call("POST", "/facts", { topic: "CI-CD", has: true })).json()) as {
      fact: { id: string; key: string };
    };
    expect(other.fact.key).toBe("ci cd");
    const clash = await call("PATCH", `/facts/${fact.id}`, { topic: "CI CD" });
    expect(clash.status).toBe(409);
    expect(await clash.json()).toEqual({
      ok: false,
      error: "fact_conflict",
      field: "topic",
      factId: other.fact.id,
    });
    expect((await call("DELETE", `/facts/${other.fact.id}`)).status).toBe(200);
    expect((await call("DELETE", `/facts/${fact.id}`)).status).toBe(200);
    expect(await (await call("GET", "/facts")).json()).toEqual({ ok: true, facts: [] });

    // logs carry ids and outcomes, never text
    expect(logs.join("\n")).not.toContain("Acme");
  });
});
