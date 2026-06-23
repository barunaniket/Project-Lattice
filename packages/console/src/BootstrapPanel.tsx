import { useEffect, useRef, useState } from "react";
import * as api from "./api";

const SOURCE_CLASSES = ["doc", "comms", "structured", "external"];

export function BootstrapPanel({ onAuthError }: { onAuthError: () => void }) {
  const [path, setPath] = useState("");
  const [sourceClass, setSourceClass] = useState("doc");
  const [documentDate, setDocumentDate] = useState("");
  const [estimate, setEstimate] = useState<api.DryRunEstimate | null>(null);
  const [progress, setProgress] = useState<api.BootstrapProgress | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const onAuth = (e: unknown) => (e instanceof api.AuthError ? onAuthError() : setErr((e as Error).message));

  const opts = (): api.BootstrapOptions => ({
    path: path.trim(),
    sourceClass,
    documentDate: documentDate.trim() || undefined,
  });

  const stopPolling = () => { if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; } };
  useEffect(() => stopPolling, []);

  const doDryRun = () => {
    setBusy(true); setErr(null); setEstimate(null);
    api.dryRun(opts())
      .then(setEstimate)
      .catch(onAuth)
      .finally(() => setBusy(false));
  };

  const poll = (id: string) => {
    stopPolling();
    pollRef.current = setInterval(() => {
      api.getBootstrap(id)
        .then((p) => { setProgress(p); if (p.status !== "running") stopPolling(); })
        .catch((e) => { stopPolling(); onAuth(e); });
    }, 1000);
  };

  const start = () => {
    setBusy(true); setErr(null);
    api.startBootstrap(opts())
      .then((p) => { setProgress(p); if (p.status === "running") poll(p.id); })
      .catch(onAuth)
      .finally(() => setBusy(false));
  };

  const cancel = () => {
    if (!progress) return;
    api.cancelBootstrap(progress.id).then(setProgress).catch(onAuth);
  };

  const running = progress?.status === "running";
  const pct = progress && progress.totalDocs > 0 ? Math.round((progress.processedDocs / progress.totalDocs) * 100) : 0;

  return (
    <div>
      <div className="group">
        <h2>Source</h2>
        <label className="field">
          <span>Path on the daemon host (file or folder of .txt/.md/.log)</span>
          <input value={path} placeholder="/data/company-docs" onChange={(e) => setPath(e.target.value)} disabled={running} />
        </label>
        <div style={{ display: "flex", gap: 16 }}>
          <label className="field" style={{ flex: 1 }}>
            <span>Source class</span>
            <select value={sourceClass} onChange={(e) => setSourceClass(e.target.value)} disabled={running}>
              {SOURCE_CLASSES.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
          <label className="field" style={{ flex: 1 }}>
            <span>Document date (optional, YYYY-MM-DD)</span>
            <input value={documentDate} placeholder="2026-06-22" onChange={(e) => setDocumentDate(e.target.value)} disabled={running} />
          </label>
        </div>
        <div style={{ display: "flex", gap: 10, paddingBottom: 8 }}>
          <button className="btn ghost" onClick={doDryRun} disabled={!path.trim() || busy || running}>Dry run</button>
          <button className="btn" onClick={start} disabled={!path.trim() || busy || running}>Start bootstrap</button>
        </div>
      </div>

      {err && <div className="notice err">{err}</div>}

      {estimate && (
        <div className="group">
          <h2>Dry-run estimate</h2>
          <div className="stats">
            <Stat n={estimate.docs} l="documents" />
            <Stat n={estimate.estimatedChunks} l="chunks (searchable)" />
            <Stat n={estimate.estimatedFlagged} l="est. fact chunks" />
            <Stat n={Math.round(estimate.totalChars / 1000) + "k"} l="characters" />
          </div>
          <p className="muted" style={{ fontSize: 12 }}>
            Fact-chunk count is a keyword heuristic — the brain confirms each during extraction. No graph changes were made.
          </p>
          <div className="filelist">
            {estimate.files.map((f) => (
              <div key={f.name}><span>{f.name}</span><span>{f.chunks} chunks · {f.chars} ch</span></div>
            ))}
          </div>
        </div>
      )}

      {progress && (
        <div className="group">
          <h2>
            Run <code>{progress.id}</code>{" "}
            <span className={`status-chip ${progress.status}`}>{progress.status}</span>
          </h2>
          <div className="progress"><div style={{ width: `${pct}%` }} /></div>
          <div className="stats">
            <Stat n={`${progress.processedDocs}/${progress.totalDocs}`} l="documents" />
            <Stat n={progress.chunks} l="chunks indexed" />
            <Stat n={progress.flagged} l="fact chunks queued" />
            {progress.docErrors > 0 && <Stat n={progress.docErrors} l="doc errors" />}
          </div>
          {progress.currentFile && <p className="muted">Processing <code>{progress.currentFile}</code>…</p>}
          {progress.error && <div className="notice err">{progress.error}</div>}
          {running && <button className="btn danger" onClick={cancel}>Cancel</button>}
          {progress.status === "completed" && (
            <div className="notice ok">
              Done. {progress.flagged} chunks queued for brain extraction — the daemon's brain loop will process them.
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Stat({ n, l }: { n: number | string; l: string }) {
  return <div className="stat"><div className="n">{n}</div><div className="l">{l}</div></div>;
}
