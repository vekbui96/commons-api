import { afterEach, describe, expect, it } from "vitest";
import express from "express";
import { DatabaseSync } from "node:sqlite";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createHomeRouter, PRIVATE_ORIGIN } from "./routes";
import { createStore } from "./store";
import { FAKE_TOKEN, FakeHa, JPEG } from "./testkit";

// Every test runs against a fake Home Assistant on loopback, with made-up devices. Never a real HA.

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function waitFor(cond: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

interface BootOpts {
  env?: Record<string, string | undefined>;
  ha?: FakeHa | null;
  db?: DatabaseSync;
  connect?: boolean;
}

async function boot(opts: BootOpts = {}) {
  let ha: FakeHa | null = null;
  if (opts.ha !== null) {
    ha = opts.ha ?? new FakeHa();
    if (!ha.port) await ha.listen();
    const h = ha;
    cleanups.push(() => h.close());
  }
  const env: Record<string, string | undefined> = {
    ...(ha ? { COMMONS_HOME_ASSISTANT_URL: ha.url, COMMONS_HOME_ASSISTANT_TOKEN: FAKE_TOKEN } : {}),
    ...opts.env,
  };
  const db = opts.db ?? new DatabaseSync(":memory:");
  const clock = { offset: 0 };
  const logs: string[] = [];
  const { router, service } = createHomeRouter({
    env: (n) => env[n],
    store: createStore(() => db),
    log: (m) => logs.push(m),
    now: () => Date.now() + clock.offset,
    link: { timeoutMs: 1000, pingMs: 5000, backoffMs: [50], authBackoffMs: 100 },
    heartbeatMs: 50,
  });
  const app = express();
  app.use(express.json());
  app.use("/h", router);
  const server: Server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  cleanups.push(() => {
    service.stop();
    server.closeAllConnections();
    return new Promise<void>((r) => server.close(() => r()));
  });
  service.start();
  if (ha && opts.connect !== false) await waitFor(() => service.hubStatus().reachable);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/h`;
  return { base, service, ha, db, logs, clock };
}

const act = (base: string, id: string, body: unknown) =>
  fetch(`${base}/devices/${id}/actions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

interface DeviceJson {
  id: string;
  name: string;
  roomId: string | null;
  attributes: Record<string, unknown>;
  actions: string[];
  stale: boolean;
  state: string;
}

describe("home: devices", () => {
  it("lists only allowlisted entities with rooms, mapped attributes and allowed actions", async () => {
    const { base } = await boot();
    const res = await fetch(`${base}/devices`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as {
      hub: Record<string, unknown>;
      rooms: unknown[];
      devices: DeviceJson[];
      temperatureUnit: string;
    };
    expect(body.hub).toMatchObject({ configured: true, reachable: true, error: null });
    expect(typeof body.hub.lastSeen).toBe("string");
    expect(body.temperatureUnit).toBe("°C");
    const ids = body.devices.map((d) => d.id);
    expect(ids).not.toContain("lock.front_door");
    expect(ids).not.toContain("cover.garage_door");
    expect(ids).not.toContain("sensor.attic_temperature");
    // sorted by room name (Hallway, Kitchen, Living room), then unroomed by name
    expect(ids.slice(0, 3)).toEqual([
      "climate.hallway_thermostat",
      "switch.kitchen_plug",
      "light.living_room_lamp",
    ]);
    expect(body.rooms).toEqual([
      { id: "hallway", name: "Hallway" },
      { id: "kitchen", name: "Kitchen" },
      { id: "living_room", name: "Living room" },
    ]);
    const by = Object.fromEntries(body.devices.map((d) => [d.id, d]));
    expect(by["light.living_room_lamp"]).toMatchObject({
      name: "Living room lamp",
      roomId: "living_room",
      stale: false,
      attributes: { brightness: 80, supportsBrightness: true },
      actions: ["turn_on", "turn_off", "set_brightness"],
    });
    expect(by["light.hall_strip"]!.actions).toEqual(["turn_on", "turn_off"]);
    expect(by["climate.hallway_thermostat"]).toMatchObject({
      roomId: "hallway",
      attributes: {
        targetTemperature: 21,
        hvacMode: "heat",
        hvacModes: ["off", "heat", "cool"],
        minTemp: 9,
        maxTemp: 32,
      },
      actions: ["set_temperature", "set_hvac_mode"],
    });
    expect(by["media_player.den_speaker"]!.attributes.volume).toBe(30);
    expect(by["media_player.basic_tv"]!.actions).toEqual(["pause"]);
    expect(by["camera.porch_camera"]!.actions).toEqual([]);
  });

  it("can list sensors read-only when configured", async () => {
    const { base } = await boot({ env: { COMMONS_HOME_ENTITIES: "sensor.*,light.living_room_lamp" } });
    const body = (await (await fetch(`${base}/devices`)).json()) as { devices: DeviceJson[] };
    expect(body.devices.map((d) => d.id).sort()).toEqual([
      "light.living_room_lamp",
      "sensor.attic_temperature",
    ]);
    expect(body.devices.find((d) => d.id === "sensor.attic_temperature")).toMatchObject({
      state: "17.2",
      actions: [],
      attributes: { unit: "°C" },
    });
  });

  it("pushes live changes into the cache", async () => {
    const { base, ha } = await boot();
    ha!.setState("switch.kitchen_plug", { ...ha!.states.get("switch.kitchen_plug")!, state: "on" });
    let state = "";
    const end = Date.now() + 2000;
    while (state !== "on" && Date.now() < end) {
      const body = (await (await fetch(`${base}/devices`)).json()) as { devices: DeviceJson[] };
      state = body.devices.find((d) => d.id === "switch.kitchen_plug")!.state;
    }
    expect(state).toBe("on");
  });

  it("shows devices without rooms when HA refuses the registry, and health says degraded", async () => {
    const ha = new FakeHa();
    ha.refuseRegistry = true;
    const { base } = await boot({ ha });
    const body = (await (await fetch(`${base}/devices`)).json()) as {
      rooms: unknown[];
      devices: DeviceJson[];
    };
    expect(body.rooms).toEqual([]);
    expect(body.devices.every((d) => d.roomId === null)).toBe(true);
    const health = (await (await fetch(`${base}/health`)).json()) as Record<string, unknown>;
    expect(health).toMatchObject({ status: "degraded", alert: false });
  });
});

describe("home: actions", () => {
  it("calls HA for allowlisted actions, returns the new state and audits it", async () => {
    const { base, ha } = await boot();
    const res = await act(base, "light.living_room_lamp", {
      action: "set_brightness",
      params: { brightness: 50 },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: string; device: DeviceJson; hub: { reachable: boolean } };
    expect(body.result).toBe("accepted");
    expect(body.hub.reachable).toBe(true);
    expect(body.device.attributes.brightness).toBe(50);
    expect(ha!.calls).toEqual([
      {
        domain: "light",
        service: "turn_on",
        data: { entity_id: "light.living_room_lamp", brightness_pct: 50 },
      },
    ]);

    expect((await act(base, "switch.kitchen_plug", { action: "turn_on" })).status).toBe(200);
    expect(
      (
        await act(base, "climate.hallway_thermostat", {
          action: "set_temperature",
          params: { temperature: 22.5 },
        })
      ).status,
    ).toBe(200);
    expect(
      (await act(base, "climate.hallway_thermostat", { action: "set_hvac_mode", params: { mode: "cool" } }))
        .status,
    ).toBe(200);
    expect(
      (await act(base, "media_player.den_speaker", { action: "set_volume", params: { volume: 40 } })).status,
    ).toBe(200);
    expect((await act(base, "media_player.den_speaker", { action: "pause" })).status).toBe(200);
    expect((await act(base, "media_player.den_speaker", { action: "play" })).status).toBe(200);
    expect(ha!.calls.slice(1).map((c) => [`${c.domain}.${c.service}`, c.data])).toEqual([
      ["switch.turn_on", { entity_id: "switch.kitchen_plug" }],
      ["climate.set_temperature", { entity_id: "climate.hallway_thermostat", temperature: 22.5 }],
      ["climate.set_hvac_mode", { entity_id: "climate.hallway_thermostat", hvac_mode: "cool" }],
      ["media_player.volume_set", { entity_id: "media_player.den_speaker", volume_level: 0.4 }],
      ["media_player.media_pause", { entity_id: "media_player.den_speaker" }],
      ["media_player.media_play", { entity_id: "media_player.den_speaker" }],
    ]);

    const audit = (await (await fetch(`${base}/audit?limit=2`)).json()) as {
      entries: Record<string, unknown>[];
    };
    expect(audit.entries).toHaveLength(2);
    expect(audit.entries[0]).toMatchObject({
      who: "owner",
      deviceId: "media_player.den_speaker",
      action: "play",
      result: "ok",
      haStatus: 200,
      params: null,
    });
    const all = (await (await fetch(`${base}/audit`)).json()) as { entries: Record<string, unknown>[] };
    expect(all.entries.at(-1)).toMatchObject({
      action: "set_brightness",
      params: { brightness: 50 },
      result: "ok",
    });
  });

  it("always refuses locks, covers, scripts and other domains, audits and logs it, and never calls HA", async () => {
    const { base, ha, logs } = await boot({ env: { COMMONS_HOME_ENTITIES: "light.*" } });
    for (const [id, action] of [
      ["lock.front_door", "unlock"],
      ["lock.front_door", "turn_on"],
      ["cover.garage_door", "open_cover"],
      ["script.anything", "turn_on"],
      ["alarm_control_panel.home", "alarm_disarm"],
    ] as const) {
      const res = await act(base, id, { action });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ ok: false, error: "action_not_allowed" });
    }
    expect(ha!.calls).toEqual([]);
    expect(logs.filter((l) => l.startsWith("refused action on domain"))).toHaveLength(5);
    const audit = (await (await fetch(`${base}/audit`)).json()) as {
      entries: { result: string; deviceId: string }[];
    };
    expect(audit.entries).toHaveLength(5);
    expect(audit.entries.every((e) => e.result === "action_not_allowed")).toBe(true);
    // the audit and the log never carry the device id in the log line
    expect(logs.join("\n")).not.toContain("front_door");
  });

  it("answers typed errors for unknown devices, bad params and unsupported actions", async () => {
    const { base, ha } = await boot();
    const expectError = async (id: string, body: unknown, status: number, error: string) => {
      const res = await act(base, id, body);
      expect(res.status, `${id} ${JSON.stringify(body)}`).toBe(status);
      expect(((await res.json()) as { error: string }).error).toBe(error);
    };
    await expectError("light.nowhere", { action: "turn_on" }, 404, "device_unknown");
    await expectError("Light.Bad-Id", { action: "turn_on" }, 404, "device_unknown");
    await expectError("light.living_room_lamp", { action: "toggle" }, 400, "invalid_params");
    await expectError(
      "light.living_room_lamp",
      { action: "turn_on", params: { flash: "long" } },
      400,
      "invalid_params",
    );
    await expectError("light.living_room_lamp", { action: "turn_on", extra: 1 }, 400, "invalid_params");
    await expectError("light.living_room_lamp", { params: {} }, 400, "invalid_params");
    await expectError("light.living_room_lamp", ["turn_on"], 400, "invalid_params");
    for (const brightness of [0, 101, 50.5, "50"])
      await expectError(
        "light.living_room_lamp",
        { action: "set_brightness", params: { brightness } },
        400,
        "invalid_params",
      );
    await expectError(
      "climate.hallway_thermostat",
      { action: "set_temperature", params: { temperature: 40 } },
      400,
      "invalid_params",
    );
    await expectError(
      "climate.hallway_thermostat",
      { action: "set_hvac_mode", params: { mode: "dry" } },
      400,
      "invalid_params",
    );
    await expectError(
      "media_player.den_speaker",
      { action: "set_volume", params: { volume: 101 } },
      400,
      "invalid_params",
    );
    await expectError(
      "light.hall_strip",
      { action: "set_brightness", params: { brightness: 10 } },
      403,
      "action_not_allowed",
    );
    await expectError(
      "media_player.basic_tv",
      { action: "set_volume", params: { volume: 10 } },
      403,
      "action_not_allowed",
    );
    // camera.* is listed but has no actions; the domain is not an action domain
    await expectError("camera.porch_camera", { action: "turn_on" }, 403, "action_not_allowed");
    expect(ha!.calls).toEqual([]);
    const bad = await act(base, "climate.hallway_thermostat", {
      action: "set_temperature",
      params: { temperature: 40 },
    });
    expect(((await bad.json()) as { detail: string }).detail).toBe("temperature must be 9-32");
  });

  it("lets config narrow the actions and entities, and refuses entries outside the built-in sets", async () => {
    const { base, ha, logs } = await boot({
      env: {
        COMMONS_HOME_ENTITIES: "light.living_room_lamp,lock.*,cover.garage_door,bad entry",
        COMMONS_HOME_ACTIONS: "light.turn_on,lock.unlock",
      },
    });
    expect((await act(base, "light.living_room_lamp", { action: "turn_on" })).status).toBe(200);
    const off = await act(base, "light.living_room_lamp", { action: "turn_off" });
    expect(off.status).toBe(403);
    expect((await act(base, "lock.front_door", { action: "unlock" })).status).toBe(403);
    expect((await act(base, "switch.kitchen_plug", { action: "turn_on" })).status).toBe(404);
    expect(ha!.calls).toHaveLength(1);
    const health = (await (await fetch(`${base}/health`)).json()) as {
      status: string;
      allowlist: { entities: string[]; actions: string[]; refused: string[] };
    };
    expect(health.status).toBe("degraded");
    expect(health.allowlist).toEqual({
      entities: ["light.living_room_lamp"],
      actions: ["light.turn_on"],
      refused: ["lock.*", "cover.garage_door", "bad entry", "lock.unlock"],
    });
    expect(logs.filter((l) => l.startsWith("allowlist entry refused"))).toHaveLength(4);
    const devices = (await (await fetch(`${base}/devices`)).json()) as { devices: DeviceJson[] };
    expect(devices.devices.map((d) => [d.id, d.actions])).toEqual([["light.living_room_lamp", ["turn_on"]]]);
  });

  it("maps HA errors: rejected (502 with haStatus) and auth (503)", async () => {
    const { base, ha } = await boot();
    ha!.rejectServices = 500;
    const res = await act(base, "switch.kitchen_plug", { action: "turn_on" });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ ok: false, error: "ha_rejected", haStatus: 500 });
    ha!.rejectServices = 401;
    const auth = await act(base, "switch.kitchen_plug", { action: "turn_on" });
    expect(auth.status).toBe(503);
    expect(((await auth.json()) as { error: string }).error).toBe("hub_auth_failed");
    const audit = (await (await fetch(`${base}/audit`)).json()) as {
      entries: { result: string; haStatus: number }[];
    };
    expect(audit.entries.map((e) => [e.result, e.haStatus])).toEqual([
      ["hub_auth_failed", 401],
      ["ha_rejected", 500],
    ]);
  });

  it("rate-limits actions (refused ones count) with Retry-After", async () => {
    const { base } = await boot();
    for (let i = 0; i < 30; i++) await act(base, "lock.front_door", { action: "unlock" });
    const res = await act(base, "switch.kitchen_plug", { action: "turn_on" });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(((await res.json()) as { error: string }).error).toBe("rate_limited");
  });

  it("checks the audit limit", async () => {
    const { base } = await boot();
    expect((await fetch(`${base}/audit?limit=0`)).status).toBe(400);
    expect((await fetch(`${base}/audit?limit=201`)).status).toBe(400);
  });
});

describe("home: camera snapshots", () => {
  it("proxies a still, keeps it 60 s in memory, refreshes on demand after 10 s", async () => {
    const { base, ha, clock } = await boot();
    const res = await fetch(`${base}/cameras/camera.porch_camera/snapshot`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-snapshot-taken-at")).toMatch(/^\d{4}-/);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(JPEG);
    expect(ha!.snapshotFetches).toBe(1);
    await fetch(`${base}/cameras/camera.porch_camera/snapshot`);
    await fetch(`${base}/cameras/camera.porch_camera/snapshot?refresh=1`);
    expect(ha!.snapshotFetches).toBe(1);
    clock.offset += 11_000;
    await fetch(`${base}/cameras/camera.porch_camera/snapshot?refresh=1`);
    expect(ha!.snapshotFetches).toBe(2);
    clock.offset += 61_000;
    await fetch(`${base}/cameras/camera.porch_camera/snapshot`);
    expect(ha!.snapshotFetches).toBe(3);
  });

  it("refuses non-cameras, unlisted cameras and non-image answers", async () => {
    const { base, ha } = await boot({ env: { COMMONS_HOME_ENTITIES: "camera.porch_camera,light.*" } });
    expect((await fetch(`${base}/cameras/light.living_room_lamp/snapshot`)).status).toBe(404);
    expect((await fetch(`${base}/cameras/camera.side_gate/snapshot`)).status).toBe(404);
    ha!.snapshotType = "text/html";
    const res = await fetch(`${base}/cameras/camera.porch_camera/snapshot`);
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toBe("ha_rejected");
  });
});

describe("home: hub down, health and the 5-minute alert", () => {
  it("serves last-known state marked stale, refuses actions, alerts after 5 min, recovers", async () => {
    const { base, ha, service, clock } = await boot();
    await fetch(`${base}/cameras/camera.porch_camera/snapshot`);
    expect(service.health()).toMatchObject({ status: "ok", alert: false });
    const port = ha!.port;
    await ha!.close();
    await waitFor(() => !service.hubStatus().reachable);

    const body = (await (await fetch(`${base}/devices`)).json()) as {
      hub: Record<string, unknown>;
      devices: DeviceJson[];
    };
    expect(body.hub).toMatchObject({ configured: true, reachable: false, error: "hub_unreachable" });
    expect(typeof body.hub.lastSeen).toBe("string");
    expect(body.devices.length).toBeGreaterThan(0);
    expect(body.devices.every((d) => d.stale)).toBe(true);

    const res = await act(base, "switch.kitchen_plug", { action: "turn_on" });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("hub_unreachable");
    // a still under 60 s old is still served while HA is away
    expect((await fetch(`${base}/cameras/camera.porch_camera/snapshot`)).status).toBe(200);

    let health = (await (await fetch(`${base}/health`)).json()) as Record<string, unknown>;
    expect(health).toMatchObject({ status: "down", alert: false });
    clock.offset += 5 * 60_000;
    health = (await (await fetch(`${base}/health`)).json()) as Record<string, unknown>;
    expect(health).toMatchObject({
      status: "down",
      alert: true,
      detail: "Home Assistant unreachable for 5 min",
    });
    expect((await fetch(`${base}/cameras/camera.porch_camera/snapshot`)).status).toBe(503);

    await ha!.listen(port);
    await waitFor(() => service.hubStatus().reachable);
    expect(service.health()).toMatchObject({ status: "ok", alert: false });
  });

  it("reports a refused token as down with hub_auth_failed", async () => {
    const ha = new FakeHa();
    await ha.listen();
    const { service } = await boot({ ha, env: { COMMONS_HOME_ASSISTANT_TOKEN: "wrong" }, connect: false });
    await waitFor(() => service.hubStatus().error === "hub_auth_failed");
    expect(service.health()).toMatchObject({
      status: "down",
      detail: "Home Assistant refused the token for 0 min",
    });
  });

  it("keeps the last-known state in home.db across a restart", async () => {
    const db = new DatabaseSync(":memory:");
    const first = await boot({ db });
    first.service.stop();
    const ha = first.ha!;
    await ha.close();
    const second = await boot({
      db,
      ha: null,
      env: { COMMONS_HOME_ASSISTANT_URL: ha.url, COMMONS_HOME_ASSISTANT_TOKEN: FAKE_TOKEN },
    });
    const body = (await (await fetch(`${second.base}/devices`)).json()) as {
      hub: { reachable: boolean; lastSeen: string | null };
      devices: DeviceJson[];
      rooms: unknown[];
    };
    expect(body.hub.reachable).toBe(false);
    expect(body.hub.lastSeen).not.toBeNull();
    expect(body.devices.length).toBeGreaterThan(0);
    expect(body.devices.every((d) => d.stale)).toBe(true);
    expect(body.rooms.length).toBe(3);
    // the first connection was refused: down from the start (it counts toward the 5 minutes)
    expect(second.service.health()).toMatchObject({ status: "down", alert: false });
  });
});

describe("home: not configured", () => {
  it("is disabled with a clear health status; everything else answers 503 hub_not_configured", async () => {
    const { base, service } = await boot({ ha: null });
    const health = (await (await fetch(`${base}/health`)).json()) as Record<string, unknown>;
    expect(health).toMatchObject({ ok: true, status: "disabled", configured: false, alert: false });
    expect(String(health.detail)).toContain("COMMONS_HOME_ASSISTANT_URL");
    for (const path of ["/devices", "/events", "/audit", "/cameras/camera.porch_camera/snapshot"]) {
      const res = await fetch(`${base}${path}`);
      expect(res.status, path).toBe(503);
      expect(((await res.json()) as { error: string }).error).toBe("hub_not_configured");
    }
    expect((await act(base, "light.living_room_lamp", { action: "turn_on" })).status).toBe(503);
    expect(service.health()).toMatchObject({ status: "disabled", alert: false });
  });

  it("calls a bad URL misconfigured and alerts on it after 5 min", async () => {
    const { base, service, clock } = await boot({
      ha: null,
      env: { COMMONS_HOME_ASSISTANT_URL: "ftp://example.test/x", COMMONS_HOME_ASSISTANT_TOKEN: "t" },
    });
    expect(service.health()).toMatchObject({ status: "misconfigured", alert: false });
    clock.offset += 5 * 60_000;
    expect(service.health()).toMatchObject({ status: "misconfigured", alert: true });
    expect((await fetch(`${base}/devices`)).status).toBe(503);
  });
});

describe("home: live stream and origin", () => {
  async function readUntil(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    buf: { text: string },
    needle: string,
  ) {
    const dec = new TextDecoder();
    const end = Date.now() + 3000;
    while (!buf.text.includes(needle)) {
      if (Date.now() > end) throw new Error(`no ${needle} in stream`);
      const { value, done } = await reader.read();
      if (done) throw new Error("stream ended");
      buf.text += dec.decode(value, { stream: true });
    }
  }

  it("streams a snapshot, device changes, hub changes and heartbeats", async () => {
    const { base, ha, service } = await boot();
    const ctrl = new AbortController();
    cleanups.push(() => ctrl.abort());
    const res = await fetch(`${base}/events`, { signal: ctrl.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const buf = { text: "" };
    await readUntil(reader, buf, "event: snapshot");
    await waitFor(() => service.streams() === 1);
    ha!.setState("switch.kitchen_plug", { ...ha!.states.get("switch.kitchen_plug")!, state: "on" });
    await readUntil(reader, buf, "event: device");
    expect(buf.text).toContain('"id":"switch.kitchen_plug"');
    ha!.setState("switch.kitchen_plug", null);
    await readUntil(reader, buf, "event: removed");
    // a change to an unlisted entity is never streamed
    ha!.setState("lock.front_door", { ...ha!.states.get("lock.front_door")!, state: "unlocked" });
    await readUntil(reader, buf, ": ping");
    expect(buf.text).not.toContain("front_door");
    await ha!.close();
    await readUntil(reader, buf, "event: hub");
    expect(buf.text).toContain('"reachable":false');
  });

  it("caps streams at 5", async () => {
    const { base, service } = await boot();
    const ctrl = new AbortController();
    cleanups.push(() => ctrl.abort());
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${base}/events`, { signal: ctrl.signal });
      expect(r.status).toBe(200);
    }
    await waitFor(() => service.streams() === 5);
    const res = await fetch(`${base}/events`);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("too_many_streams");
  });

  it("accepts only the private origin (and loopback)", async () => {
    const { base } = await boot();
    const pages = await fetch(`${base}/devices`, { headers: { Origin: "https://vekbui96.github.io" } });
    expect(pages.status).toBe(403);
    expect((await fetch(`${base}/devices`, { headers: { Origin: PRIVATE_ORIGIN } })).status).toBe(200);
  });
});
