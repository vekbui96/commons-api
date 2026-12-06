import { afterEach, describe, expect, it } from "vitest";
import express from "express";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { parseIndex } from "./gitIndex";
import { countOpenQuestions, safeRelPath, splitFrontmatter } from "./plans";
import { createPlansRouter, PRIVATE_ORIGIN } from "./routes";

// A throwaway git checkout per test: tracked plans, a gitignored private file and an untracked one.

const servers: Server[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" });

const MAP = `schema: 1
updated: 2026-12-05
groups:
  - id: box
    label: The box
nodes:
  - id: ve
    label: Ve
    kind: person
  - id: api
    label: Example API
    kind: service
    group: box
    summary: Serves things
    code: somewhere
    plan: 2026-12-05-alpha
edges:
  - from: ve
    to: api
    label: uses
flows:
  - id: use-it
    label: Use it
    steps:
      - from: ve
        to: api
        label: asks
`;

function makeRepo(files: Record<string, string>, extra: (dir: string) => void = () => undefined) {
  const dir = mkdtempSync(path.join(tmpdir(), "plans-repo-"));
  dirs.push(dir);
  git(dir, "init", "-q");
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(dir, ...rel.split("/"));
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  git(dir, "add", "-A");
  extra(dir);
  return dir;
}

const FILES: Record<string, string> = {
  ".gitignore": "private/\n",
  "README.md": "# Plans repo\n",
  "2026-12-05-alpha/README.md": `---
title: Alpha plan
status: approved
phase: 1
updated: 2026-12-05
---
# Alpha (heading)

Body with a [link](backend.md).

## Open questions for Ve
1. First?
2. Second?
   - not counted (indented)
- Third?

## Later
- not a question
`,
  "2026-12-05-alpha/backend.md": "# Alpha backend\n\nDetails.\n",
  "2026-11-01-beta/README.md": "# Beta without frontmatter\n\n## Open Questions\n- one\n",
  "2026-12-01-gamma/README.md": "---\nstatus: shipped\ntitle: [broken\n---\n# Gamma\n",
  "2026-12-02-loose-note.md": "# A loose note\n",
  "undated/README.md": "# Undated plan\n",
  "system/map.yaml": MAP,
};

async function boot(dir: string, env: Record<string, string> = {}) {
  const app = express();
  app.use("/p", createPlansRouter({ env: (n) => (n === "COMMONS_PLANS_DIR" ? dir : env[n]) }));
  const server = app.listen(0, "127.0.0.1");
  servers.push(server);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/p`;
  return async (p: string, init: RequestInit = {}) => {
    const res = await fetch(`${base}${p}`, init);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.status, body: (await res.json()) as Record<string, any>, headers: res.headers };
  };
}

describe("git index reader", () => {
  it("matches git ls-files for index versions 2 and 4", () => {
    const dir = makeRepo(FILES);
    const lsFiles = git(dir, "ls-files", "-z").split("\0").filter(Boolean);
    expect(parseIndex(readFileSync(path.join(dir, ".git", "index")))).toEqual(lsFiles);
    git(dir, "update-index", "--index-version", "4");
    expect(parseIndex(readFileSync(path.join(dir, ".git", "index")))).toEqual(lsFiles);
  });
});

describe("plans helpers", () => {
  it("counts open questions and parses frontmatter safely", () => {
    expect(countOpenQuestions("# T\n## Open questions\n1. a\n2. b\n### sub\n- c\n## Next\n- d\n")).toBe(3);
    expect(countOpenQuestions("# T\n- a\n")).toBe(0);
    expect(splitFrontmatter("---\ntitle: [x\n---\nbody").frontmatter).toEqual({});
    expect(splitFrontmatter("no frontmatter").body).toBe("no frontmatter");
  });
  it("only accepts plain relative markdown paths", () => {
    expect(safeRelPath("a/b.md")).toBe(true);
    for (const bad of [
      "../a.md",
      "a/../b.md",
      "/a.md",
      "a\\b.md",
      "C:/a.md",
      "a/b.txt",
      "",
      "a//b.md",
      "./a.md",
    ])
      expect(safeRelPath(bad)).toBe(false);
  });
});

describe("plans routes", () => {
  it("lists plans newest first with frontmatter, nulls when missing or invalid", async () => {
    const call = await boot(makeRepo(FILES));
    const r = await call("/plans");
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.body.plans.map((p: { slug: string }) => p.slug)).toEqual([
      "2026-12-05-alpha",
      "2026-12-02-loose-note",
      "2026-12-01-gamma",
      "2026-11-01-beta",
      "undated",
    ]);
    const [alpha, loose, gamma, beta] = r.body.plans;
    expect(alpha).toEqual({
      slug: "2026-12-05-alpha",
      path: "2026-12-05-alpha/README.md",
      kind: "folder",
      title: "Alpha plan",
      date: "2026-12-05",
      status: "approved",
      phase: "1",
      updated: "2026-12-05",
      openQuestions: 3,
      docs: 1,
    });
    expect(loose).toMatchObject({ kind: "file", path: "2026-12-02-loose-note.md", title: "A loose note" });
    expect(gamma).toMatchObject({ status: null, title: "Gamma", phase: null });
    expect(beta).toMatchObject({ status: null, openQuestions: 1, title: "Beta without frontmatter" });
    expect(r.body.statuses).toEqual({ idea: 0, approved: 1, "in-progress": 0, done: 0, parked: 0, none: 4 });
    const filtered = await call("/plans?status=approved");
    expect(filtered.body.plans).toHaveLength(1);
  });

  it("serves a plan and its docs without the frontmatter", async () => {
    const call = await boot(makeRepo(FILES));
    const r = await call("/plans/2026-12-05-alpha");
    expect(r.status).toBe(200);
    expect(r.body.markdown.startsWith("# Alpha (heading)")).toBe(true);
    expect(r.body.docs).toEqual([{ path: "2026-12-05-alpha/backend.md", title: "Alpha backend" }]);
    const doc = await call(`/doc?path=${encodeURIComponent("2026-12-05-alpha/backend.md")}`);
    expect(doc.body).toMatchObject({ ok: true, title: "Alpha backend", frontmatter: {} });
    expect((await call("/plans/nope")).status).toBe(404);
  });

  it("refuses untracked, gitignored, traversal and non-markdown paths with a plain 404", async () => {
    const dir = makeRepo(FILES, (d) => {
      mkdirSync(path.join(d, "private"), { recursive: true });
      writeFileSync(path.join(d, "private", "resume.md"), "# secret resume\n");
      writeFileSync(path.join(d, "untracked.md"), "# not added\n");
      writeFileSync(path.join(d, "2026-12-05-alpha", "draft.md"), "# draft\n");
    });
    const call = await boot(dir);
    for (const p of [
      "private/resume.md",
      "untracked.md",
      "2026-12-05-alpha/draft.md",
      "../outside.md",
      "2026-12-05-alpha/../README.md",
      ".gitignore",
      "system/map.yaml",
      ".git/config",
    ]) {
      const r = await call(`/doc?path=${encodeURIComponent(p)}`);
      expect(r.status, p).toBe(404);
      expect(r.body).toEqual({ ok: false, error: "not_found" });
    }
    const list = await call("/plans");
    expect(JSON.stringify(list.body)).not.toContain("resume");
    expect(JSON.stringify(list.body)).not.toContain("untracked");
    const alpha = await call("/plans/2026-12-05-alpha");
    expect(alpha.body.docs).toHaveLength(1);
  });

  it("caps the size", async () => {
    const call = await boot(makeRepo({ ...FILES, "big.md": `# Big\n${"x".repeat(600 * 1024)}` }));
    expect((await call("/doc?path=big.md")).body).toEqual({ ok: false, error: "file_too_large" });
    const list = await call("/plans");
    expect(list.body.plans.find((p: { slug: string }) => p.slug === "big")).toMatchObject({ title: "big" });
  });

  it("serves the system map as checked JSON", async () => {
    const call = await boot(makeRepo(FILES));
    const r = await call("/map");
    expect(r.status).toBe(200);
    expect(r.body.map).toMatchObject({
      schema: 1,
      updated: "2026-12-05",
      groups: [{ id: "box", label: "The box", summary: null }],
      edges: [{ from: "ve", to: "api", label: "uses" }],
      flows: [{ id: "use-it", steps: [{ from: "ve", to: "api", label: "asks" }] }],
    });
    expect(r.body.map.nodes[1]).toEqual({
      id: "api",
      label: "Example API",
      kind: "service",
      group: "box",
      summary: "Serves things",
      code: "somewhere",
      deploy: null,
      plan: "2026-12-05-alpha",
    });
  });

  it("map errors: invalid is 502 with a detail, missing is 503", async () => {
    const bad = await boot(
      makeRepo({
        ...FILES,
        "system/map.yaml": MAP.replace("to: api\n    label: uses", "to: nope\n    label: uses"),
      }),
    );
    expect((await bad("/map")).body).toEqual({
      ok: false,
      error: "map_invalid",
      detail: "edge 1: unknown node 'nope'",
    });
    const { "system/map.yaml": _m, ...noMap } = FILES;
    const missing = await boot(makeRepo(noMap));
    expect((await missing("/map")).body).toEqual({ ok: false, error: "map_not_ready" });
  });

  it("no checkout is 503; other origins and writes are refused", async () => {
    const none = mkdtempSync(path.join(tmpdir(), "plans-none-"));
    dirs.push(none);
    const call = await boot(none);
    expect((await call("/plans")).body).toEqual({ ok: false, error: "plans_not_ready" });
    const repo = await boot(makeRepo(FILES));
    expect((await repo("/plans", { headers: { Origin: "https://vekbui96.github.io" } })).status).toBe(403);
    expect((await repo("/plans", { headers: { Origin: PRIVATE_ORIGIN } })).status).toBe(200);
    expect((await repo("/plans", { method: "POST" })).body).toEqual({ ok: false, error: "read_only" });
  });
});
