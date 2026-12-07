import { Router, type NextFunction, type Request, type Response } from "express";
import type { DatabaseSync } from "node:sqlite";
import { defineAppRouter, type Caller, type OperatorRoute } from "../../core";
import {
  asBody,
  BILLING,
  canMove,
  checkMetadata,
  cents,
  date,
  FieldError,
  has,
  idField,
  instant,
  isDate,
  LIMITS,
  localDate,
  LOST_REASONS,
  mergeMetadata,
  metadataField,
  minutes,
  NOTE_KINDS,
  oneOf,
  REPO,
  SLUG,
  STAGES,
  START_STAGES,
  text,
  validId,
  weekOf,
  type Billing,
  type Body,
  type Stage,
} from "./model";
import { createStore, migrateApp, type Engagement, type Patch, type Store } from "./store";
import { createRunStore, RunError, type StepPatch } from "./runs";
import {
  DECISIONS,
  minutesChange,
  parseRunStart,
  previewUrl,
  RUN_ID,
  RUN_STATUSES,
  STEP_STATES,
  WORKFLOW_LIMITS,
  type Decision,
  type RunStatus,
  type StepState,
} from "./workflow";

/**
 * The routes the operator key may call (contract "Operator key"): the workflow-run routes only, never client
 * fields, deals, money, notes, metadata, Today/summary/badge or run deletion. Core enforces this list before
 * the router runs; the router checks it again.
 */
export const OPERATOR_ROUTES: readonly OperatorRoute[] = [
  { method: "GET", path: /^\/clients\/[^/]+\/runs\/?$/ },
  { method: "POST", path: /^\/clients\/[^/]+\/runs\/?$/ },
  { method: "GET", path: /^\/clients\/[^/]+\/workflow-events\/?$/ },
  { method: "GET", path: /^\/runs\/[^/]+\/?$/ },
  { method: "PATCH", path: /^\/runs\/[^/]+\/?$/ },
  { method: "PATCH", path: /^\/runs\/[^/]+\/steps\/[^/]+\/?$/ },
  { method: "POST", path: /^\/runs\/[^/]+\/gates\/[^/]+\/(?:request|decision)\/?$/ },
  { method: "POST", path: /^\/runs\/[^/]+\/events\/?$/ },
];

/** Default hours after which an in-progress step with no change counts as idle. */
export const DEFAULT_IDLE_HOURS = 72;

/** The private Commons origin: the only browser origin these routes accept (plus loopback). */
export const PRIVATE_ORIGIN = "https://server-pc.tail0e4194.ts.net:8445";
const LOOPBACK_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

export interface ConsultingDeps {
  db: DatabaseSync;
  env: (name: string) => string | undefined;
  now?: () => Date;
  log?: (msg: string) => void;
  /** Who made the request (core's ctx.caller). Default: the owner. */
  caller?: (req: Request) => Caller;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

const notFound = () => new HttpError(404, "not_found");

export function createConsultingRouter(deps: ConsultingDeps): { router: Router; store: Store } {
  migrateApp(deps.db);
  const log = deps.log ?? (() => undefined);
  const today = () => localDate(deps.now?.() ?? new Date());
  const store = createStore(deps.db, today);
  const privateOrigin = deps.env("COMMONS_CONSULTING_PRIVATE_ORIGIN") ?? PRIVATE_ORIGIN;
  const callerOf = deps.caller ?? (() => "owner" as const);
  const runs = createRunStore(deps.db, {
    now: () => deps.now?.() ?? new Date(),
    idleHours: () => {
      const v = Number(deps.env("COMMONS_CONSULTING_STEP_IDLE_HOURS"));
      return Number.isFinite(v) && v > 0 ? v : DEFAULT_IDLE_HOURS;
    },
  });

  const router = Router();
  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== privateOrigin && !LOOPBACK_ORIGIN.test(origin)) {
      res.status(403).json({ ok: false, error: "origin_not_allowed" });
      return;
    }
    // Defence in depth: core already limits the operator key to OPERATOR_ROUTES.
    if (
      callerOf(req) === "operator" &&
      !OPERATOR_ROUTES.some((r) => r.method === req.method && r.path.test(req.path))
    ) {
      res.status(403).json({ ok: false, error: "operator_scope" });
      return;
    }
    // Checked before any handler, so a write is never committed and then answered 400.
    const d = req.query.date;
    if (d !== undefined && d !== "" && !isDate(d)) {
      res.status(400).json({ ok: false, error: "invalid_date" });
      return;
    }
    next();
  });

  const handle =
    (fn: (req: Request) => Record<string, unknown>, status = 200) =>
    (req: Request, res: Response, next: NextFunction) => {
      try {
        const out = fn(req);
        res.status(status).json({ ok: true, ...out });
      } catch (err) {
        if (err instanceof FieldError)
          res.status(err.status).json({ ok: false, error: err.code, field: err.field });
        else if (err instanceof HttpError) res.status(err.status).json({ ok: false, error: err.code });
        else if (err instanceof RunError)
          res.status(err.status).json({ ...err.extra, ok: false, error: err.code });
        else next(err);
      }
    };

  const body = (req: Request): Body => asBody(req.body ?? {});
  const param = (req: Request, name: string) => String(req.params[name] ?? "");
  const query = (req: Request, name: string): string | undefined => {
    const v = req.query[name];
    return typeof v === "string" && v !== "" ? v : undefined;
  };
  const dayParam = (req: Request) => {
    const d = query(req, "date");
    if (d === undefined) return today();
    if (!isDate(d)) throw new HttpError(400, "invalid_date");
    return d;
  };

  const client = (id: string) => {
    const c = validId("client", id) ? store.getClient(id) : null;
    if (!c) throw notFound();
    return c;
  };
  const deal = (id: string) => {
    const d = validId("deal", id) ? store.getDeal(id) : null;
    if (!d) throw notFound();
    return d;
  };
  const engagement = (id: string, day?: string) => {
    const e = validId("engagement", id) ? store.getEngagement(id, day) : null;
    if (!e) throw notFound();
    return e;
  };
  /** A referenced id in a body that must exist: else 400 invalid_field naming it. */
  const exists = <T>(field: string, value: T | null) => {
    if (value === null) throw new FieldError(field);
    return value;
  };

  // ----- today, summary, badge -----
  router.get(
    "/today",
    handle((req) => ({ ...store.today(dayParam(req)), ...runs.attention() })),
  );
  router.get(
    "/badge",
    handle((req) => {
      const a = runs.attention();
      return store.badge(dayParam(req), { gates: a.gatesWaiting.length, idleSteps: a.idleSteps.length });
    }),
  );
  router.get(
    "/summary",
    handle((req) => ({
      summary: {
        ...store.summary(dayParam(req)),
        backup: { file: "consulting.db", local: true, offsite: offsite(deps.env) },
      },
    })),
  );

  // ----- clients -----
  /** null/"" clears; otherwise must match the pattern. */
  const patterned = (b: Body, key: string, max: number, re: RegExp) => {
    const v = text(b, key, max);
    if (typeof v === "string" && !re.test(v)) throw new FieldError(key);
    return v;
  };
  const clientFields = (b: Body, create: boolean): Patch => ({
    name: text(b, "name", LIMITS.name, { required: create }) ?? undefined,
    company: text(b, "company", LIMITS.short),
    source: text(b, "source", LIMITS.short),
    email: text(b, "email", LIMITS.short),
    phone: text(b, "phone", LIMITS.short),
    contact: text(b, "contact", LIMITS.contact),
    workspace_repo: patterned(b, "workspaceRepo", 140, REPO),
    site_repo: patterned(b, "siteRepo", 140, REPO),
    environment: text(b, "environment", LIMITS.short),
  });
  /** PATCH /clients/:id replaces metadata whole; the JSON string is what is stored. */
  const metadataColumn = (b: Body) => {
    const m = metadataField(b);
    return m === undefined ? undefined : checkMetadata(m);
  };
  router.get(
    "/clients",
    handle(() => ({ clients: store.listClients() })),
  );
  router.post(
    "/clients",
    handle((req) => {
      const b = body(req);
      const f = clientFields(b, true);
      const slug = patterned(b, "slug", LIMITS.slug, SLUG) ?? null;
      const metadata = metadataField(b) ?? {};
      const c = store.createClient({
        slug,
        name: f.name as string,
        company: (f.company ?? null) as string | null,
        source: (f.source ?? null) as string | null,
        email: (f.email ?? null) as string | null,
        phone: (f.phone ?? null) as string | null,
        contact: (f.contact ?? null) as string | null,
        workspaceRepo: (f.workspace_repo ?? null) as string | null,
        siteRepo: (f.site_repo ?? null) as string | null,
        environment: (f.environment ?? null) as string | null,
        metadata,
      });
      log(`client created ${c.id}`);
      return { client: c };
    }, 201),
  );
  router.get(
    "/clients/:id",
    handle((req) => {
      const c = client(param(req, "id"));
      return {
        client: c,
        deals: store.listDeals({ clientId: c.id }),
        notes: store.notesFor({ clientId: c.id }),
      };
    }),
  );
  router.patch(
    "/clients/:id",
    handle((req) => {
      const c = client(param(req, "id"));
      const b = body(req);
      if (has(b, "name")) text(b, "name", LIMITS.name, { required: true });
      const metadata = metadataColumn(b);
      store.updateClient(c.id, { ...clientFields(b, false), metadata });
      if (metadata !== undefined) log(`client metadata replaced ${c.id}`);
      return { client: store.getClient(c.id) };
    }),
  );
  router.patch(
    "/clients/:id/metadata",
    handle((req) => {
      const c = client(param(req, "id"));
      const merged = mergeMetadata(c.metadata, body(req));
      store.updateClient(c.id, { metadata: checkMetadata(merged) });
      log(`client metadata merged ${c.id}`);
      return { client: store.getClient(c.id) };
    }),
  );
  router.delete(
    "/clients/:id",
    handle((req) => {
      const c = client(param(req, "id"));
      store.deleteClient(c.id);
      log(`client deleted ${c.id}`);
      return {};
    }),
  );

  // ----- deals -----
  router.get(
    "/deals",
    handle((req) => {
      const stage = query(req, "stage");
      if (stage !== undefined && stage !== "open" && stage !== "closed" && !STAGES.includes(stage as Stage))
        throw new FieldError("stage");
      const clientId = query(req, "clientId");
      if (clientId !== undefined && !validId("client", clientId)) throw new FieldError("clientId");
      return {
        deals: store.listDeals({
          ...(stage ? { stage: stage as Stage | "open" | "closed" } : {}),
          ...(clientId ? { clientId } : {}),
        }),
      };
    }),
  );
  router.post(
    "/deals",
    handle((req) => {
      const b = body(req);
      const clientId = idField(b, "clientId", "client", { required: true }) as string;
      exists("clientId", store.getClient(clientId));
      const title = text(b, "title", LIMITS.name, { required: true }) as string;
      const stage = oneOf(b, "stage", START_STAGES) ?? "lead";
      const d = store.createDeal({
        clientId,
        title,
        stage,
        valueCents: cents(b, "valueCents") ?? null,
        nextStep: text(b, "nextStep", LIMITS.nextStep) ?? null,
        nextDate: date(b, "nextDate") ?? null,
      });
      log(`deal created ${d.id}`);
      return { deal: d };
    }, 201),
  );
  router.get(
    "/deals/:id",
    handle((req) => {
      const d = deal(param(req, "id"));
      return {
        deal: d,
        history: store.history(d.id),
        notes: store.notesFor({ dealId: d.id }),
        engagements: store.listEngagements(d.id, dayParam(req)),
      };
    }),
  );
  router.patch(
    "/deals/:id",
    handle((req) => {
      const d = deal(param(req, "id"));
      const b = body(req);
      store.updateDeal(d.id, {
        title: text(b, "title", LIMITS.name, { required: has(b, "title") }) ?? undefined,
        value_cents: cents(b, "valueCents"),
        next_step: text(b, "nextStep", LIMITS.nextStep),
        next_date: date(b, "nextDate"),
      });
      return { deal: store.getDeal(d.id) };
    }),
  );
  router.post(
    "/deals/:id/stage",
    handle((req) => {
      const d = deal(param(req, "id"));
      const b = body(req);
      const to = oneOf(b, "stage", STAGES, { required: true }) as Stage;
      if (to === d.stage) throw new HttpError(409, "same_stage");
      if (!canMove(d.stage, to)) throw new HttpError(409, "invalid_transition");
      const lostReason = to === "lost" ? oneOf(b, "lostReason", LOST_REASONS, { required: true })! : null;
      const lostNote = to === "lost" ? (text(b, "lostNote", LIMITS.note) ?? null) : null;
      store.moveDeal(d, to, lostReason, lostNote);
      log(`deal ${d.id} moved ${d.stage} -> ${to}`);
      return { deal: store.getDeal(d.id), history: store.history(d.id) };
    }),
  );
  router.delete(
    "/deals/:id",
    handle((req) => {
      const d = deal(param(req, "id"));
      store.deleteDeal(d.id);
      log(`deal deleted ${d.id}`);
      return {};
    }),
  );

  // ----- notes -----
  const noteDeal = (b: Body, clientId: string): string | null | undefined => {
    const dealId = idField(b, "dealId", "deal");
    if (dealId) {
      const d = store.getDeal(dealId);
      if (!d || d.clientId !== clientId) throw new FieldError("dealId");
    }
    return dealId;
  };
  router.post(
    "/notes",
    handle((req) => {
      const b = body(req);
      const clientId = idField(b, "clientId", "client", { required: true }) as string;
      exists("clientId", store.getClient(clientId));
      const note = store.createNote({
        clientId,
        dealId: noteDeal(b, clientId) ?? null,
        kind: oneOf(b, "kind", NOTE_KINDS) ?? "other",
        body: text(b, "body", LIMITS.body, { required: true }) as string,
        at: instant(b, "at") ?? new Date().toISOString(),
      });
      log(`note created ${note.id}`);
      return { note };
    }, 201),
  );
  router.patch(
    "/notes/:id",
    handle((req) => {
      const id = param(req, "id");
      const note = validId("note", id) ? store.getNote(id) : null;
      if (!note) throw notFound();
      const b = body(req);
      const kind = oneOf(b, "kind", NOTE_KINDS);
      if (kind === null) throw new FieldError("kind");
      store.updateNote(note.id, {
        kind,
        body: has(b, "body") ? (text(b, "body", LIMITS.body, { required: true }) as string) : undefined,
        at: instant(b, "at"),
        deal_id: noteDeal(b, note.clientId),
      });
      return { note: store.getNote(note.id) };
    }),
  );
  router.delete(
    "/notes/:id",
    handle((req) => {
      const id = param(req, "id");
      const note = validId("note", id) ? store.getNote(id) : null;
      if (!note) throw notFound();
      store.deleteNote(note.id);
      return {};
    }),
  );

  // ----- engagements -----
  /** hourly needs rateCents and no totalCents; fixed the other way round. */
  const checkBilling = (billing: Billing, rate: number | null, total: number | null) => {
    if (billing === "hourly" && (rate === null || total !== null))
      throw new FieldError(rate === null ? "rateCents" : "totalCents");
    if (billing === "fixed" && (total === null || rate !== null))
      throw new FieldError(total === null ? "totalCents" : "rateCents");
  };
  const checkDates = (start: string, end: string | null) => {
    if (end !== null && end < start) throw new FieldError("endDate");
  };
  router.get(
    "/engagements",
    handle((req) => {
      const dealId = query(req, "dealId");
      if (dealId !== undefined && !validId("deal", dealId)) throw new FieldError("dealId");
      const day = dayParam(req);
      return { week: weekOf(day), engagements: store.listEngagements(dealId, day) };
    }),
  );
  router.post(
    "/engagements",
    handle((req) => {
      const b = body(req);
      const dealId = idField(b, "dealId", "deal", { required: true }) as string;
      const d = exists("dealId", store.getDeal(dealId));
      if (d.stage !== "active") throw new HttpError(409, "deal_not_active");
      const billing = oneOf(b, "billing", BILLING, { required: true }) as Billing;
      const rateCents = cents(b, "rateCents") ?? null;
      const totalCents = cents(b, "totalCents") ?? null;
      checkBilling(billing, rateCents, totalCents);
      const startDate = date(b, "startDate", { required: true }) as string;
      const endDate = date(b, "endDate") ?? null;
      checkDates(startDate, endDate);
      const e = store.createEngagement({
        dealId,
        title: text(b, "title", LIMITS.name) ?? d.title,
        billing,
        rateCents,
        totalCents,
        startDate,
        endDate,
      });
      log(`engagement created ${e.id}`);
      return { engagement: store.getEngagement(e.id, dayParam(req)) };
    }, 201),
  );
  router.get(
    "/engagements/:id",
    handle((req) => {
      const day = dayParam(req);
      const e = engagement(param(req, "id"), day);
      return {
        week: weekOf(day),
        engagement: e,
        weeks: store.weeks(e.id),
        time: store.listTime({ engagementId: e.id }),
        invoices: store.listInvoices(e.id),
      };
    }),
  );
  router.patch(
    "/engagements/:id",
    handle((req) => {
      const e = engagement(param(req, "id"));
      const b = body(req);
      const billing = oneOf(b, "billing", BILLING);
      if (billing === null) throw new FieldError("billing");
      const rate = cents(b, "rateCents");
      const total = cents(b, "totalCents");
      const next = {
        billing: billing ?? e.billing,
        rate: rate === undefined ? e.rateCents : rate,
        total: total === undefined ? e.totalCents : total,
      };
      // Switching billing clears the other amount unless the PATCH sets it.
      if (billing && billing !== e.billing) {
        if (billing === "hourly" && total === undefined) next.total = null;
        if (billing === "fixed" && rate === undefined) next.rate = null;
      }
      checkBilling(next.billing, next.rate, next.total);
      const startDate = date(b, "startDate");
      if (startDate === null) throw new FieldError("startDate");
      const endDate = date(b, "endDate");
      checkDates(startDate ?? e.startDate, endDate === undefined ? e.endDate : endDate);
      const title = text(b, "title", LIMITS.name);
      if (title === null) throw new FieldError("title");
      store.updateEngagement(e.id, {
        title,
        billing: next.billing,
        rate_cents: next.rate,
        total_cents: next.total,
        start_date: startDate,
        end_date: endDate,
      });
      return { engagement: store.getEngagement(e.id, dayParam(req)) };
    }),
  );
  router.delete(
    "/engagements/:id",
    handle((req) => {
      const e = engagement(param(req, "id"));
      store.deleteEngagement(e.id);
      log(`engagement deleted ${e.id}`);
      return {};
    }),
  );

  // ----- time -----
  const timeEntry = (id: string) => {
    const t = validId("time", id) ? store.getTime(id) : null;
    if (!t) throw notFound();
    return t;
  };
  const engagementOf = (id: string, req: Request): Engagement => store.getEngagement(id, dayParam(req))!;
  router.get(
    "/time",
    handle((req) => {
      const engagementId = query(req, "engagementId");
      if (engagementId !== undefined && !validId("engagement", engagementId))
        throw new FieldError("engagementId");
      const from = query(req, "from");
      const to = query(req, "to");
      if (from !== undefined && !isDate(from)) throw new FieldError("from");
      if (to !== undefined && !isDate(to)) throw new FieldError("to");
      const entries = store.listTime({
        ...(engagementId ? { engagementId } : {}),
        ...(from ? { from } : {}),
        ...(to ? { to } : {}),
      });
      return { entries, totalMinutes: entries.reduce((acc, t) => acc + t.minutes, 0) };
    }),
  );
  router.post(
    "/time",
    handle((req) => {
      const b = body(req);
      const engagementId = idField(b, "engagementId", "engagement", { required: true }) as string;
      exists("engagementId", store.getEngagement(engagementId));
      const entry = store.createTime({
        engagementId,
        date: date(b, "date", { required: true }) as string,
        minutes: minutes(b, "minutes", { required: true }) as number,
        note: text(b, "note", LIMITS.note) ?? null,
      });
      return { entry, engagement: engagementOf(engagementId, req) };
    }, 201),
  );
  router.patch(
    "/time/:id",
    handle((req) => {
      const t = timeEntry(param(req, "id"));
      const b = body(req);
      const day = date(b, "date");
      if (day === null) throw new FieldError("date");
      store.updateTime(t.id, {
        date: day,
        minutes: minutes(b, "minutes"),
        note: text(b, "note", LIMITS.note),
      });
      return { entry: store.getTime(t.id), engagement: engagementOf(t.engagementId, req) };
    }),
  );
  router.delete(
    "/time/:id",
    handle((req) => {
      const t = timeEntry(param(req, "id"));
      store.deleteTime(t.id);
      return { engagement: engagementOf(t.engagementId, req) };
    }),
  );

  // ----- invoices -----
  const invoice = (id: string) => {
    const i = validId("invoice", id) ? store.getInvoice(id) : null;
    if (!i) throw notFound();
    return i;
  };
  router.post(
    "/invoices",
    handle((req) => {
      const b = body(req);
      const engagementId = idField(b, "engagementId", "engagement", { required: true }) as string;
      exists("engagementId", store.getEngagement(engagementId));
      const number = text(b, "number", LIMITS.number, { required: true }) as string;
      const issuedDate = date(b, "issuedDate", { required: true }) as string;
      const amountCents = cents(b, "amountCents", { required: true }) as number;
      const paidDate = date(b, "paidDate") ?? null;
      if (paidDate !== null && paidDate < issuedDate) throw new FieldError("paidDate");
      if (store.invoiceNumberTaken(number)) throw new HttpError(409, "duplicate_number");
      const inv = store.createInvoice({
        engagementId,
        number,
        issuedDate,
        amountCents,
        paidDate,
        note: text(b, "note", LIMITS.note) ?? null,
      });
      log(`invoice recorded ${inv.id}`);
      return { invoice: inv, engagement: engagementOf(engagementId, req) };
    }, 201),
  );
  router.patch(
    "/invoices/:id",
    handle((req) => {
      const inv = invoice(param(req, "id"));
      const b = body(req);
      const number = text(b, "number", LIMITS.number);
      if (number === null) throw new FieldError("number");
      const issuedDate = date(b, "issuedDate");
      if (issuedDate === null) throw new FieldError("issuedDate");
      const amountCents = cents(b, "amountCents");
      if (amountCents === null) throw new FieldError("amountCents");
      const paidDate = date(b, "paidDate");
      const nextPaid = paidDate === undefined ? inv.paidDate : paidDate;
      if (nextPaid !== null && nextPaid < (issuedDate ?? inv.issuedDate)) throw new FieldError("paidDate");
      if (number !== undefined && store.invoiceNumberTaken(number, inv.id))
        throw new HttpError(409, "duplicate_number");
      store.updateInvoice(inv.id, {
        number,
        issued_date: issuedDate,
        amount_cents: amountCents,
        paid_date: paidDate,
        note: text(b, "note", LIMITS.note),
      });
      return { invoice: store.getInvoice(inv.id), engagement: engagementOf(inv.engagementId, req) };
    }),
  );
  router.delete(
    "/invoices/:id",
    handle((req) => {
      const inv = invoice(param(req, "id"));
      store.deleteInvoice(inv.id);
      return { engagement: engagementOf(inv.engagementId, req) };
    }),
  );

  // ----- workflow runs (contract "Workflow runs"; the operator key reaches only OPERATOR_ROUTES) -----
  const actor = (req: Request) => callerOf(req);
  const run = (id: string) => {
    const v = RUN_ID.test(id) ? runs.get(id) : null;
    if (!v) throw notFound();
    return v;
  };
  const runOut = (id: string) => {
    const v = run(id);
    return { run: v.run, steps: v.steps, gates: v.gates, events: runs.events(id) };
  };
  const gateNumber = (req: Request) => {
    const raw = param(req, "number");
    if (!/^[1-9]\d?$/.test(raw)) throw notFound();
    return Number(raw);
  };
  router.get(
    "/clients/:id/runs",
    handle((req) => ({ runs: runs.listForClient(client(param(req, "id")).id) })),
  );
  router.post(
    "/clients/:id/runs",
    handle((req) => {
      const c = client(param(req, "id"));
      const b = body(req);
      let dealId: string | null = null;
      if (has(b, "dealId") && b.dealId !== null) {
        if (actor(req) === "operator") throw new FieldError("dealId", "operator_not_allowed", 403);
        dealId = idField(b, "dealId", "deal") ?? null;
        const d = dealId ? store.getDeal(dealId) : null;
        if (!d || d.clientId !== c.id) throw new FieldError("dealId");
      }
      const start = parseRunStart(b);
      const v = runs.create(c.id, dealId, start, actor(req));
      log(`run started ${v.run.id} for ${c.id} (${start.workflowId}) by ${actor(req)}`);
      return runOut(v.run.id);
    }, 201),
  );
  router.get(
    "/clients/:id/workflow-events",
    handle((req) => {
      const c = client(param(req, "id"));
      const raw = query(req, "limit");
      let limit = WORKFLOW_LIMITS.eventsDefault;
      if (raw !== undefined) {
        if (!/^\d{1,3}$/.test(raw) || Number(raw) < 1 || Number(raw) > WORKFLOW_LIMITS.eventsMax)
          throw new FieldError("limit");
        limit = Number(raw);
      }
      return { events: runs.clientEvents(c.id, limit) };
    }),
  );
  router.get(
    "/runs/:runId",
    handle((req) => runOut(param(req, "runId"))),
  );
  router.patch(
    "/runs/:runId",
    handle((req) => {
      const v = run(param(req, "runId"));
      const to = oneOf(body(req), "status", RUN_STATUSES, { required: true }) as RunStatus;
      const out = runs.setStatus(v.run.id, to, actor(req));
      log(`run ${v.run.id} ${v.run.status} -> ${to} by ${actor(req)}`);
      return { run: out.run };
    }),
  );
  router.patch(
    "/runs/:runId/steps/:stepId",
    handle((req) => {
      const v = run(param(req, "runId"));
      const stepId = param(req, "stepId");
      if (!v.steps.some((x) => x.id === stepId)) throw notFound();
      const b = body(req);
      const state = oneOf(b, "state", STEP_STATES);
      if (state === null) throw new FieldError("state");
      const patch: StepPatch = {};
      if (state !== undefined) patch.state = state as StepState;
      const m = minutesChange(b);
      if (m) patch.minutes = m;
      const note = text(b, "note", WORKFLOW_LIMITS.stepNote);
      if (note !== undefined) patch.note = note;
      const url = previewUrl(b);
      if (url !== undefined) patch.previewUrl = url;
      if (has(b, "checks")) patch.checks = b.checks;
      const out = runs.patchStep(v.run.id, stepId, patch, actor(req));
      log(`run ${v.run.id} step ${stepId} updated by ${actor(req)}`);
      return { run: out.run, step: out.steps.find((x) => x.id === stepId) };
    }),
  );
  router.post(
    "/runs/:runId/gates/:number/request",
    handle((req) => {
      const v = run(param(req, "runId"));
      const number = gateNumber(req);
      if (!v.gates.some((g) => g.number === number)) throw notFound();
      const note = text(body(req), "note", WORKFLOW_LIMITS.decisionNote) ?? null;
      const out = runs.requestGate(v.run.id, number, note, actor(req));
      log(`run ${v.run.id} gate ${number} requested by ${actor(req)}`);
      return { run: out.run, gate: out.gates.find((g) => g.number === number) };
    }),
  );
  router.post(
    "/runs/:runId/gates/:number/decision",
    handle((req) => {
      const v = run(param(req, "runId"));
      const number = gateNumber(req);
      if (!v.gates.some((g) => g.number === number)) throw notFound();
      const b = body(req);
      const decision = oneOf(b, "decision", DECISIONS, { required: true }) as Decision;
      const note = text(b, "note", WORKFLOW_LIMITS.decisionNote) ?? null;
      let returnTo: string | null | undefined;
      if (has(b, "returnTo") && b.returnTo !== null) {
        if (typeof b.returnTo !== "string") throw new FieldError("returnTo");
        returnTo = b.returnTo;
      }
      const out = runs.decideGate(v.run.id, number, decision, note, returnTo, actor(req));
      log(`run ${v.run.id} gate ${number} ${decision} by ${actor(req)}`);
      return { run: out.run, gate: out.gates.find((g) => g.number === number), steps: out.steps };
    }),
  );
  router.post(
    "/runs/:runId/events",
    handle((req) => {
      const v = run(param(req, "runId"));
      const message = text(body(req), "message", WORKFLOW_LIMITS.message, { required: true }) as string;
      return { event: runs.addNote(v.run.id, message, actor(req)) };
    }, 201),
  );
  router.delete(
    "/runs/:runId",
    handle((req) => {
      const v = run(param(req, "runId"));
      runs.delete(v.run.id);
      log(`run deleted ${v.run.id}`);
      return {};
    }),
  );

  return { router, store };
}

/** consulting.db is offsite only when COMMONS_OFFSITE_DBS lists it (it does not, today). */
function offsite(env: (name: string) => string | undefined): boolean {
  return (env("COMMONS_OFFSITE_DBS") ?? "")
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .includes("consulting.db");
}

export default defineAppRouter(
  ({ ownDb, env, log, caller }) => createConsultingRouter({ db: ownDb(), env, log, caller }).router,
  { operatorRoutes: OPERATOR_ROUTES },
);
