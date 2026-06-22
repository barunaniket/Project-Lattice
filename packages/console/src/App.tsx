import { useEffect, useState } from "react";
import * as api from "./api";
import { ConfigPanel } from "./ConfigPanel";
import { BootstrapPanel } from "./BootstrapPanel";

type Tab = "config" | "bootstrap";

export function App() {
  const [authed, setAuthed] = useState<boolean | null>(null);

  useEffect(() => {
    api.getSession().then((s) => setAuthed(s.authenticated)).catch(() => setAuthed(false));
  }, []);

  if (authed === null) return <div className="app"><p className="muted" style={{ marginTop: 80 }}>Loading…</p></div>;
  if (!authed) return <Login onSuccess={() => setAuthed(true)} />;
  return <Console onLoggedOut={() => setAuthed(false)} />;
}

function Login({ onSuccess }: { onSuccess: () => void }) {
  const [password, setPassword] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    api.login(password)
      .then(onSuccess)
      .catch((e) => setErr(e.message))
      .finally(() => setBusy(false));
  };

  return (
    <div className="login">
      <h1>Lattice Console</h1>
      <p className="muted">Operator sign-in</p>
      <form onSubmit={submit}>
        <input
          type="password"
          placeholder="Console password"
          value={password}
          autoFocus
          onChange={(e) => setPassword(e.target.value)}
        />
        {err && <div className="notice err">{err}</div>}
        <button className="btn" disabled={busy || !password}>{busy ? "Signing in…" : "Sign in"}</button>
      </form>
    </div>
  );
}

function Console({ onLoggedOut }: { onLoggedOut: () => void }) {
  const [tab, setTab] = useState<Tab>("config");
  const [health, setHealth] = useState<api.Health | null | "down">(null);

  useEffect(() => {
    let alive = true;
    const poll = () =>
      api.getHealth().then((h) => alive && setHealth(h)).catch(() => alive && setHealth("down"));
    poll();
    const t = setInterval(poll, 5000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  const handleAuthError = () => onLoggedOut();
  const logout = () => api.logout().finally(onLoggedOut);

  return (
    <div className="app">
      <header className="bar">
        <h1>Lattice Console</h1>
        <HealthDot health={health} />
        <div className="spacer" />
        <button className="btn ghost" onClick={logout}>Sign out</button>
      </header>

      <nav className="tabs">
        <button className={tab === "config" ? "active" : ""} onClick={() => setTab("config")}>Configuration</button>
        <button className={tab === "bootstrap" ? "active" : ""} onClick={() => setTab("bootstrap")}>Bootstrap</button>
      </nav>

      {tab === "config" ? (
        <ConfigPanel onAuthError={handleAuthError} />
      ) : (
        <BootstrapPanel onAuthError={handleAuthError} />
      )}
    </div>
  );
}

function HealthDot({ health }: { health: api.Health | null | "down" }) {
  if (health === null) return <span className="health"><span className="dot unknown" /> checking…</span>;
  if (health === "down") return <span className="health"><span className="dot bad" /> daemon unreachable</span>;
  const ok = health.status === "ok";
  const errs = health.loops.reduce((a, l) => a + l.errors, 0);
  return (
    <span className="health">
      <span className={`dot ${ok ? "ok" : "bad"}`} />
      {ok ? "healthy" : "degraded"} · {health.loops.length} loops{errs ? ` · ${errs} errs` : ""}
    </span>
  );
}
