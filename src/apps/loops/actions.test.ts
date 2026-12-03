import { afterEach, describe, expect, it } from "vitest";
import express from "express";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createLoopsRouter } from "./routes";
import { checkBody, cleanText, createRateLimiter, RATE_LIMIT, RATE_WINDOW_MS, writeRequest } from "./actions";

const T0 = Date.parse("2026-12-03T10:00:00.000Z");
const INBOX_ID = "inb_abc123def";

const VIEW = {
  schema: 1,
  generatedAt: "2026-12-03T10:00:00.000Z",
  inbox: [
    {
      id: INBOX_ID,
      kind: "failed",
      loop: "cardlens",
      repo: "vekbui96/cardlens",
      issue: 59,
      title: "t",
      url: "https://github.com/vekbui96/cardlens/issues/59",
      question: "q",
      since: "2026-12-03T09:00:00+00:00",
      blocking: "nothing",
      options: [
        { action: "retry", label: "Retry", needsText: false },
        { action: "close", label: "Close", needsText: false },
      ],
    },
    {
      id: "inb_review0001",
      kind: "review",
      options: [
        { action: "approve", label: "Approve", needsText: false },
        { action: "approve-note", label: "Approve with note", needsText: true },
      ],
    },
    {
      id: "inb_autoapprove01",
      kind: "review",
      autoApproveAt: "2026-12-04T10:00:00-08:00",
      options: [
        { action: "hold", label: "Hold", needsText: false },
        { action: "approve", label: "Approve now", needsText: false },
        { action: "approve-note", label: "Approve with note", needsText: true },
        { action: "close", label: "Close", needsText: false },
      ],
    },
  ],
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const servers: Server[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function setup(opts: { newId?: () => string; noRequestsDir?: boolean } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "loops-actions-"));
  dirs.push(dir);
  const viewFile = path.join(dir, "work-view.json");
  const requests = path.join(dir, "inbox-requests");
  const results = path.join(dir, "inbox-results");
  if (!opts.noRequestsDir) mkdirSync(requests);
  mkdirSync(results);
  writeFileSync(viewFile, JSON.stringify(VIEW));
  const clock = { now: T0 };
  const logs: string[] = [];
  const app = express();
  app.use(
    "/api/apps/loops",
    express.json(),
    createLoopsRouter(
      () => viewFile,
      () => clock.now,
      {
        requestsDir: () => requests,
        resultsDir: () => results,
        log: (m) => logs.push(m),
        ...(opts.newId ? { newId: opts.newId } : {}),
      },
    ),
  );
  const listener = app.listen(0, "127.0.0.1");
  servers.push(listener);
  await new Promise((resolve) => listener.once("listening", resolve));
  const { port } = listener.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}/api/apps/loops`;
  const post = (body: unknown, headers: Record<string, string> = { "X-Commons-Action": "1" }) =>
    fetch(`${base}/actions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Tailscale-User-Login": "Owner@Example.test",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const poll = (id: string) => fetch(`${base}/actions/${id}`);
  const files = () => readdirSync(requests);
  return { dir, viewFile, requests, results, clock, logs, post, poll, files };
}

async function expectError(res: Response, status: number, error: string, dir: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const text = await res.text();
  expect(JSON.parse(text)).toEqual({ ok: false, error });
  expect(text).not.toContain(dir);
  expect(text).not.toMatch(/inbox-requests|inbox-results|ENOENT|EACCES|EPERM|[A-Z]:\\/);
}

describe("POST /api/apps/loops/actions", () => {
  it("writes one request file and answers 202 { requestId }", async () => {
    const { post, requests, files, logs } = await setup();
    const res = await post({ inboxId: INBOX_ID, action: "retry" });
    expect(res.status).toBe(202);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { requestId } = (await res.json()) as { requestId: string };
    expect(requestId).toMatch(UUID);
    expect(files()).toEqual([`${requestId}.json`]);
    const record = JSON.parse(readFileSync(path.join(requests, `${requestId}.json`), "utf8"));
    expect(record).toEqual({
      id: requestId,
      inboxId: INBOX_ID,
      action: "retry",
      at: new Date(T0).toISOString(),
      by: "owner@example.test",
    });
    expect(logs.join("\n")).toContain(requestId);
  });

  it("carries cleaned text for a text action", async () => {
    const { post, requests } = await setup();
    const res = await post({
      inboxId: "inb_review0001",
      action: "approve-note",
      text: "  Ship it\r\nbut \u0007carefully\u202E\t!  ",
    });
    expect(res.status).toBe(202);
    const { requestId } = (await res.json()) as { requestId: string };
    const record = JSON.parse(readFileSync(path.join(requests, `${requestId}.json`), "utf8"));
    expect(record.text).toBe("Ship it\nbut carefully\t!");
  });

  it("accepts hold on an item that offers it, with no text", async () => {
    const { post, requests } = await setup();
    const res = await post({ inboxId: "inb_autoapprove01", action: "hold" });
    expect(res.status).toBe(202);
    const { requestId } = (await res.json()) as { requestId: string };
    const record = JSON.parse(readFileSync(path.join(requests, `${requestId}.json`), "utf8"));
    expect(record).toEqual({
      id: requestId,
      inboxId: "inb_autoapprove01",
      action: "hold",
      at: new Date(T0).toISOString(),
      by: "owner@example.test",
    });
  });

  it("refuses hold where it is not offered, and hold with text", async () => {
    const { dir, post, files } = await setup();
    await expectError(await post({ inboxId: INBOX_ID, action: "hold" }), 409, "not_offered", dir);
    await expectError(await post({ inboxId: "inb_review0001", action: "hold" }), 409, "not_offered", dir);
    await expectError(
      await post({ inboxId: "inb_autoapprove01", action: "hold", text: "wait" }),
      400,
      "text_not_allowed",
      dir,
    );
    expect(files()).toEqual([]);
  });

  it("requires X-Commons-Action: 1 and writes nothing without it", async () => {
    const { dir, post, files } = await setup();
    await expectError(
      await post({ inboxId: INBOX_ID, action: "retry" }, {}),
      403,
      "action_header_required",
      dir,
    );
    await expectError(
      await post({ inboxId: INBOX_ID, action: "retry" }, { "X-Commons-Action": "true" }),
      403,
      "action_header_required",
      dir,
    );
    expect(files()).toEqual([]);
  });

  it("validates the body", async () => {
    const { dir, post, files } = await setup();
    const cases: [unknown, string][] = [
      [[], "invalid_body"],
      [{ inboxId: INBOX_ID, action: "retry", extra: 1 }, "invalid_body"],
      [{ action: "retry" }, "invalid_inbox_id"],
      [{ inboxId: "inb_short", action: "retry" }, "invalid_inbox_id"],
      [{ inboxId: "inb_../../etc", action: "retry" }, "invalid_inbox_id"],
      [{ inboxId: `inb_${"a".repeat(65)}`, action: "retry" }, "invalid_inbox_id"],
      [{ inboxId: "xyz_abcdefgh", action: "retry" }, "invalid_inbox_id"],
      [{ inboxId: INBOX_ID, action: "merge" }, "invalid_action"],
      [{ inboxId: INBOX_ID }, "invalid_action"],
      [{ inboxId: INBOX_ID, action: "retry", text: "hi" }, "text_not_allowed"],
      [{ inboxId: "inb_review0001", action: "approve-note", text: 5 }, "invalid_text"],
      [{ inboxId: "inb_review0001", action: "approve-note", text: "x".repeat(2001) }, "text_too_long"],
      [{ inboxId: "inb_review0001", action: "approve-note" }, "text_required"],
      [{ inboxId: "inb_review0001", action: "approve-note", text: " \u0001 " }, "text_required"],
    ];
    for (const [body, error] of cases) await expectError(await post(body), 400, error, dir);
    expect(files()).toEqual([]);
  });

  it("accepts 2000 characters of text", async () => {
    const { post } = await setup();
    const res = await post({ inboxId: "inb_review0001", action: "approve-note", text: "x".repeat(2000) });
    expect(res.status).toBe(202);
  });

  it("answers 409 not_offered when the inbox does not offer it", async () => {
    const { dir, post, files, viewFile } = await setup();
    await expectError(await post({ inboxId: "inb_unknown01", action: "retry" }), 409, "not_offered", dir);
    await expectError(await post({ inboxId: INBOX_ID, action: "rollback" }), 409, "not_offered", dir);
    rmSync(viewFile);
    await expectError(await post({ inboxId: INBOX_ID, action: "retry" }), 409, "not_offered", dir);
    expect(files()).toEqual([]);
  });

  it("passes on the view's own errors", async () => {
    const { dir, post, viewFile } = await setup();
    writeFileSync(viewFile, "{ broken");
    await expectError(await post({ inboxId: INBOX_ID, action: "retry" }), 502, "view_invalid", dir);
  });

  it("rate-limits to 30 an hour", async () => {
    const { dir, post, clock, files } = await setup();
    for (let i = 0; i < RATE_LIMIT; i++) {
      expect((await post({ inboxId: INBOX_ID, action: "retry" })).status).toBe(202);
    }
    const res = await post({ inboxId: INBOX_ID, action: "retry" });
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    await expectError(res, 429, "rate_limited", dir);
    expect(files()).toHaveLength(RATE_LIMIT);
    clock.now = T0 + RATE_WINDOW_MS + 1;
    expect((await post({ inboxId: INBOX_ID, action: "retry" })).status).toBe(202);
  });

  it("never overwrites: a clashing id is refused and the old file kept", async () => {
    const fixed = "11111111-1111-4111-8111-111111111111";
    const { dir, post, requests } = await setup({ newId: () => fixed });
    expect((await post({ inboxId: INBOX_ID, action: "retry" })).status).toBe(202);
    const before = readFileSync(path.join(requests, `${fixed}.json`), "utf8");
    await expectError(await post({ inboxId: INBOX_ID, action: "close" }), 500, "request_conflict", dir);
    expect(readFileSync(path.join(requests, `${fixed}.json`), "utf8")).toBe(before);
  });

  it("answers 503 inbox_unavailable when the drop folder is missing", async () => {
    const { dir, post } = await setup({ noRequestsDir: true });
    await expectError(await post({ inboxId: INBOX_ID, action: "retry" }), 503, "inbox_unavailable", dir);
  });
});

describe("writeRequest", () => {
  it("maps a write refusal (EACCES/EPERM) to 503 inbox_unavailable", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "loops-ro-"));
    dirs.push(dir);
    // A path under a regular file fails on every platform (ENOTDIR/ENOENT), like a denied folder does.
    const blocker = path.join(dir, "file");
    writeFileSync(blocker, "x");
    expect(writeRequest(blocker, { inboxId: INBOX_ID, action: "retry" }, "o", T0)).toEqual({
      ok: false,
      status: 503,
      error: "inbox_unavailable",
    });
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const ro = path.join(dir, "ro");
      mkdirSync(ro);
      chmodSync(ro, 0o500);
      expect(writeRequest(ro, { inboxId: INBOX_ID, action: "retry" }, "o", T0)).toMatchObject({
        error: "inbox_unavailable",
      });
      chmodSync(ro, 0o700);
    }
  });

  it("refuses an id that is not a uuid (no path from the id)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "loops-id-"));
    dirs.push(dir);
    expect(writeRequest(dir, { inboxId: INBOX_ID, action: "retry" }, "o", T0, () => "../evil")).toMatchObject(
      {
        ok: false,
        error: "internal_error",
      },
    );
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("GET /api/apps/loops/actions/:requestId", () => {
  const ID = "22222222-2222-4222-9222-222222222222";

  it("is pending while there is no result file", async () => {
    const { poll } = await setup();
    const res = await poll(ID);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ status: "pending", detail: null });
  });

  it("returns the hub's result", async () => {
    const { poll, results } = await setup();
    writeFileSync(
      path.join(results, `${ID}.json`),
      JSON.stringify({ status: "rejected", detail: "already handled" }),
    );
    expect(await (await poll(ID)).json()).toEqual({ status: "rejected", detail: "already handled" });
    writeFileSync(
      path.join(results, `${ID}.json`),
      `\uFEFF${JSON.stringify({ status: "applied", extra: 1 })}`,
    );
    expect(await (await poll(ID)).json()).toEqual({ status: "applied", detail: null });
  });

  it("answers 502 result_invalid for a bad result file", async () => {
    const { dir, poll, results } = await setup();
    for (const bad of ["{ nope", JSON.stringify({ status: "done" }), "[]"]) {
      writeFileSync(path.join(results, `${ID}.json`), bad);
      await expectError(await poll(ID), 502, "result_invalid", dir);
    }
  });

  it("validates the id: no path traversal", async () => {
    const { dir, poll, results } = await setup();
    writeFileSync(path.join(dir, "secret.json"), JSON.stringify({ status: "applied", detail: "LEAK" }));
    writeFileSync(path.join(results, "x.json"), JSON.stringify({ status: "applied", detail: "LEAK" }));
    for (const id of [
      "x",
      "..%2fsecret",
      "..%5Csecret",
      "%2e%2e%2fsecret",
      "ABCDEF00-2222-4222-9222-222222222222",
      `${ID}.json`,
      "22222222-2222-1222-9222-222222222222",
    ]) {
      const res = await poll(id);
      const text = await res.text();
      expect(text).not.toContain("LEAK");
      expect([400, 404], id).toContain(res.status);
    }
    await expectError(await poll("x"), 400, "invalid_request_id", dir);
  });
});

describe("helpers", () => {
  it("cleanText keeps newlines and tabs, drops other controls and bidi overrides", () => {
    expect(cleanText("a\r\nb\rc\td\u0000e\u001bf\u202Eg\u2066h")).toBe("a\nb\nc\tdefgh");
  });

  it("checkBody keeps text only for text actions", () => {
    expect(checkBody({ inboxId: INBOX_ID, action: "answer", text: "yes" })).toEqual({
      ok: true,
      body: { inboxId: INBOX_ID, action: "answer", text: "yes" },
    });
  });

  it("rate limiter slides", () => {
    const take = createRateLimiter(2, 1000);
    expect(take(0).ok).toBe(true);
    expect(take(500).ok).toBe(true);
    expect(take(900)).toEqual({ ok: false, retryAfterSec: 1 });
    expect(take(1000).ok).toBe(true);
  });
});
