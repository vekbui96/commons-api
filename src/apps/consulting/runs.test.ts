import { afterEach, describe, expect, it } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { createConsultingRouter, OPERATOR_ROUTES } from "./routes";
import { APP_MIGRATIONS } from "./store";

// Made-up clients and templates only: the Commons repos are public.

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

const OP = { "X-Test-Operator": "1" };

async function boot(env: Record<string, string> = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  const clock = { now: new Date("2026-12-09T12:00:00.000Z") };
  const logs: string[] = [];
  const { router } = createConsultingRouter({
    db,
    env: (n) => env[n],
    now: () => clock.now,
    log: (m) => logs.push(m),
    caller: (req) => (req.headers["x-test-operator"] ? "operator" : "owner"),
  });
  const app = express();
  app.use(express.json());
  app.use("/c", router);
  const server = app.listen(0, "127.0.0.1");
  servers.push(server);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/c`;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const client = async (name = "Example Bakery") =>
    (await call("POST", "/clients", { name })).body.client.id as string;
  return { call, db, clock, logs, client };
}

/** A made-up template shaped like small-business-website (fewer steps). */
const TEMPLATE = {
  workflowId: "small-business-website",
  version: "1.1.0",
  steps: [
    { id: "intake", name: "Intake" },
    { id: "plan", name: "Plan", agents: ["planner", "copywriter"] },
    { id: "build", name: "Build", agents: ["site-builder"] },
    { id: "checks", name: "Automatic checks", checkGroups: ["layout", "speed"] },
    { id: "preview", name: "Client preview" },
    { id: "launch", name: "Launch" },
    { id: "care", name: "Care", optional: true },
  ],
  gates: [
    { number: 1, title: "Direction and copy", afterStep: "plan", beforeStep: "build", onSendBack: "plan" },
    {
      number: 2,
      title: "Preview round",
      afterStep: "checks",
      beforeStep: "preview",
      repeats: true,
      onSendBack: "build",
    },
    { number: 3, title: "Launch", afterStep: "preview", beforeStep: "launch", onSendBack: "preview" },
  ],
};

async function startRun(t: Awaited<ReturnType<typeof boot>>, headers: Record<string, string> = {}) {
  const id = await t.client();
  const res = await t.call("POST", `/clients/${id}/runs`, TEMPLATE, headers);
  expect(res.status).toBe(201);
  return { clientId: id, runId: res.body.run.id as string, res };
}

describe("workflow runs: start and read", () => {
  it("migration 4 adds the run tables", async () => {
    const { db } = await boot();
    expect(APP_MIGRATIONS.length).toBe(4);
    const names = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'consulting_run%'")
        .all() as {
        name: string;
      }[]
    ).map((r) => r.name);
    expect(names.sort()).toEqual([
      "consulting_run_events",
      "consulting_run_gates",
      "consulting_run_steps",
      "consulting_runs",
    ]);
  });

  it("starts a run from the caller's step list and reads it back", async () => {
    const t = await boot();
    const { clientId, runId, res } = await startRun(t);
    expect(runId).toMatch(/^wr_[0-9a-f]{16}$/);
    expect(res.body.run).toMatchObject({
      clientId,
      dealId: null,
      workflowId: "small-business-website",
      version: "1.1.0",
      status: "active",
      endedAt: null,
      totalMinutes: 0,
      stepCounts: { total: 7, todo: 7, inProgress: 0, done: 0, skipped: 0 },
      currentStep: "intake",
      gatesWaiting: 0,
      idleSteps: 0,
    });
    expect(res.body.steps.map((s: { id: string }) => s.id)).toEqual([
      "intake",
      "plan",
      "build",
      "checks",
      "preview",
      "launch",
      "care",
    ]);
    expect(res.body.steps[2]).toMatchObject({
      order: 3,
      agents: ["site-builder"],
      blockedByGate: 1,
      state: "todo",
    });
    expect(res.body.steps[1].blockedByGate).toBeNull();
    expect(res.body.gates[0]).toMatchObject({ number: 1, state: "pending", round: 1, waiting: false });
    expect(res.body.events).toMatchObject([
      {
        kind: "run_started",
        actor: "owner",
        detail: { workflowId: "small-business-website", version: "1.1.0" },
      },
    ]);
    const list = await t.call("GET", `/clients/${clientId}/runs`);
    expect(list.body.runs.map((r: { id: string }) => r.id)).toEqual([runId]);
    const one = await t.call("GET", `/runs/${runId}`);
    expect(one.body.run.id).toBe(runId);
    expect((await t.call("GET", "/runs/wr_0000000000000000")).status).toBe(404);
    expect((await t.call("GET", "/runs/nope")).status).toBe(404);
    expect((await t.call("GET", "/clients/c999-nobody/runs")).body).toEqual({
      ok: false,
      error: "not_found",
    });
  });

  it("validates the start body", async () => {
    const t = await boot();
    const id = await t.client();
    const bad = async (patch: Record<string, unknown>, field: string) => {
      const res = await t.call("POST", `/clients/${id}/runs`, { ...TEMPLATE, ...patch });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ ok: false, error: "invalid_field", field });
    };
    await bad({ workflowId: "Bad Id" }, "workflowId");
    await bad({ version: "1.0 beta" }, "version");
    await bad({ steps: [] }, "steps");
    await bad(
      {
        steps: [
          { id: "a", name: "A" },
          { id: "a", name: "B" },
        ],
        gates: [],
      },
      "steps[1].id",
    );
    await bad(
      {
        steps: [
          { id: "a", name: "A", order: 1 },
          { id: "b", name: "B", order: 1 },
        ],
        gates: [],
      },
      "steps[1].order",
    );
    await bad({ steps: [{ id: "a", name: "" }], gates: [] }, "steps[0].name");
    await bad({ steps: [{ id: "a", name: "A", agents: ["Not OK"] }], gates: [] }, "steps[0].agents");
    await bad({ gates: [{ ...TEMPLATE.gates[0], afterStep: "nope" }] }, "gates[0].afterStep");
    await bad(
      { gates: [{ ...TEMPLATE.gates[0], afterStep: "build", beforeStep: "plan" }] },
      "gates[0].beforeStep",
    );
    await bad({ gates: [{ ...TEMPLATE.gates[0], onSendBack: "launch" }] }, "gates[0].onSendBack");
    await bad({ gates: [TEMPLATE.gates[0], TEMPLATE.gates[0]] }, "gates[1].number");
    await bad({ dealId: "dl_0000000000000000" }, "dealId");
    expect((await t.call("GET", `/clients/${id}/runs`)).body.runs).toEqual([]);
  });

  it("links a deal of the same client, refuses one run per workflow twice, and the operator cannot pass a deal", async () => {
    const t = await boot();
    const id = await t.client();
    const other = await t.client("Other Example");
    const deal = (await t.call("POST", "/deals", { clientId: id, title: "New site" })).body.deal.id as string;
    const otherDeal = (await t.call("POST", "/deals", { clientId: other, title: "X" })).body.deal
      .id as string;
    expect((await t.call("POST", `/clients/${id}/runs`, { ...TEMPLATE, dealId: otherDeal })).body.field).toBe(
      "dealId",
    );
    const op = await t.call("POST", `/clients/${id}/runs`, { ...TEMPLATE, dealId: deal }, OP);
    expect(op).toEqual({ status: 403, body: { ok: false, error: "operator_not_allowed", field: "dealId" } });
    const res = await t.call("POST", `/clients/${id}/runs`, { ...TEMPLATE, dealId: deal });
    expect(res.body.run.dealId).toBe(deal);
    const again = await t.call("POST", `/clients/${id}/runs`, TEMPLATE, OP);
    expect(again).toEqual({ status: 409, body: { ok: false, error: "run_already_active" } });
    // deleting the deal keeps the run, unlinked
    await t.call("DELETE", `/deals/${deal}`);
    expect((await t.call("GET", `/runs/${res.body.run.id}`)).body.run.dealId).toBeNull();
    // deleting the client removes its runs
    await t.call("DELETE", `/clients/${id}`);
    expect((await t.call("GET", `/runs/${res.body.run.id}`)).status).toBe(404);
    expect(t.db.prepare("SELECT COUNT(*) AS c FROM consulting_run_events").get()).toEqual({ c: 0 });
  });
});

describe("workflow runs: steps", () => {
  it("tracks state, minutes, notes, preview links and timestamps", async () => {
    const t = await boot();
    const { runId } = await startRun(t);
    const step = (id: string, body: unknown, headers: Record<string, string> = {}) =>
      t.call("PATCH", `/runs/${runId}/steps/${id}`, body, headers);
    const a = await step("intake", { state: "in_progress", addMinutes: 30, note: "Waiting on photos" });
    expect(a.status).toBe(200);
    expect(a.body.step).toMatchObject({
      state: "in_progress",
      minutes: 30,
      note: "Waiting on photos",
      startedAt: "2026-12-09T12:00:00.000Z",
      doneAt: null,
    });
    t.clock.now = new Date("2026-12-09T13:00:00.000Z");
    const b = await step("intake", { state: "done", addMinutes: 15 }, OP);
    expect(b.body.step).toMatchObject({ state: "done", minutes: 45, doneAt: "2026-12-09T13:00:00.000Z" });
    expect(b.body.step.startedAt).toBe("2026-12-09T12:00:00.000Z");
    expect(b.body.run).toMatchObject({ totalMinutes: 45, currentStep: "plan" });
    expect((await step("intake", { minutes: 40 })).body.run.totalMinutes).toBe(40);
    expect((await step("intake", { minutes: 40, addMinutes: 1 })).body).toMatchObject({ field: "minutes" });
    expect((await step("intake", { addMinutes: 0 })).body).toMatchObject({ field: "addMinutes" });
    expect((await step("intake", { addMinutes: 1441 })).body).toMatchObject({ field: "addMinutes" });
    expect((await step("intake", { state: "todo" })).body.step).toMatchObject({
      state: "todo",
      doneAt: null,
    });
    expect((await step("intake", { state: "finished" })).body).toMatchObject({ field: "state" });
    expect((await step("nope", { state: "done" })).status).toBe(404);

    // preview URL
    expect((await step("plan", { previewUrl: "https://preview.example.test/a" })).body.step.previewUrl).toBe(
      "https://preview.example.test/a",
    );
    for (const url of [
      "javascript:alert(1)",
      "ftp://x.example.test",
      "https://u:p@x.example.test",
      "not a url",
      5,
    ])
      expect((await step("plan", { previewUrl: url })).body).toMatchObject({
        error: "invalid_field",
        field: "previewUrl",
      });
    expect((await step("plan", { previewUrl: "" })).body.step.previewUrl).toBeNull();
    expect((await step("plan", { note: null })).body.step.note).toBeNull();

    const events = (await t.call("GET", `/runs/${runId}`)).body.events as { kind: string; actor: string }[];
    expect(events.map((e) => e.kind)).toEqual([
      "run_started",
      "step_state",
      "step_minutes",
      "step_note",
      "step_state",
      "step_minutes",
      "step_minutes",
      "step_state",
      "step_preview",
      "step_preview",
    ]);
    expect(events.filter((e) => e.actor === "operator").map((e) => e.kind)).toEqual([
      "step_state",
      "step_minutes",
    ]);
  });

  it("merges check results by group, within the step's groups and the caps", async () => {
    const t = await boot();
    const { runId } = await startRun(t);
    const checks = (body: unknown) => t.call("PATCH", `/runs/${runId}/steps/checks`, { checks: body });
    const a = await checks({
      layout: { result: "pass", summary: "390 and 1440 clean" },
      speed: { result: "warn" },
    });
    expect(a.body.step.checks).toEqual({
      layout: { result: "pass", summary: "390 and 1440 clean", at: "2026-12-09T12:00:00.000Z" },
      speed: { result: "warn", summary: null, at: "2026-12-09T12:00:00.000Z" },
    });
    const b = await checks({ speed: null, layout: { result: "manual_ok" } });
    expect(b.body.step.checks).toEqual({
      layout: { result: "manual_ok", summary: null, at: "2026-12-09T12:00:00.000Z" },
    });
    expect((await checks({ accessibility: { result: "pass" } })).body).toMatchObject({ field: "checks" });
    expect((await checks({ layout: { result: "great" } })).body).toMatchObject({ field: "checks" });
    expect((await checks(["layout"])).body).toMatchObject({ field: "checks" });
    expect((await checks({ layout: { result: "pass", summary: "x".repeat(1001) } })).body).toMatchObject({
      field: "checks",
    });
    // a step without a group list takes any group id, up to the caps
    const any = (body: unknown) => t.call("PATCH", `/runs/${runId}/steps/intake`, { checks: body });
    const many = Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`g${i}`, { result: "pass" }]));
    expect((await any(many)).body).toMatchObject({ error: "invalid_field", field: "checks" });
    const big = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [`g${i}`, { result: "pass", summary: "y".repeat(1000) }]),
    );
    expect(await any(big)).toEqual({
      status: 413,
      body: { ok: false, error: "checks_too_large", field: "checks" },
    });
    expect((await any({ "Bad Group": { result: "pass" } })).body).toMatchObject({ field: "checks" });
    expect((await t.call("GET", `/runs/${runId}`)).body.steps[0].checks).toEqual({});
    const last = (await t.call("GET", `/runs/${runId}`)).body.events.at(-1);
    expect(last).toMatchObject({
      kind: "step_checks",
      stepId: "checks",
      detail: { set: { layout: "manual_ok" }, removed: ["speed"] },
    });
  });
});

describe("workflow runs: gates", () => {
  it("blocks steps after a pending gate, approves once the step before is done, and sends back", async () => {
    const t = await boot();
    const { runId } = await startRun(t);
    const step = (id: string, body: unknown) => t.call("PATCH", `/runs/${runId}/steps/${id}`, body, OP);
    const gate = (n: number, what: string, body: unknown = {}) =>
      t.call("POST", `/runs/${runId}/gates/${n}/${what}`, body, OP);

    expect(await step("build", { state: "in_progress" })).toEqual({
      status: 409,
      body: { ok: false, error: "gate_pending", gate: 1 },
    });
    expect((await step("launch", { state: "skipped" })).body).toMatchObject({
      error: "gate_pending",
      gate: 1,
    });
    expect((await step("build", { note: "notes are fine" })).status).toBe(200);
    expect((await gate(1, "decision", { decision: "approved" })).body).toEqual({
      ok: false,
      error: "gate_not_ready",
    });

    await step("intake", { state: "done" });
    await step("plan", { state: "done" });
    const waiting = await t.call("GET", "/badge?date=2026-12-09");
    expect(waiting.body).toMatchObject({ gates: 1, count: 1, idleSteps: 0 });
    const req = await gate(1, "request", { note: "Sitemap and copy ready" });
    expect(req.body.gate).toMatchObject({
      state: "pending",
      round: 1,
      requestedAt: "2026-12-09T12:00:00.000Z",
      waiting: true,
    });
    const today = await t.call("GET", "/today?date=2026-12-09");
    expect(today.body.gatesWaiting).toEqual([
      expect.objectContaining({
        runId,
        clientName: "Example Bakery",
        number: 1,
        round: 1,
        since: "2026-12-09T12:00:00.000Z",
      }),
    ]);

    // send back to plan: plan reopens
    const back = await t.call("POST", `/runs/${runId}/gates/1/decision`, {
      decision: "sent_back",
      note: "Tone too formal",
    });
    expect(back.body.gate).toMatchObject({ state: "sent_back", returnedTo: "plan", note: "Tone too formal" });
    expect(back.body.steps.find((s: { id: string }) => s.id === "plan").state).toBe("todo");
    expect(back.body.steps.find((s: { id: string }) => s.id === "intake").state).toBe("done");
    expect((await step("build", { state: "in_progress" })).body).toMatchObject({ error: "gate_pending" });
    expect((await t.call("GET", "/badge")).body.gates).toBe(0);

    await step("plan", { state: "done" });
    expect((await gate(1, "request")).body.gate).toMatchObject({ state: "pending", round: 2 });
    const ok = await t.call("POST", `/runs/${runId}/gates/1/decision`, { decision: "approved" });
    expect(ok.body.gate).toMatchObject({ state: "approved", round: 2, returnedTo: null, waiting: false });
    expect((await gate(1, "decision", { decision: "approved" })).body.error).toBe("gate_already_approved");
    expect((await gate(1, "request")).body.error).toBe("gate_already_approved");
    expect((await step("build", { state: "done" })).body.step.state).toBe("done");
    expect((await step("preview", { state: "in_progress" })).body).toMatchObject({ gate: 2 });

    // gate 2 repeats: approve, preview, then a new round re-pends it
    await step("checks", { state: "done" });
    await gate(2, "decision", { decision: "approved" });
    await step("preview", { state: "in_progress" });
    const round2 = await gate(2, "request");
    expect(round2.body.gate).toMatchObject({ state: "pending", round: 2 });
    expect((await step("preview", { state: "done" })).body).toMatchObject({ gate: 2 });
    await gate(2, "decision", { decision: "approved" });
    await step("preview", { state: "done" });

    // gate 3 sent back to build: build, checks, preview reopen and gate 2 must be approved again
    const b3 = await gate(3, "decision", { decision: "sent_back", returnTo: "build" });
    expect(b3.status).toBe(200);
    const states = Object.fromEntries(
      b3.body.steps.map((s: { id: string; state: string }) => [s.id, s.state]),
    );
    expect(states).toMatchObject({
      intake: "done",
      plan: "done",
      build: "todo",
      checks: "todo",
      preview: "todo",
    });
    const run = (await t.call("GET", `/runs/${runId}`)).body;
    expect(run.gates.map((g: { state: string }) => g.state)).toEqual(["approved", "pending", "sent_back"]);
    expect(run.events.map((e: { kind: string }) => e.kind)).toEqual(
      expect.arrayContaining([
        "step_reopened",
        "gate_reset",
        "gate_sent_back",
        "gate_requested",
        "gate_approved",
      ]),
    );
    expect((await gate(3, "decision", { decision: "sent_back", returnTo: "launch" })).body).toMatchObject({
      field: "returnTo",
    });
    expect((await gate(9, "request")).status).toBe(404);
    expect((await gate(1, "decision", { decision: "maybe" })).body).toMatchObject({ field: "decision" });
  });

  it("a send-back without returnTo or onSendBack is a field error", async () => {
    const t = await boot();
    const id = await t.client();
    const res = await t.call("POST", `/clients/${id}/runs`, {
      workflowId: "made-up-flow",
      version: "0.1.0",
      steps: [
        { id: "a", name: "A" },
        { id: "b", name: "B" },
      ],
      gates: [{ number: 1, title: "Check", afterStep: "a", beforeStep: "b" }],
    });
    const runId = res.body.run.id as string;
    expect((await t.call("POST", `/runs/${runId}/gates/1/decision`, { decision: "sent_back" })).body).toEqual(
      {
        ok: false,
        error: "invalid_field",
        field: "returnTo",
      },
    );
  });
});

describe("workflow runs: status, events, idle steps", () => {
  it("moves status per the rules and refuses step writes on a run that is not active", async () => {
    const t = await boot();
    const { runId } = await startRun(t);
    const status = (to: string) => t.call("PATCH", `/runs/${runId}`, { status: to }, OP);
    expect((await status("active")).body.error).toBe("same_status");
    expect((await status("done")).body.error).toBe("steps_open");
    expect((await status("paused")).body.run.status).toBe("paused");
    expect((await t.call("PATCH", `/runs/${runId}/steps/intake`, { state: "done" })).body.error).toBe(
      "run_not_active",
    );
    expect((await t.call("POST", `/runs/${runId}/gates/1/request`)).body.error).toBe("run_not_active");
    expect((await t.call("POST", `/runs/${runId}/events`, { message: "Client on holiday" })).status).toBe(
      201,
    );
    expect((await status("active")).body.run.status).toBe("active");
    for (const s of ["intake", "plan"]) await t.call("PATCH", `/runs/${runId}/steps/${s}`, { state: "done" });
    await t.call("POST", `/runs/${runId}/gates/1/decision`, { decision: "approved" });
    for (const s of ["build", "checks"])
      await t.call("PATCH", `/runs/${runId}/steps/${s}`, { state: "done" });
    await t.call("POST", `/runs/${runId}/gates/2/decision`, { decision: "approved" });
    await t.call("PATCH", `/runs/${runId}/steps/preview`, { state: "done" });
    await t.call("POST", `/runs/${runId}/gates/3/decision`, { decision: "approved" });
    await t.call("PATCH", `/runs/${runId}/steps/launch`, { state: "skipped" });
    const done = await status("done");
    expect(done.body.run).toMatchObject({ status: "done", endedAt: "2026-12-09T12:00:00.000Z" });
    expect((await status("active")).body.run.endedAt).toBeNull();
    expect((await status("cancelled")).body.run.status).toBe("cancelled");
    expect((await status("active")).body.error).toBe("invalid_transition");
    expect((await status("finished")).body).toMatchObject({ field: "status" });
    // a cancelled run no longer blocks a new one
    const clientId = (await t.call("GET", `/runs/${runId}`)).body.run.clientId as string;
    expect((await t.call("POST", `/clients/${clientId}/runs`, TEMPLATE)).status).toBe(201);
  });

  it("appends free notes and lists a client's events newest first", async () => {
    const t = await boot();
    const { clientId, runId } = await startRun(t);
    const note = await t.call("POST", `/runs/${runId}/events`, { message: "Called about photos" }, OP);
    expect(note.body.event).toMatchObject({
      runId,
      actor: "operator",
      kind: "note",
      detail: { message: "Called about photos" },
    });
    expect((await t.call("POST", `/runs/${runId}/events`, { message: "" })).body).toMatchObject({
      field: "message",
    });
    const ev = await t.call("GET", `/clients/${clientId}/workflow-events?limit=1`, undefined, OP);
    expect(ev.body.events).toEqual([note.body.event]);
    expect((await t.call("GET", `/clients/${clientId}/workflow-events`)).body.events).toHaveLength(2);
    expect((await t.call("GET", `/clients/${clientId}/workflow-events?limit=501`)).body).toMatchObject({
      field: "limit",
    });
  });

  it("surfaces in-progress steps idle past the threshold in Today and the badge", async () => {
    const t = await boot({ COMMONS_CONSULTING_STEP_IDLE_HOURS: "24" });
    const { runId } = await startRun(t);
    await t.call("PATCH", `/runs/${runId}/steps/intake`, { state: "in_progress" });
    t.clock.now = new Date("2026-12-10T11:00:00.000Z");
    expect((await t.call("GET", "/badge?date=2026-12-10")).body.idleSteps).toBe(0);
    t.clock.now = new Date("2026-12-11T13:00:00.000Z");
    const badge = await t.call("GET", "/badge?date=2026-12-11");
    expect(badge.body).toMatchObject({ idleSteps: 1, count: 1 });
    const today = await t.call("GET", "/today?date=2026-12-11");
    expect(today.body.idleSteps).toEqual([
      {
        runId,
        clientId: expect.any(String),
        clientName: "Example Bakery",
        workflowId: "small-business-website",
        stepId: "intake",
        name: "Intake",
        lastActivityAt: "2026-12-09T12:00:00.000Z",
        idleHours: 49,
      },
    ]);
    expect((await t.call("GET", `/runs/${runId}`)).body.run.idleSteps).toBe(1);
    // a paused run is not flagged; any write clears it
    await t.call("PATCH", `/runs/${runId}`, { status: "paused" });
    expect((await t.call("GET", "/badge")).body.idleSteps).toBe(0);
    await t.call("PATCH", `/runs/${runId}`, { status: "active" });
    await t.call("PATCH", `/runs/${runId}/steps/intake`, { addMinutes: 5 });
    expect((await t.call("GET", "/badge")).body.idleSteps).toBe(0);
  });

  it("deletes a run (owner only, not listed for the operator)", async () => {
    const t = await boot();
    const { runId } = await startRun(t);
    expect(OPERATOR_ROUTES.some((r) => r.method === "DELETE")).toBe(false);
    expect((await t.call("DELETE", `/runs/${runId}`, undefined, OP)).body).toEqual({
      ok: false,
      error: "operator_scope",
    });
    expect((await t.call("DELETE", `/runs/${runId}`)).status).toBe(200);
    expect((await t.call("GET", `/runs/${runId}`)).status).toBe(404);
  });

  it("the router refuses the operator outside the workflow routes", async () => {
    const t = await boot();
    const id = await t.client();
    for (const [method, path] of [
      ["GET", "/clients"],
      ["GET", `/clients/${id}`],
      ["PATCH", `/clients/${id}/metadata`],
      ["GET", "/deals"],
      ["GET", "/today"],
      ["GET", "/badge"],
      ["GET", "/summary"],
      ["GET", "/engagements"],
      ["GET", "/time"],
    ] as const) {
      const res = await t.call(method, path, method === "GET" ? undefined : {}, OP);
      expect(res, `${method} ${path}`).toEqual({ status: 403, body: { ok: false, error: "operator_scope" } });
    }
  });
});
