/**
 * Consulting workflow runs (step tracking) in consulting.db: runs, their steps and gates (copied from the
 * template the caller sent at start), and the append-only event log. Contract: docs/consulting-contract.md,
 * "Workflow runs". Tables come from migration 4 in store.ts.
 */
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { FieldError } from "./model";
import {
  mergeChecks,
  newRunId,
  parseJson,
  RUN_TRANSITIONS,
  type Actor,
  type Checks,
  type Decision,
  type GateState,
  type RunStart,
  type RunStatus,
  type StepState,
} from "./workflow";

/** A 4xx with a code and optional extra fields in the body (e.g. `gate` on gate_pending). */
export class RunError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

export interface Run {
  id: string;
  clientId: string;
  dealId: string | null;
  workflowId: string;
  version: string;
  status: RunStatus;
  startedAt: string;
  endedAt: string | null;
  updatedAt: string;
  totalMinutes: number;
  stepCounts: { total: number; todo: number; inProgress: number; done: number; skipped: number };
  currentStep: string | null;
  gatesWaiting: number;
  idleSteps: number;
}

export interface Step {
  id: string;
  name: string;
  order: number;
  agents: string[];
  checkGroups: string[];
  optional: boolean;
  state: StepState;
  startedAt: string | null;
  doneAt: string | null;
  minutes: number;
  note: string | null;
  previewUrl: string | null;
  checks: Checks;
  blockedByGate: number | null;
  idle: boolean;
  lastActivityAt: string;
}

export interface Gate {
  number: number;
  title: string;
  afterStep: string;
  beforeStep: string;
  repeats: boolean;
  onSendBack: string | null;
  state: GateState;
  round: number;
  requestedAt: string | null;
  decidedAt: string | null;
  note: string | null;
  returnedTo: string | null;
  waiting: boolean;
}

export interface RunEvent {
  id: number;
  runId: string;
  at: string;
  actor: Actor;
  kind: string;
  stepId: string | null;
  gateNumber: number | null;
  detail: Record<string, unknown>;
}

export interface RunView {
  run: Run;
  steps: Step[];
  gates: Gate[];
}

export interface StepPatch {
  state?: StepState;
  minutes?: { add: number } | { set: number } | null;
  note?: string | null;
  previewUrl?: string | null;
  checks?: unknown;
}

type Row = Record<string, unknown>;
const s = (v: unknown) => v as string;
const sn = (v: unknown) => (v === null || v === undefined ? null : String(v));
const n = (v: unknown) => Number(v ?? 0);

const FINISHED: readonly StepState[] = ["done", "skipped"];

export interface RunStoreOptions {
  now: () => Date;
  /** Hours without a change after which an in-progress step counts as idle. */
  idleHours: () => number;
}

export function createRunStore(db: DatabaseSync, opts: RunStoreOptions) {
  const nowIso = () => opts.now().toISOString();
  const all = (sql: string, ...params: SQLInputValue[]) => db.prepare(sql).all(...params) as Row[];
  const one = (sql: string, ...params: SQLInputValue[]) => db.prepare(sql).get(...params) as Row | undefined;

  const tx = <T>(fn: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      db.exec("COMMIT");
      return out;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  };

  const event = (
    runId: string,
    actor: Actor,
    kind: string,
    detail: Record<string, unknown>,
    ref: { stepId?: string; gateNumber?: number } = {},
  ) => {
    db.prepare(
      `INSERT INTO consulting_run_events (run_id, at, actor, kind, step_id, gate_number, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(runId, nowIso(), actor, kind, ref.stepId ?? null, ref.gateNumber ?? null, JSON.stringify(detail));
  };

  const toEvent = (r: Row): RunEvent => ({
    id: n(r.id),
    runId: s(r.run_id),
    at: s(r.at),
    actor: s(r.actor) as Actor,
    kind: s(r.kind),
    stepId: sn(r.step_id),
    gateNumber: r.gate_number === null || r.gate_number === undefined ? null : n(r.gate_number),
    detail: parseJson<Record<string, unknown>>(s(r.detail), `event ${String(r.id)}`, "object"),
  });

  /** Builds the views of one run from its rows (blocked, idle, waiting and the counts are computed). */
  const compute = (r: Row, stepRows: Row[], gateRows: Row[]): RunView => {
    const status = s(r.status) as RunStatus;
    const active = status === "active";
    const idleMs = opts.idleHours() * 3_600_000;
    const nowMs = opts.now().getTime();
    const orderOf = new Map(stepRows.map((x) => [s(x.step_id), n(x.ord)]));
    const stateOf = new Map(stepRows.map((x) => [s(x.step_id), s(x.state) as StepState]));
    const gates: Gate[] = gateRows
      .map((g) => {
        const state = s(g.state) as GateState;
        const requestedAt = sn(g.requested_at);
        const after = s(g.after_step);
        return {
          number: n(g.number),
          title: s(g.title),
          afterStep: after,
          beforeStep: s(g.before_step),
          repeats: n(g.repeats) === 1,
          onSendBack: sn(g.on_send_back),
          state,
          round: n(g.round),
          requestedAt,
          decidedAt: sn(g.decided_at),
          note: sn(g.note),
          returnedTo: sn(g.returned_to),
          waiting:
            active &&
            state === "pending" &&
            (requestedAt !== null || FINISHED.includes(stateOf.get(after) ?? "todo")),
        };
      })
      .sort((a, b) => a.number - b.number);
    const blockers = gates.filter((g) => g.state !== "approved");
    const steps: Step[] = stepRows
      .map((x) => {
        const id = s(x.step_id);
        const order = n(x.ord);
        const state = s(x.state) as StepState;
        const last = s(x.last_activity_at);
        const blocker = blockers.find((g) => (orderOf.get(g.beforeStep) ?? Infinity) <= order);
        return {
          id,
          name: s(x.name),
          order,
          agents: parseJson<string[]>(s(x.agents), `step ${id} agents`, "array"),
          checkGroups: parseJson<string[]>(s(x.check_groups), `step ${id} checkGroups`, "array"),
          optional: n(x.optional) === 1,
          state,
          startedAt: sn(x.started_at),
          doneAt: sn(x.done_at),
          minutes: n(x.minutes),
          note: sn(x.note),
          previewUrl: sn(x.preview_url),
          checks: parseJson<Checks>(s(x.checks), `step ${id} checks`, "object"),
          blockedByGate: blocker ? blocker.number : null,
          idle: active && state === "in_progress" && nowMs - Date.parse(last) > idleMs,
          lastActivityAt: last,
        };
      })
      .sort((a, b) => a.order - b.order);
    const count = (st: StepState) => steps.filter((x) => x.state === st).length;
    const run: Run = {
      id: s(r.id),
      clientId: s(r.client_id),
      dealId: sn(r.deal_id),
      workflowId: s(r.workflow_id),
      version: s(r.version),
      status,
      startedAt: s(r.started_at),
      endedAt: sn(r.ended_at),
      updatedAt: s(r.updated_at),
      totalMinutes: steps.reduce((acc, x) => acc + x.minutes, 0),
      stepCounts: {
        total: steps.length,
        todo: count("todo"),
        inProgress: count("in_progress"),
        done: count("done"),
        skipped: count("skipped"),
      },
      currentStep:
        (steps.find((x) => x.state === "in_progress") ?? steps.find((x) => x.state === "todo"))?.id ?? null,
      gatesWaiting: gates.filter((g) => g.waiting).length,
      idleSteps: steps.filter((x) => x.idle).length,
    };
    return { run, steps, gates };
  };

  const load = (runId: string): RunView | null => {
    const r = one("SELECT * FROM consulting_runs WHERE id = ?", runId);
    if (!r) return null;
    return compute(
      r,
      all("SELECT * FROM consulting_run_steps WHERE run_id = ?", runId),
      all("SELECT * FROM consulting_run_gates WHERE run_id = ?", runId),
    );
  };

  /** Many runs at once (list, Today, badge): three queries, grouped in memory. */
  const loadMany = (where: string, ...params: SQLInputValue[]): RunView[] => {
    const runs = all(`SELECT * FROM consulting_runs ${where}`, ...params);
    if (!runs.length) return [];
    const ids = runs.map((r) => s(r.id));
    const marks = ids.map(() => "?").join(", ");
    const group = (rows: Row[]) => {
      const m = new Map<string, Row[]>();
      for (const row of rows) {
        const k = s(row.run_id);
        const list = m.get(k);
        if (list) list.push(row);
        else m.set(k, [row]);
      }
      return m;
    };
    const steps = group(all(`SELECT * FROM consulting_run_steps WHERE run_id IN (${marks})`, ...ids));
    const gates = group(all(`SELECT * FROM consulting_run_gates WHERE run_id IN (${marks})`, ...ids));
    return runs.map((r) => compute(r, steps.get(s(r.id)) ?? [], gates.get(s(r.id)) ?? []));
  };

  const mustLoad = (runId: string): RunView => {
    const v = load(runId);
    if (!v) throw new RunError(404, "not_found");
    return v;
  };
  const requireActive = (v: RunView) => {
    if (v.run.status !== "active") throw new RunError(409, "run_not_active");
  };
  const touchRun = (runId: string) =>
    db.prepare("UPDATE consulting_runs SET updated_at = ? WHERE id = ?").run(nowIso(), runId);

  return {
    get: load,
    listForClient(clientId: string): Run[] {
      return loadMany("WHERE client_id = ? ORDER BY started_at DESC, id DESC", clientId).map((v) => v.run);
    },
    events(runId: string): RunEvent[] {
      return all("SELECT * FROM consulting_run_events WHERE run_id = ? ORDER BY id", runId).map(toEvent);
    },
    clientEvents(clientId: string, limit: number): RunEvent[] {
      return all(
        `SELECT e.* FROM consulting_run_events e JOIN consulting_runs r ON r.id = e.run_id
         WHERE r.client_id = ? ORDER BY e.id DESC LIMIT ?`,
        clientId,
        limit,
      ).map(toEvent);
    },

    create(clientId: string, dealId: string | null, start: RunStart, actor: Actor): RunView {
      const id = tx(() => {
        const open = one(
          `SELECT id FROM consulting_runs WHERE client_id = ? AND workflow_id = ? AND status IN ('active', 'paused')`,
          clientId,
          start.workflowId,
        );
        if (open) throw new RunError(409, "run_already_active");
        const runId = newRunId();
        const now = nowIso();
        db.prepare(
          `INSERT INTO consulting_runs (id, client_id, deal_id, workflow_id, version, status, started_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
        ).run(runId, clientId, dealId, start.workflowId, start.version, now, now);
        const insStep = db.prepare(
          `INSERT INTO consulting_run_steps (run_id, step_id, name, ord, agents, check_groups, optional, last_activity_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const st of start.steps)
          insStep.run(
            runId,
            st.id,
            st.name,
            st.order,
            JSON.stringify(st.agents),
            JSON.stringify(st.checkGroups),
            st.optional ? 1 : 0,
            now,
          );
        const insGate = db.prepare(
          `INSERT INTO consulting_run_gates (run_id, number, title, after_step, before_step, repeats, on_send_back)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const g of start.gates)
          insGate.run(runId, g.number, g.title, g.afterStep, g.beforeStep, g.repeats ? 1 : 0, g.onSendBack);
        event(runId, actor, "run_started", { workflowId: start.workflowId, version: start.version });
        return runId;
      });
      return mustLoad(id);
    },

    setStatus(runId: string, to: RunStatus, actor: Actor): RunView {
      tx(() => {
        const v = mustLoad(runId);
        const from = v.run.status;
        if (from === to) throw new RunError(409, "same_status");
        if (!RUN_TRANSITIONS[from].includes(to)) throw new RunError(409, "invalid_transition");
        if (to === "done" && v.steps.some((x) => !x.optional && !FINISHED.includes(x.state)))
          throw new RunError(409, "steps_open");
        const ended = to === "done" || to === "cancelled" ? nowIso() : null;
        db.prepare("UPDATE consulting_runs SET status = ?, ended_at = ?, updated_at = ? WHERE id = ?").run(
          to,
          ended,
          nowIso(),
          runId,
        );
        event(runId, actor, "run_status", { from, to });
      });
      return mustLoad(runId);
    },

    patchStep(runId: string, stepId: string, patch: StepPatch, actor: Actor): RunView {
      tx(() => {
        const v = mustLoad(runId);
        const step = v.steps.find((x) => x.id === stepId);
        if (!step) throw new RunError(404, "not_found");
        requireActive(v);
        const now = nowIso();
        const cols: Record<string, SQLInputValue> = {};
        const events: [string, Record<string, unknown>][] = [];

        if (patch.state !== undefined && patch.state !== step.state) {
          const to = patch.state;
          if (to !== "todo" && step.blockedByGate !== null)
            throw new RunError(409, "gate_pending", { gate: step.blockedByGate });
          if ((to === "in_progress" || to === "done") && step.startedAt === null) cols.started_at = now;
          cols.done_at = to === "done" ? now : null;
          cols.state = to;
          events.push(["step_state", { from: step.state, to }]);
        }
        if (patch.minutes) {
          const total = "add" in patch.minutes ? step.minutes + patch.minutes.add : patch.minutes.set;
          cols.minutes = total;
          events.push([
            "step_minutes",
            "add" in patch.minutes ? { added: patch.minutes.add, total } : { set: patch.minutes.set, total },
          ]);
        }
        if (patch.note !== undefined && patch.note !== step.note) {
          cols.note = patch.note;
          events.push(["step_note", { cleared: patch.note === null }]);
        }
        if (patch.previewUrl !== undefined && patch.previewUrl !== step.previewUrl) {
          cols.preview_url = patch.previewUrl;
          events.push(["step_preview", { url: patch.previewUrl }]);
        }
        if (patch.checks !== undefined) {
          const merged = mergeChecks(step.checks, patch.checks, step.checkGroups, now);
          cols.checks = merged.json;
          events.push(["step_checks", { set: merged.set, removed: merged.removed }]);
        }
        cols.last_activity_at = now;
        const entries = Object.entries(cols);
        db.prepare(
          `UPDATE consulting_run_steps SET ${entries.map(([k]) => `${k} = ?`).join(", ")} WHERE run_id = ? AND step_id = ?`,
        ).run(...entries.map(([, x]) => x), runId, stepId);
        for (const [kind, detail] of events) event(runId, actor, kind, detail, { stepId });
        touchRun(runId);
      });
      return mustLoad(runId);
    },

    requestGate(runId: string, number: number, note: string | null, actor: Actor): RunView {
      tx(() => {
        const v = mustLoad(runId);
        const gate = v.gates.find((g) => g.number === number);
        if (!gate) throw new RunError(404, "not_found");
        requireActive(v);
        let round = gate.round;
        if (gate.state === "sent_back") round++;
        else if (gate.state === "approved") {
          if (!gate.repeats) throw new RunError(409, "gate_already_approved");
          round++;
        }
        db.prepare(
          `UPDATE consulting_run_gates SET state = 'pending', round = ?, requested_at = ? WHERE run_id = ? AND number = ?`,
        ).run(round, nowIso(), runId, number);
        event(runId, actor, "gate_requested", { round, note }, { gateNumber: number });
        touchRun(runId);
      });
      return mustLoad(runId);
    },

    decideGate(
      runId: string,
      number: number,
      decision: Decision,
      note: string | null,
      returnTo: string | null | undefined,
      actor: Actor,
    ): RunView {
      tx(() => {
        const v = mustLoad(runId);
        const gate = v.gates.find((g) => g.number === number);
        if (!gate) throw new RunError(404, "not_found");
        requireActive(v);
        if (gate.state === "approved") throw new RunError(409, "gate_already_approved");
        const stepOf = new Map(v.steps.map((x) => [x.id, x]));
        const after = stepOf.get(gate.afterStep)!;
        const now = nowIso();
        if (decision === "approved") {
          if (!FINISHED.includes(after.state)) throw new RunError(409, "gate_not_ready");
          db.prepare(
            `UPDATE consulting_run_gates SET state = 'approved', decided_at = ?, note = ?, returned_to = NULL
             WHERE run_id = ? AND number = ?`,
          ).run(now, note, runId, number);
          event(runId, actor, "gate_approved", { round: gate.round, note }, { gateNumber: number });
        } else {
          const targetId = returnTo ?? gate.onSendBack;
          const target = targetId ? stepOf.get(targetId) : undefined;
          if (!target || target.order > after.order) throw new FieldError("returnTo");
          // Reopen the target and every finished step after it up to afterStep.
          for (const st of v.steps) {
            if (st.order < target.order || st.order > after.order || !FINISHED.includes(st.state)) continue;
            db.prepare(
              `UPDATE consulting_run_steps SET state = 'todo', done_at = NULL, last_activity_at = ?
               WHERE run_id = ? AND step_id = ?`,
            ).run(now, runId, st.id);
            event(runId, actor, "step_reopened", { from: st.state }, { stepId: st.id });
          }
          // Approved gates whose work is being redone must be approved again.
          for (const g of v.gates) {
            const before = stepOf.get(g.beforeStep)!;
            if (g.number === number || g.state !== "approved") continue;
            if (before.order <= target.order || before.order > after.order) continue;
            db.prepare(
              `UPDATE consulting_run_gates SET state = 'pending' WHERE run_id = ? AND number = ?`,
            ).run(runId, g.number);
            event(runId, actor, "gate_reset", { round: g.round }, { gateNumber: g.number });
          }
          db.prepare(
            `UPDATE consulting_run_gates SET state = 'sent_back', decided_at = ?, note = ?, returned_to = ?
             WHERE run_id = ? AND number = ?`,
          ).run(now, note, target.id, runId, number);
          event(
            runId,
            actor,
            "gate_sent_back",
            { round: gate.round, returnTo: target.id, note },
            { gateNumber: number },
          );
        }
        touchRun(runId);
      });
      return mustLoad(runId);
    },

    addNote(runId: string, message: string, actor: Actor): RunEvent {
      return tx(() => {
        mustLoad(runId);
        event(runId, actor, "note", { message });
        touchRun(runId);
        return toEvent(one("SELECT * FROM consulting_run_events WHERE id = last_insert_rowid()")!);
      });
    },

    delete(runId: string) {
      db.prepare("DELETE FROM consulting_runs WHERE id = ?").run(runId);
    },

    /** Gates waiting on Ve and idle in-progress steps over all active runs (Today and the badge). */
    attention() {
      const views = loadMany("WHERE status = 'active'");
      const names = new Map(
        all("SELECT id, name FROM consulting_clients").map((r) => [s(r.id), s(r.name)] as const),
      );
      const nowMs = opts.now().getTime();
      const gatesWaiting = views
        .flatMap((v) =>
          v.gates
            .filter((g) => g.waiting)
            .map((g) => {
              const after = v.steps.find((x) => x.id === g.afterStep);
              return {
                runId: v.run.id,
                clientId: v.run.clientId,
                clientName: names.get(v.run.clientId) ?? "",
                workflowId: v.run.workflowId,
                number: g.number,
                title: g.title,
                round: g.round,
                since: g.requestedAt ?? after?.doneAt ?? after?.lastActivityAt ?? v.run.updatedAt,
              };
            }),
        )
        .sort(
          (a, b) => a.since.localeCompare(b.since) || a.runId.localeCompare(b.runId) || a.number - b.number,
        );
      const idleSteps = views
        .flatMap((v) =>
          v.steps
            .filter((x) => x.idle)
            .map((x) => ({
              runId: v.run.id,
              clientId: v.run.clientId,
              clientName: names.get(v.run.clientId) ?? "",
              workflowId: v.run.workflowId,
              stepId: x.id,
              name: x.name,
              lastActivityAt: x.lastActivityAt,
              idleHours: Math.floor((nowMs - Date.parse(x.lastActivityAt)) / 3_600_000),
            })),
        )
        .sort((a, b) => a.lastActivityAt.localeCompare(b.lastActivityAt) || a.runId.localeCompare(b.runId));
      return { gatesWaiting, idleSteps };
    },
  };
}

export type RunStore = ReturnType<typeof createRunStore>;
