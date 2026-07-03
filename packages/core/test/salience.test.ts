import { describe, it, expect, beforeEach } from "vitest";
import {
  recordMentions,
  recordQueryHits,
  topSalient,
  salienceOf,
  salienceSpikes,
  resetSalience,
} from "../src/salience.js";
import { config } from "../src/config.js";

/**
 * Dynamic salience — pure in-memory attention signal, tested with an injected clock (every API takes
 * `now`). No DB, no LLM. Half-life default is 6h; T0 anchors all math.
 */

const T0 = Date.parse("2026-07-04T00:00:00Z");
const HOUR = 60 * 60_000;
const HALFLIFE = config.salienceHalflifeHours * HOUR;

beforeEach(() => resetSalience());

describe("salience signal", () => {
  it("mentions and queries raise salience; the busiest entity leads at 1.0", () => {
    recordMentions(["billing", "billing", "auth"], T0); // dedup within one call -> 1 mention each
    recordMentions(["billing"], T0 + 1000);
    recordQueryHits(["billing"], T0 + 2000);
    const top = topSalient(10, T0 + 3000);
    expect(top[0].id).toBe("billing");
    expect(top[0].salience).toBe(1);
    expect(top.map((t) => t.id)).toContain("auth");
    expect(salienceOf("billing", T0 + 3000)).toBe(1);
  });

  it("attention decays: after one half-life the raw signal halves, after many it fades out", () => {
    recordMentions(["x"], T0);
    const fresh = topSalient(1, T0)[0];
    expect(fresh.mentions).toBeCloseTo(1, 3);
    const later = topSalient(1, T0 + HALFLIFE)[0];
    expect(later.mentions).toBeCloseTo(0.5, 2);
    // ~10 half-lives later the entry has faded below the floor and is dropped entirely.
    expect(topSalient(10, T0 + 10 * HALFLIFE).find((t) => t.id === "x")).toBeUndefined();
    expect(salienceOf("x", T0 + 10 * HALFLIFE)).toBe(0);
  });

  it("ranking is deterministic and n-capped", () => {
    recordMentions(["a"], T0);
    recordMentions(["b", "b2"], T0);
    recordQueryHits(["a"], T0);
    const top = topSalient(2, T0);
    expect(top).toHaveLength(2);
    expect(top[0].id).toBe("a"); // mention + query beats mention-only
  });

  it("spikes surface entities that jumped since the last snapshot window", () => {
    recordMentions(["quiet"], T0);
    salienceSpikes(T0); // establishes the snapshot (quiet = leader at 1.0)
    // Two hours later something new gets hot.
    recordMentions(["incident", "incident2"], T0 + 2 * HOUR);
    recordQueryHits(["incident"], T0 + 2 * HOUR);
    const spikes = salienceSpikes(T0 + 2 * HOUR);
    expect(spikes.map((s) => s.id)).toContain("incident");
    const quiet = spikes.find((s) => s.id === "quiet");
    expect(quiet).toBeUndefined(); // decayed, not spiking
  });

  it("tracked-entity count is bounded (least salient evicted)", () => {
    const cap = config.salienceMaxTracked;
    // Oldest first so early entries have decayed most by the time the cap trips.
    for (let i = 0; i < cap + 5; i++) recordMentions([`n${i}`], T0 + i * 1000);
    const all = topSalient(Number.MAX_SAFE_INTEGER, T0 + (cap + 5) * 1000);
    expect(all.length).toBeLessThanOrEqual(cap);
    expect(all.some((t) => t.id === `n${cap + 4}`)).toBe(true); // newest survived
  });
});
