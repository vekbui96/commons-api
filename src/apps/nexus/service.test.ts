import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readHubHealth } from "./hub";
import { createNexusRouter } from "./routes";
import type { AskResult, AskRunner } from "./runner";
import type { Store } from "./store";
import { macMatches, openSecret, sealSecret } from "./secrets";
import { createHmac, randomBytes } from "node:crypto";

// Scheduler, hub awareness and secrets, with a stub runner and temp files. Made-up data only.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function stubRunner() {
  const submitted: { runId: string; input: Record<string, string> }[] = [];
  const results = new Map<string, AskResult>();
  let ready: ReturnType<AskRunner["ready"]> = "ok";
  const runner: AskRunner = {
    ready: () => ready,
    submit: (runId, input) => void submitted.push({ runId, input }),
    start: () => undefined,
    waiting: (runId) => !results.has(runId),
    result: (runId) => results.get(runId) ?? null,
    remove: (runId) => void results.delete(runId),
    withdraw: () => true,
  };
  return { runner, submitted, results, setReady: (r: typeof ready) => (ready = r) };
}

function setup(env: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "nexus-"));
  dirs.push(dir);
  const budget = path.join(dir, "plan-budget.json");
  const status = path.join(dir, "status.json");
  const setBudget = (verdict: string) =>
    writeFileSync(budget, JSON.stringify({ schema: 1, verdict, generatedAt: new Date().toISOString() }));
  setBudget("normal");
  const r = stubRunner();
  const lines: string[] = [];
  const all: Record<string, string> = {
    COMMONS_NEXUS_DEVICE_KEY: randomBytes(32).toString("base64"),
    COMMONS_NEXUS_BUDGET_PATH: budget,
    COMMONS_NEXUS_OPERATOR_KEY_SHA256: "a".repeat(64),
    COMMONS_NEXUS_HUB_STATUS: status,
    ...env,
  };
  const db = new DatabaseSync(":memory:");
  const { service, store } = createNexusRouter({
    db,
    env: (n) => all[n] || undefined,
    log: (m) => lines.push(m),
    runner: r.runner,
  });
  return { service, ...r, setBudget, status, lines, store, db };
}

function seed(t: ReturnType<typeof setup>, taskId = "task-0001") {
  const store = t.store;
  const now = new Date().toISOString();
  store.addDevice({
    id: "nx-abcdefghij",
    name: "Desk",
    character: "vela",
    secret: Buffer.alloc(40),
    at: now,
  });
  store.addTask({ id: taskId, device: "nx-abcdefghij", kind: "ask", text: "what is 2+2", at: now });
  return store;
}
const types = (store: Store) =>
  store.pending("nx-abcdefghij", 0, 100).map((i) => {
    const m = i.message;
    return m.type === "task.update"
      ? `task.update:${String(m.status)}`
      : `${String(m.type)}:${String(m.title)}`;
  });

describe("nexus ask scheduler", () => {
  it("hands an ask to the runner, applies the answer, and queues task.update + notify", () => {
    const t = setup();
    const store = seed(t);
    store.addFact("ve likes tea", "Ve likes tea", null, new Date().toISOString());
    t.service.tick();
    expect(t.submitted).toHaveLength(1);
    expect(t.submitted[0]!.input).toMatchObject({ question: "what is 2+2", facts: "- Ve likes tea" });
    expect(t.submitted[0]!.input.character).toMatch(/^Vela: /);
    expect(store.task("task-0001")!.status).toBe("running");
    t.service.tick(); // still running: nothing new
    t.results.set(t.submitted[0]!.runId, {
      outcome: "ok",
      model: "claude-sonnet-5-5",
      durationMs: 1000,
      output: { answer: "Four. Two plus two is four.", short: "It's four." },
    });
    t.service.tick();
    expect(store.task("task-0001")).toMatchObject({ status: "done", result: "It's four." });
    expect(types(store)).toEqual(["task.update:running", "task.update:done", "notify:Answer ready"]);
  });

  it("keeps tasks waiting on a budget hold, the daily cap, or a missing runner, then runs them", () => {
    const t = setup({ COMMONS_NEXUS_ASK_DAILY_CAP: "1" });
    const store = seed(t);
    t.setBudget("hold");
    t.service.tick();
    t.service.tick();
    expect(store.task("task-0001")).toMatchObject({ status: "waiting", detail: "plan budget hold" });
    expect(t.submitted).toHaveLength(0);
    t.setReady("type_not_installed");
    t.service.tick();
    expect(store.task("task-0001")!.detail).toBe("nexus.ask type not installed");
    expect(t.service.appHealth()).toMatchObject({ status: "degraded", alert: true });
    t.setReady("ok");
    t.setBudget("normal");
    t.service.tick();
    expect(store.task("task-0001")!.status).toBe("running");
    t.results.set(t.submitted[0]!.runId, {
      outcome: "ok",
      model: null,
      durationMs: 1,
      output: { answer: "A", short: "" },
    });
    store.addTask({
      id: "task-0002",
      device: "nx-abcdefghij",
      kind: "ask",
      text: "again",
      at: new Date().toISOString(),
    });
    t.service.tick();
    expect(store.task("task-0001")!.result).toBe("A");
    t.service.tick();
    expect(store.task("task-0002")).toMatchObject({ status: "waiting", detail: "daily cap reached (1)" });
    // one task.update per change, not per tick
    expect(types(store).filter((x) => x === "task.update:waiting")).toHaveLength(3);
  });

  it("fails a task on a runner error and tells the device", () => {
    const t = setup();
    const store = seed(t);
    t.service.tick();
    t.results.set(t.submitted[0]!.runId, { outcome: "timeout", model: null, durationMs: 1, output: null });
    t.service.tick();
    expect(store.task("task-0001")).toMatchObject({ status: "failed", detail: "timeout" });
    expect(types(store)).toContain("notify:Task failed");
  });
});

describe("nexus hub awareness", () => {
  it("reads status.json into a health message and emits only on change", () => {
    const t = setup();
    const at = new Date().toISOString();
    const write = (overall: string, failing: string[]) =>
      writeFileSync(
        t.status,
        JSON.stringify({
          generated: at,
          overall,
          failing,
          checks: failing.map((id) => ({ id, ok: false, severity: "warn", detail: `detail of ${id}` })),
        }),
      );
    const seen: unknown[] = [];
    t.service.events.on("health", (h) => seen.push(h));
    write("degraded", ["backup:offsite", "loop:x"]);
    t.service.pollHub();
    t.service.pollHub();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      overall: "degraded",
      failing: [
        { id: "backup:offsite", severity: "warn", detail: "detail of backup:offsite" },
        { id: "loop:x", severity: "warn" },
      ],
    });
    write("ok", []);
    t.service.pollHub();
    expect(seen).toHaveLength(2);
    expect(t.service.health()).toMatchObject({ overall: "ok", failing: [] });
  });

  it("reports a missing or stale status as degraded", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nexus-hub-"));
    dirs.push(dir);
    const file = path.join(dir, "status.json");
    expect(readHubHealth(file, new Date()).health.failing[0]!.id).toBe("hub:status");
    writeFileSync(file, JSON.stringify({ generated: "2020-01-01T00:00:00Z", overall: "ok", failing: [] }));
    expect(readHubHealth(file, new Date()).health).toMatchObject({ overall: "degraded" });
  });
});

describe("nexus secrets", () => {
  it("seals per device and checks the MAC in constant time", () => {
    const key = randomBytes(32);
    const secret = randomBytes(32);
    const sealed = sealSecret(key, "nx-abcdefghij", secret);
    expect(openSecret(key, "nx-abcdefghij", sealed)!.equals(secret)).toBe(true);
    expect(openSecret(key, "nx-bbbbbbbbbb", sealed)).toBeNull();
    expect(openSecret(randomBytes(32), "nx-abcdefghij", sealed)).toBeNull();
    const mac = createHmac("sha256", secret).update("nonce123456789012.1765900000").digest("base64url");
    expect(macMatches(secret, "nonce123456789012", 1765900000, mac)).toBe(true);
    expect(macMatches(secret, "nonce123456789012", 1765900001, mac)).toBe(false);
    expect(macMatches(secret, "nonce123456789012", 1765900000, "AAAA")).toBe(false);
  });
});

describe("nexus character", () => {
  it("reads a character stored with the retired voice field without it", () => {
    const t = setup();
    t.db
      .prepare("INSERT INTO nexus_settings (key, value) VALUES ('character', ?)")
      .run(JSON.stringify({ id: "kip", name: "Kip", persona: "made-up persona", voice: "bf_emma" }));
    expect(t.store.character()).toEqual({ id: "kip", name: "Kip", persona: "made-up persona" });
  });
});
