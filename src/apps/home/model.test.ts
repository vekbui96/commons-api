import { describe, expect, it } from "vitest";
import { parseBaseUrl } from "./haClient";
import {
  actionListed,
  ALL_ACTIONS,
  DEFAULT_ENTITIES,
  emptyRegistry,
  entityListed,
  parseAllowlist,
  parseHaState,
  parseRegistry,
  toDevice,
} from "./model";

describe("home model", () => {
  it("has exactly the contract's actions", () => {
    expect(ALL_ACTIONS).toEqual([
      "light.turn_on",
      "light.turn_off",
      "light.set_brightness",
      "switch.turn_on",
      "switch.turn_off",
      "climate.set_temperature",
      "climate.set_hvac_mode",
      "media_player.set_volume",
      "media_player.pause",
      "media_player.play",
    ]);
  });

  it("defaults the allowlist and never lets config widen it", () => {
    expect(parseAllowlist(undefined, undefined)).toEqual({
      entities: DEFAULT_ENTITIES,
      actions: ALL_ACTIONS,
      refused: [],
    });
    const list = parseAllowlist(
      "lock.*, alarm_control_panel.*, cover.*, script.*, scene.*, automation.*, button.*, *, light.*",
      "lock.unlock, light.toggle, homeassistant.restart, light.turn_on",
    );
    expect(list.entities).toEqual(["light.*"]);
    expect(list.actions).toEqual(["light.turn_on"]);
    expect(list.refused).toHaveLength(11);
    expect(entityListed(list, "lock.front_door")).toBe(false);
    expect(entityListed(list, "light.any_lamp")).toBe(true);
    expect(actionListed(list, "lock", "unlock")).toBe(false);
    expect(actionListed(list, "light", "turn_off")).toBe(false);
    // an empty value lists nothing (not the default)
    expect(parseAllowlist("", "").entities).toEqual([]);
  });

  it("does not treat prototype keys as actions", () => {
    const list = parseAllowlist(undefined, undefined);
    expect(actionListed(list, "light", "constructor")).toBe(false);
    expect(actionListed(list, "light", "__proto__")).toBe(false);
  });

  it("maps HA states to devices", () => {
    const list = parseAllowlist(undefined, undefined);
    const s = parseHaState({
      entity_id: "light.desk_lamp",
      state: "on",
      attributes: { friendly_name: "Desk lamp", brightness: 255 },
      last_updated: "2026-12-10T00:00:00Z",
    })!;
    expect(toDevice(s, list, emptyRegistry(), false)).toMatchObject({
      name: "Desk lamp",
      roomId: null,
      available: true,
      attributes: { brightness: 100, supportsBrightness: true },
      actions: ["turn_on", "turn_off", "set_brightness"],
    });
    const gone = parseHaState({ entity_id: "switch.x", state: "unavailable" })!;
    expect(toDevice(gone, list, emptyRegistry(), true)).toMatchObject({
      available: false,
      stale: true,
      name: "switch.x",
    });
    expect(parseHaState({ entity_id: "../etc", state: "on" })).toBeNull();
    expect(parseHaState("nope")).toBeNull();
  });

  it("gives an entity its own area, else its device's", () => {
    const reg = parseRegistry(
      [{ area_id: "a", name: "Area A" }, { area_id: "b", name: "Area B" }, { bad: 1 }],
      [{ id: "d1", area_id: "b" }],
      [
        { entity_id: "light.one", area_id: "a", device_id: "d1" },
        { entity_id: "light.two", area_id: null, device_id: "d1" },
        { entity_id: "light.three", area_id: "missing" },
      ],
    );
    expect([...reg.entityArea]).toEqual([
      ["light.one", "a"],
      ["light.two", "b"],
    ]);
  });

  it("accepts only a plain http(s) base URL", () => {
    expect(parseBaseUrl("http://homeassistant.local:8123")).toBe("http://homeassistant.local:8123");
    expect(parseBaseUrl("https://ha.example.test/")).toBe("https://ha.example.test");
    for (const bad of ["ftp://x", "http://u:p@x", "http://x/api", "http://x?a=1", "not a url"])
      expect(parseBaseUrl(bad), bad).toBeNull();
  });
});
