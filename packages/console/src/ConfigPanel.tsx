import { useEffect, useMemo, useState } from "react";
import * as api from "./api";

export function ConfigPanel({ onAuthError }: { onAuthError: () => void }) {
  const [state, setState] = useState<api.ConfigState | null>(null);
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = () => {
    api.getConfig()
      .then((s) => { setState(s); setEdits({}); })
      .catch((e) => (e instanceof api.AuthError ? onAuthError() : setErr(e.message)));
  };
  useEffect(load, []);

  const dirtyKeys = useMemo(
    () => Object.keys(edits).filter((k) => {
      const entry = state?.entries.find((e) => e.key === k);
      return entry && String(entry.value) !== edits[k];
    }),
    [edits, state],
  );

  if (err && !state) return <div className="notice err">{err}</div>;
  if (!state) return <p className="muted">Loading configuration…</p>;

  const setEdit = (key: string, val: string) => setEdits((e) => ({ ...e, [key]: val }));

  const save = () => {
    const patch: Record<string, number | string> = {};
    for (const k of dirtyKeys) {
      const entry = state.entries.find((e) => e.key === k)!;
      patch[k] = entry.type === "int" || entry.type === "float" ? Number(edits[k]) : edits[k];
    }
    setSaving(true);
    setErr(null);
    setNotice(null);
    api.updateConfig(patch)
      .then((res) => {
        setState(res.state);
        setEdits({});
        const parts: string[] = [];
        if (res.applied.length) parts.push(`${res.applied.length} applied live`);
        if (res.pendingRestart.length) parts.push(`${res.pendingRestart.length} pending restart`);
        if (res.errors.length) setErr(res.errors.map((e) => `${e.key}: ${e.message}`).join("; "));
        setNotice(parts.length ? parts.join(", ") : null);
      })
      .catch((e) => (e instanceof api.AuthError ? onAuthError() : setErr(e.message)))
      .finally(() => setSaving(false));
  };

  const reset = (key: string) => {
    api.resetConfig(key)
      .then((s) => { setState(s); setEdits((e) => { const { [key]: _, ...rest } = e; return rest; }); })
      .catch((e) => (e instanceof api.AuthError ? onAuthError() : setErr(e.message)));
  };

  return (
    <div>
      <p className="muted" style={{ marginTop: 0 }}>
        <span className="badge live">live</span> applies instantly ·{" "}
        <span className="badge restart">restart</span> applies on next daemon restart ·{" "}
        <span className="badge envOnly">env</span> set in <code>.env</code>
      </p>

      {state.groups.map((group) => (
        <div className="group" key={group}>
          <h2>{group}</h2>
          {state.entries.filter((e) => e.group === group).map((entry) => (
            <Knob
              key={entry.key}
              entry={entry}
              value={edits[entry.key] ?? String(entry.value)}
              dirty={dirtyKeys.includes(entry.key)}
              onChange={(v) => setEdit(entry.key, v)}
              onReset={() => reset(entry.key)}
            />
          ))}
        </div>
      ))}

      {(dirtyKeys.length > 0 || notice || err) && (
        <div className="savebar">
          {err && <span className="notice err" style={{ margin: 0 }}>{err}</span>}
          {!err && notice && <span className="notice ok" style={{ margin: 0 }}>{notice}</span>}
          <div className="spacer" />
          {dirtyKeys.length > 0 && (
            <>
              <span className="muted">{dirtyKeys.length} unsaved</span>
              <button className="btn ghost" onClick={() => setEdits({})} disabled={saving}>Discard</button>
              <button className="btn" onClick={save} disabled={saving}>{saving ? "Saving…" : "Save changes"}</button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Knob({
  entry, value, dirty, onChange, onReset,
}: {
  entry: api.ConfigEntry;
  value: string;
  dirty: boolean;
  onChange: (v: string) => void;
  onReset: () => void;
}) {
  const readOnly = entry.tier === "envOnly";
  return (
    <div className="knob">
      <div className="meta">
        <div className="label">
          {entry.label}
          <span className={`badge ${entry.tier}`}>{entry.tier === "envOnly" ? "env" : entry.tier}</span>
          {entry.overridden && <span className="badge mod">modified</span>}
          {entry.requiresRestart && <span className="badge pending">restart pending</span>}
        </div>
        <div className="desc">{entry.description}</div>
      </div>
      <div className="control">
        {entry.type === "enum" ? (
          <select className={dirty ? "dirty" : ""} value={value} disabled={readOnly} onChange={(e) => onChange(e.target.value)}>
            {entry.options?.map((o) => <option key={o} value={o}>{o}</option>)}
          </select>
        ) : entry.type === "string" ? (
          <input className={dirty ? "dirty" : ""} value={value} disabled={readOnly} onChange={(e) => onChange(e.target.value)} style={{ width: 200 }} />
        ) : (
          <input
            className={`num ${dirty ? "dirty" : ""}`}
            type="number"
            value={value}
            disabled={readOnly}
            min={entry.min}
            max={entry.max}
            step={entry.type === "float" ? 0.01 : 1}
            onChange={(e) => onChange(e.target.value)}
          />
        )}
        {entry.overridden && !readOnly && <button className="link" onClick={onReset}>reset</button>}
      </div>
    </div>
  );
}
