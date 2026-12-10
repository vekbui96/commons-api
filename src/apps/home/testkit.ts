/**
 * Tests only: a fake Home Assistant (REST + a minimal WebSocket server, RFC 6455 text frames) with
 * made-up devices. Never a real device name, never a real HA. Not imported by routes.ts, so it is
 * not in the build.
 */
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { HaState } from "./model";

export const FAKE_TOKEN = "fake-long-lived-token";
export const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);

const at = "2026-12-10T12:00:00.000Z";
const MP_ALL = 1 | 4 | 16384;
export function fakeStates(): HaState[] {
  return [
    {
      entity_id: "light.living_room_lamp",
      state: "on",
      attributes: {
        friendly_name: "Living room lamp",
        brightness: 204,
        supported_color_modes: ["brightness"],
      },
      last_updated: at,
    },
    {
      entity_id: "light.hall_strip",
      state: "off",
      attributes: { friendly_name: "Hall strip", supported_color_modes: ["onoff"] },
      last_updated: at,
    },
    {
      entity_id: "switch.kitchen_plug",
      state: "off",
      attributes: { friendly_name: "Kitchen plug" },
      last_updated: at,
    },
    {
      entity_id: "climate.hallway_thermostat",
      state: "heat",
      attributes: {
        friendly_name: "Hallway thermostat",
        current_temperature: 20.5,
        temperature: 21,
        hvac_modes: ["off", "heat", "cool"],
        min_temp: 9,
        max_temp: 32,
        supported_features: 1,
      },
      last_updated: at,
    },
    {
      entity_id: "media_player.den_speaker",
      state: "playing",
      attributes: { friendly_name: "Den speaker", volume_level: 0.3, supported_features: MP_ALL },
      last_updated: at,
    },
    {
      entity_id: "media_player.basic_tv",
      state: "idle",
      attributes: { friendly_name: "Basic TV", supported_features: 1 /* pause only */ },
      last_updated: at,
    },
    {
      entity_id: "camera.porch_camera",
      state: "idle",
      attributes: { friendly_name: "Porch camera" },
      last_updated: at,
    },
    {
      entity_id: "lock.front_door",
      state: "locked",
      attributes: { friendly_name: "Front door lock" },
      last_updated: at,
    },
    {
      entity_id: "cover.garage_door",
      state: "closed",
      attributes: { friendly_name: "Garage door" },
      last_updated: at,
    },
    {
      entity_id: "sensor.attic_temperature",
      state: "17.2",
      attributes: { friendly_name: "Attic temperature", unit_of_measurement: "°C" },
      last_updated: at,
    },
  ];
}

export interface ServiceCall {
  domain: string;
  service: string;
  data: Record<string, unknown>;
}

interface WsClient {
  socket: Socket;
  authed: boolean;
  subs: Map<number, string>;
  buf: Buffer;
}

export class FakeHa {
  states = new Map<string, HaState>(fakeStates().map((s) => [s.entity_id, s]));
  areas = [
    { area_id: "living_room", name: "Living room" },
    { area_id: "hallway", name: "Hallway" },
    { area_id: "kitchen", name: "Kitchen" },
  ];
  devices = [{ id: "dev-therm", area_id: "hallway" }];
  entities = [
    { entity_id: "light.living_room_lamp", area_id: "living_room", device_id: null },
    { entity_id: "climate.hallway_thermostat", area_id: null, device_id: "dev-therm" },
    { entity_id: "switch.kitchen_plug", area_id: "kitchen", device_id: null },
  ];
  calls: ServiceCall[] = [];
  snapshotFetches = 0;
  /** Force REST service calls to answer this status. */
  rejectServices: number | null = null;
  /** Answer registry lists with success:false (a non-admin user). */
  refuseRegistry = false;
  /** Do not answer pings. */
  ignorePings = false;
  snapshotType = "image/jpeg";
  temperatureUnit = "°C";
  private server: Server | null = null;
  private clients = new Set<WsClient>();
  private sockets = new Set<Socket>();
  port = 0;

  get url() {
    return `http://127.0.0.1:${this.port}`;
  }

  async listen(port = 0): Promise<void> {
    const server = createServer((req, res) => void this.onRequest(req, res));
    server.on("connection", (s) => {
      this.sockets.add(s);
      s.on("close", () => this.sockets.delete(s));
    });
    server.on("upgrade", (req, socket) => this.onUpgrade(req, socket as Socket));
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
  }

  /** Stops answering: closes the server and every socket (HA down). */
  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const s of this.sockets) s.destroy();
    this.clients.clear();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Changes one state and pushes state_changed to subscribers (null removes it). */
  setState(id: string, next: HaState | null) {
    const old = this.states.get(id) ?? null;
    if (next) this.states.set(id, next);
    else this.states.delete(id);
    this.broadcast("state_changed", { entity_id: id, old_state: old, new_state: next });
  }

  broadcast(eventType: string, data: Record<string, unknown>) {
    for (const c of this.clients) {
      for (const [id, type] of c.subs) {
        if (type === eventType) this.send(c, { id, type: "event", event: { event_type: eventType, data } });
      }
    }
  }

  // ------------------------------------------------------------------ REST

  private async onRequest(req: IncomingMessage, res: ServerResponse) {
    if (req.headers.authorization !== `Bearer ${FAKE_TOKEN}`) {
      res.writeHead(401).end("401: Unauthorized");
      return;
    }
    const url = req.url ?? "";
    const svc = /^\/api\/services\/([a-z_]+)\/([a-z_]+)$/.exec(url);
    if (svc && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const data = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      this.calls.push({ domain: svc[1]!, service: svc[2]!, data });
      if (this.rejectServices) {
        res.writeHead(this.rejectServices, { "Content-Type": "application/json" }).end('{"message":"nope"}');
        return;
      }
      const changed = this.apply(svc[1]!, svc[2]!, data);
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(changed));
      return;
    }
    const cam = /^\/api\/camera_proxy\/([a-z0-9_.]+)$/.exec(url);
    if (cam && req.method === "GET") {
      if (!this.states.has(cam[1]!)) {
        res.writeHead(404).end();
        return;
      }
      this.snapshotFetches += 1;
      res
        .writeHead(200, { "Content-Type": this.snapshotType, "Content-Length": String(JPEG.length) })
        .end(JPEG);
      return;
    }
    res.writeHead(404).end();
  }

  private apply(_domain: string, service: string, data: Record<string, unknown>): HaState[] {
    const id = String(data.entity_id);
    const s = this.states.get(id);
    if (!s) return [];
    const next: HaState = { ...s, attributes: { ...s.attributes }, last_updated: new Date().toISOString() };
    if (service === "turn_on") next.state = "on";
    if (service === "turn_off") next.state = "off";
    if (typeof data.brightness_pct === "number")
      next.attributes.brightness = Math.round(data.brightness_pct * 2.55);
    if (typeof data.temperature === "number") next.attributes.temperature = data.temperature;
    if (typeof data.hvac_mode === "string") next.state = data.hvac_mode;
    if (typeof data.volume_level === "number") next.attributes.volume_level = data.volume_level;
    if (service === "media_pause") next.state = "paused";
    if (service === "media_play") next.state = "playing";
    this.setState(id, next);
    return [next];
  }

  // ------------------------------------------------------------- WebSocket

  private onUpgrade(req: IncomingMessage, socket: Socket) {
    const key = req.headers["sec-websocket-key"];
    if (req.url !== "/api/websocket" || typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const client: WsClient = { socket, authed: false, subs: new Map(), buf: Buffer.alloc(0) };
    this.clients.add(client);
    socket.on("data", (d: Buffer) => this.onData(client, d));
    socket.on("close", () => this.clients.delete(client));
    socket.on("error", () => this.clients.delete(client));
    this.send(client, { type: "auth_required", ha_version: "2026.12.0" });
  }

  private send(c: WsClient, msg: unknown) {
    const payload = Buffer.from(JSON.stringify(msg), "utf8");
    let header: Buffer;
    if (payload.length < 126) header = Buffer.from([0x81, payload.length]);
    else if (payload.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x81;
      header[1] = 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x81;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    if (!c.socket.destroyed) c.socket.write(Buffer.concat([header, payload]));
  }

  private onData(c: WsClient, data: Buffer) {
    c.buf = Buffer.concat([c.buf, data]);
    for (;;) {
      if (c.buf.length < 2) return;
      const opcode = c.buf[0]! & 0x0f;
      let len = c.buf[1]! & 0x7f;
      let off = 2;
      if (len === 126) {
        if (c.buf.length < 4) return;
        len = c.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (c.buf.length < 10) return;
        len = Number(c.buf.readBigUInt64BE(2));
        off = 10;
      }
      const masked = (c.buf[1]! & 0x80) !== 0;
      const maskOff = off;
      if (masked) off += 4;
      if (c.buf.length < off + len) return;
      const payload = Buffer.from(c.buf.subarray(off, off + len));
      if (masked) for (let i = 0; i < payload.length; i++) payload[i]! ^= c.buf[maskOff + (i % 4)]!;
      c.buf = c.buf.subarray(off + len);
      if (opcode === 0x8) {
        if (!c.socket.destroyed) c.socket.end(Buffer.from([0x88, 0]));
        return;
      }
      if (opcode === 0x9) {
        c.socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
        continue;
      }
      if (opcode === 0x1) this.onMessage(c, JSON.parse(payload.toString("utf8")) as Record<string, unknown>);
    }
  }

  private onMessage(c: WsClient, msg: Record<string, unknown>) {
    if (msg.type === "auth") {
      if (msg.access_token === FAKE_TOKEN) {
        c.authed = true;
        this.send(c, { type: "auth_ok", ha_version: "2026.12.0" });
      } else {
        this.send(c, { type: "auth_invalid", message: "Invalid access token" });
        c.socket.end();
      }
      return;
    }
    if (!c.authed) return;
    const id = msg.id as number;
    const ok = (result: unknown) => this.send(c, { id, type: "result", success: true, result });
    const no = () => this.send(c, { id, type: "result", success: false, error: { code: "unauthorized" } });
    switch (msg.type) {
      case "ping":
        if (!this.ignorePings) this.send(c, { id, type: "pong" });
        return;
      case "subscribe_events":
        c.subs.set(id, String(msg.event_type));
        return ok(null);
      case "get_config":
        return ok({ unit_system: { temperature: this.temperatureUnit } });
      case "get_states":
        return ok([...this.states.values()]);
      case "config/area_registry/list":
        return this.refuseRegistry ? no() : ok(this.areas);
      case "config/device_registry/list":
        return this.refuseRegistry ? no() : ok(this.devices);
      case "config/entity_registry/list":
        return this.refuseRegistry ? no() : ok(this.entities);
      default:
        return no();
    }
  }
}
