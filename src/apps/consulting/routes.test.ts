import { afterEach, describe, expect, it } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { createConsultingRouter, PRIVATE_ORIGIN } from "./routes";
import { APP_MIGRATIONS } from "./store";
import { monthOf, slugify, weekOf } from "./model";

// Made-up clients only: the Commons repos are public. No real names, ever.

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

async function boot(env: Record<string, string> = {}, now = new Date(2026, 11, 9, 12, 0, 0)) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  const logs: string[] = [];
  const { router } = createConsultingRouter({
    db,
    env: (n) => env[n],
    now: () => now,
    log: (m) => logs.push(m),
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
    return { status: res.status, body: (await res.json()) as Record<string, any>, headers: res.headers };
  };
  return { call, db, logs };
}

describe("consulting model dates", () => {
  it("finds the ISO week and the month", () => {
    expect(weekOf("2026-12-09")).toEqual({ from: "2026-12-07", to: "2026-12-13" });
    expect(weekOf("2026-12-13")).toEqual({ from: "2026-12-07", to: "2026-12-13" });
    expect(monthOf("2026-02-10")).toEqual({ from: "2026-02-01", to: "2026-02-28" });
  });
});

describe("consulting routes", () => {
  it("refuses other origins and answers no-store", async () => {
    const { call } = await boot();
    const pages = await call("GET", "/clients", undefined, { Origin: "https://vekbui96.github.io" });
    expect(pages.status).toBe(403);
    expect(pages.body).toEqual({ ok: false, error: "origin_not_allowed" });
    const priv = await call("GET", "/clients", undefined, { Origin: PRIVATE_ORIGIN });
    expect(priv.status).toBe(200);
    expect(priv.headers.get("cache-control")).toBe("no-store");
  });

  it("runs a deal from lead to done with engagements, time, invoices and the summary", async () => {
    const { call, logs } = await boot();
    const c = await call("POST", "/clients", {
      name: "  Example Bakery ",
      company: "Example Co",
      source: "referral",
    });
    expect(c.status).toBe(201);
    const client = c.body.client;
    expect(client).toMatchObject({
      name: "Example Bakery",
      company: "Example Co",
      email: null,
      openDeals: 0,
    });
    expect(client.id).toBe("c001-example-co");

    const d = await call("POST", "/deals", {
      clientId: client.id,
      title: "New website",
      valueCents: 450000,
      nextStep: "Call back",
      nextDate: "2026-12-09",
    });
    expect(d.status).toBe(201);
    const deal = d.body.deal;
    expect(deal).toMatchObject({
      stage: "lead",
      open: true,
      needsNextStep: false,
      clientName: "Example Bakery",
    });

    // engagements only once active
    const early = await call("POST", "/engagements", {
      dealId: deal.id,
      billing: "hourly",
      rateCents: 12000,
      startDate: "2026-12-08",
    });
    expect(early).toMatchObject({ status: 409, body: { error: "deal_not_active" } });

    for (const stage of ["talking", "proposal_sent", "active"]) {
      const m = await call("POST", `/deals/${deal.id}/stage`, { stage });
      expect(m.status).toBe(200);
    }
    const same = await call("POST", `/deals/${deal.id}/stage`, { stage: "active" });
    expect(same).toMatchObject({ status: 409, body: { error: "same_stage" } });

    const bad = await call("POST", "/engagements", {
      dealId: deal.id,
      billing: "hourly",
      startDate: "2026-12-08",
    });
    expect(bad).toMatchObject({ status: 400, body: { error: "invalid_field", field: "rateCents" } });
    const e = await call("POST", "/engagements", {
      dealId: deal.id,
      billing: "hourly",
      rateCents: 12000,
      startDate: "2026-12-08",
    });
    expect(e.status).toBe(201);
    const eng = e.body.engagement;
    expect(eng).toMatchObject({ title: "New website", currency: "USD", totalCents: null });

    const t1 = await call("POST", "/time", {
      engagementId: eng.id,
      date: "2026-12-08",
      minutes: 90,
      note: "kickoff",
    });
    expect(t1.status).toBe(201);
    expect(t1.body.engagement.totals).toMatchObject({ minutes: 90, weekMinutes: 90, earnedCents: 18000 });
    await call("POST", "/time", { engagementId: eng.id, date: "2026-11-28", minutes: 240 });
    const tooLong = await call("POST", "/time", { engagementId: eng.id, date: "2026-12-08", minutes: 1441 });
    expect(tooLong.body.field).toBe("minutes");

    const inv = await call("POST", "/invoices", {
      engagementId: eng.id,
      number: "2026-001",
      issuedDate: "2026-12-01",
      amountCents: 48000,
    });
    expect(inv.status).toBe(201);
    expect(inv.body.engagement.totals).toMatchObject({
      minutes: 330,
      earnedCents: 66000,
      invoicedCents: 48000,
      paidCents: 0,
      owedCents: 48000,
      uninvoicedCents: 18000,
    });
    const dup = await call("POST", "/invoices", {
      engagementId: eng.id,
      number: "2026-001",
      issuedDate: "2026-12-02",
      amountCents: 1,
    });
    expect(dup).toMatchObject({ status: 409, body: { error: "duplicate_number" } });
    const early2 = await call("PATCH", `/invoices/${inv.body.invoice.id}`, { paidDate: "2026-11-01" });
    expect(early2.body.field).toBe("paidDate");
    const paid = await call("PATCH", `/invoices/${inv.body.invoice.id}`, { paidDate: "2026-12-05" });
    expect(paid.body.engagement.totals).toMatchObject({ paidCents: 48000, owedCents: 0 });

    const sum = await call("GET", "/summary?date=2026-12-09");
    expect(sum.body.summary).toMatchObject({
      openDeals: 1,
      openValueCents: 450000,
      minutesThisMonth: 90,
      minutesThisWeek: 90,
      owedCents: 0,
      paidThisMonthCents: 48000,
      followUpsDue: 1,
      backup: { file: "consulting.db", local: true, offsite: false },
    });
    expect(sum.body.summary.byStage.active).toEqual({ count: 1, valueCents: 450000 });

    const done = await call("POST", `/deals/${deal.id}/stage`, { stage: "done" });
    expect(done.body.deal).toMatchObject({ stage: "done", open: false, needsNextStep: false });
    expect(done.body.deal.closedAt).not.toBeNull();
    expect(done.body.history.map((h: { to: string }) => h.to)).toEqual([
      "lead",
      "talking",
      "proposal_sent",
      "active",
      "done",
    ]);
    expect(done.body.history[0].from).toBeNull();

    // logs carry ids and stages only, never names
    expect(logs.join("\n")).not.toContain("Bakery");
    expect(logs.join("\n")).not.toContain("website");
  });

  it("lost needs a reason; leaving lost clears it", async () => {
    const { call } = await boot();
    const client = (await call("POST", "/clients", { name: "Sample Studio" })).body.client;
    const deal = (await call("POST", "/deals", { clientId: client.id, title: "Audit" })).body.deal;
    expect(deal.needsNextStep).toBe(true);
    const none = await call("POST", `/deals/${deal.id}/stage`, { stage: "lost" });
    expect(none).toMatchObject({ status: 400, body: { field: "lostReason" } });
    const wrong = await call("POST", `/deals/${deal.id}/stage`, { stage: "lost", lostReason: "because" });
    expect(wrong.body.field).toBe("lostReason");
    const lost = await call("POST", `/deals/${deal.id}/stage`, {
      stage: "lost",
      lostReason: "timing",
      lostNote: "next quarter",
    });
    expect(lost.body.deal).toMatchObject({ stage: "lost", lostReason: "timing", lostNote: "next quarter" });
    expect(lost.body.history.at(-1)).toMatchObject({ from: "lead", to: "lost", lostReason: "timing" });
    const back = await call("POST", `/deals/${deal.id}/stage`, { stage: "talking" });
    expect(back.body.deal).toMatchObject({
      stage: "talking",
      lostReason: null,
      lostNote: null,
      closedAt: null,
    });
    const unknown = await call("POST", `/deals/${deal.id}/stage`, { stage: "won" });
    expect(unknown.body.field).toBe("stage");
  });

  it("today lists overdue, due today and deals without a next step; closed deals never", async () => {
    const { call } = await boot();
    const client = (await call("POST", "/clients", { name: "Placeholder Plumbing" })).body.client;
    const mk = (title: string, extra: Record<string, unknown>) =>
      call("POST", "/deals", { clientId: client.id, title, ...extra }).then((r) => r.body.deal);
    const overdue = await mk("A", { nextStep: "Follow up", nextDate: "2026-12-01" });
    const due = await mk("B", { nextStep: "Send proposal", nextDate: "2026-12-09" });
    const later = await mk("C", { nextStep: "Check in", nextDate: "2026-12-20" });
    const noStep = await mk("D", {});
    const closed = await mk("E", { nextStep: "x", nextDate: "2026-11-01" });
    await call("POST", `/deals/${closed.id}/stage`, { stage: "lost", lostReason: "no_reply" });

    const t = await call("GET", "/today?date=2026-12-09");
    expect(t.body.overdue.map((d: { id: string }) => d.id)).toEqual([overdue.id]);
    expect(t.body.dueToday.map((d: { id: string }) => d.id)).toEqual([due.id]);
    expect(t.body.needsNextStep.map((d: { id: string }) => d.id)).toEqual([noStep.id]);
    expect(JSON.stringify(t.body)).not.toContain(later.id);
    // default date is the server's local date (fixed to 2026-12-09 here)
    expect((await call("GET", "/today")).body.date).toBe("2026-12-09");
    expect((await call("GET", "/today?date=2026-13-01")).body).toMatchObject({ error: "invalid_date" });

    const patched = await call("PATCH", `/deals/${noStep.id}`, { nextStep: "Email", nextDate: "2026-12-10" });
    expect(patched.body.deal.needsNextStep).toBe(false);
    const cleared = await call("PATCH", `/deals/${noStep.id}`, { nextDate: null });
    expect(cleared.body.deal).toMatchObject({ nextDate: null, needsNextStep: true });

    const open = await call("GET", "/deals?stage=open");
    expect(open.body.deals).toHaveLength(4);
    expect((await call("GET", "/deals?stage=closed")).body.deals).toHaveLength(1);
    expect((await call("GET", "/deals?stage=nope")).status).toBe(400);
  });

  it("notes timeline: deal must belong to the client; deleting a deal keeps the note", async () => {
    const { call } = await boot();
    const a = (await call("POST", "/clients", { name: "Client A" })).body.client;
    const b = (await call("POST", "/clients", { name: "Client B" })).body.client;
    const dealB = (await call("POST", "/deals", { clientId: b.id, title: "B work" })).body.deal;
    const wrong = await call("POST", "/notes", { clientId: a.id, dealId: dealB.id, body: "x" });
    expect(wrong).toMatchObject({ status: 400, body: { field: "dealId" } });
    const empty = await call("POST", "/notes", { clientId: b.id, body: "   " });
    expect(empty.body.field).toBe("body");
    const n1 = await call("POST", "/notes", {
      clientId: b.id,
      dealId: dealB.id,
      kind: "call",
      body: "First call",
      at: "2026-12-01",
    });
    expect(n1.status).toBe(201);
    expect(n1.body.note).toMatchObject({ kind: "call", at: "2026-12-01T00:00:00.000Z" });
    await call("POST", "/notes", {
      clientId: b.id,
      body: "Later decision",
      kind: "decision",
      at: "2026-12-03T10:00:00Z",
    });
    const got = await call("GET", `/clients/${b.id}`);
    expect(got.body.notes.map((x: { body: string }) => x.body)).toEqual(["Later decision", "First call"]);
    expect(got.body.deals).toHaveLength(1);

    await call("DELETE", `/deals/${dealB.id}`);
    const after = await call("GET", `/clients/${b.id}`);
    expect(after.body.notes).toHaveLength(2);
    expect(after.body.notes[1].dealId).toBeNull();

    expect((await call("DELETE", `/clients/${b.id}`)).status).toBe(200);
    expect((await call("GET", `/clients/${b.id}`)).status).toBe(404);
    expect((await call("GET", "/clients/cl_nothex")).status).toBe(404);
  });

  it("validates fields and ids", async () => {
    const { call } = await boot();
    expect((await call("POST", "/clients", {})).body).toMatchObject({
      error: "invalid_field",
      field: "name",
    });
    expect((await call("POST", "/clients", { name: "x".repeat(201) })).body.field).toBe("name");
    expect((await call("POST", "/clients", { name: "Ok", email: 5 })).body.field).toBe("email");
    const ghost = await call("POST", "/deals", { clientId: "c999-nobody", title: "x" });
    expect(ghost.body.field).toBe("clientId");
    const client = (await call("POST", "/clients", { name: "Demo Shop" })).body.client;
    expect(
      (await call("POST", "/deals", { clientId: client.id, title: "x", valueCents: 1.5 })).body.field,
    ).toBe("valueCents");
    expect(
      (await call("POST", "/deals", { clientId: client.id, title: "x", valueCents: -1 })).body.field,
    ).toBe("valueCents");
    expect(
      (await call("POST", "/deals", { clientId: client.id, title: "x", nextDate: "2026-02-30" })).body.field,
    ).toBe("nextDate");
    expect(
      (await call("POST", "/deals", { clientId: client.id, title: "x", stage: "done" })).body.field,
    ).toBe("stage");

    // fixed billing, then switch to hourly with a rate
    expect(
      (await call("POST", "/deals", { clientId: client.id, title: "x", stage: "active" })).body.field,
    ).toBe("stage");
    const deal = (
      await call("POST", "/deals", { clientId: client.id, title: "Build", stage: "proposal_sent" })
    ).body.deal;
    expect((await call("POST", `/deals/${deal.id}/stage`, { stage: "active" })).status).toBe(200);
    const fixed = await call("POST", "/engagements", {
      dealId: deal.id,
      billing: "fixed",
      totalCents: 300000,
      rateCents: 100,
      startDate: "2026-12-01",
    });
    expect(fixed.body.field).toBe("rateCents");
    const eng = (
      await call("POST", "/engagements", {
        dealId: deal.id,
        billing: "fixed",
        totalCents: 300000,
        startDate: "2026-12-01",
        endDate: "2026-12-31",
      })
    ).body.engagement;
    expect(eng.totals.earnedCents).toBe(300000);
    const noRate = await call("PATCH", `/engagements/${eng.id}`, { billing: "hourly" });
    expect(noRate.body.field).toBe("rateCents");
    const hourly = await call("PATCH", `/engagements/${eng.id}`, { billing: "hourly", rateCents: 10000 });
    expect(hourly.body.engagement).toMatchObject({ billing: "hourly", rateCents: 10000, totalCents: null });
    const badEnd = await call("PATCH", `/engagements/${eng.id}`, { endDate: "2026-11-01" });
    expect(badEnd.body.field).toBe("endDate");
    expect((await call("GET", `/engagements/${eng.id}`)).body).toMatchObject({ time: [], invoices: [] });
  });

  it("gives clients stable c<NNN>-<slug> ids from a counter that is never reused", async () => {
    const { call } = await boot();
    const a = (await call("POST", "/clients", { name: "Ann Example", company: "Acme Bakery" })).body.client;
    expect(a).toMatchObject({
      id: "c001-acme-bakery",
      workspaceRepo: null,
      siteRepo: null,
      environment: null,
    });
    const b = (await call("POST", "/clients", { name: "Bo Sample", slug: "bo" })).body.client;
    expect(b.id).toBe("c002-bo");
    expect((await call("POST", "/clients", { name: "Bad", slug: "Not A Slug" })).body.field).toBe("slug");
    expect((await call("POST", "/clients", { name: "Bad", slug: "x".repeat(25) })).body.field).toBe("slug");
    await call("DELETE", `/clients/${b.id}`);
    const c = (await call("POST", "/clients", { name: "Café Ünïcode & Co!" })).body.client;
    expect(c.id).toBe("c003-cafe-unicode-co");
    // renaming never changes the id
    const renamed = await call("PATCH", `/clients/${a.id}`, { name: "Ann Renamed", company: "Other Ltd" });
    expect(renamed.body.client).toMatchObject({ id: "c001-acme-bakery", company: "Other Ltd" });
    expect((await call("PATCH", `/clients/${a.id}`, { slug: "zzz" })).body.client.id).toBe(
      "c001-acme-bakery",
    );
    // links for later: owner/name repos, free-text environment, null clears
    const linked = await call("PATCH", `/clients/${a.id}`, {
      workspaceRepo: "example-org/c001-acme-bakery-workspace",
      siteRepo: "example-org/c001-acme-bakery-site",
      environment: "c001-acme-bakery",
    });
    expect(linked.body.client).toMatchObject({
      workspaceRepo: "example-org/c001-acme-bakery-workspace",
      siteRepo: "example-org/c001-acme-bakery-site",
      environment: "c001-acme-bakery",
    });
    expect((await call("PATCH", `/clients/${a.id}`, { siteRepo: "no slash" })).body.field).toBe("siteRepo");
    expect(
      (await call("PATCH", `/clients/${a.id}`, { workspaceRepo: null })).body.client.workspaceRepo,
    ).toBeNull();
    expect((await call("GET", `/clients/${a.id}`)).status).toBe(200);
  });

  it("slugify keeps slugs short, ASCII and never empty", () => {
    expect(slugify("Acme Bakery")).toBe("acme-bakery");
    expect(slugify("  ---  ")).toBe("client");
    expect(slugify("北京")).toBe("client");
    expect(slugify("The Very Long Example Company Name Inc")).toBe("the-very-long-example");
    expect(slugify("x".repeat(40))).toBe("x".repeat(24));
  });

  it("enforces stage transitions and lists the allowed next stages", async () => {
    const { call } = await boot();
    const client = (await call("POST", "/clients", { name: "Test Co" })).body.client;
    const deal = (await call("POST", "/deals", { clientId: client.id, title: "T" })).body.deal;
    expect(deal.nextStages).toEqual(["talking", "proposal_sent", "active", "lost"]);
    expect((await call("POST", `/deals/${deal.id}/stage`, { stage: "done" })).body).toEqual({
      ok: false,
      error: "invalid_transition",
    });
    const active = await call("POST", `/deals/${deal.id}/stage`, { stage: "active" });
    expect(active.body.deal.nextStages).toEqual(["done", "lost"]);
    expect((await call("POST", `/deals/${deal.id}/stage`, { stage: "talking" })).status).toBe(409);
    const done = await call("POST", `/deals/${deal.id}/stage`, { stage: "done" });
    expect(done.body.deal.nextStages).toEqual(["active"]);
    // no new engagement on a done deal
    const eng = await call("POST", "/engagements", {
      dealId: deal.id,
      billing: "fixed",
      totalCents: 1000,
      startDate: "2026-12-01",
    });
    expect(eng).toMatchObject({ status: 409, body: { error: "deal_not_active" } });
    expect(
      (await call("POST", `/deals/${deal.id}/stage`, { stage: "lost", lostReason: "price" })).status,
    ).toBe(409);
    const reopened = await call("POST", `/deals/${deal.id}/stage`, { stage: "active" });
    expect(reopened.body.deal).toMatchObject({ stage: "active", closedAt: null });
  });

  it("note kinds are call, email, decision and other (default other)", async () => {
    const { call } = await boot();
    const client = (await call("POST", "/clients", { name: "Notes Co" })).body.client;
    const n = await call("POST", "/notes", { clientId: client.id, body: "hello" });
    expect(n.body.note.kind).toBe("other");
    expect(
      (await call("POST", "/notes", { clientId: client.id, body: "x", kind: "meeting" })).body.field,
    ).toBe("kind");
    expect((await call("PATCH", `/notes/${n.body.note.id}`, { kind: "email" })).body.note.kind).toBe("email");
  });

  it("badge, weekly hours per engagement and money in the summary", async () => {
    const { call, db } = await boot();
    const client = (await call("POST", "/clients", { name: "Week Co" })).body.client;
    const mk = (title: string, nextDate: string | null) =>
      call("POST", "/deals", { clientId: client.id, title, nextStep: "x", nextDate }).then(
        (r) => r.body.deal,
      );
    const old = await mk("Old", "2026-12-01");
    await mk("Today", "2026-12-09");
    await mk("Later", "2026-12-30");
    expect((await call("GET", "/badge?date=2026-12-09")).body).toEqual({
      ok: true,
      date: "2026-12-09",
      count: 1,
      overdue: 1,
      gates: 0,
    });
    expect((await call("GET", "/badge?date=2026-12-31")).body.count).toBe(3);
    expect((await call("GET", "/badge?date=nope")).body).toEqual({ ok: false, error: "invalid_date" });

    await call("POST", `/deals/${old.id}/stage`, { stage: "active" });
    const eng = (
      await call("POST", "/engagements", {
        dealId: old.id,
        billing: "hourly",
        rateCents: 6000,
        startDate: "2026-11-01",
      })
    ).body.engagement;
    for (const [d, m] of [
      ["2026-11-30", 60],
      ["2026-12-01", 30],
      ["2026-12-02", 45],
      ["2026-12-08", 120],
    ] as const)
      await call("POST", "/time", { engagementId: eng.id, date: d, minutes: m });
    const got = await call("GET", `/engagements/${eng.id}?date=2026-12-03`);
    expect(got.body.week).toEqual({ from: "2026-11-30", to: "2026-12-06" });
    expect(got.body.engagement.totals).toMatchObject({ minutes: 255, weekMinutes: 135 });
    expect(got.body.weeks).toEqual([
      { from: "2026-12-07", to: "2026-12-13", minutes: 120 },
      { from: "2026-11-30", to: "2026-12-06", minutes: 135 },
    ]);
    const list = await call("GET", "/engagements?date=2026-12-09");
    expect(list.body.engagements[0].totals.weekMinutes).toBe(120);

    // a bad ?date= on a write is refused before anything is written
    const before = (db.prepare("SELECT COUNT(*) AS c FROM consulting_time").get() as { c: number }).c;
    const bad = await call("POST", "/time?date=2026-02-30", {
      engagementId: eng.id,
      date: "2026-12-08",
      minutes: 5,
    });
    expect(bad).toMatchObject({ status: 400, body: { error: "invalid_date" } });
    expect((db.prepare("SELECT COUNT(*) AS c FROM consulting_time").get() as { c: number }).c).toBe(before);

    await call("POST", "/invoices", {
      engagementId: eng.id,
      number: "T-1",
      issuedDate: "2026-12-01",
      amountCents: 9000,
    });
    await call("POST", "/invoices", {
      engagementId: eng.id,
      number: "T-2",
      issuedDate: "2026-12-02",
      amountCents: 4000,
      paidDate: "2026-12-05",
    });
    const sum = (await call("GET", "/summary?date=2026-12-09")).body.summary;
    expect(sum).toMatchObject({
      invoicedCents: 13000,
      paidCents: 4000,
      owedCents: 9000,
      minutesThisMonth: 195,
    });
  });
});

describe("consulting migration 2", () => {
  it("re-keys v1 clients to c<NNN>-<slug>, re-points children and maps old note kinds", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(APP_MIGRATIONS[0] as string);
    db.exec("PRAGMA user_version = 1");
    const at = "2026-12-05T00:00:00.000Z";
    const later = "2026-12-05T01:00:00.000Z";
    const ins = db.prepare(
      "INSERT INTO consulting_clients (id, name, company, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    );
    ins.run("cl_00000000000000bb", "Second Person", null, later, later);
    ins.run("cl_00000000000000aa", "First Person", "Made Up Ltd", at, at);
    db.prepare(
      `INSERT INTO consulting_deals (id, client_id, title, stage, stage_changed_at, created_at, updated_at)
       VALUES ('dl_0000000000000001', 'cl_00000000000000aa', 'T', 'lead', ?, ?, ?)`,
    ).run(at, at, at);
    db.prepare(
      `INSERT INTO consulting_notes (id, client_id, deal_id, kind, body, at, created_at, updated_at)
       VALUES ('nt_0000000000000001', 'cl_00000000000000aa', 'dl_0000000000000001', 'meeting', 'b', ?, ?, ?)`,
    ).run(at, at, at);

    const { store } = createConsultingRouter({ db, env: () => undefined });
    expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(2);
    expect(store.listClients().map((c) => c.id)).toEqual(["c001-made-up-ltd", "c002-second-person"]);
    expect(store.getDeal("dl_0000000000000001")?.clientId).toBe("c001-made-up-ltd");
    expect(store.getNote("nt_0000000000000001")).toMatchObject({
      clientId: "c001-made-up-ltd",
      kind: "other",
    });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    const next = store.createClient({
      name: "Third",
      company: null,
      source: null,
      email: null,
      phone: null,
      contact: null,
      workspaceRepo: null,
      siteRepo: null,
      environment: null,
      slug: null,
    });
    expect(next.id).toBe("c003-third");
  });
});
