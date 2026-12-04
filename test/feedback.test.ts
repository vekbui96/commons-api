import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OWNER_HEADERS, start, TOKEN } from "./helpers";

// The real src/apps, mounted through discovery (core security in front), as in production.
const SRC_APPS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "apps");
const VARS = ["COMMONS_FEEDBACK_SPOOL_DIR", "COMMONS_FEEDBACK_DATA_DIR"] as const;
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

describe("feedback behind core security", () => {
  let dir = "";
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "feedback-int-"));
    mkdirSync(path.join(dir, "spool", "outbox"), { recursive: true });
    for (const v of VARS) saved[v] = process.env[v];
    process.env.COMMONS_FEEDBACK_SPOOL_DIR = path.join(dir, "spool");
    process.env.COMMONS_FEEDBACK_DATA_DIR = path.join(dir, "data");
  });
  afterEach(() => {
    for (const v of VARS) {
      if (saved[v] === undefined) delete process.env[v];
      else process.env[v] = saved[v];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("is owner only, and writes need the CSRF token", async () => {
    const { base } = await start({}, { appsDir: SRC_APPS });
    const url = `${base}/api/apps/feedback`;
    expect((await fetch(`${url}/inbox`)).status).toBe(401);
    const other = await fetch(`${url}/inbox`, {
      headers: { ...OWNER_HEADERS, "Tailscale-User-Login": "x@example.test" },
    });
    expect(other.status).toBe(403);
    expect((await fetch(`${url}/inbox`, { headers: OWNER_HEADERS })).status).toBe(200);

    const json = { ...OWNER_HEADERS, Origin: "http://localhost:5173", "Content-Type": "application/json" };
    expect((await fetch(`${url}/batches`, { method: "POST", headers: json, body: "{}" })).status).toBe(403);
    const ok = await fetch(`${url}/batches`, {
      method: "POST",
      headers: { ...json, "X-Commons-Token": TOKEN },
      body: "{}",
    });
    expect(ok.status).toBe(201);
    const id = ((await ok.json()) as { batch: { id: string } }).batch.id;
    const item = await fetch(`${url}/batches/${id}/items`, {
      method: "POST",
      headers: { ...json, "X-Commons-Token": TOKEN },
      body: JSON.stringify({ note: "n", area: { app: "a" }, route: "#/", viewport: "desktop" }),
    });
    const itemId = ((await item.json()) as { item: { id: string } }).item.id;
    const shot = `${url}/batches/${id}/items/${itemId}/screenshot`;
    const png = { ...OWNER_HEADERS, Origin: "http://localhost:5173", "Content-Type": "image/png" };
    expect((await fetch(shot, { method: "PUT", headers: png, body: PNG })).status).toBe(403);
    expect(
      (await fetch(shot, { method: "PUT", headers: { ...png, "X-Commons-Token": TOKEN }, body: PNG })).status,
    ).toBe(200);
    // Over the cap: the core error handler answers 413.
    const big = await fetch(shot, {
      method: "PUT",
      headers: { ...png, "X-Commons-Token": TOKEN },
      body: Buffer.alloc(4 * 1024 * 1024 + 10),
    });
    expect(big.status).toBe(413);
  });
});
