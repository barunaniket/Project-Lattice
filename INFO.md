# Setup Guide

Follow these steps to get the full system running locally.

## Step 1 — Start Memgraph

```bash
docker compose up -d
docker ps
```

**Expected:** You should see two containers running:
- `lattice-memgraph` (port 7687)
- `lattice-lab` (port 3000)

**Memgraph Lab UI** is available at: [http://localhost:3000](http://localhost:3000)

---

## Step 2 — Start the Daemon (Terminal 1)

```bash
npm run daemon
```

**Expected output:** Structured JSON logs ending with:

- `"msg":"daemon running"`
- `"health server listening", "port":8088`

No error lines should appear.

### Health Check

In a new terminal:

```bash
curl http://localhost:8088/health
```

**Success:** Returns HTTP 200 with `"status":"ok"`, and both ingest & heal loops showing `"fresh":true` and `"errors":0`.

---

## Step 3 — Seed Demo Documents (Terminal 2)

```bash
npm run demo
```

This drops two sample documents into the durable inbox.

Watch the daemon logs (Terminal 1). You should see **"document ingested"** messages within a few seconds.

**Success checks:**

```bash
curl http://localhost:8088/graph
```

You should see nodes (`IAM Auth Gateway`, `Central Audit Ledger`, `Supabase`, etc.) and active edges.

> **Note:** If ingestion fails (e.g., missing API key or unsupported model), documents will retry then move to the **DLQ**.  
> Check with: `curl http://localhost:8088/graph` → look for `ingest.failed > 0`.

---

## Step 4 — Start the Frontend (Terminal 3)

```bash
npm run dev:frontend
```

Open the URL shown by Vite (usually `http://localhost:5173`).

**Expected:**
- Green **"Live · Self-Healing"** badge in the header
- Live counters for Nodes / Edges / Queue / Heals
- Nodes visible on the graph canvas
- If the daemon is down, it shows **"Daemon offline"**

---

## Step 5 — Observe Self-Healing

The heal loop runs every 60 seconds.

With the demo documents (dated 2026-06-10 and 2026-06-17), the timeline healer will automatically retire the older edge `logs → Central Audit Ledger` in favor of the newer one `logs → Supabase`.

---

**All set!** You now have the full stack running with live ingestion and self-healing enabled.