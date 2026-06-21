import { describe, it, expect, vi } from "vitest";

// slackDayToDoc is pure; mock core so importing the connector doesn't load the whole brain runtime.
vi.mock("@lattice/core", () => ({
  enqueueDocument: async () => {},
  provenanceFor: () => ({}),
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
}));

import { slackDayToDoc, buildUserMap } from "../src/connectors/slack/index.js";

const users = buildUserMap([
  { id: "U1", real_name: "Priya Nair" },
  { id: "U2", profile: { real_name: "Sam Okoro" } },
]);

describe("slackDayToDoc", () => {
  it("formats human messages, resolves @mentions, drops bots/system/empty", () => {
    const doc = slackDayToDoc(
      "billing",
      "2024-06-20",
      [
        { type: "message", user: "U1", text: "Priya now owns <@U2>'s old service", ts: "1" },
        { type: "message", subtype: "channel_join", user: "U2", text: "joined", ts: "2" },
        { type: "message", user: "U2", bot_id: "B1", text: "automated build passed", ts: "3" },
        { type: "message", user: "U2", text: "", ts: "4" },
        { type: "message", user: "U2", text: "ack, taking it over", ts: "5" },
      ],
      users
    );
    expect(doc).not.toBeNull();
    expect(doc!.messages).toBe(2); // only the 2 real human lines
    expect(doc!.ref).toBe("slack:#billing:2024-06-20");
    expect(doc!.text).toContain("Priya Nair: Priya now owns @Sam Okoro's old service");
    expect(doc!.text).toContain("Sam Okoro: ack, taking it over");
    expect(doc!.text).not.toContain("automated build");
  });

  it("returns null when nothing usable remains", () => {
    const doc = slackDayToDoc("x", "2024-06-20", [{ type: "message", subtype: "channel_join", text: "joined" }], users);
    expect(doc).toBeNull();
  });

  it("respects the excludeBots=false option", () => {
    const doc = slackDayToDoc(
      "ci",
      "2024-06-20",
      [{ type: "message", user: "U1", bot_id: "B1", text: "build passed", ts: "1" }],
      users,
      { excludeBots: false }
    );
    expect(doc?.messages).toBe(1);
  });
});
