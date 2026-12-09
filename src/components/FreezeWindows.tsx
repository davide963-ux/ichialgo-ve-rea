/**
 * Times the scanner must not open a new trade.
 *
 * Entered by hand each morning against the day's calendar: NFP at 14:30
 * becomes 14:25 to 15:35. Several a day, because a day can have several
 * releases.
 *
 * EVERY WINDOW CARRIES A DATE
 * ───────────────────────────
 * A window stored as a bare time would freeze that hour every day for ever,
 * and the failure would be invisible — the scanner just stops taking trades
 * in the afternoon and nothing says why. With a date it expires on its own,
 * so forgetting to remove yesterday's entry costs nothing. Expired windows
 * are shown greyed until the next save clears them.
 *
 * All times are UTC, like everything else the system reports.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

export interface FreezeWindow {
  day: string;
  from: string;
  to: string;
  endDay?: string;
  note?: string;
  start: number;
  end: number;
}

const today = () => new Date().toISOString().slice(0, 10);
const hhmm = (s: number) => new Date(s * 1000).toISOString().slice(11, 16);

export function FreezeWindows({ token }: { token: string }) {
  const [freezes, setFreezes] = useState<FreezeWindow[] | null>(null);
  const [day, setDay] = useState(today);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));

  // The active/expired marks are time-dependent, so they have to re-render.
  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 20_000);
    return () => clearInterval(t);
  }, []);

  const call = useCallback(
    async (body: Record<string, unknown>) => {
      const res = await fetch('/api/admin', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok || out?.ok === false) throw new Error(out?.errorMessage || `Failed (HTTP ${res.status}).`);
      return out as { freezes: FreezeWindow[] };
    },
    [token],
  );

  useEffect(() => {
    let live = true;
    call({ action: 'freezes' })
      .then((out) => live && setFreezes(out.freezes))
      .catch((e) => live && setError(e instanceof Error ? e.message : 'Could not read the windows.'));
    return () => {
      live = false;
    };
  }, [call]);

  const save = useCallback(
    async (next: Partial<FreezeWindow>[]) => {
      setBusy(true);
      setError(null);
      try {
        const out = await call({ action: 'setFreezes', freezes: next });
        setFreezes(out.freezes);
        return true;
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Could not save.');
        return false;
      } finally {
        setBusy(false);
      }
    },
    [call],
  );

  const strip = (w: FreezeWindow) => ({ day: w.day, from: w.from, to: w.to, endDay: w.endDay, note: w.note });

  const add = useCallback(async () => {
    if (!freezes || busy) return;
    const ok = await save([...freezes.map(strip), { day, from, to, note }]);
    if (ok) {
      setFrom('');
      setTo('');
      setNote('');
    }
  }, [freezes, busy, save, day, from, to, note]);

  const remove = useCallback(
    async (w: FreezeWindow) => {
      if (!freezes || busy) return;
      await save(freezes.filter((x) => x !== w).map(strip));
    },
    [freezes, busy, save],
  );

  const active = useMemo(
    () => (freezes ?? []).find((w) => now >= w.start && now < w.end) ?? null,
    [freezes, now],
  );

  if (freezes === null && error === null) return null;

  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Freeze windows</h2>
        <span className={active ? 'tag neg' : 'muted'}>
          {active ? `FROZEN until ${hhmm(active.end)} UTC` : 'scanner running'}
        </span>
      </div>

      <p className="muted sim-note">
        The scanner will not open a new trade on a bar that closes inside one of these. Open trades
        are untouched — targets, stops and break-even all keep working. Times are <strong>UTC</strong>.
      </p>

      <div className="freeze-add">
        <label>
          <span className="muted">Date</span>
          <input type="date" value={day} onChange={(e) => setDay(e.target.value)} disabled={busy} />
        </label>
        <label>
          <span className="muted">From</span>
          <input type="time" value={from} onChange={(e) => setFrom(e.target.value)} disabled={busy} />
        </label>
        <label>
          <span className="muted">To</span>
          <input type="time" value={to} onChange={(e) => setTo(e.target.value)} disabled={busy} />
        </label>
        <label className="freeze-note">
          <span className="muted">Note</span>
          <input
            type="text"
            value={note}
            placeholder="NFP"
            maxLength={80}
            onChange={(e) => setNote(e.target.value)}
            disabled={busy}
          />
        </label>
        <button type="button" className="btn" onClick={add} disabled={busy || !from || !to || !day}>
          {busy ? 'Saving…' : 'Add'}
        </button>
      </div>

      {error && <p className="admin-error">{error}</p>}

      {freezes !== null && freezes.length === 0 && (
        <p className="muted sim-note">No windows set. The scanner is trading all day.</p>
      )}

      {freezes !== null && freezes.length > 0 && (
        <table className="bt-table freeze-table">
          <tbody>
            {freezes.map((w) => {
              const over = now >= w.end;
              const on = now >= w.start && now < w.end;
              return (
                <tr key={`${w.start}-${w.end}`} className={over ? 'freeze-over' : ''}>
                  <td>{w.day}</td>
                  <td className="num">
                    {w.from} – {w.to}
                    {w.endDay ? ` (${w.endDay})` : ''}
                  </td>
                  <td>{w.note ?? ''}</td>
                  <td>
                    {on ? (
                      <span className="tag neg">NOW</span>
                    ) : over ? (
                      <span className="muted">over</span>
                    ) : (
                      <span className="muted">waiting</span>
                    )}
                  </td>
                  <td>
                    <button type="button" className="btn-ghost" onClick={() => remove(w)} disabled={busy}>
                      Remove
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      <p className="muted sim-note">
        A window that has ended is cleared the next time you save, so yesterday’s entries do not
        pile up — and because every window carries a date, forgetting to remove one costs nothing.
      </p>
    </section>
  );
}
