import { Router, type Request, type Response } from "express";
import { defineAppRouter } from "../../core";
import { createTrackedFiles } from "./gitIndex";
import { MapError, parseMap } from "./map";
import {
  FileError,
  findPlans,
  firstHeading,
  readTracked,
  SLUG,
  sortPlans,
  splitFrontmatter,
  STATUSES,
  summarize,
  type PlanSummary,
} from "./plans";

/** The private Commons origin: the only browser origin these routes accept (plus loopback). */
export const PRIVATE_ORIGIN = "https://server-pc.tail0e4194.ts.net:8445";
export const DEFAULT_PLANS_DIR = "D:\\projects\\plans";
export const MAP_PATH = "system/map.yaml";
const LOOPBACK_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

export interface PlansDeps {
  env: (name: string) => string | undefined;
  log?: (msg: string) => void;
}

class NotReady extends Error {}
class NotReadyMap extends Error {}

export function createPlansRouter(deps: PlansDeps): Router {
  const log = deps.log ?? (() => undefined);
  const root = () => deps.env("COMMONS_PLANS_DIR") ?? DEFAULT_PLANS_DIR;
  const privateOrigin = () => deps.env("COMMONS_PLANS_PRIVATE_ORIGIN") ?? PRIVATE_ORIGIN;
  const trackedFiles = createTrackedFiles(root);
  const tracked = () => {
    try {
      return trackedFiles();
    } catch {
      throw new NotReady();
    }
  };

  const router = Router();
  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== privateOrigin() && !LOOPBACK_ORIGIN.test(origin)) {
      res.status(403).json({ ok: false, error: "origin_not_allowed" });
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.status(405).json({ ok: false, error: "read_only" });
      return;
    }
    next();
  });

  const handle = (fn: (req: Request) => Record<string, unknown>) => (req: Request, res: Response) => {
    try {
      res.json({ ok: true, ...fn(req) });
    } catch (err) {
      if (err instanceof NotReadyMap) res.status(503).json({ ok: false, error: "map_not_ready" });
      else if (err instanceof FileError) res.status(err.status).json({ ok: false, error: err.code });
      else if (err instanceof NotReady) {
        log("plans checkout not readable");
        res.status(503).json({ ok: false, error: "plans_not_ready" });
      } else if (err instanceof MapError)
        res.status(502).json({ ok: false, error: "map_invalid", detail: err.message });
      else {
        log(`plans error ${err instanceof Error ? err.name : "unknown"}`);
        res.status(500).json({ ok: false, error: "internal_error" });
      }
    }
  };

  const allPlans = (files: Set<string>) =>
    findPlans(files).map((p) => {
      let summary: PlanSummary;
      try {
        summary = summarize(p.slug, p.path, p.kind, readTracked(root(), files, p.path), p.docs.length);
      } catch {
        // unreadable or too big: still listed, without its details (never a silent drop)
        summary = summarize(p.slug, p.path, p.kind, "", p.docs.length);
        log(`plan unreadable ${p.slug}`);
      }
      return { summary, docs: p.docs };
    });

  router.get(
    "/plans",
    handle((req) => {
      const files = tracked();
      const plans = sortPlans(allPlans(files).map((p) => p.summary));
      const statuses: Record<string, number> = Object.fromEntries([...STATUSES, "none"].map((s) => [s, 0]));
      for (const p of plans) statuses[p.status ?? "none"]! += 1;
      const filter = typeof req.query.status === "string" ? req.query.status : undefined;
      const shown = filter
        ? plans.filter((p) => (filter === "none" ? p.status === null : p.status === filter))
        : plans;
      return { plans: shown, statuses };
    }),
  );

  router.get(
    "/plans/:slug",
    handle((req) => {
      const slug = String(req.params.slug ?? "");
      if (!SLUG.test(slug)) throw new FileError(404, "not_found");
      const files = tracked();
      const found = findPlans(files).find((p) => p.slug === slug);
      if (!found) throw new FileError(404, "not_found");
      const text = readTracked(root(), files, found.path);
      const plan = summarize(found.slug, found.path, found.kind, text, found.docs.length);
      const docs = found.docs.map((d) => {
        let title: string | null = null;
        try {
          const { frontmatter, body } = splitFrontmatter(readTracked(root(), files, d));
          title = (typeof frontmatter.title === "string" && frontmatter.title) || firstHeading(body);
        } catch {
          title = null;
        }
        return { path: d, title: title ?? d.split("/").pop()!.replace(/\.md$/i, "") };
      });
      return { plan, markdown: splitFrontmatter(text).body, docs };
    }),
  );

  router.get(
    "/doc",
    handle((req) => {
      const rel = typeof req.query.path === "string" ? req.query.path : "";
      const files = tracked();
      const text = readTracked(root(), files, rel);
      const { frontmatter, body } = splitFrontmatter(text);
      const title =
        (typeof frontmatter.title === "string" && frontmatter.title) ||
        firstHeading(body) ||
        rel.split("/").pop()!.replace(/\.md$/i, "");
      return { path: rel, title, markdown: body, frontmatter };
    }),
  );

  router.get(
    "/map",
    handle(() => {
      const files = tracked();
      let text: string;
      try {
        text = readTracked(root(), files, MAP_PATH, /\.yaml$/i);
      } catch (err) {
        if (err instanceof FileError && err.status === 413) throw new MapError("over 512 KB");
        throw new NotReadyMap();
      }
      return { map: parseMap(text) };
    }),
  );

  return router;
}

export default defineAppRouter(({ env, log }) => createPlansRouter({ env, log }));
