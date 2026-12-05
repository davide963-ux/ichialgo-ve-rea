/**
 * Switch each entry on or off.
 *
 * One strategy, two entries, and they do not have to be traded together:
 * on the first 59 closed trades the breakout made +8.8R while the pullback
 * lost 7.8R. This is how that gets tested rather than argued about.
 *
 * The setting lives in the database, not the browser, because the thing it
 * changes is the SCANNER. A toggle that only moved something in local
 * storage would look identical and do nothing at all.
 */
import { useCallback, useEffect, useState } from 'react';

export interface Entries {
  breakout: boolean;
  pullback: boolean;
}

const LABELS: Record<keyof Entries, { name: string; detail: string }> = {
  breakout: { name: 'Kumo breakout', detail: 'Price breaks the Cloud, span twist confirms' },
  pullback: { name: 'Kijun/Tenkan pullback', detail: 'Pullback to the line, close back through Kijun' },
};

export function EntrySwitches({ token }: { token: string }) {
  const [entries, setEntries] = useState<Entries | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const call = useCallback(
    async (body: Record<string, unknown>) => {
      const res = await fetch('/api/admin', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok || out?.ok === false) throw new Error(out?.errorMessage || `Failed (HTTP ${res.status}).`);
      return out as { entries: Entries };
    },
    [token],
  );

  useEffect(() => {
    let live = true;
    call({ action: 'entries' })
      .then((out) => live && setEntries(out.entries))
      .catch((e) => live && setError(e instanceof Error ? e.message : 'Could not read the settings.'));
    return () => {
      live = false;
    };
  }, [call]);

  const toggle = useCallback(
    async (key: keyof Entries) => {
      if (!entries || busy) return;
      const next = { ...entries, [key]: !entries[key] };
      setBusy(true);
      setError(null);
      setNote(null);
      try {
        const out = await call({ action: 'setEntries', entries: next });
        setEntries(out.entries);
        setNote(
          `Saved. The next scan will ${
            out.entries[key] ? 'take' : 'ignore'
          } ${LABELS[key].name} signals.`,
        );
      } catch (e) {
        // The switch stays where it was: showing it flipped after a refused
        // save is how someone comes to believe a setting is on when it is not.
        setError(e instanceof Error ? e.message : 'Could not save.');
      } finally {
        setBusy(false);
      }
    },
    [entries, busy, call],
  );

  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Entries</h2>
        <span className="muted">what the scanner may open</span>
      </div>

      <p className="muted sim-note">
        Takes effect on the next scan — the scanner reads this every run. An entry that is off is
        switched off <em>inside</em> the detector, so it cannot block the other one from firing.
      </p>

      <div className="entry-switches">
        {(Object.keys(LABELS) as (keyof Entries)[]).map((key) => {
          const on = entries?.[key] ?? true;
          return (
            <label key={key} className={`entry-switch${entries === null ? ' loading' : ''}`}>
              <input
                type="checkbox"
                role="switch"
                checked={on}
                disabled={entries === null || busy}
                onChange={() => toggle(key)}
              />
              <span className="entry-switch-text">
                <strong>{LABELS[key].name}</strong>
                <span className="muted">{LABELS[key].detail}</span>
              </span>
              <span className={`tag ${on ? 'pos' : 'muted'}`}>{on ? 'ON' : 'OFF'}</span>
            </label>
          );
        })}
      </div>

      {entries === null && !error && <p className="muted sim-note">Reading the current setting…</p>}
      {error && <p className="admin-error">{error}</p>}
      {note && <p className="admin-note-ok">{note}</p>}
    </section>
  );
}
