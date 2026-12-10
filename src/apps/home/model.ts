/**
 * Pure rules of the home app: which entities are listed, which actions exist, how HA's raw states
 * become the contract's devices, and how action params are checked. No I/O here.
 */

/** Domains that have actions. Everything else (lock, alarm_control_panel, cover, script, …) never does. */
export const ACTION_DOMAINS = ["light", "switch", "climate", "media_player"] as const;
/** Domains that may be listed read-only. */
export const READ_DOMAINS = ["camera", "sensor", "binary_sensor"] as const;
export type ActionDomain = (typeof ACTION_DOMAINS)[number];
export type Domain = ActionDomain | (typeof READ_DOMAINS)[number];
const LISTABLE: readonly string[] = [...ACTION_DOMAINS, ...READ_DOMAINS];

export const DEFAULT_ENTITIES = ["light.*", "switch.*", "climate.*", "media_player.*", "camera.*"];

export const ENTITY_ID = /^[a-z0-9_]+\.[a-z0-9_]+$/;
const ENTITY_PATTERN = /^([a-z0-9_]+)\.(\*|[a-z0-9_]+)$/;

/** Media player feature bits (HA MediaPlayerEntityFeature). */
const MP_PAUSE = 1;
const MP_VOLUME_SET = 4;
const MP_PLAY = 16384;
/** Climate feature bit (HA ClimateEntityFeature.TARGET_TEMPERATURE). */
const CLIMATE_TARGET_TEMPERATURE = 1;

export interface Device {
  id: string;
  name: string;
  domain: Domain;
  roomId: string | null;
  state: string;
  available: boolean;
  attributes: Record<string, string | number | boolean | string[] | null>;
  actions: string[];
  lastUpdated: string;
  stale: boolean;
}

export interface Room {
  id: string;
  name: string;
}

/** HA's raw state object (the fields this app reads). */
export interface HaState {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  last_updated: string;
}

export interface Registry {
  /** area id -> name */
  areas: Map<string, string>;
  /** entity id -> area id (the entity's own area, else its device's) */
  entityArea: Map<string, string>;
}

export const emptyRegistry = (): Registry => ({ areas: new Map(), entityArea: new Map() });

// ------------------------------------------------------------------ actions

interface ParamsOk {
  ok: true;
  /** What goes to HA besides entity_id. */
  data: Record<string, unknown>;
  /** The validated params as audited (null when none). */
  params: Record<string, string | number> | null;
}
interface ParamsBad {
  ok: false;
  detail: string;
}
type ParamsResult = ParamsOk | ParamsBad;

interface ActionSpec {
  service: string;
  /** Whether this device supports it (from HA's attributes). */
  supported(attrs: Record<string, unknown>): boolean;
  check(params: Record<string, unknown>, device: Device): ParamsResult;
}

const noParams = (keys: string[]): ParamsResult =>
  keys.length
    ? { ok: false, detail: `unexpected params: ${keys.join(", ")}` }
    : { ok: true, data: {}, params: null };

function onlyKeys(params: Record<string, unknown>, allowed: string[]): string | null {
  const extra = Object.keys(params).filter((k) => !allowed.includes(k));
  return extra.length ? `unexpected params: ${extra.join(", ")}` : null;
}

function intIn(params: Record<string, unknown>, key: string, min: number, max: number): number | string {
  const v = params[key];
  if (typeof v !== "number" || !Number.isInteger(v)) return `${key} must be an integer`;
  if (v < min || v > max) return `${key} must be ${min}-${max}`;
  return v;
}

const featureBits = (attrs: Record<string, unknown>): number | null =>
  typeof attrs.supported_features === "number" ? attrs.supported_features : null;
const hasFeature = (attrs: Record<string, unknown>, bit: number) => {
  const f = featureBits(attrs);
  return f === null ? true : (f & bit) !== 0;
};

function lightDims(attrs: Record<string, unknown>): boolean {
  const modes = attrs.supported_color_modes;
  if (Array.isArray(modes)) return modes.some((m) => m !== "onoff");
  return typeof attrs.brightness === "number";
}

const plain = (service: string): ActionSpec => ({
  service,
  supported: () => true,
  check: (p) => noParams(Object.keys(p)),
});

export const ACTIONS: Record<ActionDomain, Record<string, ActionSpec>> = {
  light: {
    turn_on: plain("turn_on"),
    turn_off: plain("turn_off"),
    set_brightness: {
      service: "turn_on",
      supported: lightDims,
      check(p) {
        const extra = onlyKeys(p, ["brightness"]);
        if (extra) return { ok: false, detail: extra };
        const b = intIn(p, "brightness", 1, 100);
        if (typeof b === "string") return { ok: false, detail: b };
        return { ok: true, data: { brightness_pct: b }, params: { brightness: b } };
      },
    },
  },
  switch: {
    turn_on: plain("turn_on"),
    turn_off: plain("turn_off"),
  },
  climate: {
    set_temperature: {
      service: "set_temperature",
      supported: (a) =>
        featureBits(a) === null ? "temperature" in a : hasFeature(a, CLIMATE_TARGET_TEMPERATURE),
      check(p, device) {
        const extra = onlyKeys(p, ["temperature"]);
        if (extra) return { ok: false, detail: extra };
        const t = p.temperature;
        if (typeof t !== "number" || !Number.isFinite(t))
          return { ok: false, detail: "temperature must be a number" };
        const min = typeof device.attributes.minTemp === "number" ? device.attributes.minTemp : 4;
        const max = typeof device.attributes.maxTemp === "number" ? device.attributes.maxTemp : 95;
        if (t < min || t > max) return { ok: false, detail: `temperature must be ${min}-${max}` };
        return { ok: true, data: { temperature: t }, params: { temperature: t } };
      },
    },
    set_hvac_mode: {
      service: "set_hvac_mode",
      supported: (a) => Array.isArray(a.hvac_modes) && a.hvac_modes.length > 0,
      check(p, device) {
        const extra = onlyKeys(p, ["mode"]);
        if (extra) return { ok: false, detail: extra };
        const modes = Array.isArray(device.attributes.hvacModes) ? device.attributes.hvacModes : [];
        if (typeof p.mode !== "string" || !modes.includes(p.mode))
          return { ok: false, detail: `mode must be one of: ${modes.join(", ")}` };
        return { ok: true, data: { hvac_mode: p.mode }, params: { mode: p.mode } };
      },
    },
  },
  media_player: {
    set_volume: {
      service: "volume_set",
      supported: (a) => hasFeature(a, MP_VOLUME_SET),
      check(p) {
        const extra = onlyKeys(p, ["volume"]);
        if (extra) return { ok: false, detail: extra };
        const v = intIn(p, "volume", 0, 100);
        if (typeof v === "string") return { ok: false, detail: v };
        return { ok: true, data: { volume_level: v / 100 }, params: { volume: v } };
      },
    },
    pause: {
      service: "media_pause",
      supported: (a) => hasFeature(a, MP_PAUSE),
      check: (p) => noParams(Object.keys(p)),
    },
    play: {
      service: "media_play",
      supported: (a) => hasFeature(a, MP_PLAY),
      check: (p) => noParams(Object.keys(p)),
    },
  },
};

export const ALL_ACTIONS: string[] = Object.entries(ACTIONS).flatMap(([d, acts]) =>
  Object.keys(acts).map((a) => `${d}.${a}`),
);

export const isActionDomain = (d: string): d is ActionDomain =>
  (ACTION_DOMAINS as readonly string[]).includes(d);
export const domainOf = (id: string) => id.slice(0, id.indexOf("."));

// ---------------------------------------------------------------- allowlist

export interface Allowlist {
  entities: string[];
  actions: string[];
  /** Config entries refused at start (unknown domain, forbidden domain, bad syntax, unknown action). */
  refused: string[];
}

const splitList = (raw: string | undefined) =>
  (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/**
 * Builds the allowlist from COMMONS_HOME_ENTITIES / COMMONS_HOME_ACTIONS. Config can only narrow the
 * built-in sets: anything outside them is refused (and reported), never added.
 */
export function parseAllowlist(entitiesRaw: string | undefined, actionsRaw: string | undefined): Allowlist {
  const refused: string[] = [];
  const entityItems = entitiesRaw === undefined ? DEFAULT_ENTITIES : splitList(entitiesRaw);
  const entities: string[] = [];
  for (const item of entityItems) {
    const m = ENTITY_PATTERN.exec(item);
    if (!m || !LISTABLE.includes(m[1]!)) refused.push(item);
    else if (!entities.includes(item)) entities.push(item);
  }
  let actions = ALL_ACTIONS;
  if (actionsRaw !== undefined) {
    actions = [];
    for (const item of splitList(actionsRaw)) {
      if (!ALL_ACTIONS.includes(item)) refused.push(item);
      else if (!actions.includes(item)) actions.push(item);
    }
  }
  return { entities, actions, refused };
}

export function entityListed(list: Allowlist, id: string): boolean {
  if (!ENTITY_ID.test(id)) return false;
  const domain = domainOf(id);
  if (!LISTABLE.includes(domain)) return false;
  return list.entities.some((p) => p === id || p === `${domain}.*`);
}

export function actionListed(list: Allowlist, domain: string, action: string): boolean {
  return (
    isActionDomain(domain) &&
    Object.hasOwn(ACTIONS[domain], action) &&
    list.actions.includes(`${domain}.${action}`)
  );
}

// ------------------------------------------------------------------ mapping

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" ? v.slice(0, 200) : null);
const pct = (v: unknown, scale: number): number | null => {
  const n = num(v);
  return n === null ? null : Math.round((n / scale) * 100);
};

function attributesFor(domain: Domain, a: Record<string, unknown>): Device["attributes"] {
  switch (domain) {
    case "light":
      return { brightness: pct(a.brightness, 255), supportsBrightness: lightDims(a) };
    case "climate":
      return {
        currentTemperature: num(a.current_temperature),
        targetTemperature: num(a.temperature),
        hvacMode: null,
        hvacModes: Array.isArray(a.hvac_modes)
          ? a.hvac_modes.filter((m): m is string => typeof m === "string").slice(0, 20)
          : [],
        minTemp: num(a.min_temp),
        maxTemp: num(a.max_temp),
      };
    case "media_player":
      return {
        volume: pct(a.volume_level, 1),
        muted: typeof a.is_volume_muted === "boolean" ? a.is_volume_muted : null,
        mediaTitle: str(a.media_title),
      };
    case "sensor":
      return { unit: str(a.unit_of_measurement), deviceClass: str(a.device_class) };
    case "binary_sensor":
      return { deviceClass: str(a.device_class) };
    default:
      return {};
  }
}

/** One HA state as the contract's device (or null when the entity is not listed). */
export function toDevice(s: HaState, list: Allowlist, reg: Registry, stale: boolean): Device | null {
  if (!entityListed(list, s.entity_id)) return null;
  const domain = domainOf(s.entity_id) as Domain;
  const attributes = attributesFor(domain, s.attributes);
  // HA's climate state IS the hvac mode.
  if (domain === "climate") attributes.hvacMode = s.state;
  const actions = isActionDomain(domain)
    ? Object.entries(ACTIONS[domain])
        .filter(([name, spec]) => actionListed(list, domain, name) && spec.supported(s.attributes))
        .map(([name]) => name)
    : [];
  const name = str(s.attributes.friendly_name) ?? s.entity_id;
  return {
    id: s.entity_id,
    name,
    domain,
    roomId: reg.entityArea.get(s.entity_id) ?? null,
    state: s.state.slice(0, 100),
    available: s.state !== "unavailable" && s.state !== "unknown",
    attributes,
    actions,
    lastUpdated: s.last_updated,
    stale,
  };
}

/** Sort by room name (no room last), then device name. */
export function sortDevices(devices: Device[], rooms: Map<string, string>): Device[] {
  const roomName = (d: Device) => (d.roomId ? (rooms.get(d.roomId) ?? "￿") : "￿");
  return [...devices].sort(
    (a, b) =>
      roomName(a).localeCompare(roomName(b)) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
}

/** The rooms that hold at least one of these devices. */
export function roomsFor(devices: Device[], areas: Map<string, string>): Room[] {
  const ids = [...new Set(devices.map((d) => d.roomId).filter((r): r is string => r !== null))];
  return ids
    .map((id) => ({ id, name: areas.get(id) ?? id }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

// ------------------------------------------------------------ HA parsing

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function parseHaState(v: unknown): HaState | null {
  if (!isObj(v)) return null;
  const { entity_id, state, attributes, last_updated } = v;
  if (typeof entity_id !== "string" || !ENTITY_ID.test(entity_id) || typeof state !== "string") return null;
  return {
    entity_id,
    state,
    attributes: isObj(attributes) ? attributes : {},
    last_updated: typeof last_updated === "string" ? last_updated : new Date(0).toISOString(),
  };
}

/** Areas, devices and entities from HA's registry lists into entity -> area. Bad rows are skipped. */
export function parseRegistry(areas: unknown, devices: unknown, entities: unknown): Registry {
  const reg = emptyRegistry();
  for (const a of Array.isArray(areas) ? areas : []) {
    if (isObj(a) && typeof a.area_id === "string" && typeof a.name === "string")
      reg.areas.set(a.area_id, a.name.slice(0, 100));
  }
  const deviceArea = new Map<string, string>();
  for (const d of Array.isArray(devices) ? devices : []) {
    if (isObj(d) && typeof d.id === "string" && typeof d.area_id === "string")
      deviceArea.set(d.id, d.area_id);
  }
  for (const e of Array.isArray(entities) ? entities : []) {
    if (!isObj(e) || typeof e.entity_id !== "string") continue;
    const area =
      typeof e.area_id === "string"
        ? e.area_id
        : typeof e.device_id === "string"
          ? deviceArea.get(e.device_id)
          : undefined;
    if (area && reg.areas.has(area)) reg.entityArea.set(e.entity_id, area);
  }
  return reg;
}
