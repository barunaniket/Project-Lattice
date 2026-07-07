import { describe, it, expect } from "vitest";
import { parseCsv, mapRowsToFragment, slug, type StructuredMapping } from "../src/ingest-structured.js";

describe("slug", () => {
  it("normalizes to id-safe lowercase snake_case", () => {
    expect(slug("Billing Service #1!")).toBe("billing_service_1");
    expect(slug("  Priya Nair  ")).toBe("priya_nair");
    expect(slug("")).toBe("x"); // never empty
  });
});

describe("parseCsv", () => {
  it("parses a simple table into row objects", () => {
    expect(parseCsv("a,b\n1,2\n3,4")).toEqual([
      { a: "1", b: "2" },
      { a: "3", b: "4" },
    ]);
  });

  it("handles quoted fields with embedded commas and escaped quotes", () => {
    expect(parseCsv('name,note\n"Nair, Priya","she said ""hi"""')).toEqual([
      { name: "Nair, Priya", note: 'she said "hi"' },
    ]);
  });

  it("skips blank lines and trims headers", () => {
    expect(parseCsv("a,b\n1,2\n\n3,4\n")).toEqual([
      { a: "1", b: "2" },
      { a: "3", b: "4" },
    ]);
  });
});

describe("mapRowsToFragment", () => {
  const rows = [
    { employee_id: "e1", name: "Priya Nair", service_id: "billing", service_name: "Billing Service" },
    { employee_id: "e2", name: "Sam Okoye", service_id: "billing", service_name: "Billing Service" },
    { employee_id: "e1", name: "Priya Nair", service_id: "payments", service_name: "Payments API" },
  ];
  const mapping: StructuredMapping = {
    nodes: [
      { key: "person", id: "employee_id", type: "Person", label: "name" },
      { key: "system", id: "service_id", type: "System", label: "{service_name}" },
    ],
    edges: [{ from: "person", to: "system", type: "RESPONSIBLE_FOR", description: "{name} owns {service_name}" }],
  };

  it("dedupes nodes by id and connects edges per row", () => {
    const f = mapRowsToFragment(rows, mapping, "2026-07-01");
    const ids = f.nodes.map((n) => n.id).sort();
    expect(ids).toEqual(["person_e1", "person_e2", "system_billing", "system_payments"]); // person_e1 deduped
    expect(f.nodes.find((n) => n.id === "person_e1")?.label).toBe("Priya Nair");
    expect(f.nodes.find((n) => n.id === "system_billing")?.label).toBe("Billing Service"); // template resolved

    const edgeKeys = f.edges.map((e) => `${e.source}->${e.target}`).sort();
    expect(edgeKeys).toEqual(["person_e1->system_billing", "person_e1->system_payments", "person_e2->system_billing"]);
    expect(f.edges.every((e) => e.type === "RESPONSIBLE_FOR")).toBe(true);
    expect(f.edges.find((e) => e.source === "person_e1" && e.target === "system_billing")?.description).toBe(
      "Priya Nair owns Billing Service"
    );
    expect(f.document_date).toBe("2026-07-01");
  });

  it("skips rows whose id column is empty, and dedupes identical edges", () => {
    const noisy = [
      { employee_id: "", name: "Ghost", service_id: "billing", service_name: "Billing Service" }, // no person id
      { employee_id: "e1", name: "Priya Nair", service_id: "billing", service_name: "Billing Service" },
      { employee_id: "e1", name: "Priya Nair", service_id: "billing", service_name: "Billing Service" }, // duplicate row
    ];
    const f = mapRowsToFragment(noisy, mapping, "2026-07-01");
    expect(f.nodes.map((n) => n.id).sort()).toEqual(["person_e1", "system_billing"]); // no Ghost person
    expect(f.edges).toHaveLength(1); // identical edge deduped
  });

  it("rejects a mapping whose edge references an unknown node key", () => {
    const bad: StructuredMapping = {
      nodes: [{ key: "person", id: "employee_id", type: "Person", label: "name" }],
      edges: [{ from: "person", to: "nope", type: "RESPONSIBLE_FOR" }],
    };
    expect(() => mapRowsToFragment(rows, bad, "2026-07-01")).toThrow(/unknown node key/);
  });
});
