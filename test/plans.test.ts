import { describe, expect, it } from "vitest";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OWNER_HEADERS, start } from "./helpers";

// The real plans router behind core security: owner only.
const SRC_APPS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "apps");

describe("plans behind core security", () => {
  it("is owner only", async () => {
    const { base } = await start({}, { appsDir: SRC_APPS });
    expect((await fetch(`${base}/api/apps/plans/plans`)).status).toBe(401);
    const other = await fetch(`${base}/api/apps/plans/plans`, {
      headers: { ...OWNER_HEADERS, "Tailscale-User-Login": "x@example.test" },
    });
    expect(other.status).toBe(403);
    // the owner gets an answer from the plans router (200 with a checkout, 503 without one, e.g. in CI)
    const owner = await fetch(`${base}/api/apps/plans/plans`, { headers: OWNER_HEADERS });
    expect([200, 503]).toContain(owner.status);
  });
});
