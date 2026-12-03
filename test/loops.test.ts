import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OWNER_HEADERS, start, TOKEN } from "./helpers";

// The real src/apps, mounted through discovery (core security in front), as in production.
const SRC_APPS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "apps");

describe("loops behind core security", () => {
  let dir = "";
  const NAMES = ["COMMONS_WORK_VIEW_PATH", "COMMONS_INBOX_REQUESTS_DIR", "COMMONS_INBOX_RESULTS_DIR"];
  let saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "loops-int-"));
    saved = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]));
    process.env.COMMONS_WORK_VIEW_PATH = path.join(dir, "missing.json");
    process.env.COMMONS_INBOX_REQUESTS_DIR = path.join(dir, "requests");
    process.env.COMMONS_INBOX_RESULTS_DIR = path.join(dir, "results");
  });
  afterEach(() => {
    for (const n of NAMES) {
      if (saved[n] === undefined) delete process.env[n];
      else process.env[n] = saved[n];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("is owner only", async () => {
    const { base } = await start({}, { appsDir: SRC_APPS });
    const url = `${base}/api/apps/loops/view`;
    expect((await fetch(url)).status).toBe(401);
    const other = await fetch(url, {
      headers: { ...OWNER_HEADERS, "Tailscale-User-Login": "x@example.test" },
    });
    expect(other.status).toBe(403);
    // The owner gets through to the app (no file yet: 200 missing, without the path).
    const res = await fetch(url, { headers: OWNER_HEADERS });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ schema: 1, missing: true });
    expect(text).not.toContain(dir);
  });

  it("has no write route for the view", async () => {
    const { base } = await start({}, { appsDir: SRC_APPS });
    const res = await fetch(`${base}/api/apps/loops/view`, { method: "POST", headers: OWNER_HEADERS });
    expect(res.status).not.toBe(200);
  });

  it("inbox actions need the owner, Origin, CSRF token and X-Commons-Action", async () => {
    mkdirSync(path.join(dir, "requests"));
    writeFileSync(
      path.join(dir, "missing.json"),
      JSON.stringify({ schema: 1, inbox: [{ id: "inb_abcdef12", options: [{ action: "retry" }] }] }),
    );
    const { base } = await start({}, { appsDir: SRC_APPS });
    const url = `${base}/api/apps/loops/actions`;
    const body = JSON.stringify({ inboxId: "inb_abcdef12", action: "retry" });
    const json = { "Content-Type": "application/json" };
    const origin = { Origin: "https://vekbui96.github.io" };
    const send = (headers: Record<string, string>) => fetch(url, { method: "POST", headers, body });
    expect(
      (await send({ ...json, ...origin, "X-Commons-Token": TOKEN, "X-Commons-Action": "1" })).status,
    ).toBe(401);
    const stranger = { ...OWNER_HEADERS, "Tailscale-User-Login": "x@example.test" };
    expect((await send({ ...stranger, ...json, ...origin, "X-Commons-Token": TOKEN })).status).toBe(403);
    expect((await send({ ...OWNER_HEADERS, ...json, "X-Commons-Action": "1" })).status).toBe(403);
    expect((await send({ ...OWNER_HEADERS, ...json, ...origin, "X-Commons-Action": "1" })).status).toBe(403);
    const noAction = await send({ ...OWNER_HEADERS, ...json, ...origin, "X-Commons-Token": TOKEN });
    expect(noAction.status).toBe(403);
    expect(await noAction.json()).toEqual({ ok: false, error: "action_header_required" });
    expect(readdirSync(path.join(dir, "requests"))).toEqual([]);

    const ok = await send({
      ...OWNER_HEADERS,
      ...json,
      ...origin,
      "X-Commons-Token": TOKEN,
      "X-Commons-Action": "1",
    });
    expect(ok.status).toBe(202);
    const { requestId } = (await ok.json()) as { requestId: string };
    expect(readdirSync(path.join(dir, "requests"))).toEqual([`${requestId}.json`]);

    // Polling needs the owner too; no result yet = pending.
    expect((await fetch(`${url}/${requestId}`)).status).toBe(401);
    const poll = await fetch(`${url}/${requestId}`, { headers: OWNER_HEADERS });
    expect(await poll.json()).toEqual({ status: "pending", detail: null });
  });
});
