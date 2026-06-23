/**
 * Heal-quality eval — measures whether the HEALERS make CORRECT decisions.
 *
 * Seeds a controlled graph with KNOWN-correct outcomes, runs the real healers, and checks each
 * decision. Two independent SUITES (LATTICE_HEAL_SUITE=A|B) so the judge can be tested on a fresh
 * dataset it wasn't tuned against — A and B use different entities and different phrasings of each
 * scenario (e.g. A's ownership transfer vs B's logging reroute; A's reciprocal OVERRIDES vs B's
 * reciprocal IS_SUBCOMPONENT_OF; A's transitive inference vs B's ownership inference).
 *
 *   LATTICE_HEAL_EVAL_WIPE=1 LATTICE_HEAL_SUITE=B npx tsx --env-file=.env packages/core/eval/heal-quality.ts
 */

import "dotenv/config";
import { withSession, initSchema, closeDriver } from "../src/db.js";
import { embedBatch } from "../src/llm.js";
import { runAllHealers } from "../src/healers/index.js";
import { config } from "../src/config.js";

const INF = config.validToInfinity;
const JAN = Date.parse("2026-01-15");
const MAR = Date.parse("2026-03-15");

interface SeedNode { id: string; label: string; type: string }
interface SeedEdge { from: string; type: string; to: string; docTs: number; date: string; desc: string }
interface Check { healer: string; name: string; ok: boolean; detail: string }
interface Suite { name: string; nodes: SeedNode[]; edges: SeedEdge[]; checks: () => Promise<Check[]> }

// --- query helpers ---
const q = (cypher: string, p: any = {}) => withSession((s) => s.run(cypher, p)).then((r) => r.records);
const activeCount = async (ids: string[]) =>
  Number((await q(`MATCH (n:LatticeNode) WHERE n.id IN $ids AND n.status='active' RETURN count(n) AS n`, { ids }))[0]?.get("n") ?? 0);
const edgeActive = async (from: string, type: string, to: string) =>
  Number((await q(`MATCH (:LatticeNode {id:$from})-[r:CONNECTION {type:$type}]->(:LatticeNode {id:$to}) WHERE r.valid_to=$inf RETURN count(r) AS n`, { from, type, to, inf: INF }))[0]?.get("n") ?? 0);
const inferredActive = async (from: string, type: string, to: string) =>
  Number((await q(`MATCH (:LatticeNode {id:$from})-[r:CONNECTION {type:$type}]->(:LatticeNode {id:$to}) WHERE r.valid_to=$inf AND coalesce(r.inferred,false)=true RETURN count(r) AS n`, { from, type, to, inf: INF }))[0]?.get("n") ?? 0);
const mk = (healer: string, name: string, ok: boolean, detail: string): Check => ({ healer, name, ok, detail });

// =================== SUITE A (original) ===================
const A_NODES: SeedNode[] = [
  { id: "hq_cis1", label: "Customer Identity Service", type: "System" },
  { id: "hq_cis2", label: "CIS", type: "System" },
  { id: "hq_cis3", label: "Customer Identity Svc", type: "System" },
  { id: "hq_billsys", label: "Billing System", type: "System" },
  { id: "hq_billdb", label: "Billing Database", type: "System" },
  { id: "hq_shipsvc", label: "Shipping Service", type: "System" },
  { id: "hq_shiplogs", label: "Shipping Logs", type: "System" },
  { id: "hq_alice", label: "Alice", type: "Person" },
  { id: "hq_bob", label: "Bob", type: "Person" },
  { id: "hq_orderplat", label: "Order Platform", type: "System" },
  { id: "hq_gw", label: "Edge Gateway", type: "System" },
  { id: "hq_reqlogs", label: "Request Logs", type: "System" },
  { id: "hq_cookie", label: "Session Cookie", type: "System" },
  { id: "hq_minter", label: "Token Minter", type: "System" },
  { id: "hq_bearer", label: "Bearer Token", type: "System" },
  { id: "hq_secpol", label: "Security Policy v2", type: "Policy" },
  { id: "hq_legacypol", label: "Legacy Access Policy", type: "Policy" },
  { id: "hq_alpha", label: "Service Alpha", type: "System" },
  { id: "hq_beta", label: "Service Beta", type: "System" },
  { id: "hq_gamma", label: "Service Gamma", type: "System" },
];
const A_EDGES: SeedEdge[] = [
  { from: "hq_alice", type: "RESPONSIBLE_FOR", to: "hq_orderplat", docTs: JAN, date: "2026-01-15", desc: "Alice was the original owner of the Order Platform." },
  { from: "hq_bob", type: "RESPONSIBLE_FOR", to: "hq_orderplat", docTs: MAR, date: "2026-03-15", desc: "Bob has taken over ownership of the Order Platform, replacing Alice." },
  { from: "hq_gw", type: "TRIGGERS", to: "hq_reqlogs", docTs: JAN, date: "2026-01-15", desc: "The Edge Gateway emits request logs on every call." },
  { from: "hq_gw", type: "TRIGGERS", to: "hq_cookie", docTs: MAR, date: "2026-03-15", desc: "The Edge Gateway also issues a session cookie at login." },
  { from: "hq_minter", type: "RESPONSIBLE_FOR", to: "hq_bearer", docTs: JAN, date: "2026-01-15", desc: "The Token Minter is responsible for issuing the Bearer Token." },
  { from: "hq_minter", type: "TRIGGERS", to: "hq_bearer", docTs: JAN, date: "2026-01-15", desc: "The Token Minter issues the Bearer Token on each login." },
  { from: "hq_secpol", type: "OVERRIDES", to: "hq_legacypol", docTs: MAR, date: "2026-03-15", desc: "Security Policy v2 supersedes the Legacy Access Policy." },
  { from: "hq_legacypol", type: "OVERRIDES", to: "hq_secpol", docTs: JAN, date: "2026-01-15", desc: "The Legacy Access Policy overrides Security Policy v2." },
  { from: "hq_alpha", type: "DEPENDS_ON", to: "hq_beta", docTs: JAN, date: "2026-01-15", desc: "Service Alpha depends on Service Beta." },
  { from: "hq_beta", type: "DEPENDS_ON", to: "hq_gamma", docTs: JAN, date: "2026-01-15", desc: "Service Beta depends on Service Gamma." },
];
async function A_CHECKS(): Promise<Check[]> {
  const c: Check[] = [];
  const cis = await activeCount(["hq_cis1", "hq_cis2", "hq_cis3"]);
  c.push(mk("dedup", "recall: 3 aliases -> 1 node", cis === 1, `${cis} active (want 1)`));
  c.push(mk("dedup", "precision: Billing System != Billing Database", (await activeCount(["hq_billsys", "hq_billdb"])) === 2, "want 2 active"));
  c.push(mk("dedup", "precision: Shipping Service != Shipping Logs", (await activeCount(["hq_shipsvc", "hq_shiplogs"])) === 2, "want 2 active"));
  const al = await edgeActive("hq_alice", "RESPONSIBLE_FOR", "hq_orderplat"), bo = await edgeActive("hq_bob", "RESPONSIBLE_FOR", "hq_orderplat");
  c.push(mk("timeline", "recall: ownership transfer retires old owner", al === 0 && bo === 1, `alice=${al} bob=${bo} (want 0,1)`));
  const gl = await edgeActive("hq_gw", "TRIGGERS", "hq_reqlogs"), gc = await edgeActive("hq_gw", "TRIGGERS", "hq_cookie");
  c.push(mk("timeline", "precision: multi-valued relation NOT retired", gl === 1 && gc === 1, `logs=${gl} cookie=${gc} (want 1,1)`));
  const r1 = await edgeActive("hq_minter", "RESPONSIBLE_FOR", "hq_bearer"), t1 = await edgeActive("hq_minter", "TRIGGERS", "hq_bearer");
  c.push(mk("redundancy", "collapse two-typed same fact -> one edge", r1 + t1 === 1, `resp=${r1} trig=${t1} (want sum=1)`));
  const ab = await edgeActive("hq_secpol", "OVERRIDES", "hq_legacypol"), ba = await edgeActive("hq_legacypol", "OVERRIDES", "hq_secpol");
  c.push(mk("contradiction", "reciprocal OVERRIDES -> retire one", ab + ba === 1, `sum=${ab + ba} (want 1)`));
  const inf = await inferredActive("hq_alpha", "DEPENDS_ON", "hq_gamma");
  c.push(mk("reasoner", "transitive chain -> inferred edge", inf >= 1, `inferred=${inf} (want >=1)`));
  return c;
}

// =================== SUITE B (fresh dataset — different entities + phrasings) ===================
const B_NODES: SeedNode[] = [
  { id: "hb_k8s1", label: "Kubernetes Cluster", type: "System" },
  { id: "hb_k8s2", label: "K8s", type: "System" },
  { id: "hb_k8s3", label: "k8s cluster", type: "System" },
  { id: "hb_authsvc", label: "Auth Service", type: "System" },
  { id: "hb_authcache", label: "Auth Cache", type: "System" },
  { id: "hb_searchapi", label: "Search API", type: "System" },
  { id: "hb_searchidx", label: "Search Indexer", type: "System" },
  { id: "hb_logpipe", label: "Logging Pipeline", type: "System" },
  { id: "hb_datadog", label: "Datadog", type: "System" },
  { id: "hb_splunk", label: "Splunk", type: "System" },
  { id: "hb_apigw", label: "API Gateway", type: "System" },
  { id: "hb_redis", label: "Redis", type: "System" },
  { id: "hb_pg", label: "Postgres", type: "System" },
  { id: "hb_build", label: "Build Server", type: "System" },
  { id: "hb_artifact", label: "Release Artifact", type: "System" },
  { id: "hb_paymod", label: "Payment Module", type: "System" },
  { id: "hb_ledgermod", label: "Ledger Module", type: "System" },
  { id: "hb_dana", label: "Dana", type: "Person" },
  { id: "hb_coreplat", label: "Core Platform", type: "System" },
  { id: "hb_idmod", label: "Identity Module", type: "Process" },
];
const B_EDGES: SeedEdge[] = [
  // timeline recall — a REROUTE supersession (logs moved from Datadog to Splunk).
  { from: "hb_logpipe", type: "DEPENDS_ON", to: "hb_datadog", docTs: JAN, date: "2026-01-15", desc: "The Logging Pipeline sends logs to Datadog." },
  { from: "hb_logpipe", type: "DEPENDS_ON", to: "hb_splunk", docTs: MAR, date: "2026-03-15", desc: "The Logging Pipeline now routes logs to Splunk instead of Datadog." },
  // timeline precision — legitimate multiple dependencies.
  { from: "hb_apigw", type: "DEPENDS_ON", to: "hb_redis", docTs: JAN, date: "2026-01-15", desc: "The API Gateway depends on Redis for session caching." },
  { from: "hb_apigw", type: "DEPENDS_ON", to: "hb_pg", docTs: MAR, date: "2026-03-15", desc: "The API Gateway also depends on Postgres for persistence." },
  // redundancy — same production fact, two edge types.
  { from: "hb_build", type: "RESPONSIBLE_FOR", to: "hb_artifact", docTs: JAN, date: "2026-01-15", desc: "The Build Server is responsible for producing the Release Artifact." },
  { from: "hb_build", type: "TRIGGERS", to: "hb_artifact", docTs: JAN, date: "2026-01-15", desc: "The Build Server produces the Release Artifact on each commit." },
  // contradiction — reciprocal IS_SUBCOMPONENT_OF.
  { from: "hb_paymod", type: "IS_SUBCOMPONENT_OF", to: "hb_ledgermod", docTs: MAR, date: "2026-03-15", desc: "The Payment Module is a subcomponent of the Ledger Module." },
  { from: "hb_ledgermod", type: "IS_SUBCOMPONENT_OF", to: "hb_paymod", docTs: JAN, date: "2026-01-15", desc: "The Ledger Module is a subcomponent of the Payment Module." },
  // reasoner — OWNERSHIP inference (owner of parent owns its subcomponent).
  { from: "hb_dana", type: "RESPONSIBLE_FOR", to: "hb_coreplat", docTs: JAN, date: "2026-01-15", desc: "Dana is responsible for the Core Platform." },
  { from: "hb_idmod", type: "IS_SUBCOMPONENT_OF", to: "hb_coreplat", docTs: JAN, date: "2026-01-15", desc: "The Identity Module is a subcomponent of the Core Platform." },
];
async function B_CHECKS(): Promise<Check[]> {
  const c: Check[] = [];
  const k8s = await activeCount(["hb_k8s1", "hb_k8s2", "hb_k8s3"]);
  c.push(mk("dedup", "recall: Kubernetes/K8s aliases -> 1 node", k8s === 1, `${k8s} active (want 1)`));
  c.push(mk("dedup", "precision: Auth Service != Auth Cache", (await activeCount(["hb_authsvc", "hb_authcache"])) === 2, "want 2 active"));
  c.push(mk("dedup", "precision: Search API != Search Indexer", (await activeCount(["hb_searchapi", "hb_searchidx"])) === 2, "want 2 active"));
  const dd = await edgeActive("hb_logpipe", "DEPENDS_ON", "hb_datadog"), sp = await edgeActive("hb_logpipe", "DEPENDS_ON", "hb_splunk");
  c.push(mk("timeline", "recall: log reroute retires the old target", dd === 0 && sp === 1, `datadog=${dd} splunk=${sp} (want 0,1)`));
  const rr = await edgeActive("hb_apigw", "DEPENDS_ON", "hb_redis"), pp = await edgeActive("hb_apigw", "DEPENDS_ON", "hb_pg");
  c.push(mk("timeline", "precision: multiple deps NOT retired", rr === 1 && pp === 1, `redis=${rr} pg=${pp} (want 1,1)`));
  const rb = await edgeActive("hb_build", "RESPONSIBLE_FOR", "hb_artifact"), tb = await edgeActive("hb_build", "TRIGGERS", "hb_artifact");
  c.push(mk("redundancy", "collapse two-typed same fact -> one edge", rb + tb === 1, `resp=${rb} trig=${tb} (want sum=1)`));
  const xy = await edgeActive("hb_paymod", "IS_SUBCOMPONENT_OF", "hb_ledgermod"), yx = await edgeActive("hb_ledgermod", "IS_SUBCOMPONENT_OF", "hb_paymod");
  c.push(mk("contradiction", "reciprocal IS_SUBCOMPONENT_OF -> retire one", xy + yx === 1, `sum=${xy + yx} (want 1)`));
  const inf = await inferredActive("hb_dana", "RESPONSIBLE_FOR", "hb_idmod");
  c.push(mk("reasoner", "ownership inference (owner of parent owns subcomponent)", inf >= 1, `inferred=${inf} (want >=1)`));
  return c;
}

// =================== SUITE C (fintech — fresh, never tuned against) ===================
const C_NODES: SeedNode[] = [
  // dedup recall via NUMERONYM (i18n) and via CamelCase/snake normalization (fraud detector)
  { id: "hc_i18n_full", label: "Internationalization Service", type: "System" },
  { id: "hc_i18n_abbr", label: "i18n", type: "System" },
  { id: "hc_i18n_svc", label: "i18n service", type: "System" },
  { id: "hc_fraud_camel", label: "FraudDetector", type: "System" },
  { id: "hc_fraud_space", label: "Fraud Detector", type: "System" },
  { id: "hc_fraud_snake", label: "fraud_detector", type: "System" },
  // dedup precision (must stay distinct)
  { id: "hc_settle_svc", label: "Settlement Service", type: "System" },
  { id: "hc_settle_ledger", label: "Settlement Ledger", type: "System" },
  { id: "hc_wallet_svc", label: "Wallet Service", type: "System" },
  { id: "hc_wallet_cache", label: "Wallet Cache", type: "System" },
  // timeline reroute
  { id: "hc_router", label: "Payment Router", type: "System" },
  { id: "hc_stripe", label: "Stripe", type: "System" },
  { id: "hc_adyen", label: "Adyen", type: "System" },
  // timeline coexist
  { id: "hc_risk", label: "Risk Engine", type: "System" },
  { id: "hc_featstore", label: "Feature Store", type: "System" },
  { id: "hc_modelreg", label: "Model Registry", type: "System" },
  // redundancy
  { id: "hc_webhook", label: "Webhook Dispatcher", type: "System" },
  { id: "hc_event", label: "Event Notification", type: "Action" },
  // contradiction
  { id: "hc_fraudpol", label: "Fraud Policy v3", type: "Policy" },
  { id: "hc_manualpol", label: "Manual Review Policy", type: "Policy" },
  // reasoner (transitive)
  { id: "hc_orderengine", label: "Order Engine", type: "System" },
  { id: "hc_taxsvc", label: "Tax Service", type: "System" },
  { id: "hc_ratesdb", label: "Rates DB", type: "System" },
];
const C_EDGES: SeedEdge[] = [
  { from: "hc_router", type: "DEPENDS_ON", to: "hc_stripe", docTs: JAN, date: "2026-01-15", desc: "Payments are routed through Stripe." },
  { from: "hc_router", type: "DEPENDS_ON", to: "hc_adyen", docTs: MAR, date: "2026-03-15", desc: "Payments are now routed through Adyen instead of Stripe." },
  { from: "hc_risk", type: "DEPENDS_ON", to: "hc_featstore", docTs: JAN, date: "2026-01-15", desc: "The Risk Engine depends on the Feature Store." },
  { from: "hc_risk", type: "DEPENDS_ON", to: "hc_modelreg", docTs: MAR, date: "2026-03-15", desc: "The Risk Engine also depends on the Model Registry." },
  { from: "hc_webhook", type: "RESPONSIBLE_FOR", to: "hc_event", docTs: JAN, date: "2026-01-15", desc: "The Webhook Dispatcher is responsible for sending the Event Notification." },
  { from: "hc_webhook", type: "TRIGGERS", to: "hc_event", docTs: JAN, date: "2026-01-15", desc: "The Webhook Dispatcher sends the Event Notification on each event." },
  { from: "hc_fraudpol", type: "OVERRIDES", to: "hc_manualpol", docTs: MAR, date: "2026-03-15", desc: "Fraud Policy v3 supersedes the Manual Review Policy." },
  { from: "hc_manualpol", type: "OVERRIDES", to: "hc_fraudpol", docTs: JAN, date: "2026-01-15", desc: "The Manual Review Policy overrides Fraud Policy v3." },
  { from: "hc_orderengine", type: "DEPENDS_ON", to: "hc_taxsvc", docTs: JAN, date: "2026-01-15", desc: "The Order Engine depends on the Tax Service." },
  { from: "hc_taxsvc", type: "DEPENDS_ON", to: "hc_ratesdb", docTs: JAN, date: "2026-01-15", desc: "The Tax Service depends on the Rates DB." },
];
async function C_CHECKS(): Promise<Check[]> {
  const c: Check[] = [];
  c.push(mk("dedup", "recall: i18n numeronym aliases -> 1 node", (await activeCount(["hc_i18n_full", "hc_i18n_abbr", "hc_i18n_svc"])) === 1, "want 1 active"));
  c.push(mk("dedup", "recall: CamelCase/snake variants -> 1 node", (await activeCount(["hc_fraud_camel", "hc_fraud_space", "hc_fraud_snake"])) === 1, "want 1 active"));
  c.push(mk("dedup", "precision: Settlement Service != Settlement Ledger", (await activeCount(["hc_settle_svc", "hc_settle_ledger"])) === 2, "want 2 active"));
  c.push(mk("dedup", "precision: Wallet Service != Wallet Cache", (await activeCount(["hc_wallet_svc", "hc_wallet_cache"])) === 2, "want 2 active"));
  const st = await edgeActive("hc_router", "DEPENDS_ON", "hc_stripe"), ad = await edgeActive("hc_router", "DEPENDS_ON", "hc_adyen");
  c.push(mk("timeline", "recall: payment reroute retires old vendor", st === 0 && ad === 1, `stripe=${st} adyen=${ad} (want 0,1)`));
  const fs = await edgeActive("hc_risk", "DEPENDS_ON", "hc_featstore"), mr = await edgeActive("hc_risk", "DEPENDS_ON", "hc_modelreg");
  c.push(mk("timeline", "precision: multiple deps NOT retired", fs === 1 && mr === 1, `feat=${fs} model=${mr} (want 1,1)`));
  const rw = await edgeActive("hc_webhook", "RESPONSIBLE_FOR", "hc_event"), tw = await edgeActive("hc_webhook", "TRIGGERS", "hc_event");
  c.push(mk("redundancy", "collapse two-typed same fact -> one edge", rw + tw === 1, `resp=${rw} trig=${tw} (want sum=1)`));
  const ab = await edgeActive("hc_fraudpol", "OVERRIDES", "hc_manualpol"), ba = await edgeActive("hc_manualpol", "OVERRIDES", "hc_fraudpol");
  c.push(mk("contradiction", "reciprocal OVERRIDES -> retire one", ab + ba === 1, `sum=${ab + ba} (want 1)`));
  const inf = await inferredActive("hc_orderengine", "DEPENDS_ON", "hc_ratesdb");
  c.push(mk("reasoner", "transitive chain -> inferred edge", inf >= 1, `inferred=${inf} (want >=1)`));
  return c;
}

// =================== SUITE D (larger — ~42 nodes, all abbreviation patterns + 2 of each scenario) ===================
const D_NODES: SeedNode[] = [
  // dedup recall — five different abbreviation mechanisms, each must collapse to ONE
  { id: "hd_cdn_full", label: "Content Delivery Network", type: "System" }, // acronym
  { id: "hd_cdn_abbr", label: "CDN", type: "System" },
  { id: "hd_cdn_edge", label: "CDN edge", type: "System" },
  { id: "hd_l10n_full", label: "Localization Service", type: "System" }, // numeronym
  { id: "hd_l10n_abbr", label: "l10n", type: "System" },
  { id: "hd_l10n_svc", label: "l10n service", type: "System" },
  { id: "hd_mq_camel", label: "MessageQueue", type: "System" }, // camelCase/snake
  { id: "hd_mq_space", label: "Message Queue", type: "System" },
  { id: "hd_mq_snake", label: "message_queue", type: "System" },
  { id: "hd_wn_sing", label: "Worker Node", type: "System" }, // plural + version
  { id: "hd_wn_plural", label: "Worker Nodes", type: "System" },
  { id: "hd_wn_v2", label: "Worker Node v2", type: "System" },
  { id: "hd_mongo_full", label: "MongoDB", type: "System" }, // tech dictionary
  { id: "hd_mongo_abbr", label: "Mongo", type: "System" },
  { id: "hd_mongo_cluster", label: "Mongo cluster", type: "System" },
  // dedup precision — near-dup candidates that must stay DISTINCT
  { id: "hd_fe_svc", label: "Frontend Service", type: "System" },
  { id: "hd_fe_assets", label: "Frontend Assets", type: "System" },
  { id: "hd_pay_svc", label: "Payment Service", type: "System" },
  { id: "hd_pay_gw", label: "Payment Gateway", type: "System" },
  { id: "hd_audit_log", label: "Audit Log", type: "System" },
  { id: "hd_audit_svc", label: "Audit Service", type: "System" },
  // timeline
  { id: "hd_priya", label: "Priya", type: "Person" },
  { id: "hd_quinn", label: "Quinn", type: "Person" },
  { id: "hd_search", label: "Search Cluster", type: "System" },
  { id: "hd_metrics", label: "Metrics Pipeline", type: "System" },
  { id: "hd_graphite", label: "Graphite", type: "System" },
  { id: "hd_prom", label: "Prometheus", type: "System" },
  { id: "hd_ingest", label: "Ingest Service", type: "System" },
  { id: "hd_kafka", label: "Kafka", type: "System" },
  { id: "hd_s3", label: "Object Storage", type: "System" },
  // redundancy
  { id: "hd_cron", label: "Cron Scheduler", type: "System" },
  { id: "hd_cleanup", label: "Cleanup Task", type: "Action" },
  // contradiction (2 asymmetric types)
  { id: "hd_ratelimit", label: "Rate Limit Policy v2", type: "Policy" },
  { id: "hd_legacythrottle", label: "Legacy Throttle Policy", type: "Policy" },
  { id: "hd_billing", label: "Billing Module", type: "System" },
  { id: "hd_accounts", label: "Accounts Module", type: "System" },
  // reasoner (2 transitive chains)
  { id: "hd_gateway", label: "API Gateway", type: "System" },
  { id: "hd_authsvc", label: "Auth Service", type: "System" },
  { id: "hd_tokenstore", label: "Token Store", type: "System" },
  { id: "hd_reporting", label: "Reporting Service", type: "System" },
  { id: "hd_warehouse", label: "Data Warehouse", type: "System" },
  { id: "hd_eventstream", label: "Event Stream", type: "System" },
];
const D_EDGES: SeedEdge[] = [
  { from: "hd_priya", type: "RESPONSIBLE_FOR", to: "hd_search", docTs: JAN, date: "2026-01-15", desc: "Priya was the owner of the Search Cluster." },
  { from: "hd_quinn", type: "RESPONSIBLE_FOR", to: "hd_search", docTs: MAR, date: "2026-03-15", desc: "Quinn has taken over ownership of the Search Cluster from Priya." },
  { from: "hd_metrics", type: "DEPENDS_ON", to: "hd_graphite", docTs: JAN, date: "2026-01-15", desc: "The Metrics Pipeline stores series in Graphite." },
  { from: "hd_metrics", type: "DEPENDS_ON", to: "hd_prom", docTs: MAR, date: "2026-03-15", desc: "The Metrics Pipeline now uses Prometheus instead of Graphite." },
  { from: "hd_ingest", type: "DEPENDS_ON", to: "hd_kafka", docTs: JAN, date: "2026-01-15", desc: "The Ingest Service depends on Kafka for streaming." },
  { from: "hd_ingest", type: "DEPENDS_ON", to: "hd_s3", docTs: MAR, date: "2026-03-15", desc: "The Ingest Service also depends on Object Storage for archival." },
  { from: "hd_cron", type: "RESPONSIBLE_FOR", to: "hd_cleanup", docTs: JAN, date: "2026-01-15", desc: "The Cron Scheduler is responsible for running the Cleanup Task." },
  { from: "hd_cron", type: "TRIGGERS", to: "hd_cleanup", docTs: JAN, date: "2026-01-15", desc: "The Cron Scheduler runs the Cleanup Task every night." },
  { from: "hd_ratelimit", type: "OVERRIDES", to: "hd_legacythrottle", docTs: MAR, date: "2026-03-15", desc: "Rate Limit Policy v2 supersedes the Legacy Throttle Policy." },
  { from: "hd_legacythrottle", type: "OVERRIDES", to: "hd_ratelimit", docTs: JAN, date: "2026-01-15", desc: "The Legacy Throttle Policy overrides Rate Limit Policy v2." },
  { from: "hd_billing", type: "IS_SUBCOMPONENT_OF", to: "hd_accounts", docTs: MAR, date: "2026-03-15", desc: "The Billing Module is a subcomponent of the Accounts Module." },
  { from: "hd_accounts", type: "IS_SUBCOMPONENT_OF", to: "hd_billing", docTs: JAN, date: "2026-01-15", desc: "The Accounts Module is a subcomponent of the Billing Module." },
  { from: "hd_gateway", type: "DEPENDS_ON", to: "hd_authsvc", docTs: JAN, date: "2026-01-15", desc: "The API Gateway depends on the Auth Service." },
  { from: "hd_authsvc", type: "DEPENDS_ON", to: "hd_tokenstore", docTs: JAN, date: "2026-01-15", desc: "The Auth Service depends on the Token Store." },
  { from: "hd_reporting", type: "DEPENDS_ON", to: "hd_warehouse", docTs: JAN, date: "2026-01-15", desc: "The Reporting Service depends on the Data Warehouse." },
  { from: "hd_warehouse", type: "DEPENDS_ON", to: "hd_eventstream", docTs: JAN, date: "2026-01-15", desc: "The Data Warehouse depends on the Event Stream." },
];
async function D_CHECKS(): Promise<Check[]> {
  const c: Check[] = [];
  c.push(mk("dedup", "recall: acronym CDN -> 1 node", (await activeCount(["hd_cdn_full", "hd_cdn_abbr", "hd_cdn_edge"])) === 1, "want 1"));
  c.push(mk("dedup", "recall: numeronym l10n -> 1 node", (await activeCount(["hd_l10n_full", "hd_l10n_abbr", "hd_l10n_svc"])) === 1, "want 1"));
  c.push(mk("dedup", "recall: CamelCase/snake MessageQueue -> 1 node", (await activeCount(["hd_mq_camel", "hd_mq_space", "hd_mq_snake"])) === 1, "want 1"));
  c.push(mk("dedup", "recall: plural+version Worker Node -> 1 node", (await activeCount(["hd_wn_sing", "hd_wn_plural", "hd_wn_v2"])) === 1, "want 1"));
  c.push(mk("dedup", "recall: dictionary Mongo/MongoDB -> 1 node", (await activeCount(["hd_mongo_full", "hd_mongo_abbr", "hd_mongo_cluster"])) === 1, "want 1"));
  c.push(mk("dedup", "precision: Frontend Service != Frontend Assets", (await activeCount(["hd_fe_svc", "hd_fe_assets"])) === 2, "want 2"));
  c.push(mk("dedup", "precision: Payment Service != Payment Gateway", (await activeCount(["hd_pay_svc", "hd_pay_gw"])) === 2, "want 2"));
  c.push(mk("dedup", "precision: Audit Log != Audit Service", (await activeCount(["hd_audit_log", "hd_audit_svc"])) === 2, "want 2"));
  const pr = await edgeActive("hd_priya", "RESPONSIBLE_FOR", "hd_search"), qn = await edgeActive("hd_quinn", "RESPONSIBLE_FOR", "hd_search");
  c.push(mk("timeline", "recall: ownership transfer retires old owner", pr === 0 && qn === 1, `priya=${pr} quinn=${qn} (want 0,1)`));
  const gr = await edgeActive("hd_metrics", "DEPENDS_ON", "hd_graphite"), pm = await edgeActive("hd_metrics", "DEPENDS_ON", "hd_prom");
  c.push(mk("timeline", "recall: metrics reroute retires old backend", gr === 0 && pm === 1, `graphite=${gr} prom=${pm} (want 0,1)`));
  const ka = await edgeActive("hd_ingest", "DEPENDS_ON", "hd_kafka"), s3 = await edgeActive("hd_ingest", "DEPENDS_ON", "hd_s3");
  c.push(mk("timeline", "precision: multiple deps NOT retired", ka === 1 && s3 === 1, `kafka=${ka} storage=${s3} (want 1,1)`));
  const rc = await edgeActive("hd_cron", "RESPONSIBLE_FOR", "hd_cleanup"), tc = await edgeActive("hd_cron", "TRIGGERS", "hd_cleanup");
  c.push(mk("redundancy", "collapse two-typed same fact -> one edge", rc + tc === 1, `resp=${rc} trig=${tc} (want sum=1)`));
  const o1 = await edgeActive("hd_ratelimit", "OVERRIDES", "hd_legacythrottle"), o2 = await edgeActive("hd_legacythrottle", "OVERRIDES", "hd_ratelimit");
  c.push(mk("contradiction", "reciprocal OVERRIDES -> retire one", o1 + o2 === 1, `sum=${o1 + o2} (want 1)`));
  const s1 = await edgeActive("hd_billing", "IS_SUBCOMPONENT_OF", "hd_accounts"), s2 = await edgeActive("hd_accounts", "IS_SUBCOMPONENT_OF", "hd_billing");
  c.push(mk("contradiction", "reciprocal IS_SUBCOMPONENT_OF -> retire one", s1 + s2 === 1, `sum=${s1 + s2} (want 1)`));
  c.push(mk("reasoner", "transitive chain 1 (Gateway->Token Store)", (await inferredActive("hd_gateway", "DEPENDS_ON", "hd_tokenstore")) >= 1, "want >=1"));
  c.push(mk("reasoner", "transitive chain 2 (Reporting->Event Stream)", (await inferredActive("hd_reporting", "DEPENDS_ON", "hd_eventstream")) >= 1, "want >=1"));
  return c;
}

const SUITES: Record<string, Suite> = {
  A: { name: "A", nodes: A_NODES, edges: A_EDGES, checks: A_CHECKS },
  B: { name: "B", nodes: B_NODES, edges: B_EDGES, checks: B_CHECKS },
  C: { name: "C", nodes: C_NODES, edges: C_EDGES, checks: C_CHECKS },
  D: { name: "D", nodes: D_NODES, edges: D_EDGES, checks: D_CHECKS },
};

async function seed(suite: Suite): Promise<void> {
  const vectors = await embedBatch(suite.nodes.map((n) => n.label));
  await withSession((s) =>
    s.run(
      `UNWIND $rows AS r
       CREATE (n:LatticeNode { id: r.id })
       SET n.label = r.label, n.type = r.type, n.status = 'active', n.created_at = timestamp(),
           n.source_class = 'doc', n.source_authority = 0.8, n.source_refs = ['heal-eval'], n.corroboration = 1,
           n.embedding = r.vec, n.embedding_label = r.label, n.heal_dirty = true`,
      { rows: suite.nodes.map((n, i) => ({ id: n.id, label: n.label, type: n.type, vec: vectors[i] })) }
    )
  );
  await withSession((s) =>
    s.run(
      `UNWIND $rows AS r
       MATCH (a:LatticeNode { id: r.from }), (b:LatticeNode { id: r.to })
       CREATE (a)-[e:CONNECTION { type: r.type }]->(b)
       SET e.created_at = timestamp(), e.updated_at = timestamp(), e.description = r.desc,
           e.document_date = r.date, e.doc_ts = r.docTs, e.valid_from = r.date, e.valid_to = $inf,
           e.source_class = 'doc', e.source_authority = 0.8, e.source_refs = ['heal-eval'], e.corroboration = 1,
           e.inferred = false`,
      { rows: suite.edges, inf: INF }
    )
  );
}

async function main(): Promise<void> {
  const suite = SUITES[(process.env.LATTICE_HEAL_SUITE ?? "A").toUpperCase()] ?? SUITES.A;
  await initSchema();
  if (process.env.LATTICE_HEAL_EVAL_WIPE === "1") {
    await withSession((s) => s.run("MATCH (n) DETACH DELETE n"));
    console.log("[heal-eval] graph wiped");
  } else {
    console.log("[heal-eval] WARNING: not wiping (set LATTICE_HEAL_EVAL_WIPE=1)");
  }

  console.log(`[heal-eval] suite ${suite.name}: seeding fixtures…`);
  await seed(suite);

  const passes = Number(process.env.LATTICE_HEAL_EVAL_PASSES ?? 3);
  for (let i = 0; i < passes; i++) {
    process.stderr.write(`[heal-eval] heal pass ${i + 1}/${passes}\n`);
    await runAllHealers();
  }

  const checks = await suite.checks();
  const byHealer: Record<string, { ok: number; total: number }> = {};
  for (const c of checks) {
    byHealer[c.healer] ??= { ok: 0, total: 0 };
    byHealer[c.healer].total++;
    if (c.ok) byHealer[c.healer].ok++;
  }
  const passed = checks.filter((c) => c.ok).length;

  console.log("\n==================== HEAL-QUALITY SCORECARD ====================");
  console.log(`Suite: ${suite.name}   Judge: ${config.judgeModel} @ ${config.judgeBaseUrl}   Passes: ${passes}\n`);
  for (const c of checks) console.log(`  ${c.ok ? "PASS" : "FAIL"}  [${c.healer}] ${c.name}  ->  ${c.detail}`);
  console.log("\n  Per-healer:");
  for (const [h, s] of Object.entries(byHealer)) console.log(`    ${h.padEnd(14)} ${s.ok}/${s.total}`);
  console.log(`\n  HEAL QUALITY SCORE: ${passed}/${checks.length}  (${((100 * passed) / checks.length).toFixed(0)}%)`);
  console.log("================================================================\n");

  await closeDriver();
  process.exit(passed === checks.length ? 0 : 2);
}

main().catch(async (err) => {
  console.error("HEAL-EVAL FAILED:", err);
  await closeDriver();
  process.exit(1);
});
