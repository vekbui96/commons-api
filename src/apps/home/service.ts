/**
 * The home app's state: config + allowlist, the HA link, the last-known state (memory, saved to
 * home.db), health (with the 5-minute alert), rate limits, the camera still cache and the SSE
 * subscribers. Routes are a thin layer over this.
 */
import type { AppHealth } from "../../core";
import { HaLink, HubCallError, parseBaseUrl, type HubError, type LinkOptions } from "./haClient";
import {
  ACTIONS,
  actionListed,
  domainOf,
  emptyRegistry,
  ENTITY_ID,
  entityListed,
  isActionDomain,
  parseAllowlist,
  roomsFor,
  sortDevices,
  toDevice,
  type Allowlist,
  type Device,
  type HaState,
  type Registry,
  type Room,
} from "./model";
import type { HomeStore } from "./store";

export const ACTIONS_PER_MINUTE = 30;
export const SNAPSHOTS_PER_MINUTE = 60;
export const SNAPSHOT_TTL_MS = 60_000;
export const SNAPSHOT_REFRESH_MIN_MS = 10_000;
export const MAX_STREAMS = 5;
const PERSIST_EVERY_MS = 30_000;

export interface HubStatus {
  configured: boolean;
  reachable: boolean;
  lastSeen: string | null;
  error: HubError | null;
}

export interface DevicesBody {
  hub: HubStatus;
  rooms: Room[];
  devices: Device[];
  temperatureUnit: string | null;
  updatedAt: string | null;
}

export type Failure = {
  ok: false;
  status: number;
  error: string;
  detail?: string;
  haStatus?: number | null;
  retryAfter?: number;
};
export type ActResult = { ok: true; hub: HubStatus; device: Device | null } | Failure;
export type SnapshotResult = { ok: true; type: string; body: Buffer; takenAt: string } | Failure;

export type StreamEvent =
  | { event: "snapshot"; data: DevicesBody }
  | { event: "device"; data: { device: Device } }
  | { event: "removed"; data: { id: string } }
  | { event: "hub"; data: { hub: HubStatus } };

export interface ServiceDeps {
  env: (name: string) => string | undefined;
  store: HomeStore;
  log: (msg: string) => void;
  now?: () => number;
  /** Test overrides for the link (timeouts, backoff). */
  link?: Partial<Omit<LinkOptions, "baseUrl" | "token">>;
}

/** A fixed window per minute-ish: `limit` requests in any `windowMs`. */
class RateWindow {
  private hits: number[] = [];
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number,
  ) {}
  /** null = allowed; else seconds to wait. */
  take(): number | null {
    const t = this.now();
    this.hits = this.hits.filter((h) => t - h < this.windowMs);
    if (this.hits.length >= this.limit)
      return Math.max(1, Math.ceil((this.hits[0]! + this.windowMs - t) / 1000));
    this.hits.push(t);
    return null;
  }
}

export interface ActMeta {
  who: string;
  requestId: string | null;
}

const fail = (status: number, error: string, more: Partial<Failure> = {}): Failure => ({
  ok: false,
  status,
  error,
  ...more,
});
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export class HomeService {
  readonly allowlist: Allowlist;
  readonly mode: "disabled" | "misconfigured" | "configured";
  private readonly now: () => number;
  private readonly alertAfterMs: number;
  private readonly link: HaLink | null = null;
  private raw = new Map<string, HaState>();
  private registry: Registry = emptyRegistry();
  private registryOk = true;
  private temperatureUnit: string | null = null;
  private reachable = false;
  private error: HubError | null = null;
  private everConnected = false;
  private lastSeen: number | null = null;
  private since: number;
  private updatedAt: number | null = null;
  private persisted: DevicesBody | null = null;
  private dirty = false;
  private persistTimer: NodeJS.Timeout | null = null;
  private subscribers = new Set<(e: StreamEvent) => void>();
  private stills = new Map<string, { at: number; type: string; body: Buffer }>();
  private actionsWindow: RateWindow;
  private snapshotsWindow: RateWindow;

  constructor(private readonly deps: ServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.since = this.now();
    const env = deps.env;
    const minutes = Number(env("COMMONS_HOME_ALERT_AFTER_MIN") ?? "5");
    this.alertAfterMs = (Number.isFinite(minutes) && minutes >= 1 ? minutes : 5) * 60_000;
    this.actionsWindow = new RateWindow(ACTIONS_PER_MINUTE, 60_000, this.now);
    this.snapshotsWindow = new RateWindow(SNAPSHOTS_PER_MINUTE, 60_000, this.now);
    this.allowlist = parseAllowlist(env("COMMONS_HOME_ENTITIES"), env("COMMONS_HOME_ACTIONS"));
    // The domain only: an exact entity id may name a room or a device.
    for (const item of this.allowlist.refused)
      deps.log(`allowlist entry refused (domain ${(item.split(".")[0] ?? "").slice(0, 40)})`);

    const url = env("COMMONS_HOME_ASSISTANT_URL");
    const token = env("COMMONS_HOME_ASSISTANT_TOKEN");
    if (!url || !token) {
      this.mode = "disabled";
      return;
    }
    const baseUrl = parseBaseUrl(url);
    if (!baseUrl) {
      this.mode = "misconfigured";
      this.error = "hub_misconfigured";
      deps.log("COMMONS_HOME_ASSISTANT_URL is not a valid http(s) base URL");
      return;
    }
    this.mode = "configured";
    this.link = new HaLink(
      { baseUrl, token, ...deps.link },
      {
        onStates: (states, unit) => this.onStates(states, unit),
        onState: (id, s) => this.onState(id, s),
        onRegistry: (reg, ok) => this.onRegistry(reg, ok),
        onStatus: (reachable, error) => this.onStatus(reachable, error),
        onSeen: () => {
          this.lastSeen = this.now();
        },
        log: deps.log,
      },
    );
  }

  start(): void {
    if (this.mode !== "configured" || !this.link) return;
    try {
      const cached = this.deps.store.loadCache();
      if (cached) {
        this.persisted = {
          hub: this.hubStatus(),
          rooms: cached.rooms,
          devices: cached.devices,
          temperatureUnit: cached.temperatureUnit,
          updatedAt: cached.updatedAt,
        };
        this.temperatureUnit = cached.temperatureUnit;
        this.lastSeen = cached.lastSeen ? Date.parse(cached.lastSeen) : null;
      }
    } catch (err) {
      this.deps.log(`home cache not readable (${err instanceof Error ? err.name : "unknown"})`);
    }
    this.persistTimer = setInterval(() => this.flush(), PERSIST_EVERY_MS);
    this.persistTimer.unref();
    this.link.start();
  }

  stop(): void {
    if (this.persistTimer) clearInterval(this.persistTimer);
    this.persistTimer = null;
    this.link?.stop();
    this.flush();
    this.subscribers.clear();
  }

  // ------------------------------------------------------------ link events

  private onStates(states: HaState[], unit: string | null) {
    this.raw = new Map(states.map((s) => [s.entity_id, s]));
    this.temperatureUnit = unit;
    this.persisted = null;
    this.touch();
  }

  private onState(id: string, s: HaState | null) {
    const had = this.raw.has(id);
    if (s) this.raw.set(id, s);
    else this.raw.delete(id);
    if (!entityListed(this.allowlist, id)) return;
    this.touch();
    if (!this.reachable) return;
    if (s) {
      const device = toDevice(s, this.allowlist, this.registry, false);
      if (device) this.emit({ event: "device", data: { device } });
    } else if (had) this.emit({ event: "removed", data: { id } });
  }

  private onRegistry(reg: Registry, ok: boolean) {
    const changed = this.everConnected && this.reachable;
    this.registry = reg;
    this.registryOk = ok;
    this.touch();
    if (changed) this.emit({ event: "snapshot", data: this.devicesBody() });
  }

  private onStatus(reachable: boolean, error: HubError | null) {
    const wasReachable = this.reachable;
    const prevError = this.error;
    this.reachable = reachable;
    this.error = reachable ? null : error;
    if (reachable !== wasReachable) {
      this.since = this.now();
      this.deps.log(reachable ? "ha link up" : `ha link down (${error ?? "unknown"})`);
    }
    if (reachable) this.everConnected = true;
    if (reachable !== wasReachable || this.error !== prevError) {
      this.emit({ event: "hub", data: { hub: this.hubStatus() } });
      if (reachable) this.emit({ event: "snapshot", data: this.devicesBody() });
      else this.flush();
    }
  }

  private touch() {
    this.updatedAt = this.now();
    this.dirty = true;
  }

  private flush() {
    if (!this.dirty || this.mode !== "configured" || this.raw.size === 0) return;
    this.dirty = false;
    const body = this.devicesBody();
    try {
      this.deps.store.saveCache({
        devices: body.devices.map((d) => ({ ...d, stale: false })),
        rooms: body.rooms,
        temperatureUnit: body.temperatureUnit,
        lastSeen: body.hub.lastSeen,
        updatedAt: body.updatedAt ?? new Date(this.now()).toISOString(),
      });
    } catch (err) {
      this.deps.log(`home cache not saved (${err instanceof Error ? err.name : "unknown"})`);
    }
  }

  // ----------------------------------------------------------------- reads

  hubStatus(): HubStatus {
    return {
      configured: this.mode === "configured",
      reachable: this.reachable,
      lastSeen: this.lastSeen === null ? null : new Date(this.lastSeen).toISOString(),
      error: this.reachable ? null : (this.error ?? (this.mode === "configured" ? "hub_unreachable" : null)),
    };
  }

  private liveDevices(stale: boolean): Device[] {
    const out: Device[] = [];
    for (const s of this.raw.values()) {
      const d = toDevice(s, this.allowlist, this.registry, stale);
      if (d) out.push(d);
    }
    return sortDevices(out, this.registry.areas);
  }

  devicesBody(): DevicesBody {
    const hub = this.hubStatus();
    if (this.raw.size === 0 && this.persisted) {
      return {
        ...this.persisted,
        hub,
        devices: this.persisted.devices.map((d) => ({ ...d, stale: true })),
      };
    }
    const devices = this.liveDevices(!this.reachable);
    return {
      hub,
      rooms: roomsFor(devices, this.registry.areas),
      devices,
      temperatureUnit: this.temperatureUnit,
      updatedAt: this.updatedAt === null ? null : new Date(this.updatedAt).toISOString(),
    };
  }

  /** The app's health signal (also /api/health appHealth.home). */
  health(): AppHealth & { detail: string; since: string | null } {
    const t = this.now();
    const sinceIso = new Date(this.since).toISOString();
    const mins = Math.floor((t - this.since) / 60_000);
    const overdue = t - this.since >= this.alertAfterMs;
    if (this.mode === "disabled")
      return {
        status: "disabled",
        alert: false,
        detail: "not configured (COMMONS_HOME_ASSISTANT_URL / COMMONS_HOME_ASSISTANT_TOKEN unset)",
        since: null,
      };
    if (this.mode === "misconfigured")
      return {
        status: "misconfigured",
        alert: overdue,
        detail: "COMMONS_HOME_ASSISTANT_URL is not a valid http(s) base URL",
        since: sinceIso,
      };
    if (this.reachable) {
      const problems: string[] = [];
      if (this.allowlist.refused.length)
        problems.push(`${this.allowlist.refused.length} allowlist entries refused`);
      if (!this.registryOk) problems.push("HA refused the registry lists (no rooms)");
      return problems.length
        ? { status: "degraded", alert: false, detail: problems.join("; "), since: sinceIso }
        : { status: "ok", alert: false, detail: "connected to Home Assistant", since: sinceIso };
    }
    if (!this.everConnected && this.error === null)
      return {
        status: "starting",
        alert: overdue,
        detail: `connecting to Home Assistant (${mins} min)`,
        since: sinceIso,
      };
    const what =
      this.error === "hub_auth_failed" ? "Home Assistant refused the token" : "Home Assistant unreachable";
    return { status: "down", alert: overdue, detail: `${what} for ${mins} min`, since: sinceIso };
  }

  healthBody() {
    const h = this.health();
    const cached = this.devicesBody();
    return {
      status: h.status,
      configured: this.mode === "configured",
      alert: h.alert,
      detail: h.detail,
      since: h.since,
      hub: this.hubStatus(),
      cache: { devices: cached.devices.length, updatedAt: cached.updatedAt },
      allowlist: this.allowlist,
    };
  }

  notConfigured(): Failure | null {
    if (this.mode === "configured") return null;
    return fail(503, "hub_not_configured", {
      detail:
        this.mode === "misconfigured"
          ? "COMMONS_HOME_ASSISTANT_URL is not a valid http(s) base URL"
          : "COMMONS_HOME_ASSISTANT_URL / COMMONS_HOME_ASSISTANT_TOKEN unset",
    });
  }

  // --------------------------------------------------------------- actions

  async act(id: string, body: unknown, meta: ActMeta): Promise<ActResult> {
    const action = isObj(body) && typeof body.action === "string" ? body.action.slice(0, 60) : "";
    let audited: Record<string, string | number> | null = null;
    let haStatus: number | null = null;
    const result = await (async (): Promise<ActResult> => {
      const wait = this.actionsWindow.take();
      if (wait !== null) return fail(429, "rate_limited", { retryAfter: wait });
      const off = this.notConfigured();
      if (off) return off;
      if (!ENTITY_ID.test(id)) return fail(404, "device_unknown");
      const domain = domainOf(id);
      if (!isActionDomain(domain)) {
        this.deps.log(`refused action on domain ${domain.slice(0, 40)}`);
        return fail(403, "action_not_allowed", { detail: `no actions on ${domain.slice(0, 40)}` });
      }
      if (!isObj(body) || typeof body.action !== "string")
        return fail(400, "invalid_params", { detail: "body must be { action, params? }" });
      const rawParams = body.params ?? {};
      if (!isObj(rawParams)) return fail(400, "invalid_params", { detail: "params must be an object" });
      if (Object.keys(body).some((k) => k !== "action" && k !== "params"))
        return fail(400, "invalid_params", { detail: "body must be { action, params? }" });
      if (!entityListed(this.allowlist, id)) return fail(404, "device_unknown");
      const spec = Object.hasOwn(ACTIONS[domain], action) ? ACTIONS[domain][action] : undefined;
      if (!spec) return fail(400, "invalid_params", { detail: `unknown action for ${domain}` });
      if (!actionListed(this.allowlist, domain, action)) {
        this.deps.log(`refused action ${domain}.${action} (not on the allowlist)`);
        return fail(403, "action_not_allowed", { detail: `${domain}.${action} is not allowed` });
      }
      if (!this.reachable) return fail(503, "hub_unreachable");
      const state = this.raw.get(id);
      const device = state ? toDevice(state, this.allowlist, this.registry, false) : null;
      if (!device) return fail(404, "device_unknown");
      if (!device.actions.includes(action))
        return fail(403, "action_not_allowed", { detail: `this device does not support ${action}` });
      const checked = spec.check(rawParams, device);
      if (!checked.ok) return fail(400, "invalid_params", { detail: checked.detail });
      audited = checked.params;
      try {
        const changed = await this.link!.callService(domain, spec.service, {
          entity_id: id,
          ...checked.data,
        });
        haStatus = 200;
        for (const s of changed) this.onState(s.entity_id, s);
      } catch (err) {
        if (err instanceof HubCallError) {
          haStatus = err.haStatus;
          return fail(err.code === "ha_rejected" ? 502 : 503, err.code, { haStatus: err.haStatus });
        }
        throw err;
      }
      const after = this.raw.get(id);
      return {
        ok: true,
        hub: this.hubStatus(),
        device: after ? toDevice(after, this.allowlist, this.registry, false) : device,
      };
    })();
    const code = result.ok ? "ok" : result.error;
    try {
      this.deps.store.audit({
        at: new Date(this.now()).toISOString(),
        who: meta.who,
        deviceId: id,
        action: action || "(none)",
        params: audited,
        result: code,
        haStatus,
        requestId: meta.requestId,
      });
    } catch (err) {
      // Never silent: the log line says the audit row is missing.
      this.deps.log(`audit write failed (${err instanceof Error ? err.name : "unknown"})`);
    }
    this.deps.log(
      `action ${isActionDomain(domainOf(id)) ? domainOf(id) : "other"}.${action || "none"} -> ${code}`,
    );
    return result;
  }

  recentAudit(limit: number) {
    return this.deps.store.recent(limit);
  }

  // ------------------------------------------------------------- snapshots

  async snapshot(id: string, refresh: boolean): Promise<SnapshotResult> {
    const wait = this.snapshotsWindow.take();
    if (wait !== null) return fail(429, "rate_limited", { retryAfter: wait });
    const off = this.notConfigured();
    if (off) return off;
    if (!ENTITY_ID.test(id) || domainOf(id) !== "camera" || !entityListed(this.allowlist, id))
      return fail(404, "device_unknown");
    const t = this.now();
    for (const [k, v] of this.stills) if (t - v.at >= SNAPSHOT_TTL_MS) this.stills.delete(k);
    const kept = this.stills.get(id);
    const serve = (k: { at: number; type: string; body: Buffer }): SnapshotResult => ({
      ok: true,
      type: k.type,
      body: k.body,
      takenAt: new Date(k.at).toISOString(),
    });
    if (kept && !(refresh && t - kept.at >= SNAPSHOT_REFRESH_MIN_MS)) return serve(kept);
    if (!this.reachable) return kept ? serve(kept) : fail(503, "hub_unreachable");
    if (!this.raw.has(id)) return fail(404, "device_unknown");
    try {
      const { type, body } = await this.link!.snapshot(id);
      const still = { at: this.now(), type, body };
      this.stills.set(id, still);
      return serve(still);
    } catch (err) {
      if (err instanceof HubCallError) {
        this.deps.log(`snapshot failed: ${err.code}`);
        if (kept) return serve(kept);
        return fail(err.code === "ha_rejected" ? 502 : 503, err.code, { haStatus: err.haStatus });
      }
      throw err;
    }
  }

  // ---------------------------------------------------------------- stream

  streams(): number {
    return this.subscribers.size;
  }

  subscribe(fn: (e: StreamEvent) => void): () => void {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  private emit(e: StreamEvent) {
    for (const fn of this.subscribers) {
      try {
        fn(e);
      } catch {
        this.subscribers.delete(fn);
      }
    }
  }
}
