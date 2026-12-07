/**
 * Consulting's tables (prefix consulting_) live in the app's OWN file, consulting.db (ctx.ownDb()),
 * never in commons.db. Migrations are append-only; the applied count is that file's PRAGMA user_version.
 */
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  checkMetadata,
  clientId as makeClientId,
  isOpen,
  monthOf,
  newId,
  parseMetadata,
  slugify,
  STAGES,
  TRANSITIONS,
  weekOf,
  type Billing,
  type LostReason,
  type Metadata,
  type NoteKind,
  type Stage,
} from "./model";

/** A migration is SQL, or a function for steps SQL alone cannot do (it runs inside the same transaction). */
export type Migration = string | ((db: DatabaseSync) => void);

export const APP_MIGRATIONS: readonly Migration[] = [
  // 1: clients, deals (+ stage history), notes, engagements, time entries, invoices.
  `CREATE TABLE consulting_clients (
     id         TEXT PRIMARY KEY,
     name       TEXT NOT NULL,
     company    TEXT,
     source     TEXT,
     email      TEXT,
     phone      TEXT,
     contact    TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   ) WITHOUT ROWID;
   CREATE TABLE consulting_deals (
     id               TEXT PRIMARY KEY,
     client_id        TEXT NOT NULL REFERENCES consulting_clients (id) ON DELETE CASCADE,
     title            TEXT NOT NULL,
     stage            TEXT NOT NULL,
     value_cents      INTEGER,
     lost_reason      TEXT,
     lost_note        TEXT,
     next_step        TEXT,
     next_date        TEXT,
     stage_changed_at TEXT NOT NULL,
     closed_at        TEXT,
     created_at       TEXT NOT NULL,
     updated_at       TEXT NOT NULL
   ) WITHOUT ROWID;
   CREATE INDEX consulting_deals_client ON consulting_deals (client_id);
   CREATE TABLE consulting_stage_history (
     id          INTEGER PRIMARY KEY,
     deal_id     TEXT NOT NULL REFERENCES consulting_deals (id) ON DELETE CASCADE,
     from_stage  TEXT,
     to_stage    TEXT NOT NULL,
     lost_reason TEXT,
     at          TEXT NOT NULL
   );
   CREATE INDEX consulting_stage_history_deal ON consulting_stage_history (deal_id, id);
   CREATE TABLE consulting_notes (
     id         TEXT PRIMARY KEY,
     client_id  TEXT NOT NULL REFERENCES consulting_clients (id) ON DELETE CASCADE,
     deal_id    TEXT REFERENCES consulting_deals (id) ON DELETE SET NULL,
     kind       TEXT NOT NULL,
     body       TEXT NOT NULL,
     at         TEXT NOT NULL,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   ) WITHOUT ROWID;
   CREATE INDEX consulting_notes_client ON consulting_notes (client_id, at);
   CREATE TABLE consulting_engagements (
     id          TEXT PRIMARY KEY,
     deal_id     TEXT NOT NULL REFERENCES consulting_deals (id) ON DELETE CASCADE,
     title       TEXT NOT NULL,
     billing     TEXT NOT NULL,
     rate_cents  INTEGER,
     total_cents INTEGER,
     currency    TEXT NOT NULL DEFAULT 'USD',
     start_date  TEXT NOT NULL,
     end_date    TEXT,
     created_at  TEXT NOT NULL,
     updated_at  TEXT NOT NULL
   ) WITHOUT ROWID;
   CREATE INDEX consulting_engagements_deal ON consulting_engagements (deal_id);
   CREATE TABLE consulting_time (
     id            TEXT PRIMARY KEY,
     engagement_id TEXT NOT NULL REFERENCES consulting_engagements (id) ON DELETE CASCADE,
     date          TEXT NOT NULL,
     minutes       INTEGER NOT NULL,
     note          TEXT,
     created_at    TEXT NOT NULL
   ) WITHOUT ROWID;
   CREATE INDEX consulting_time_engagement ON consulting_time (engagement_id, date);
   CREATE TABLE consulting_invoices (
     id            TEXT PRIMARY KEY,
     engagement_id TEXT NOT NULL REFERENCES consulting_engagements (id) ON DELETE CASCADE,
     number        TEXT NOT NULL UNIQUE,
     issued_date   TEXT NOT NULL,
     amount_cents  INTEGER NOT NULL,
     paid_date     TEXT,
     note          TEXT,
     created_at    TEXT NOT NULL,
     updated_at    TEXT NOT NULL
   ) WITHOUT ROWID;
   CREATE INDEX consulting_invoices_engagement ON consulting_invoices (engagement_id);`,

  // 2 (2026-12-06): stable client ids c<NNN>-<slug> from a never-reused counter, nullable links to the
  // client's workspace repo, site repo and environment, note kinds call|email|decision|other.
  (db) => {
    db.exec(`ALTER TABLE consulting_clients ADD COLUMN workspace_repo TEXT;
      ALTER TABLE consulting_clients ADD COLUMN site_repo TEXT;
      ALTER TABLE consulting_clients ADD COLUMN environment TEXT;
      CREATE TABLE consulting_counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID;
      UPDATE consulting_notes SET kind = 'other' WHERE kind NOT IN ('call', 'email', 'decision', 'other');`);
    // Re-key any clients made under migration 1 (cl_<hex>), oldest first. Children are re-pointed in
    // the same transaction; foreign keys are checked at COMMIT.
    db.exec("PRAGMA defer_foreign_keys = ON");
    const old = db
      .prepare("SELECT id, name, company FROM consulting_clients ORDER BY created_at, id")
      .all() as { id: string; name: string; company: string | null }[];
    let seq = 0;
    for (const c of old) {
      const id = makeClientId(++seq, slugify(c.company ?? c.name));
      db.prepare("UPDATE consulting_clients SET id = ? WHERE id = ?").run(id, c.id);
      db.prepare("UPDATE consulting_deals SET client_id = ? WHERE client_id = ?").run(id, c.id);
      db.prepare("UPDATE consulting_notes SET client_id = ? WHERE client_id = ?").run(id, c.id);
    }
    db.prepare("INSERT INTO consulting_counters (name, value) VALUES ('client', ?)").run(seq);
  },

  // 3 (2026-12-06): free-form client metadata, a JSON object stored as TEXT; existing clients get {}.
  `ALTER TABLE consulting_clients ADD COLUMN metadata TEXT NOT NULL DEFAULT '{}';`,

  // 4 (2026-12-06): workflow runs (step tracking): runs, their steps and gates (copied from the template at
  // start), and an append-only event log. Contract "Workflow runs"; store in runs.ts.
  `CREATE TABLE consulting_runs (
     id          TEXT PRIMARY KEY,
     client_id   TEXT NOT NULL REFERENCES consulting_clients (id) ON DELETE CASCADE,
     deal_id     TEXT REFERENCES consulting_deals (id) ON DELETE SET NULL,
     workflow_id TEXT NOT NULL,
     version     TEXT NOT NULL,
     status      TEXT NOT NULL,
     started_at  TEXT NOT NULL,
     ended_at    TEXT,
     updated_at  TEXT NOT NULL
   ) WITHOUT ROWID;
   CREATE INDEX consulting_runs_client ON consulting_runs (client_id, started_at);
   CREATE INDEX consulting_runs_deal ON consulting_runs (deal_id);
   CREATE TABLE consulting_run_steps (
     run_id           TEXT NOT NULL REFERENCES consulting_runs (id) ON DELETE CASCADE,
     step_id          TEXT NOT NULL,
     name             TEXT NOT NULL,
     ord              INTEGER NOT NULL,
     agents           TEXT NOT NULL DEFAULT '[]',
     check_groups     TEXT NOT NULL DEFAULT '[]',
     optional         INTEGER NOT NULL DEFAULT 0,
     state            TEXT NOT NULL DEFAULT 'todo',
     started_at       TEXT,
     done_at          TEXT,
     minutes          INTEGER NOT NULL DEFAULT 0,
     note             TEXT,
     preview_url      TEXT,
     checks           TEXT NOT NULL DEFAULT '{}',
     last_activity_at TEXT NOT NULL,
     PRIMARY KEY (run_id, step_id)
   ) WITHOUT ROWID;
   CREATE TABLE consulting_run_gates (
     run_id       TEXT NOT NULL REFERENCES consulting_runs (id) ON DELETE CASCADE,
     number       INTEGER NOT NULL,
     title        TEXT NOT NULL,
     after_step   TEXT NOT NULL,
     before_step  TEXT NOT NULL,
     repeats      INTEGER NOT NULL DEFAULT 0,
     on_send_back TEXT,
     state        TEXT NOT NULL DEFAULT 'pending',
     round        INTEGER NOT NULL DEFAULT 1,
     requested_at TEXT,
     decided_at   TEXT,
     note         TEXT,
     returned_to  TEXT,
     PRIMARY KEY (run_id, number)
   ) WITHOUT ROWID;
   CREATE TABLE consulting_run_events (
     id          INTEGER PRIMARY KEY,
     run_id      TEXT NOT NULL REFERENCES consulting_runs (id) ON DELETE CASCADE,
     at          TEXT NOT NULL,
     actor       TEXT NOT NULL,
     kind        TEXT NOT NULL,
     step_id     TEXT,
     gate_number INTEGER,
     detail      TEXT NOT NULL DEFAULT '{}'
   );
   CREATE INDEX consulting_run_events_run ON consulting_run_events (run_id, id);`,
];

export function migrateApp(db: DatabaseSync): number {
  const version = () => (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  for (let i = version(); i < APP_MIGRATIONS.length; i++) {
    db.exec("BEGIN");
    try {
      const m = APP_MIGRATIONS[i]!;
      if (typeof m === "string") db.exec(m);
      else m(db);
      db.exec(`PRAGMA user_version = ${i + 1}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  return version();
}

// ---------- shapes (contract) ----------

export interface Client {
  id: string;
  name: string;
  company: string | null;
  source: string | null;
  email: string | null;
  phone: string | null;
  contact: string | null;
  workspaceRepo: string | null;
  siteRepo: string | null;
  environment: string | null;
  metadata: Metadata;
  openDeals: number;
  createdAt: string;
  updatedAt: string;
}

export interface Deal {
  id: string;
  clientId: string;
  clientName: string;
  title: string;
  stage: Stage;
  open: boolean;
  nextStages: Stage[];
  valueCents: number | null;
  lostReason: LostReason | null;
  lostNote: string | null;
  nextStep: string | null;
  nextDate: string | null;
  needsNextStep: boolean;
  stageChangedAt: string;
  closedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StageChange {
  from: Stage | null;
  to: Stage;
  lostReason: LostReason | null;
  at: string;
}

export interface Note {
  id: string;
  clientId: string;
  dealId: string | null;
  kind: NoteKind;
  body: string;
  at: string;
  createdAt: string;
  updatedAt: string;
}

export interface Totals {
  minutes: number;
  weekMinutes: number;
  earnedCents: number;
  invoicedCents: number;
  paidCents: number;
  owedCents: number;
  uninvoicedCents: number;
}

export interface Engagement {
  id: string;
  dealId: string;
  clientId: string;
  clientName: string;
  dealTitle: string;
  title: string;
  billing: Billing;
  rateCents: number | null;
  totalCents: number | null;
  currency: "USD";
  startDate: string;
  endDate: string | null;
  totals: Totals;
  createdAt: string;
  updatedAt: string;
}

export interface TimeEntry {
  id: string;
  engagementId: string;
  date: string;
  minutes: number;
  note: string | null;
  createdAt: string;
}

export interface Invoice {
  id: string;
  engagementId: string;
  number: string;
  issuedDate: string;
  amountCents: number;
  paidDate: string | null;
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

type Row = Record<string, unknown>;
const s = (v: unknown) => v as string;
const sn = (v: unknown) => (v === null || v === undefined ? null : String(v));
const n = (v: unknown) => Number(v ?? 0);
const nn = (v: unknown) => (v === null || v === undefined ? null : Number(v));

function toClient(r: Row): Client {
  return {
    id: s(r.id),
    name: s(r.name),
    company: sn(r.company),
    source: sn(r.source),
    email: sn(r.email),
    phone: sn(r.phone),
    contact: sn(r.contact),
    workspaceRepo: sn(r.workspace_repo),
    siteRepo: sn(r.site_repo),
    environment: sn(r.environment),
    metadata: parseMetadata(s(r.metadata ?? "{}"), s(r.id)),
    openDeals: n(r.open_deals),
    createdAt: s(r.created_at),
    updatedAt: s(r.updated_at),
  };
}

function toDeal(r: Row): Deal {
  const stage = s(r.stage) as Stage;
  const open = isOpen(stage);
  const nextStep = sn(r.next_step);
  const nextDate = sn(r.next_date);
  return {
    id: s(r.id),
    clientId: s(r.client_id),
    clientName: s(r.client_name),
    title: s(r.title),
    stage,
    open,
    nextStages: [...TRANSITIONS[stage]],
    valueCents: nn(r.value_cents),
    lostReason: sn(r.lost_reason) as LostReason | null,
    lostNote: sn(r.lost_note),
    nextStep,
    nextDate,
    needsNextStep: open && (nextStep === null || nextDate === null),
    stageChangedAt: s(r.stage_changed_at),
    closedAt: sn(r.closed_at),
    createdAt: s(r.created_at),
    updatedAt: s(r.updated_at),
  };
}

function toNote(r: Row): Note {
  return {
    id: s(r.id),
    clientId: s(r.client_id),
    dealId: sn(r.deal_id),
    kind: s(r.kind) as NoteKind,
    body: s(r.body),
    at: s(r.at),
    createdAt: s(r.created_at),
    updatedAt: s(r.updated_at),
  };
}

function toTime(r: Row): TimeEntry {
  return {
    id: s(r.id),
    engagementId: s(r.engagement_id),
    date: s(r.date),
    minutes: n(r.minutes),
    note: sn(r.note),
    createdAt: s(r.created_at),
  };
}

function toInvoice(r: Row): Invoice {
  return {
    id: s(r.id),
    engagementId: s(r.engagement_id),
    number: s(r.number),
    issuedDate: s(r.issued_date),
    amountCents: n(r.amount_cents),
    paidDate: sn(r.paid_date),
    note: sn(r.note),
    createdAt: s(r.created_at),
    updatedAt: s(r.updated_at),
  };
}

const CLIENT_SELECT = `SELECT c.*, (SELECT COUNT(*) FROM consulting_deals d WHERE d.client_id = c.id
  AND d.stage IN ('lead','talking','proposal_sent','active')) AS open_deals FROM consulting_clients c`;
const DEAL_SELECT = `SELECT d.*, c.name AS client_name FROM consulting_deals d
  JOIN consulting_clients c ON c.id = d.client_id`;
const ENGAGEMENT_SELECT = `SELECT e.*, d.client_id AS client_id, d.title AS deal_title, c.name AS client_name,
  (SELECT COALESCE(SUM(minutes), 0) FROM consulting_time t WHERE t.engagement_id = e.id) AS minutes,
  (SELECT COALESCE(SUM(minutes), 0) FROM consulting_time t WHERE t.engagement_id = e.id
     AND t.date BETWEEN :weekFrom AND :weekTo) AS week_minutes,
  (SELECT COALESCE(SUM(amount_cents), 0) FROM consulting_invoices i WHERE i.engagement_id = e.id) AS invoiced,
  (SELECT COALESCE(SUM(amount_cents), 0) FROM consulting_invoices i WHERE i.engagement_id = e.id
     AND i.paid_date IS NOT NULL) AS paid
  FROM consulting_engagements e JOIN consulting_deals d ON d.id = e.deal_id
  JOIN consulting_clients c ON c.id = d.client_id`;

export type Patch = Record<string, SQLInputValue | undefined>;

export interface WeekTotal {
  from: string;
  to: string;
  minutes: number;
}

export type NewClient = Omit<Client, "id" | "metadata" | "openDeals" | "createdAt" | "updatedAt"> & {
  slug: string | null;
  metadata?: Metadata;
};

export function createStore(db: DatabaseSync, today: () => string) {
  const nowIso = () => new Date().toISOString();

  const all = (sql: string, ...params: SQLInputValue[]) => db.prepare(sql).all(...params) as Row[];
  const one = (sql: string, ...params: SQLInputValue[]) => db.prepare(sql).get(...params) as Row | undefined;

  /** UPDATE table SET only the given columns (undefined skipped) + updated_at. */
  const update = (table: string, id: string, cols: Patch, touch = true) => {
    const entries = Object.entries(cols).filter(([, v]) => v !== undefined) as [string, SQLInputValue][];
    if (touch) entries.push(["updated_at", nowIso()]);
    if (!entries.length) return;
    db.prepare(`UPDATE ${table} SET ${entries.map(([k]) => `${k} = ?`).join(", ")} WHERE id = ?`).run(
      ...entries.map(([, v]) => v),
      id,
    );
  };

  const toEngagement = (r: Row): Engagement => {
    const billing = s(r.billing) as Billing;
    const rate = nn(r.rate_cents);
    const total = nn(r.total_cents);
    const minutes = n(r.minutes);
    const earned = billing === "hourly" ? Math.round((minutes * (rate ?? 0)) / 60) : (total ?? 0);
    const invoiced = n(r.invoiced);
    const paid = n(r.paid);
    return {
      id: s(r.id),
      dealId: s(r.deal_id),
      clientId: s(r.client_id),
      clientName: s(r.client_name),
      dealTitle: s(r.deal_title),
      title: s(r.title),
      billing,
      rateCents: rate,
      totalCents: total,
      currency: "USD",
      startDate: s(r.start_date),
      endDate: sn(r.end_date),
      totals: {
        minutes,
        weekMinutes: n(r.week_minutes),
        earnedCents: earned,
        invoicedCents: invoiced,
        paidCents: paid,
        owedCents: invoiced - paid,
        uninvoicedCents: Math.max(0, earned - invoiced),
      },
      createdAt: s(r.created_at),
      updatedAt: s(r.updated_at),
    };
  };

  const engagementsWhere = (day: string | undefined, where: string, ...params: SQLInputValue[]) => {
    const week = weekOf(day ?? today());
    return db
      .prepare(`${ENGAGEMENT_SELECT} ${where}`)
      .all({ weekFrom: week.from, weekTo: week.to }, ...params)
      .map((r) => toEngagement(r as Row));
  };

  return {
    // ----- clients -----
    listClients: () => all(`${CLIENT_SELECT} ORDER BY c.name COLLATE NOCASE, c.id`).map(toClient),
    getClient(id: string): Client | null {
      const r = one(`${CLIENT_SELECT} WHERE c.id = ?`, id);
      return r ? toClient(r) : null;
    },
    /** Takes the next number from the client counter (never reused, even after a delete). */
    createClient(c: NewClient): Client {
      const at = nowIso();
      let id = "";
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("UPDATE consulting_counters SET value = value + 1 WHERE name = 'client'").run();
        const seq = n(one("SELECT value FROM consulting_counters WHERE name = 'client'")?.value);
        if (seq < 1) throw new Error("consulting client counter missing");
        id = makeClientId(seq, c.slug ?? slugify(c.company ?? c.name));
        db.prepare(
          `INSERT INTO consulting_clients (id, name, company, source, email, phone, contact, workspace_repo,
             site_repo, environment, metadata, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          c.name,
          c.company,
          c.source,
          c.email,
          c.phone,
          c.contact,
          c.workspaceRepo,
          c.siteRepo,
          c.environment,
          checkMetadata(c.metadata ?? {}),
          at,
          at,
        );
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      return this.getClient(id)!;
    },
    updateClient(id: string, cols: Patch) {
      update("consulting_clients", id, cols);
    },
    deleteClient(id: string) {
      db.prepare("DELETE FROM consulting_clients WHERE id = ?").run(id);
    },

    // ----- deals -----
    getDeal(id: string): Deal | null {
      const r = one(`${DEAL_SELECT} WHERE d.id = ?`, id);
      return r ? toDeal(r) : null;
    },
    listDeals(filter: { stage?: Stage | "open" | "closed"; clientId?: string }): Deal[] {
      const where: string[] = [];
      const params: SQLInputValue[] = [];
      if (filter.stage === "open") where.push("d.stage IN ('lead','talking','proposal_sent','active')");
      else if (filter.stage === "closed") where.push("d.stage IN ('done','lost')");
      else if (filter.stage) {
        where.push("d.stage = ?");
        params.push(filter.stage);
      }
      if (filter.clientId) {
        where.push("d.client_id = ?");
        params.push(filter.clientId);
      }
      const sql = `${DEAL_SELECT} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY d.updated_at DESC, d.id`;
      return all(sql, ...params).map(toDeal);
    },
    createDeal(d: {
      clientId: string;
      title: string;
      stage: Stage;
      valueCents: number | null;
      nextStep: string | null;
      nextDate: string | null;
    }): Deal {
      const id = newId("deal");
      const at = nowIso();
      db.exec("BEGIN");
      try {
        db.prepare(
          `INSERT INTO consulting_deals (id, client_id, title, stage, value_cents, next_step, next_date,
             stage_changed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(id, d.clientId, d.title, d.stage, d.valueCents, d.nextStep, d.nextDate, at, at, at);
        db.prepare(
          "INSERT INTO consulting_stage_history (deal_id, from_stage, to_stage, lost_reason, at) VALUES (?, NULL, ?, NULL, ?)",
        ).run(id, d.stage, at);
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      return this.getDeal(id)!;
    },
    updateDeal(id: string, cols: Patch) {
      update("consulting_deals", id, cols);
    },
    moveDeal(deal: Deal, to: Stage, lostReason: LostReason | null, lostNote: string | null) {
      const at = nowIso();
      const closed = !isOpen(to);
      db.exec("BEGIN");
      try {
        db.prepare(
          `UPDATE consulting_deals SET stage = ?, lost_reason = ?, lost_note = ?, stage_changed_at = ?,
             closed_at = ?, updated_at = ? WHERE id = ?`,
        ).run(
          to,
          to === "lost" ? lostReason : null,
          to === "lost" ? lostNote : null,
          at,
          closed ? at : null,
          at,
          deal.id,
        );
        db.prepare(
          "INSERT INTO consulting_stage_history (deal_id, from_stage, to_stage, lost_reason, at) VALUES (?, ?, ?, ?, ?)",
        ).run(deal.id, deal.stage, to, to === "lost" ? lostReason : null, at);
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
    history(dealId: string): StageChange[] {
      return all(
        "SELECT from_stage, to_stage, lost_reason, at FROM consulting_stage_history WHERE deal_id = ? ORDER BY id",
        dealId,
      ).map((r) => ({
        from: sn(r.from_stage) as Stage | null,
        to: s(r.to_stage) as Stage,
        lostReason: sn(r.lost_reason) as LostReason | null,
        at: s(r.at),
      }));
    },
    deleteDeal(id: string) {
      db.prepare("DELETE FROM consulting_deals WHERE id = ?").run(id);
    },

    // ----- notes -----
    getNote(id: string): Note | null {
      const r = one("SELECT * FROM consulting_notes WHERE id = ?", id);
      return r ? toNote(r) : null;
    },
    notesFor(where: { clientId?: string; dealId?: string }): Note[] {
      if (where.dealId)
        return all("SELECT * FROM consulting_notes WHERE deal_id = ? ORDER BY at DESC, id", where.dealId).map(
          toNote,
        );
      return all(
        "SELECT * FROM consulting_notes WHERE client_id = ? ORDER BY at DESC, id",
        where.clientId ?? "",
      ).map(toNote);
    },
    createNote(x: {
      clientId: string;
      dealId: string | null;
      kind: NoteKind;
      body: string;
      at: string;
    }): Note {
      const id = newId("note");
      const now = nowIso();
      db.prepare(
        `INSERT INTO consulting_notes (id, client_id, deal_id, kind, body, at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, x.clientId, x.dealId, x.kind, x.body, x.at, now, now);
      return this.getNote(id)!;
    },
    updateNote(id: string, cols: Patch) {
      update("consulting_notes", id, cols);
    },
    deleteNote(id: string) {
      db.prepare("DELETE FROM consulting_notes WHERE id = ?").run(id);
    },

    // ----- engagements -----
    getEngagement(id: string, day?: string): Engagement | null {
      return engagementsWhere(day, "WHERE e.id = ?", id)[0] ?? null;
    },
    listEngagements(dealId?: string, day?: string): Engagement[] {
      return dealId
        ? engagementsWhere(day, "WHERE e.deal_id = ? ORDER BY e.start_date DESC, e.id", dealId)
        : engagementsWhere(day, "ORDER BY e.start_date DESC, e.id");
    },
    /** Minutes per ISO week with time on it, newest first. */
    weeks(engagementId: string): WeekTotal[] {
      const byWeek = new Map<string, WeekTotal>();
      for (const r of all(
        "SELECT date, SUM(minutes) AS m FROM consulting_time WHERE engagement_id = ? GROUP BY date",
        engagementId,
      )) {
        const w = weekOf(s(r.date));
        const cur = byWeek.get(w.from) ?? { ...w, minutes: 0 };
        cur.minutes += n(r.m);
        byWeek.set(w.from, cur);
      }
      return [...byWeek.values()].sort((a, b) => b.from.localeCompare(a.from));
    },
    createEngagement(x: {
      dealId: string;
      title: string;
      billing: Billing;
      rateCents: number | null;
      totalCents: number | null;
      startDate: string;
      endDate: string | null;
    }): Engagement {
      const id = newId("engagement");
      const at = nowIso();
      db.prepare(
        `INSERT INTO consulting_engagements (id, deal_id, title, billing, rate_cents, total_cents, currency,
           start_date, end_date, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'USD', ?, ?, ?, ?)`,
      ).run(id, x.dealId, x.title, x.billing, x.rateCents, x.totalCents, x.startDate, x.endDate, at, at);
      return this.getEngagement(id)!;
    },
    updateEngagement(id: string, cols: Patch) {
      update("consulting_engagements", id, cols);
    },
    deleteEngagement(id: string) {
      db.prepare("DELETE FROM consulting_engagements WHERE id = ?").run(id);
    },

    // ----- time -----
    getTime(id: string): TimeEntry | null {
      const r = one("SELECT * FROM consulting_time WHERE id = ?", id);
      return r ? toTime(r) : null;
    },
    listTime(f: { engagementId?: string; from?: string; to?: string }): TimeEntry[] {
      const where: string[] = [];
      const params: SQLInputValue[] = [];
      if (f.engagementId) {
        where.push("engagement_id = ?");
        params.push(f.engagementId);
      }
      if (f.from) {
        where.push("date >= ?");
        params.push(f.from);
      }
      if (f.to) {
        where.push("date <= ?");
        params.push(f.to);
      }
      return all(
        `SELECT * FROM consulting_time ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY date DESC, created_at DESC, id`,
        ...params,
      ).map(toTime);
    },
    createTime(x: { engagementId: string; date: string; minutes: number; note: string | null }): TimeEntry {
      const id = newId("time");
      db.prepare(
        "INSERT INTO consulting_time (id, engagement_id, date, minutes, note, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(id, x.engagementId, x.date, x.minutes, x.note, nowIso());
      return this.getTime(id)!;
    },
    updateTime(id: string, cols: Patch) {
      update("consulting_time", id, cols, false);
    },
    deleteTime(id: string) {
      db.prepare("DELETE FROM consulting_time WHERE id = ?").run(id);
    },

    // ----- invoices -----
    getInvoice(id: string): Invoice | null {
      const r = one("SELECT * FROM consulting_invoices WHERE id = ?", id);
      return r ? toInvoice(r) : null;
    },
    invoiceNumberTaken(number: string, exceptId?: string): boolean {
      return !!one("SELECT id FROM consulting_invoices WHERE number = ? AND id != ?", number, exceptId ?? "");
    },
    listInvoices(engagementId: string): Invoice[] {
      return all(
        "SELECT * FROM consulting_invoices WHERE engagement_id = ? ORDER BY issued_date DESC, id",
        engagementId,
      ).map(toInvoice);
    },
    createInvoice(x: {
      engagementId: string;
      number: string;
      issuedDate: string;
      amountCents: number;
      paidDate: string | null;
      note: string | null;
    }): Invoice {
      const id = newId("invoice");
      const at = nowIso();
      db.prepare(
        `INSERT INTO consulting_invoices (id, engagement_id, number, issued_date, amount_cents, paid_date, note,
           created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, x.engagementId, x.number, x.issuedDate, x.amountCents, x.paidDate, x.note, at, at);
      return this.getInvoice(id)!;
    },
    updateInvoice(id: string, cols: Patch) {
      update("consulting_invoices", id, cols);
    },
    deleteInvoice(id: string) {
      db.prepare("DELETE FROM consulting_invoices WHERE id = ?").run(id);
    },

    // ----- today and summary -----
    today(day: string) {
      const open = this.listDeals({ stage: "open" });
      const byDate = (a: Deal, b: Deal) =>
        (a.nextDate ?? "").localeCompare(b.nextDate ?? "") || a.id.localeCompare(b.id);
      return {
        date: day,
        overdue: open.filter((d) => d.nextDate !== null && d.nextDate < day).sort(byDate),
        dueToday: open.filter((d) => d.nextDate === day).sort(byDate),
        needsNextStep: open
          .filter((d) => d.needsNextStep)
          .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id)),
      };
    },
    summary(day: string) {
      const byStage = Object.fromEntries(STAGES.map((st) => [st, { count: 0, valueCents: 0 }])) as Record<
        Stage,
        { count: number; valueCents: number }
      >;
      for (const r of all(
        "SELECT stage, COUNT(*) AS c, COALESCE(SUM(value_cents), 0) AS v FROM consulting_deals GROUP BY stage",
      )) {
        const st = s(r.stage) as Stage;
        if (byStage[st]) byStage[st] = { count: n(r.c), valueCents: n(r.v) };
      }
      const open = STAGES.filter(isOpen);
      const month = monthOf(day);
      const week = weekOf(day);
      const minutesBetween = (from: string, to: string) =>
        n(
          one(
            "SELECT COALESCE(SUM(minutes), 0) AS m FROM consulting_time WHERE date BETWEEN ? AND ?",
            from,
            to,
          )?.m,
        );
      const t = this.today(day);
      const money = one(`SELECT COALESCE(SUM(amount_cents), 0) AS inv,
        COALESCE(SUM(CASE WHEN paid_date IS NOT NULL THEN amount_cents ELSE 0 END), 0) AS paid
        FROM consulting_invoices`);
      return {
        date: day,
        openDeals: open.reduce((acc, st) => acc + byStage[st].count, 0),
        openValueCents: open.reduce((acc, st) => acc + byStage[st].valueCents, 0),
        byStage,
        minutesThisMonth: minutesBetween(month.from, month.to),
        minutesThisWeek: minutesBetween(week.from, week.to),
        invoicedCents: n(money?.inv),
        paidCents: n(money?.paid),
        owedCents: n(money?.inv) - n(money?.paid),
        paidThisMonthCents: n(
          one(
            "SELECT COALESCE(SUM(amount_cents), 0) AS v FROM consulting_invoices WHERE paid_date BETWEEN ? AND ?",
            month.from,
            month.to,
          )?.v,
        ),
        followUpsDue: t.overdue.length + t.dueToday.length,
        needsNextStep: t.needsNextStep.length,
      };
    },
    /** The tab badge: overdue follow-ups + workflow gates waiting on Ve + idle in-progress steps. */
    badge(day: string, workflow: { gates: number; idleSteps: number }) {
      const overdue = n(
        one(
          `SELECT COUNT(*) AS c FROM consulting_deals WHERE stage IN ('lead','talking','proposal_sent','active')
             AND next_date IS NOT NULL AND next_date < ?`,
          day,
        )?.c,
      );
      const { gates, idleSteps } = workflow;
      return { date: day, count: overdue + gates + idleSteps, overdue, gates, idleSteps };
    },
  };
}

export type Store = ReturnType<typeof createStore>;
