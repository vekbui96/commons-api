/**
 * The nexus app's logic, apart from HTTP: device verification, the per-device outbox (+ live events),
 * the `ask` task scheduler over the AI runner, hub awareness and the app's health signal.
 */
import { EventEmitter } from "node:events";
import type { AppHealth } from "../../core";
import { readHubHealth, type HealthMessage } from "./hub";
import { LIMITS, newRunId, priorityRank, ulid, type Priority } from "./model";
import { readBudget, type AskRunner, type Verdict } from "./runner";
import { macMatches, openSecret, parseDeviceKey } from "./secrets";
import type { OutboxItem, Store, Task } from "./store";

export const TS_WINDOW_S = 120;
const NONCE_KEEP_MS = 10 * 60_000;
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** A claimed run with no result after this is failed as a timeout (the runner's own limit is lower). */
const RUN_STUCK_MS = 45 * 60_000;
/** After the runner itself answers budget_hold or daily_cap, wait this long before handing it over again. */
const RUNNER_BACKOFF_MS = 10 * 60_000;
const VERIFY_FAILURE_ALERT = 20;
export const DEFAULT_ASK_DAILY_CAP = 30;

export type VerifyResult =
  | { ok: true; device: { id: string; name: string; character: { id: string; name: string } } }
  | { ok: false; reason: string };

export interface ServiceDeps {
  store: Store;
  env: (name: string) => string | undefined;
  runner: AskRunner;
  log: (msg: string) => void;
  now?: () => Date;
  hubStatusPath: string;
  budgetPath: string;
}

export interface OutboxEvent {
  device: string;
  item: OutboxItem;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export class NexusService {
  readonly events = new EventEmitter();
  private readonly store: Store;
  private readonly now: () => Date;
  private readonly log: (msg: string) => void;
  private verifyFailures: number[] = [];
  private drops: { at: number; n: number }[] = [];
  private latestHealth: HealthMessage | null = null;
  private healthKeyValue: string | null = null;
  private runnerBackoffUntil = 0;
  private timers: NodeJS.Timeout[] = [];
  private status: { value: AppHealth["status"]; since: string } | null = null;
  private ticking = false;

  constructor(private readonly deps: ServiceDeps) {
    this.store = deps.store;
    this.now = deps.now ?? (() => new Date());
    this.log = deps.log;
    this.events.setMaxListeners(50);
  }

  private iso = () => this.now().toISOString();
  private ms = () => this.now().getTime();

  deviceKey(): Buffer | null {
    return parseDeviceKey(this.deps.env("COMMONS_NEXUS_DEVICE_KEY"));
  }

  // ---------------------------------------------------------------- verify

  verify(deviceId: string, nonce: string, ts: number, mac: string): VerifyResult {
    const fail = (reason: string): VerifyResult => {
      this.verifyFailures.push(this.ms());
      this.log(`verify refused ${deviceId}: ${reason}`);
      return { ok: false, reason };
    };
    const key = this.deviceKey();
    if (!key) return fail("not_configured");
    const device = this.store.device(deviceId);
    if (!device) return fail("unknown_device");
    if (device.revokedAt) return fail("revoked");
    if (Math.abs(ts - Math.floor(this.ms() / 1000)) > TS_WINDOW_S) return fail("stale_ts");
    const sealed = this.store.sealedSecret(deviceId);
    const secret = sealed ? openSecret(key, deviceId, sealed) : null;
    if (!secret) return fail("secret_unreadable");
    if (!macMatches(secret, nonce, ts, mac)) return fail("bad_mac");
    if (!this.store.useNonce(nonce, deviceId, this.ms())) return fail("replayed_nonce");
    this.store.seen(deviceId, this.iso());
    const c = this.store.character();
    return { ok: true, device: { id: device.id, name: device.name, character: { id: c.id, name: c.name } } };
  }

  // ---------------------------------------------------------------- outbox

  /** Queues one server->device message (acked by the device) and tells live listeners. */
  queue(device: string, type: string, fields: Record<string, unknown>): OutboxItem {
    const atMs = this.ms();
    const id = ulid(atMs);
    const message = { v: 1, id, ts: atMs, type, ...fields };
    const item = this.store.enqueue(device, id, type, message, atMs);
    const dropped = this.store.trimOutbox(device, LIMITS.outboxPerDevice);
    if (dropped) {
      this.drops.push({ at: atMs, n: dropped });
      this.log(`outbox full for ${device}: dropped ${dropped} oldest undelivered messages`);
    }
    this.events.emit("outbox", { device, item } satisfies OutboxEvent);
    return item;
  }

  /** A notify for one device, unless below the notifyMinPriority pref (logged; `force` skips the pref). */
  notify(
    device: string,
    n: { priority: Priority; title: string; body?: string; source: string; reaction?: string },
    force = false,
  ): OutboxItem | null {
    const min = this.store.prefs().notifyMinPriority;
    if (!force && priorityRank(n.priority) < priorityRank(min)) {
      this.log(`notify for ${device} not sent: priority ${n.priority} is below the ${min} preference`);
      return null;
    }
    return this.queue(device, "notify", {
      nid: ulid(this.ms()),
      priority: n.priority,
      title: clip(n.title, LIMITS.title),
      ...(n.body ? { body: clip(n.body, LIMITS.body) } : {}),
      source: n.source,
      ...(n.reaction ? { reaction: n.reaction } : {}),
    });
  }

  health(): HealthMessage | null {
    return this.latestHealth;
  }

  // ---------------------------------------------------------------- tasks

  private taskUpdate(t: Task) {
    if (!t.device) return;
    const d = this.store.device(t.device);
    if (!d || d.revokedAt) return;
    this.queue(t.device, "task.update", {
      task: t.id,
      status: t.status,
      title: clip(t.text, LIMITS.title),
      ...(t.detail ? { detail: t.detail } : {}),
      ...(t.result ? { result: t.result } : {}),
    });
  }

  /** Moves a task to a status (and detail); queues task.update only when something changed. */
  private setTask(
    t: Task,
    patch: Partial<
      Pick<Task, "status" | "detail" | "result" | "answer" | "runId" | "submittedAt" | "finishedAt">
    >,
  ): Task {
    const next: Task = { ...t, ...patch };
    const changed = next.status !== t.status || next.detail !== t.detail;
    this.store.updateTask(t.id, patch, this.iso());
    if (changed) {
      this.log(`task ${t.id} ${next.status}${next.detail ? ` (${next.detail})` : ""}`);
      this.taskUpdate(next);
    }
    return next;
  }

  /** A new task was stored: tell its device and schedule it. */
  taskCreated(t: Task) {
    this.log(`task ${t.id} ${t.kind} queued${t.device ? ` from ${t.device}` : ""}`);
    this.taskUpdate(t);
    setImmediate(() => this.tick());
  }

  cancelTask(t: Task): Task | "running" {
    if (t.status === "running" && t.runId) {
      if (!this.deps.runner.withdraw(t.runId)) return "running";
    }
    return this.setTask(t, { status: "cancelled", detail: "cancelled by Ve", finishedAt: this.iso() });
  }

  private dayBounds(): { from: string; to: string } {
    const d = this.now();
    const from = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const to = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);
    return { from: from.toISOString(), to: to.toISOString() };
  }

  dailyCap(): number {
    const v = Number(this.deps.env("COMMONS_NEXUS_ASK_DAILY_CAP"));
    return Number.isInteger(v) && v >= 0 ? v : DEFAULT_ASK_DAILY_CAP;
  }

  budget(): Verdict {
    return readBudget(this.deps.budgetPath, this.now());
  }

  /** One scheduler pass: collect results, then hand over the oldest open task when the gates allow. */
  tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.tickInner();
    } catch (err) {
      this.log(`scheduler error: ${err instanceof Error ? err.name : "unknown"}`);
    } finally {
      this.ticking = false;
    }
  }

  private tickInner() {
    const runner = this.deps.runner;
    let busy = false;
    for (const t of this.store.openTasks()) {
      if (t.status !== "running" || !t.runId) continue;
      const r = runner.result(t.runId);
      if (r) {
        this.apply(t, r.outcome, r.output);
        runner.remove(t.runId);
        continue;
      }
      const since = t.submittedAt ? Date.parse(t.submittedAt) : 0;
      if (!runner.waiting(t.runId) && this.ms() - since > RUN_STUCK_MS) {
        this.fail(t, "timeout: the runner claimed the job but wrote no result");
        continue;
      }
      busy = true;
    }
    if (busy) return;
    const next = this.store.openTasks().find((t) => t.status === "queued" || t.status === "waiting");
    if (!next) return;
    const wait = (detail: string) => {
      if (next.status !== "waiting" || next.detail !== detail)
        this.setTask(next, { status: "waiting", detail });
    };
    const ready = runner.ready();
    if (ready !== "ok")
      return wait(
        ready === "runner_not_installed" ? "AI runner not installed" : "nexus.ask type not installed",
      );
    if (this.ms() < this.runnerBackoffUntil) return;
    const verdict = this.budget();
    if (verdict === "hold") return wait("plan budget hold");
    const cap = this.dailyCap();
    if (this.store.submittedOn(this.dayBounds()) >= cap) return wait(`daily cap reached (${cap})`);
    const runId = newRunId();
    const facts = this.store
      .facts(LIMITS.factsInContext)
      .map((f) => `- ${f.text}`)
      .join("\n");
    const c = this.store.character();
    try {
      runner.submit(runId, {
        question: next.text,
        character: `${c.name}: ${c.persona}`,
        ...(facts ? { facts } : {}),
      });
    } catch (err) {
      this.fail(next, `could not hand the job to the runner (${err instanceof Error ? err.name : "error"})`);
      return;
    }
    this.setTask(next, { status: "running", detail: null, runId, submittedAt: this.iso() });
    this.log(`task ${next.id} handed to the runner as ${runId} (budget ${verdict})`);
    runner.start();
  }

  private fail(t: Task, detail: string) {
    const done = this.setTask(t, {
      status: "failed",
      detail: clip(detail, LIMITS.detail),
      finishedAt: this.iso(),
    });
    if (done.device)
      this.notify(done.device, {
        priority: "normal",
        title: "Task failed",
        body: clip(done.text, 120),
        source: "task",
        reaction: "worried",
      });
  }

  private apply(t: Task, outcome: string, output: unknown) {
    if (outcome === "ok") {
      const o = (typeof output === "object" && output !== null ? output : {}) as Record<string, unknown>;
      const answer = typeof o.answer === "string" ? o.answer.trim() : "";
      if (!answer) return this.fail(t, "invalid_output: no answer");
      const shortRaw = typeof o.short === "string" && o.short.trim() ? o.short.trim() : answer;
      const short = clip(shortRaw.replace(/\s+/g, " "), LIMITS.short);
      const done = this.setTask(t, {
        status: "done",
        detail: null,
        result: short,
        answer: clip(answer, LIMITS.answer),
        finishedAt: this.iso(),
      });
      if (done.device)
        this.notify(done.device, {
          priority: "normal",
          title: "Answer ready",
          body: short,
          source: "task",
          reaction: "happy",
        });
      return;
    }
    if (outcome === "budget_hold" || outcome === "daily_cap") {
      this.runnerBackoffUntil = this.ms() + RUNNER_BACKOFF_MS;
      this.setTask(t, {
        status: "waiting",
        detail: outcome === "budget_hold" ? "plan budget hold" : "runner daily cap reached",
        runId: null,
        submittedAt: null,
      });
      return;
    }
    if (outcome === "cancelled") {
      this.setTask(t, { status: "cancelled", detail: "cancelled", finishedAt: this.iso() });
      return;
    }
    this.fail(t, outcome);
  }

  // ---------------------------------------------------------------- hub

  pollHub() {
    let read: ReturnType<typeof readHubHealth>;
    try {
      read = readHubHealth(this.deps.hubStatusPath, this.now());
    } catch {
      return;
    }
    this.latestHealth = read.health;
    if (this.healthKeyValue === null) this.healthKeyValue = this.store.hubKey();
    if (read.key === this.healthKeyValue) return;
    this.healthKeyValue = read.key;
    this.store.setHubKey(read.key);
    this.log(`hub health changed: ${read.health.overall}, ${read.health.failing.length} failing`);
    if (this.store.prefs().healthAlerts) this.events.emit("health", read.health);
  }

  // ---------------------------------------------------------------- housekeeping

  prune() {
    const now = this.ms();
    this.store.pruneNonces(now - NONCE_KEEP_MS);
    this.store.pruneLogs(now - 14 * DAY);
    this.store.pruneTurns(new Date(now - 365 * DAY).toISOString());
    const { expired } = this.store.pruneOutbox(now - 7 * DAY, now - 7 * DAY);
    if (expired) {
      this.drops.push({ at: now, n: expired });
      this.log(`outbox: ${expired} messages expired undelivered after 7 days`);
    }
    this.verifyFailures = this.verifyFailures.filter((t) => t > now - HOUR);
    this.drops = this.drops.filter((d) => d.at > now - DAY);
  }

  start(opts: { tickMs?: number; hubMs?: number } = {}) {
    const every = (ms: number, fn: () => void) => {
      const t = setInterval(() => {
        try {
          fn();
        } catch (err) {
          this.log(`background job failed: ${err instanceof Error ? err.name : "unknown"}`);
        }
      }, ms);
      t.unref();
      this.timers.push(t);
    };
    this.pollHub();
    this.prune();
    every(opts.tickMs ?? 3000, () => this.tick());
    every(opts.hubMs ?? 60_000, () => this.pollHub());
    every(HOUR, () => this.prune());
  }

  stop() {
    for (const t of this.timers.splice(0)) clearInterval(t);
  }

  // ---------------------------------------------------------------- health

  appHealth(): AppHealth & { checks: Record<string, string> } {
    const now = this.ms();
    const checks: Record<string, string> = {};
    let status: AppHealth["status"] = "ok";
    let alert = false;
    const problems: string[] = [];
    const bad = (s: AppHealth["status"], a: boolean, detail: string, check: string) => {
      if (status === "ok" || s === "misconfigured") status = s;
      alert = alert || a;
      problems.push(detail);
      checks[check] = detail;
    };
    if (!this.deps.env("COMMONS_NEXUS_DEVICE_KEY") && !this.deps.env("COMMONS_NEXUS_OPERATOR_KEY_SHA256")) {
      // Not set up yet (scripts/nexus-setup.ps1): a heads-up, never an alert.
      if (!this.status || this.status.value !== "disabled")
        this.status = { value: "disabled", since: new Date(now).toISOString() };
      return {
        status: "disabled",
        alert: false,
        detail: "not set up: no device key and no operator key",
        since: this.status.since,
        checks: { setup: "not set up" },
      };
    }
    if (!this.deviceKey()) bad("misconfigured", true, "COMMONS_NEXUS_DEVICE_KEY is not set", "deviceKey");
    else checks.deviceKey = "ok";
    if (!this.deps.env("COMMONS_NEXUS_OPERATOR_KEY_SHA256"))
      bad("misconfigured", true, "the gateway's operator key is not set", "operatorKey");
    else checks.operatorKey = "ok";
    const since = now - HOUR;
    const errors = this.store.logCounts(since).filter((c) => c.level === "error");
    const nErr = errors.reduce((a, c) => a + c.n, 0);
    if (nErr)
      bad(
        "degraded",
        true,
        `${nErr} device errors in the last hour (${errors.map((e) => e.device).join(", ")})`,
        "deviceLogs",
      );
    else checks.deviceLogs = "ok";
    const vf = this.verifyFailures.filter((t) => t > since).length;
    if (vf >= VERIFY_FAILURE_ALERT)
      bad("degraded", true, `${vf} refused device sign-ins in the last hour`, "verify");
    else checks.verify = "ok";
    const dropped = this.drops.filter((d) => d.at > now - DAY).reduce((a, d) => a + d.n, 0);
    if (dropped)
      bad("degraded", true, `${dropped} device messages dropped undelivered in the last day`, "outbox");
    else checks.outbox = "ok";
    const open = this.store.openTasks();
    const ready = this.deps.runner.ready();
    if (ready !== "ok" && open.length)
      bad("degraded", true, `${open.length} tasks wait: ${ready.replace(/_/g, " ")}`, "runner");
    else checks.runner = ready === "ok" ? "ok" : ready;
    const value = status as AppHealth["status"];
    if (!this.status || this.status.value !== value)
      this.status = { value, since: new Date(now).toISOString() };
    return {
      status: value,
      alert,
      detail: problems.join("; ").slice(0, 300),
      since: this.status.since,
      checks,
    };
  }
}
