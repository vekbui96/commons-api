import { afterEach, describe, expect, it } from "vitest";
import express from "express";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  return { call, logs, root };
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

describe("resume-tailor AI privacy switch", () => {
  const policyFile = (root: string) => path.join(root, "policy", "private-data.json");
  const readPolicy = (root: string) =>
    JSON.parse(readFileSync(policyFile(root), "utf8")) as Record<string, unknown>;

  it("shows every provider off (claude fixed) and refuses to switch until the runner created the policy folder", async () => {
    const { call, root } = await setup();
    const res = await call("GET", "/ai-privacy");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      ok: true,
      installed: false,
      providers: [
        { id: "claude", label: "Claude (Anthropic)", privateData: true, fixed: true, enabled: true },
        { id: "codex", label: "Codex (OpenAI)", privateData: false, fixed: false, enabled: false },
        { id: "ollama", label: "Ollama (local model)", privateData: false, fixed: false, enabled: false },
      ],
      updatedAt: null,
      history: [],
    });
    const put = await call("PUT", "/ai-privacy/codex", { allowed: true });
    expect(put.status).toBe(503);
    expect(await put.json()).toEqual({ ok: false, error: "policy_not_installed" });
    // Never creates the folder itself (it would inherit an ACL the runner does not trust).
    expect(existsSync(path.join(root, "policy"))).toBe(false);
  });

  it("switches codex on and off, writes the runner's file, logs and records every change", async () => {
    const { call, root, logs } = await setup();
    mkdirSync(path.join(root, "policy"));
    writeFileSync(
      path.join(root, "bin", "config.json"),
      JSON.stringify({ providers: { codex: { enabled: true }, ollama: { enabled: false } } }),
    );
    const on = await call("PUT", "/ai-privacy/codex", { allowed: true });
    expect(on.status).toBe(200);
    const body = (await on.json()) as Record<string, unknown> & { providers: unknown[]; history: unknown[] };
    expect(body).toMatchObject({ ok: true, changed: true, installed: true });
    expect(body.providers[1]).toEqual({
      id: "codex",
      label: "Codex (OpenAI)",
      privateData: true,
      fixed: false,
      enabled: true,
    });
    expect(readPolicy(root)).toMatchObject({
      version: 1,
      providers: { codex: true, ollama: false },
      updatedBy: "commons-api",
    });
    expect(body.history).toEqual([
      { at: expect.any(String), provider: "codex", allowed: true, requestId: null },
    ]);

    const again = await call("PUT", "/ai-privacy/codex", { allowed: true });
    expect(await again.json()).toMatchObject({ changed: false });
    const off = await call("PUT", "/ai-privacy/codex", { allowed: false });
    const offBody = (await off.json()) as {
      history: { allowed: boolean }[];
      providers: { privateData: boolean }[];
    };
    expect(offBody.providers[1]?.privateData).toBe(false);
    expect(offBody.history.map((h) => h.allowed)).toEqual([false, true]);
    expect(readPolicy(root)).toMatchObject({ providers: { codex: false, ollama: false } });
    const lines = readFileSync(path.join(root, "policy", "changes.jsonl"), "utf8")
      .trim()
      .split("\n");
    expect(lines).toHaveLength(2);
    expect(logs.filter((l) => l.startsWith("ai-privacy:"))).toEqual([
      "ai-privacy: codex private data off -> allowed",
      "ai-privacy: codex private data allowed -> off",
    ]);
  });

  it("reads a damaged policy as all off (as the runner does) and validates the request", async () => {
    const { call, root } = await setup();
    mkdirSync(path.join(root, "policy"));
    writeFileSync(policyFile(root), JSON.stringify({ version: 2, providers: { codex: true } }));
    const got = (await (await call("GET", "/ai-privacy")).json()) as {
      providers: { privateData: boolean }[];
    };
    expect(got.providers.map((p) => p.privateData)).toEqual([true, false, false]);
    writeFileSync(policyFile(root), JSON.stringify({ version: 1, providers: { codex: "true" } }));
    const got2 = (await (await call("GET", "/ai-privacy")).json()) as {
      providers: { privateData: boolean }[];
    };
    expect(got2.providers[1]?.privateData).toBe(false);

    for (const [p, b, status, error] of [
      ["/ai-privacy/claude", { allowed: false }, 409, "provider_fixed"],
      ["/ai-privacy/gemini", { allowed: true }, 404, "not_found"],
      ["/ai-privacy/codex", { allowed: "yes" }, 400, "bad_request"],
      ["/ai-privacy/codex", { allowed: true, extra: 1 }, 400, "bad_request"],
      ["/ai-privacy/codex", [true], 400, "bad_request"],
    ] as const) {
      const res = await call("PUT", p, b);
      expect(res.status, p).toBe(status);
      expect(((await res.json()) as { error: string }).error).toBe(error);
    }
    const pages = await call("PUT", "/ai-privacy/codex", { allowed: true }, "https://vekbui96.github.io");
    expect(pages.status).toBe(403);
    expect(readPolicy(root)).toMatchObject({ version: 1, providers: { codex: "true" } });

    // A switch over a damaged file starts from all off.
    const ollama = await call("PUT", "/ai-privacy/ollama", { allowed: true });
    expect(ollama.status).toBe(200);
    expect(readPolicy(root)).toMatchObject({ version: 1, providers: { codex: false, ollama: true } });
  });
});
