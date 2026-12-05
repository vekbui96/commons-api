import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OWNER_HEADERS, start, TOKEN } from "./helpers";

// The real src/apps, mounted through discovery (core security in front), as in production. The
// runner and renderer folders point at a temp dir, so nothing reaches D:\services.
const SRC_APPS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "apps");
const VARS = ["COMMONS_STUDIO_DATA_DIR", "COMMONS_STUDIO_AI_DIR", "COMMONS_STUDIO_RENDER_DIR"] as const;

describe("3d-studio behind core security", () => {
  let dir = "";
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "studio-int-"));
    for (const v of VARS) saved[v] = process.env[v];
    process.env.COMMONS_STUDIO_DATA_DIR = path.join(dir, "data");
    process.env.COMMONS_STUDIO_AI_DIR = path.join(dir, "ai");
    process.env.COMMONS_STUDIO_RENDER_DIR = path.join(dir, "render");
  });
  afterEach(() => {
    for (const v of VARS) {
      if (saved[v] === undefined) delete process.env[v];
      else process.env[v] = saved[v];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("is owner only, writes need the CSRF token, and Pages is refused", async () => {
    const { base } = await start({}, { appsDir: SRC_APPS });
    const url = `${base}/api/apps/3d-studio`;
    expect((await fetch(`${url}/projects`)).status).toBe(401);
    const other = await fetch(`${url}/projects`, {
      headers: { ...OWNER_HEADERS, "Tailscale-User-Login": "x@example.test" },
    });
    expect(other.status).toBe(403);
    const status = await fetch(`${url}/status`, { headers: OWNER_HEADERS });
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({
      ok: true,
      renderer: { installed: false },
      runner: { installed: false },
    });

    const json = { ...OWNER_HEADERS, Origin: "http://localhost:5173", "Content-Type": "application/json" };
    const body = JSON.stringify({ name: "Integration" });
    expect((await fetch(`${url}/projects`, { method: "POST", headers: json, body })).status).toBe(403);
    const ok = await fetch(`${url}/projects`, {
      method: "POST",
      headers: { ...json, "X-Commons-Token": TOKEN },
      body,
    });
    expect(ok.status).toBe(201);

    // File GETs (an <img> or <a download>) need only the owner identity: no Origin, no CSRF token.
    const file = await fetch(`${url}/renders/str_0000000000000000/preview/iso.png`, {
      headers: OWNER_HEADERS,
    });
    expect(file.status).toBe(404); // reached the app (unknown render), not refused by security
    expect((await fetch(`${url}/renders/str_0000000000000000/model.stl`)).status).toBe(401);

    // Pages may call other apps, but never this one.
    const pages = await fetch(`${url}/projects`, {
      headers: { ...OWNER_HEADERS, Origin: "https://vekbui96.github.io" },
    });
    expect(pages.status).toBe(403);
  });
});
