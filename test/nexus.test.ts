import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createHmac, randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { openDatabase } from "../src/core/db";
import { discoverApps } from "../src/core/apps";
import { createAppDbs } from "../src/core/appDb";
import { createLogger } from "../vendor/node-kit/index.ts";
import { operatorEnvName, sha256 } from "../src/core/operator";
import type { SecurityConfig } from "../src/core/security";
import { createServer } from "../src/server";
import { loadConfig, PAGES_ORIGIN } from "../src/config";
import { OWNER, OWNER_HEADERS, TOKEN } from "./helpers";

// The nexus app behind core security: the gateway's operator key and the owner. Test keys only.
const SRC_APPS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "apps");
const KEY = "nxo_" + "B".repeat(43);
const DEVICE_KEY = randomBytes(32).toString("base64");
const N = "/api/apps/nexus";

const open: Server[] = [];
beforeAll(async () => {
  await discoverApps(SRC_APPS);
}, 30_000);
afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

async function boot(extraEnv: NodeJS.ProcessEnv = {}) {
  const env: NodeJS.ProcessEnv = {
    [operatorEnvName("nexus")]: sha256(KEY).toString("hex"),
    COMMONS_NEXUS_DEVICE_KEY: DEVICE_KEY,
    COMMONS_NEXUS_HUB_STATUS: path.join(SRC_APPS, "nexus", "no-such-status.json"),
    COMMONS_NEXUS_AI_DIR: path.join(SRC_APPS, "nexus", "no-such-runner"),
    ...extraEnv,
  };
  const lines: string[] = [];
  const log = createLogger({ app: "commons-api", write: (l) => lines.push(l) });
  const security: SecurityConfig = {
    allowedOrigins: loadConfig({ NODE_ENV: "test" }).allowedOrigins,
    privateNetworkOrigins: [PAGES_ORIGIN],
    ownerLogin: OWNER,
    publicHost: null,
    selfIps: ["100.75.0.1"],
    csrfToken: TOKEN,
  };
  const listener = createServer({
    db: openDatabase(":memory:"),
    security,
    apps: await discoverApps(SRC_APPS),
    env,
    log,
    appDbs: createAppDbs(":memory:", env),
  }).listen(0, "127.0.0.1");
  open.push(listener);
  await new Promise((r) => listener.once("listening", r));
  const base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  const call = async (method: string, p: string, headers: Record<string, string>, body?: unknown) => {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, body: json };
  };
  const op = (method: string, p: string, body?: unknown) =>
    call(method, `${N}${p}`, { Authorization: `Bearer ${KEY}` }, body);
  const owner = (method: string, p: string, body?: unknown) =>
    call(
      method,
      `${N}${p}`,
      method === "GET"
        ? OWNER_HEADERS
        : { ...OWNER_HEADERS, Origin: "http://localhost:5173", "X-Commons-Token": TOKEN },
      body,
    );
  return { base, op, owner, call, lines };
}

const macOf = (secret: string, nonce: string, ts: number) =>
  createHmac("sha256", Buffer.from(secret, "base64url")).update(`${nonce}.${ts}`).digest("base64url");

describe("nexus behind core security", () => {
  it("the owner manages devices; the secret is returned once and verifies a MAC", async () => {
    const t = await boot();
    expect((await t.call("GET", `${N}/devices`, {})).status).toBe(401);
    const created = await t.owner("POST", "/devices", { name: "Desk Nexus" });
    expect(created.status).toBe(201);
    const id = created.body.device.id as string;
    expect(id).toMatch(/^nx-[a-z2-7]{10}$/);
    expect(Buffer.from(created.body.secret, "base64url").length).toBe(32);
    const list = await t.owner("GET", "/devices");
    expect(JSON.stringify(list.body)).not.toContain(created.body.secret);
    expect(list.body.devices[0]).toMatchObject({
      id,
      name: "Desk Nexus",
      character: "vela",
      revokedAt: null,
    });

    const ts = Math.floor(Date.now() / 1000);
    const nonce = randomBytes(24).toString("base64url");
    const good = await t.op("POST", "/devices/verify", {
      device: id,
      nonce,
      ts,
      mac: macOf(created.body.secret, nonce, ts),
    });
    expect(good.body).toEqual({
      ok: true,
      device: { id, name: "Desk Nexus", character: { id: "vela", name: "Vela" } },
    });
    // single-use nonce
    const replay = await t.op("POST", "/devices/verify", {
      device: id,
      nonce,
      ts,
      mac: macOf(created.body.secret, nonce, ts),
    });
    expect(replay.body).toEqual({ ok: false, reason: "replayed_nonce" });
    const n2 = randomBytes(24).toString("base64url");
    const wrong = await t.op("POST", "/devices/verify", {
      device: id,
      nonce: n2,
      ts,
      mac: macOf(randomBytes(32).toString("base64url"), n2, ts),
    });
    expect(wrong.body).toEqual({ ok: false, reason: "bad_mac" });
    const old = ts - 500;
    const stale = await t.op("POST", "/devices/verify", {
      device: id,
      nonce: n2,
      ts: old,
      mac: macOf(created.body.secret, n2, old),
    });
    expect(stale.body).toEqual({ ok: false, reason: "stale_ts" });
    const bad = await t.op("POST", "/devices/verify", { device: id, nonce: n2, ts, mac: "x" });
    expect(bad.status).toBe(400);

    const revoked = await t.owner("POST", `/devices/${id}/revoke`);
    expect(revoked.body.device.revokedAt).not.toBeNull();
    const n3 = randomBytes(24).toString("base64url");
    const after = await t.op("POST", "/devices/verify", {
      device: id,
      nonce: n3,
      ts,
      mac: macOf(created.body.secret, n3, ts),
    });
    expect(after.body).toEqual({ ok: false, reason: "revoked" });
  });

  it("the operator key reaches only the gateway routes, and the owner never the gateway-only ones", async () => {
    const t = await boot();
    const d = await t.owner("POST", "/devices", { name: "Desk" });
    const id = d.body.device.id as string;
    expect((await t.op("GET", "/devices")).body).toEqual({ ok: false, error: "operator_scope" });
    expect((await t.op("POST", "/test-notification", {})).status).toBe(403);
    expect((await t.op("GET", "/health")).status).toBe(200);
    expect((await t.owner("GET", `/devices/${id}/context`)).body).toEqual({
      ok: false,
      error: "operator_only",
    });
    expect((await t.owner("POST", `/devices/${id}/outbox/ack`, { ids: ["x".repeat(10)] })).status).toBe(403);
    expect((await t.owner("GET", "/health")).status).toBe(200);
    // another app's key does not reach nexus, nor nexus's key consulting
    expect(
      (await t.call("GET", "/api/apps/consulting/clients", { Authorization: `Bearer ${KEY}` })).status,
    ).toBe(403);
    // owner writes need the CSRF token
    const noCsrf = await t.call(
      "POST",
      `${N}/devices`,
      { ...OWNER_HEADERS, Origin: "http://localhost:5173", "Content-Type": "application/json" },
      { name: "x" },
    );
    expect(noCsrf.status).toBe(403);
  });

  it("context, turns, facts, notes and tasks round-trip for the gateway", async () => {
    const t = await boot();
    const id = (await t.owner("POST", "/devices", { name: "Desk" })).body.device.id as string;
    const ctx0 = await t.op("GET", `/devices/${id}/context`);
    expect(ctx0.body).toMatchObject({
      ok: true,
      character: { id: "vela", name: "Vela" },
      prefs: { notifyMinPriority: "low", healthAlerts: true, maxSentences: 4 },
      summary: "",
      recent: [],
      facts: [],
    });
    expect(ctx0.body.character.persona).toMatch(/calm navigator/);

    for (let i = 0; i < 8; i++) {
      const r = await t.op("POST", `/devices/${id}/turns`, {
        turn: `turn-000${i}`,
        user: `question ${i}`,
        assistant: `answer ${i}`,
        emotion: "happy",
        ...(i === 7 ? { summary: "made-up summary" } : {}),
      });
      expect(r.status).toBe(201);
    }
    expect(
      (await t.op("POST", `/devices/${id}/turns`, { turn: "turn-0000", user: "a", assistant: "b" })).body,
    ).toEqual({ ok: true, duplicate: true });
    const f = await t.op("POST", `/devices/${id}/facts`, {
      facts: ["Ve likes tea.", "ve likes tea", "Ve has a cat"],
    });
    expect(f.body).toEqual({ ok: true, added: 2, duplicate: 1 });
    const ctx = await t.op("GET", `/devices/${id}/context`);
    expect(ctx.body.recent).toHaveLength(12);
    expect(ctx.body.recent.at(-1)).toEqual({ role: "assistant", text: "answer 7" });
    expect(ctx.body.recent[0]).toEqual({ role: "user", text: "question 2" });
    expect(ctx.body.summary).toBe("made-up summary");
    expect(ctx.body.facts).toEqual(["Ve has a cat", "Ve likes tea."]);

    const note = await t.op("POST", "/notes", {
      device: id,
      id: "note-0001",
      text: "buy filament",
      tags: ["Shop"],
    });
    expect(note.status).toBe(201);
    expect(note.body.note).toMatchObject({ id: "note-0001", tags: ["shop"] });
    const again = await t.op("POST", "/notes", { device: id, id: "note-0001", text: "different" });
    expect(again.body).toMatchObject({ ok: true, duplicate: true, note: { text: "buy filament" } });
    expect((await t.op("POST", "/notes", { id: "note-0002", text: "no device" })).status).toBe(400);
    expect((await t.owner("POST", "/notes", { id: "note-0003", text: "from the page" })).status).toBe(201);
    expect((await t.owner("GET", "/notes")).body.notes).toHaveLength(2);

    const task = await t.op("POST", "/tasks", {
      device: id,
      id: "task-0001",
      text: "what is 2+2",
      kind: "ask",
    });
    expect(task.status).toBe(201);
    expect(task.body).toEqual({ ok: true, task: "task-0001", status: "queued", duplicate: false });
    const dup = await t.op("POST", "/tasks", { device: id, id: "task-0001", text: "x", kind: "ask" });
    expect(dup.body).toMatchObject({ ok: true, task: "task-0001", duplicate: true });
    const req = await t.op("POST", "/tasks", {
      device: id,
      id: "task-0002",
      text: "deploy",
      kind: "request",
    });
    expect(req.status).toBe(501);
    expect(req.body).toEqual({ ok: false, error: "not_implemented" });

    const hist = await t.owner("GET", `/history?device=${id}&limit=3`);
    expect(hist.body.turns.map((x: { turn: string }) => x.turn)).toEqual([
      "turn-0007",
      "turn-0006",
      "turn-0005",
    ]);
  });

  it("outbox: test notification, cursor paging, ack, and the live event stream", async () => {
    const t = await boot();
    const id = (await t.owner("POST", "/devices", { name: "Desk" })).body.device.id as string;

    const ac = new AbortController();
    const stream = await fetch(`${t.base}${N}/devices/${id}/events`, {
      headers: { Authorization: `Bearer ${KEY}` },
      signal: ac.signal,
    });
    expect(stream.headers.get("content-type")).toMatch(/text\/event-stream/);
    const reader = stream.body!.getReader();
    const dec = new TextDecoder();
    let seen = "";
    const readUntil = async (needle: string) => {
      while (!seen.includes(needle)) {
        const { value, done } = await reader.read();
        if (done) break;
        seen += dec.decode(value);
      }
    };
    await readUntil("event: ready");

    const sent = await t.owner("POST", "/test-notification", { title: "Hi", priority: "high" });
    expect(sent.status).toBe(201);
    expect(sent.body.queued).toHaveLength(1);
    await readUntil("event: outbox");
    expect(seen).toContain('"type":"notify"');
    ac.abort();

    const page = await t.op("GET", `/devices/${id}/outbox`);
    expect(page.body.items).toHaveLength(1);
    const msg = page.body.items[0].message;
    expect(msg).toMatchObject({ v: 1, type: "notify", priority: "high", title: "Hi", source: "system" });
    expect(msg.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(typeof msg.nid).toBe("string");
    const empty = await t.op("GET", `/devices/${id}/outbox?after=${page.body.cursor}`);
    expect(empty.body.items).toEqual([]);
    const ack = await t.op("POST", `/devices/${id}/outbox/ack`, { ids: [msg.id, "unknown-id-1"] });
    expect(ack.body).toEqual({ ok: true, acked: 1, unknown: ["unknown-id-1"] });
    expect((await t.op("GET", `/devices/${id}/outbox`)).body.items).toEqual([]);
    expect((await t.op("GET", `/devices/nx-aaaaaaaaaa/outbox`)).status).toBe(404);
  });

  it("device logs reach the commons log and health; health reports misconfiguration", async () => {
    const t = await boot();
    const id = (await t.owner("POST", "/devices", { name: "Desk" })).body.device.id as string;
    const h0 = await t.op("GET", "/health");
    expect(h0.body).toMatchObject({ ok: true, app: "nexus", status: "ok", alert: false });
    const r = await t.op("POST", `/devices/${id}/logs`, {
      entries: [
        { level: "warn", msg: "wifi rssi low" },
        { level: "error", msg: "ota verify failed", ctx: { code: 3 } },
      ],
    });
    expect(r.body).toEqual({ ok: true, stored: 2 });
    expect(t.lines.some((l) => l.includes(`device error ${id}: ota verify failed`))).toBe(true);
    const h1 = await t.op("GET", "/health");
    expect(h1.body).toMatchObject({ ok: false, status: "degraded", alert: true });
    const core = (await (await fetch(`${t.base}/api/health`)).json()) as {
      appHealth: Record<string, { status: string }>;
    };
    expect(core.appHealth.nexus!.status).toBe("degraded");
    expect((await t.owner("GET", `/logs?device=${id}`)).body.entries).toHaveLength(2);

    const bare = await boot({ COMMONS_NEXUS_DEVICE_KEY: "" });
    const h2 = await bare.owner("GET", "/health");
    expect(h2.body).toMatchObject({ status: "misconfigured", alert: true });
    expect((await bare.owner("POST", "/devices", { name: "x" })).body).toEqual({
      ok: false,
      error: "not_configured",
    });
  });

  it("owner settings: character, prefs and facts", async () => {
    const t = await boot();
    const c = await t.owner("PUT", "/character", { name: "Kip", voice: "af_heart" });
    expect(c.body.character).toMatchObject({ id: "vela", name: "Kip" });
    expect(c.body.character).not.toHaveProperty("voice");
    expect((await t.owner("PUT", "/character", { voice: "bad voice!" })).status).toBe(200);
    const p = await t.owner("PUT", "/prefs", { maxSentences: 3, notifyMinPriority: "normal" });
    expect(p.body.prefs).toEqual({ notifyMinPriority: "normal", healthAlerts: true, maxSentences: 3 });
    expect((await t.owner("PUT", "/prefs", { other: 1 })).body).toEqual({
      ok: false,
      error: "invalid_field",
      field: "other",
    });
    expect((await t.owner("GET", "/facts")).body.facts).toEqual([]);
  });
});
