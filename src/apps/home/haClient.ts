/**
 * The link to Home Assistant: one WebSocket for live state (auth, get_config, get_states, registries,
 * state_changed and registry events, pings) and REST for service calls and camera stills. It never
 * retries a service call; it reconnects the WebSocket with backoff and reports every change of
 * reachability through `onStatus`.
 */
import { parseHaState, parseRegistry, type HaState, type Registry } from "./model";

export type HubError = "hub_unreachable" | "hub_auth_failed" | "hub_misconfigured";

/** An error from a REST call, with the contract's code. */
export class HubCallError extends Error {
  constructor(
    readonly code: "hub_unreachable" | "hub_auth_failed" | "ha_rejected",
    readonly haStatus: number | null,
  ) {
    super(code);
  }
}

export interface LinkEvents {
  /** A full set of states after (re)connecting. */
  onStates(states: HaState[], temperatureUnit: string | null): void;
  /** One entity changed (null = removed). */
  onState(id: string, state: HaState | null): void;
  /** Registry (areas) loaded or changed; `ok` false when HA refused the registry lists. */
  onRegistry(reg: Registry, ok: boolean): void;
  /** Reachability changed. */
  onStatus(reachable: boolean, error: HubError | null): void;
  /** Any message from HA (for lastSeen). */
  onSeen(): void;
  log(msg: string): void;
}

export interface LinkOptions {
  /** Base URL, e.g. http://homeassistant.local:8123 (checked by parseBaseUrl). */
  baseUrl: string;
  token: string;
  /** REST and connect/pong timeout. */
  timeoutMs?: number;
  pingMs?: number;
  /** Reconnect delays in ms (the last repeats). */
  backoffMs?: number[];
  /** After auth_invalid. */
  authBackoffMs?: number;
}

export const SNAPSHOT_MAX_BYTES = 5 * 1024 * 1024;
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];

/** Normalises COMMONS_HOME_ASSISTANT_URL: http(s), host, optional port, no path/query/credentials. */
export function parseBaseUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== ""))
    return null;
  return `${u.protocol}//${u.host}`;
}

interface Pending {
  resolve(msg: Record<string, unknown>): void;
  reject(err: Error): void;
}

export class HaLink {
  private readonly timeoutMs: number;
  private readonly pingMs: number;
  private readonly backoffMs: number[];
  private readonly authBackoffMs: number;
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private subscriptions = new Map<number, "state" | "registry">();
  private attempt = 0;
  private stopped = true;
  private reachable = false;
  private authFailed = false;
  private timers = new Set<NodeJS.Timeout>();
  private registryTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly opts: LinkOptions,
    private readonly events: LinkEvents,
  ) {
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.pingMs = opts.pingMs ?? 30_000;
    this.backoffMs = opts.backoffMs ?? [1_000, 2_000, 5_000, 10_000, 30_000];
    this.authBackoffMs = opts.authBackoffMs ?? 60_000;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    if (this.registryTimer) clearTimeout(this.registryTimer);
    this.registryTimer = null;
    this.failPending();
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {
      // already closed
    }
    this.setReachable(false, null);
  }

  // ------------------------------------------------------------- REST

  private headers(extra: Record<string, string> = {}) {
    return { Authorization: `Bearer ${this.opts.token}`, ...extra };
  }

  private async rest(path: string, init: RequestInit): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(`${this.opts.baseUrl}${path}`, {
        ...init,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new HubCallError("hub_unreachable", null);
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      throw new HubCallError("hub_auth_failed", res.status);
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new HubCallError("ha_rejected", res.status);
    }
    return res;
  }

  /** POST /api/services/<domain>/<service>; resolves with the states HA says changed. */
  async callService(domain: string, service: string, data: Record<string, unknown>): Promise<HaState[]> {
    const res = await this.rest(`/api/services/${domain}/${service}`, {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify(data),
    });
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return [];
    }
    return (Array.isArray(body) ? body : []).map(parseHaState).filter((s): s is HaState => s !== null);
  }

  /** GET /api/camera_proxy/<id>: the image bytes (5 MB at most, image types only). */
  async snapshot(entityId: string): Promise<{ type: string; body: Buffer }> {
    const res = await this.rest(`/api/camera_proxy/${entityId}`, { method: "GET", headers: this.headers() });
    const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    const length = Number(res.headers.get("content-length") ?? "0");
    if (!IMAGE_TYPES.includes(type) || length > SNAPSHOT_MAX_BYTES) {
      await res.body?.cancel();
      throw new HubCallError("ha_rejected", res.status);
    }
    let body: Buffer;
    try {
      body = Buffer.from(await res.arrayBuffer());
    } catch {
      throw new HubCallError("hub_unreachable", null);
    }
    if (body.length === 0 || body.length > SNAPSHOT_MAX_BYTES)
      throw new HubCallError("ha_rejected", res.status);
    return { type, body };
  }

  // -------------------------------------------------------- WebSocket

  private later(ms: number, fn: () => void): NodeJS.Timeout {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    t.unref();
    this.timers.add(t);
    return t;
  }

  private clearTimer(t: NodeJS.Timeout | null) {
    if (!t) return;
    clearTimeout(t);
    this.timers.delete(t);
  }

  private setReachable(reachable: boolean, error: HubError | null) {
    if (this.reachable === reachable && reachable) return;
    this.reachable = reachable;
    this.events.onStatus(reachable, error);
  }

  private failPending() {
    for (const p of this.pending.values()) p.reject(new Error("closed"));
    this.pending.clear();
    this.subscriptions.clear();
  }

  private connect() {
    if (this.stopped) return;
    const wsUrl = `${this.opts.baseUrl.replace(/^http/, "ws")}/api/websocket`;
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.authFailed = false;
    // Not authenticated and synced in time: give up on this socket.
    const connectTimer = this.later(this.timeoutMs, () => {
      if (this.ws === ws && !this.reachable) this.drop(ws, "connect timeout");
    });
    ws.addEventListener("message", (ev) => {
      if (this.ws !== ws) return;
      this.events.onSeen();
      let msg: unknown;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (typeof msg === "object" && msg !== null && !Array.isArray(msg))
        this.onMessage(ws, msg as Record<string, unknown>, connectTimer);
    });
    ws.addEventListener("close", () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.clearTimer(connectTimer);
      this.failPending();
      this.setReachable(false, this.authFailed ? "hub_auth_failed" : "hub_unreachable");
      this.scheduleReconnect();
    });
    // An error is always followed by close.
    ws.addEventListener("error", () => undefined);
  }

  private drop(ws: WebSocket, why: string) {
    this.events.log(`ha link dropped: ${why}`);
    try {
      ws.close();
    } catch {
      // ignore
    }
  }

  private scheduleReconnect() {
    if (this.stopped) return;
    const delay = this.authFailed
      ? this.authBackoffMs
      : this.backoffMs[Math.min(this.attempt, this.backoffMs.length - 1)]!;
    this.attempt += 1;
    this.later(delay, () => this.connect());
  }

  private send(ws: WebSocket, msg: Record<string, unknown>) {
    ws.send(JSON.stringify(msg));
  }

  private request(ws: WebSocket, msg: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = this.later(this.timeoutMs, () => {
        if (this.pending.delete(id)) reject(new Error("timeout"));
      });
      this.pending.set(id, {
        resolve: (m) => {
          this.clearTimer(timer);
          resolve(m);
        },
        reject: (e) => {
          this.clearTimer(timer);
          reject(e);
        },
      });
      try {
        this.send(ws, { id, ...msg });
      } catch {
        this.pending.delete(id);
        this.clearTimer(timer);
        reject(new Error("send failed"));
      }
    });
  }

  private async command(ws: WebSocket, msg: Record<string, unknown>): Promise<unknown> {
    const res = await this.request(ws, msg);
    if (res.success !== true) throw new Error(`ha refused ${String(msg.type)}`);
    return res.result;
  }

  private onMessage(ws: WebSocket, msg: Record<string, unknown>, connectTimer: NodeJS.Timeout) {
    switch (msg.type) {
      case "auth_required":
        this.send(ws, { type: "auth", access_token: this.opts.token });
        return;
      case "auth_invalid":
        this.authFailed = true;
        this.events.log("ha link: token refused");
        this.drop(ws, "auth_invalid");
        return;
      case "auth_ok":
        void this.sync(ws, connectTimer);
        return;
      case "result":
      case "pong": {
        const id = typeof msg.id === "number" ? msg.id : -1;
        const p = this.pending.get(id);
        if (p) {
          this.pending.delete(id);
          p.resolve(msg);
        }
        return;
      }
      case "event":
        this.onEvent(msg);
        return;
      default:
        return;
    }
  }

  private onEvent(msg: Record<string, unknown>) {
    const kind = typeof msg.id === "number" ? this.subscriptions.get(msg.id) : undefined;
    const event = msg.event as { data?: Record<string, unknown> } | undefined;
    if (kind === "registry") {
      this.queueRegistry();
      return;
    }
    if (kind !== "state" || !event?.data) return;
    const id = event.data.entity_id;
    if (typeof id !== "string") return;
    this.events.onState(id, event.data.new_state ? parseHaState(event.data.new_state) : null);
  }

  /** After auth: subscribe first (so no change is missed), then load config, states and registries. */
  private async sync(ws: WebSocket, connectTimer: NodeJS.Timeout) {
    try {
      const stateSub = this.nextId;
      this.subscriptions.set(stateSub, "state");
      await this.command(ws, { type: "subscribe_events", event_type: "state_changed" });
      for (const type of ["area_registry_updated", "device_registry_updated", "entity_registry_updated"]) {
        this.subscriptions.set(this.nextId, "registry");
        await this.command(ws, { type: "subscribe_events", event_type: type });
      }
      const config = (await this.command(ws, { type: "get_config" })) as {
        unit_system?: { temperature?: unknown };
      } | null;
      const unit =
        typeof config?.unit_system?.temperature === "string" ? config.unit_system.temperature : null;
      const raw = await this.command(ws, { type: "get_states" });
      const states = (Array.isArray(raw) ? raw : [])
        .map(parseHaState)
        .filter((s): s is HaState => s !== null);
      await this.loadRegistry(ws);
      if (this.ws !== ws) return;
      this.events.onStates(states, unit);
      this.clearTimer(connectTimer);
      this.attempt = 0;
      this.setReachable(true, null);
      this.schedulePing(ws);
    } catch (err) {
      if (this.ws === ws) this.drop(ws, `sync failed (${err instanceof Error ? err.message : "unknown"})`);
    }
  }

  private async loadRegistry(ws: WebSocket) {
    try {
      const [areas, devices, entities] = await Promise.all([
        this.command(ws, { type: "config/area_registry/list" }),
        this.command(ws, { type: "config/device_registry/list" }),
        this.command(ws, { type: "config/entity_registry/list" }),
      ]);
      this.events.onRegistry(parseRegistry(areas, devices, entities), true);
    } catch {
      // A non-admin user may not read registries: devices show without rooms, and health says so.
      this.events.log("ha link: registry lists refused");
      this.events.onRegistry(parseRegistry([], [], []), false);
    }
  }

  private queueRegistry() {
    if (this.registryTimer) return;
    this.registryTimer = setTimeout(() => {
      this.registryTimer = null;
      const ws = this.ws;
      if (ws && this.reachable) void this.loadRegistry(ws);
    }, 1_000);
    this.registryTimer.unref();
  }

  private schedulePing(ws: WebSocket) {
    this.later(this.pingMs, () => {
      if (this.ws !== ws || this.stopped) return;
      this.request(ws, { type: "ping" }).then(
        () => this.schedulePing(ws),
        () => {
          if (this.ws === ws) this.drop(ws, "no pong");
        },
      );
    });
  }
}
