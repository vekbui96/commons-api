import { afterEach, beforeAll, describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { openDatabase } from "../src/core/db";
import { discoverApps } from "../src/core/apps";
import { createAppDbs } from "../src/core/appDb";
import { createLogger } from "../vendor/node-kit/index.ts";
import { loadOperatorKeys, operatorEnvName, sha256 } from "../src/core/operator";
import type { SecurityConfig } from "../src/core/security";
import { createServer } from "../src/server";
import { loadConfig, PAGES_ORIGIN } from "../src/config";
import { FIXTURE_APPS, OWNER, OWNER_HEADERS, TOKEN } from "./helpers";

// The narrow operator key (docs/consulting-contract.md "Operator key"): consulting workflow routes only.
// Made-up clients only; the key below is a test value, never a real one.

const SRC_APPS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "apps");
const KEY = "cop_" + "A".repeat(43);
const HASH = sha256(KEY).toString("hex");
const PUBLIC_HOST = "node.example.ts.net:8445";

const open: Server[] = [];
// The first discoverApps() imports and transforms every app's routes; under a loaded full-suite run that
// cold start alone has passed the 5 s test timeout. Pay it once here, with room to spare (later calls hit
// the module cache).
beforeAll(async () => {
  await discoverApps(SRC_APPS);
}, 30_000);
afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

async function boot(env: NodeJS.ProcessEnv = { [operatorEnvName("consulting")]: HASH }) {
  const lines: string[] = [];
  const log = createLogger({ app: "commons-api", write: (l) => lines.push(l) });
  const apps = await discoverApps(SRC_APPS);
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
    apps,
    env,
    log,
    appDbs: createAppDbs(":memory:", env),
  }).listen(0, "127.0.0.1");
  open.push(listener);
  await new Promise((r) => listener.once("listening", r));
  const { port } = listener.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  const call = async (method: string, p: string, headers: Record<string, string> = {}, body?: unknown) => {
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
    return { status: res.status, body: json, headers: res.headers };
  };
  const op = (method: string, p: string, body?: unknown, extra: Record<string, string> = {}) =>
    call(method, p, { Authorization: `Bearer ${KEY}`, ...extra }, body);
  const owner = (method: string, p: string, body?: unknown) =>
    call(
      method,
      p,
      method === "GET"
        ? OWNER_HEADERS
        : { ...OWNER_HEADERS, Origin: "http://localhost:5173", "X-Commons-Token": TOKEN },
      body,
    );
  return { base, port, call, op, owner, lines, security };
}

const C = "/api/apps/consulting";
const TEMPLATE = {
  workflowId: "small-business-website",
  version: "1.1.0",
  steps: [
    { id: "plan", name: "Plan" },
    { id: "build", name: "Build" },
  ],
  gates: [{ number: 1, title: "Direction and copy", afterStep: "plan", beforeStep: "build" }],
};

describe("operator key: inside its scope", () => {
  it("an unknown client on a workflow read route is 404, not 401", async () => {
    const t = await boot();
    expect(await t.op("GET", `${C}/clients/c999-nobody/runs`).then((r) => [r.status, r.body])).toEqual([
      404,
      { ok: false, error: "not_found" },
    ]);
    expect((await t.op("GET", `${C}/runs/wr_0000000000000000`)).status).toBe(404);
  });

  it("runs a workflow end to end with events marked operator, from server-pc itself too", async () => {
    const t = await boot();
    const client = (await t.owner("POST", `${C}/clients`, { name: "Example Plumbing" })).body.client
      .id as string;
    // a request from this box through serve (X-Forwarded-For = a self IP) is refused for the owner ...
    const selfHeaders = { "Tailscale-User-Login": OWNER, "X-Forwarded-For": "100.75.0.1" };
    expect((await t.call("GET", `${C}/clients/${client}/runs`, selfHeaders)).status).toBe(403);
    // ... but the operator key is the deliberate exception
    const start = await t.op("POST", `${C}/clients/${client}/runs`, TEMPLATE, selfHeaders);
    expect(start.status).toBe(201);
    const runId = start.body.run.id as string;
    expect(JSON.stringify(start.body)).not.toContain("Example Plumbing");
    expect(
      (await t.op("PATCH", `${C}/runs/${runId}/steps/plan`, { state: "done", addMinutes: 25 })).status,
    ).toBe(200);
    expect((await t.op("POST", `${C}/runs/${runId}/gates/1/request`, {})).status).toBe(200);
    expect((await t.op("POST", `${C}/runs/${runId}/gates/1/decision`, { decision: "approved" })).status).toBe(
      200,
    );
    expect((await t.op("PATCH", `${C}/runs/${runId}/steps/build`, { state: "in_progress" })).status).toBe(
      200,
    );
    expect((await t.op("POST", `${C}/runs/${runId}/events`, { message: "Built the hero" })).status).toBe(201);
    expect((await t.op("PATCH", `${C}/runs/${runId}`, { status: "paused" })).status).toBe(200);
    const run = await t.op("GET", `${C}/runs/${runId}`);
    expect(run.body.run.totalMinutes).toBe(25);
    expect(new Set(run.body.events.map((e: { actor: string }) => e.actor))).toEqual(new Set(["operator"]));
    expect((await t.op("GET", `${C}/clients/${client}/workflow-events?limit=2`)).body.events).toHaveLength(2);
    expect((await t.op("GET", `${C}/clients/${client}/runs`)).body.runs).toHaveLength(1);
    // the owner sees the same run and its operator events; Today and the badge stay owner only
    const ownerView = await t.owner("GET", `${C}/runs/${runId}`);
    expect(ownerView.body.events.at(-1).actor).toBe("operator");
  });
});

describe("operator key: the scope boundary", () => {
  it("is refused on every non-workflow consulting route", async () => {
    const t = await boot();
    const client = (await t.owner("POST", `${C}/clients`, { name: "Example Florist" })).body.client
      .id as string;
    const deal = (await t.owner("POST", `${C}/deals`, { clientId: client, title: "Site" })).body.deal
      .id as string;
    const runId = (await t.op("POST", `${C}/clients/${client}/runs`, TEMPLATE)).body.run.id as string;
    const refused: [string, string, unknown?][] = [
      ["GET", `${C}/clients`],
      ["POST", `${C}/clients`, { name: "Nope" }],
      ["GET", `${C}/clients/${client}`],
      ["PATCH", `${C}/clients/${client}`, { name: "Nope" }],
      ["PATCH", `${C}/clients/${client}/metadata`, { metadata: { a: 1 } }],
      ["DELETE", `${C}/clients/${client}`],
      ["GET", `${C}/deals`],
      ["POST", `${C}/deals`, { clientId: client, title: "Nope" }],
      ["GET", `${C}/deals/${deal}`],
      ["PATCH", `${C}/deals/${deal}`, { title: "Nope" }],
      ["POST", `${C}/deals/${deal}/stage`, { stage: "talking" }],
      ["DELETE", `${C}/deals/${deal}`],
      ["POST", `${C}/notes`, { clientId: client, body: "Nope" }],
      ["GET", `${C}/engagements`],
      ["POST", `${C}/engagements`, {}],
      ["GET", `${C}/time`],
      ["POST", `${C}/time`, {}],
      ["POST", `${C}/invoices`, {}],
      ["GET", `${C}/today`],
      ["GET", `${C}/summary`],
      ["GET", `${C}/badge`],
      ["DELETE", `${C}/runs/${runId}`],
      ["HEAD", `${C}/runs/${runId}`],
      ["PUT", `${C}/runs/${runId}`, {}],
      ["GET", `${C}/RUNS/${runId}`],
      ["GET", `${C}/runs/${runId}/steps/plan`],
      ["GET", `${C}/clients/${client}/runs/extra`],
      ["GET", `${C}`],
      ["GET", `${C}/`],
    ];
    for (const [method, p, body] of refused) {
      const res = await t.op(method, p, body);
      expect([res.status, method === "HEAD" ? null : res.body], `${method} ${p}`).toEqual([
        403,
        method === "HEAD" ? null : { ok: false, error: "operator_scope" },
      ]);
    }
    // nothing changed: the client and deal are still there for the owner
    expect((await t.owner("GET", `${C}/clients/${client}`)).body.client.name).toBe("Example Florist");
    expect((await t.owner("GET", `${C}/runs/${runId}`)).status).toBe(200);
  });

  it("is refused on every other app and on /api/session", async () => {
    const t = await boot();
    for (const p of [
      "/api/apps/plans/board",
      "/api/apps/loops/view",
      "/api/apps/profiles/profiles",
      "/api/apps/feedback/batches",
      "/api/apps/resume-tailor/jobs",
      "/api/apps/server-map/architecture",
      "/api/apps/nfc-controls/tags",
      "/api/apps/3d-studio/projects",
      "/api/apps/consulting-evil/clients/c001-x/runs",
      "/api/apps/clients/c001-x/runs",
      "/api/apps/",
    ]) {
      const res = await t.op("GET", p);
      expect([res.status, res.body], p).toEqual([403, { ok: false, error: "operator_scope" }]);
    }
    // /api/session ignores the key: the owner check answers (no identity here)
    const session = await t.op("GET", "/api/session");
    expect(session.status).toBe(401);
    expect(JSON.stringify(session.body)).not.toContain("csrf");
  });

  it("refuses wrong, malformed or missing keys (401) without falling back to the owner identity", async () => {
    const t = await boot();
    const p = `${C}/clients/c999-nobody/runs`;
    for (const auth of [
      `Bearer ${"B".repeat(47)}`,
      "Bearer",
      "Basic abc",
      `bearer ${KEY}`,
      `Bearer ${KEY} x`,
    ]) {
      const res = await t.call("GET", p, { Authorization: auth, ...OWNER_HEADERS });
      expect([res.status, res.body], auth).toEqual([401, { ok: false, error: "operator_key_invalid" }]);
    }
    // with no key configured every bearer call is 401
    const none = await boot({});
    expect((await none.op("GET", p)).body).toEqual({ ok: false, error: "operator_key_invalid" });
    // the owner without an Authorization header is unaffected
    expect((await t.owner("GET", `${C}/clients`)).status).toBe(200);
  });

  it("refuses browsers, Funnel and unexpected hosts", async () => {
    const t = await boot();
    const p = `${C}/clients/c999-nobody/runs`;
    expect((await t.op("GET", p, undefined, { Origin: "http://localhost:5173" })).body.error).toBe(
      "operator_origin_refused",
    );
    expect(
      (await t.op("GET", p, undefined, { Origin: "https://server-pc.tail0e4194.ts.net:8445" })).status,
    ).toBe(403);
    expect((await t.op("GET", p, undefined, { "Tailscale-Funnel-Request": "?1" })).body.error).toBe(
      "operator_via_funnel",
    );
    const withHost = (host: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: t.port,
            path: p,
            headers: { Host: host, Authorization: `Bearer ${KEY}` },
          },
          (res) => {
            let body = "";
            res.on("data", (c) => (body += c));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
          },
        );
        req.on("error", reject);
        req.end();
      });
    expect(await withHost("evil.example.test")).toEqual({
      status: 403,
      body: JSON.stringify({ ok: false, error: "operator_wrong_host" }),
    });
    expect((await withHost(`localhost:${t.port}`)).status).toBe(404);
    expect((await withHost(PUBLIC_HOST)).status).toBe(403); // no public host configured here
    t.security.publicHost = PUBLIC_HOST;
    expect((await withHost(PUBLIC_HOST)).status).toBe(404); // the configured 8445 name is accepted
  });

  it("rate-limits refused keys, and logs every refusal without the key", async () => {
    const t = await boot();
    const p = `${C}/clients/c999-nobody/runs`;
    const bad = `Bearer ${"C".repeat(43)}`;
    for (let i = 0; i < 10; i++) expect((await t.call("GET", p, { Authorization: bad })).status).toBe(401);
    const limited = await t.op("GET", p);
    expect(limited.status).toBe(429);
    expect(limited.body).toEqual({ ok: false, error: "operator_rate_limited" });
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    const refusals = t.lines.filter((l) => l.includes("operator call refused"));
    expect(refusals).toHaveLength(11);
    for (const l of refusals) {
      expect(l).not.toContain(KEY);
      expect(l).not.toContain("C".repeat(43));
    }
    expect(JSON.parse(refusals[0]!)).toMatchObject({
      level: "warn",
      code: "operator_key_invalid",
      status: 401,
      method: "GET",
      path: p,
      reason: "unknown_key",
    });
    expect(JSON.parse(refusals.at(-1)!)).toMatchObject({ code: "operator_rate_limited", status: 429 });
  });

  it("logs scope refusals too", async () => {
    const t = await boot();
    await t.op("GET", `${C}/clients`);
    const line = t.lines.find((l) => l.includes("operator call refused"));
    expect(JSON.parse(line!)).toMatchObject({
      code: "operator_scope",
      keyApp: "consulting",
      path: `${C}/clients`,
    });
  });
});

describe("operator keys: config", () => {
  it("loads a key only for an app that declares operator routes, and warns otherwise", async () => {
    const apps = [
      ...(await discoverApps(SRC_APPS)),
      ...(await discoverApps(FIXTURE_APPS)), // echo: no operator routes
    ];
    const consulting = apps.find((a) => a.id === "consulting")!;
    expect(consulting.operatorRoutes.length).toBeGreaterThan(0);
    expect(apps.filter((a) => a.operatorRoutes.length).map((a) => a.id)).toEqual(["consulting", "nexus"]);
    const ok = loadOperatorKeys({ COMMONS_CONSULTING_OPERATOR_KEY_SHA256: HASH.toUpperCase() }, apps);
    expect(ok.keys.map((k) => k.app)).toEqual(["consulting"]);
    expect(ok.warnings).toEqual([]);
    const bad = loadOperatorKeys(
      { COMMONS_CONSULTING_OPERATOR_KEY_SHA256: "abc", COMMONS_ECHO_OPERATOR_KEY_SHA256: HASH },
      apps,
    );
    expect(bad.keys).toEqual([]);
    expect(bad.warnings).toEqual([
      "COMMONS_CONSULTING_OPERATOR_KEY_SHA256 is not 64 hex characters; the consulting operator key is disabled",
      "COMMONS_ECHO_OPERATOR_KEY_SHA256 is set but app echo declares no operator routes; ignored",
    ]);
    expect(operatorEnvName("3d-studio")).toBe("COMMONS_3D_STUDIO_OPERATOR_KEY_SHA256");
  });
});
