/**
 * 4-gateway benchmark dataset generator (throwaway). Brand-new fictional company each run, with data
 * across ALL FOUR source classes (doc / structured / comms / external) and planted ground truth for:
 *   - provenance + best-source-wins ACROSS classes (company asserted by doc+structured+external -> 1.0)
 *   - timeline healing (owner-transfer supersessions in comms)
 *   - dedup (acronym/alt-name)
 *   - noise control (filler -> 0 nodes)
 *   - RAG retrieval (a buried needle in a doc, with chunkChars=800)
 */
import { writeFileSync } from "node:fs";

function rng(seed: number) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 0x100000000; }; }
const pick = <T>(r: () => number, a: T[]) => a[Math.floor(r() * a.length)];
const snake = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");

const COMPANIES = ["Northwind Robotics", "Solstice Analytics", "Ironwood Energy", "Cobalt Payments", "Vantage Freight"];
const FIRST = ["Anita", "Boris", "Chen", "Dalia", "Emil", "Farah", "Gael", "Hina", "Ivan", "Juno", "Kemal", "Livia"];
const LAST = ["Adler", "Bauer", "Costa", "Dey", "Engel", "Fontaine", "Greco", "Halmi", "Ibsen", "Jovic"];
const ROLES = ["platform lead", "SRE", "data engineer", "security engineer", "ops lead"];
const SYS = ["Routing Engine", "Billing Service", "Telemetry Hub", "Identity Service", "Settlement Core", "Inventory Planner"];
const FILLER = [
  "Great sprint everyone, thanks for the push!", "The new espresso machine is in the kitchen.",
  "Lovely weather, take a walk at lunch.", "Catered lunch at noon in the atrium.",
  "Town hall moved to Thursday, see calendar.", "Nice demo today, the energy was great.",
  "Garage level 2 closed for cleaning.", "Happy Friday, rest up this weekend!",
];

const out = process.argv[2] || "bench-corpus.json";
const seed = process.argv[3] ? Number(process.argv[3]) : Math.floor(Math.random() * 1e9);
const r = rng(seed);
const company = pick(r, COMPANIES);
const people = SYS.map(() => { const n = `${pick(r, FIRST)} ${pick(r, LAST)}`; return { id: snake(n), name: n, role: pick(r, ROLES) }; });
const systems = SYS.map((name) => ({ id: snake(name), name }));
const D_OLD = "2026-02-10", D_NEW = "2026-05-20";

// ---------- DOCS (class 'doc', authority 0.8) ----------
const ragSecret = `Project Aurora mandates that the ${company} key vault rotate its root signing key every 36 hours, audited by the security guild.`;
const fillerP = () => `${pick(r, FILLER)} The team kept a steady operational cadence with standups, reviews, and retros; reliability work continued and runbooks were refreshed across the platform fleet.`;
function buildDoc(title: string, facts: string[], needle?: string): string {
  const parts = [`# ${company} — ${title} (Confidential)`];
  for (let i = 0; i < 6; i++) {
    parts.push(fillerP());
    if (facts[i]) parts.push(facts[i]);
    if (needle && i === 3) parts.push(`Security note: ${needle}`);
  }
  return parts.join("\n\n");
}
const docFacts1 = systems.slice(0, 4).map((s, i) => `Per the official org chart, ${people[i].name} (${people[i].role}) owns the ${s.name} at ${company}.`);
const docFacts2 = [
  `${company} policy: production deploys require two approvals.`,
  `The ${systems[0].name} depends on the ${systems[4].name} for clearing.`,
  `${company} is headquartered in the central engineering campus.`,
];
const docs = [
  { source: "engineering_sop", text: buildDoc("Engineering SOP", docFacts1, ragSecret), documentDate: D_OLD },
  { source: "security_handbook", text: buildDoc("Security Handbook", docFacts2), documentDate: D_OLD },
];

// ---------- STRUCTURED (class 'structured', authority 1.0) — CRM/DB records as text ----------
const acctOwner = people[5];
const structured = [
  { source: "crm_account", text: `CRM Account Record. Company: ${company}. Primary account owner: ${acctOwner.name}. Tier: Enterprise. Status: Active.` },
  { source: "asset_db", text: `Asset registry: the ${systems[3].name} is a system of record operated by ${company}; criticality tier 1.` },
];

// ---------- EXTERNAL (class 'external', authority 0.2) — news/web, low trust, a rumor ----------
const rumorPerson = `${pick(r, FIRST)} ${pick(r, LAST)}`;
const external = [
  { source: "industry_news", text: `Industry News: ${company} is reportedly restructuring; unverified sources claim ${rumorPerson} may take over operations.` },
  { source: "web_blog", text: `Blog roundup: analysts mention ${company} among fast-growing platform teams this quarter.` },
];

// ---------- COMMS (class 'comms', authority 0.4) — Slack stream ----------
interface Msg { text: string; date: string; phase: number; tag: string }
const comms: Msg[] = [];
// re-assert two doc-owned systems via comms (best-source-wins: doc 0.8 should keep over comms 0.4)
comms.push({ text: `Quick note: ${people[0].name} leads the ${systems[0].name} crew day to day.`, date: D_OLD, phase: 1, tag: "reassert" });
comms.push({ text: `${people[1].name} handles the ${systems[1].name} rotations.`, date: D_OLD, phase: 1, tag: "reassert" });
// PHASE 1 baseline ownership (comms-only systems)
comms.push({ text: `${people[4].name}, our ${people[4].role}, owns the ${systems[4].name}.`, date: D_OLD, phase: 1, tag: "own" });
comms.push({ text: `${people[2].name} owns the ${systems[2].name} going forward.`, date: D_OLD, phase: 1, tag: "own" });
// PHASE 2 owner-transfer supersessions (timeline healer, owner-change shape)
const transfers: Array<{ system: string; from: string; to: string }> = [];
for (let i = 2; i < 5; i++) {
  const to = people[(i + 2) % people.length];
  comms.push({ text: `Update: ${to.name} now owns the ${systems[i].name}, taking over as the responsible engineer.`, date: D_NEW, phase: 2, tag: "super" });
  transfers.push({ system: systems[i].name, from: i === 2 ? people[2].name : "(doc)", to: to.name });
}
// dedup hints (acronym + alt-name)
comms.push({ text: `Reminder the IDS (our ${systems[3].name}) enforces SSO across tools.`, date: D_NEW, phase: 3, tag: "dedup" });
comms.push({ text: `Folks call the Telemetry Svc the backbone of observability.`, date: D_NEW, phase: 3, tag: "dedup" });
// filler
const fillerN = 10;
for (let i = 0; i < fillerN; i++) comms.push({ text: pick(r, FILLER), date: D_OLD, phase: 1, tag: "filler" });
comms.sort((a, b) => a.phase - b.phase);

const groundTruth = {
  company,
  multiClassEntity: company, // asserted by doc(0.8)+structured(1.0)+external(0.2) -> expect 1.0
  expectByClass: { structured: 1.0, doc: 0.8, comms: 0.4, external: 0.2 },
  ownerTransfers: transfers,
  dedupHints: [`${systems[3].name}~IDS`, `Telemetry Hub~Telemetry Svc`],
  fillerCount: fillerN,
  rag: { query: `how often does the ${company} key vault rotate its root signing key?`, expect: "36 hours" },
  externalRumorPerson: rumorPerson,
  systems: systems.map((s) => s.name),
  people: people.map((p) => p.name),
};

writeFileSync(out, JSON.stringify({ seed, company, docs, structured, external, comms, groundTruth }, null, 2));
process.stderr.write(
  `[gen] company="${company}" seed=${seed}\n` +
  `[gen] doc=${docs.length} structured=${structured.length} external=${external.length} comms=${comms.length} (filler ${fillerN})\n` +
  `[gen] planted: ${transfers.length} owner-transfers, multi-class entity="${company}" (expect 1.0), RAG needle "${ragSecret.slice(0, 50)}..."\n` +
  `[gen] wrote ${out}\n`
);
