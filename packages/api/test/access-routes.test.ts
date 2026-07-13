import { describe, it, expect } from "vitest";
import { requiredRoleFor } from "../src/access-routes.js";

/** Default-deny route table: every surface classified; the unknown is forbidden. */
describe("route table (default-deny)", () => {
  it("viewer tier covers fact-filtered Q&A", () => {
    expect(requiredRoleFor("GET", "/ask")).toBe("viewer");
    expect(requiredRoleFor("GET", "/query")).toBe("viewer");
    expect(requiredRoleFor("GET", "/graph")).toBe("viewer");
    expect(requiredRoleFor("GET", "/whoami")).toBe("viewer");
    expect(requiredRoleFor("GET", "/salience/spikes")).toBe("viewer");
  });

  it("aggregates and traces that cannot be fact-filtered are editor-gated", () => {
    expect(requiredRoleFor("GET", "/impact")).toBe("editor");
    expect(requiredRoleFor("GET", "/expertise")).toBe("editor");
    expect(requiredRoleFor("GET", "/explain/heal_abc-123")).toBe("editor");
    expect(requiredRoleFor("GET", "/report/knowledge")).toBe("editor");
    expect(requiredRoleFor("GET", "/communities")).toBe("editor");
    expect(requiredRoleFor("POST", "/procedures/run")).toBe("editor");
    expect(requiredRoleFor("GET", "/procedures/run/run_abc")).toBe("editor");
    // Tier-3 identity resolution: the human-defer queue read + confirm/reject action are editor-gated.
    expect(requiredRoleFor("GET", "/resolve/queue")).toBe("editor");
    expect(requiredRoleFor("POST", "/resolve/act")).toBe("editor");
  });

  it("operations and governance are admin-gated", () => {
    expect(requiredRoleFor("POST", "/config")).toBe("admin");
    expect(requiredRoleFor("POST", "/bootstrap/start")).toBe("admin");
    expect(requiredRoleFor("GET", "/connectors/notion/import")).toBe("admin");
    expect(requiredRoleFor("POST", "/access/rules")).toBe("admin");
    expect(requiredRoleFor("GET", "/audit")).toBe("admin");
    expect(requiredRoleFor("POST", "/constraints")).toBe("admin");
    expect(requiredRoleFor("POST", "/ontology/review")).toBe("admin");
  });

  it("method-sensitive rules: GET /constraints is editor, POST is admin", () => {
    expect(requiredRoleFor("GET", "/constraints")).toBe("editor");
    expect(requiredRoleFor("POST", "/constraints")).toBe("admin");
    expect(requiredRoleFor("GET", "/commitments")).toBe("editor");
    expect(requiredRoleFor("POST", "/commitments")).toBe("editor");
  });

  it("anything unclassified is denied — a new endpoint must be added to the table to serve", () => {
    expect(requiredRoleFor("GET", "/does-not-exist")).toBe(null);
    expect(requiredRoleFor("GET", "/graphx")).toBe(null);
    expect(requiredRoleFor("GET", "/explain")).toBe(null); // only /explain/:id is a route
  });
});
