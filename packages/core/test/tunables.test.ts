import { describe, it, expect } from "vitest";
import { TUNABLES } from "../src/runtime-config.js";
import { config } from "../src/config.js";

/**
 * Registry integrity (pure, no DB): every exposed knob must map to a real config property whose
 * runtime type matches the knob's declared type — otherwise the console would edit a knob that
 * silently does nothing, or (the bug this guards) a boolean flag stored as a truthy "false" string.
 */

describe("TUNABLES registry integrity", () => {
  it("has no duplicate keys", () => {
    const keys = TUNABLES.map((k) => k.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("every knob key exists on config", () => {
    const cfg = config as Record<string, unknown>;
    for (const knob of TUNABLES) {
      expect(cfg, `knob "${knob.key}" is not a real config property`).toHaveProperty(knob.key);
    }
  });

  it("each knob's declared type matches the config value's runtime type", () => {
    const cfg = config as Record<string, unknown>;
    for (const knob of TUNABLES) {
      const v = cfg[knob.key];
      if (knob.type === "int" || knob.type === "float") {
        expect(typeof v, `${knob.key} should be a number`).toBe("number");
      } else if (knob.type === "bool") {
        expect(typeof v, `${knob.key} should be a boolean`).toBe("boolean");
      } else {
        // string | enum
        expect(typeof v, `${knob.key} should be a string`).toBe("string");
        if (knob.type === "enum") {
          expect(knob.options, `${knob.key} enum needs options`).toBeTruthy();
          expect(knob.options).toContain(v as string);
        }
      }
    }
  });

  it("the recently-added foundation knobs are all registered", () => {
    const keys = new Set(TUNABLES.map((k) => k.key));
    for (const expected of [
      "linkEnabled", "linkTopK", "salienceHalflifeHours", "revertAlertRate", "costAlertUsdPerDay",
      "velocityMinChanges", "siloMinDegree", "infoFlowLagDays", "constraintsEnabled", "healWakeEnabled",
      "commitmentIntervalMs", "graphViewMaxNodes",
    ]) {
      expect(keys.has(expected), `${expected} not registered in TUNABLES`).toBe(true);
    }
  });
});
