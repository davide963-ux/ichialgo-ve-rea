/**
 * Is push working, and is anybody subscribed?
 *
 * Two different questions, and before this neither had an answer outside the
 * database - so a notifier reaching nobody looked exactly like a notifier that
 * was broken. The count answers the second; the test button answers the first
 * without waiting for a trade to happen.
 *
 * THE TEST GOES TO EVERY SUBSCRIBER
 * ─────────────────────────────────
 * A subscription carries no identity, so there is no way to push to one
 * person. That is said plainly on the button rather than buried, and the
 * message itself is worded as an obvious test - firing a convincing fake
 * signal at a live audience from one button is not a capability worth having.
 */
import { useCallback, useEffect, useState } from 'react';

interface Status {
  enabled: boolean;
  subscribers: number;
}

interface SendResult {
  subscribers: number;
  sent: number;
  failed: number;
  pruned: number;
  skipped?: number;
  errors?: string[];
}

export function PushAdmin({ token }: { token: string }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SendResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const call = useCallback(
    async (body: Record<string, unknown>) => {
      const res = await fetch('/api/admin', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok || out?.ok === false) throw new Error(out?.errorMessage || `Failed (HTTP ${res.status}).`);
      return out;
    },
    [token],
  );

  const refresh = useCallback(() => {
    call({ action: 'pushStatus' })
      .then((out) => setStatus({ enabled: out.enabled, subscribers: out.subscribers }))
      .catch((e) => setError(e instanceof Error ? e.message : 'Could not read push status.'));
  }, [call]);

  useEffect(refresh, [refresh]);

  const sendTest = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const out = await call({ action: 'testPush' });
      setResult(out.result);
      // The send prunes dead subscriptions, so the count it was read with is
      // already out of date.
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not send.');
    } finally {
      setBusy(false);
    }
  }, [busy, call, refresh]);

  if (status === null && error === null) return null;

  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Push notifications</h2>
        <span className="muted">
          {status?.enabled === false
            ? 'not configured'
            : `${status?.subscribers ?? 0} device${status?.subscribers === 1 ? '' : 's'} subscribed`}
        </span>
      </div>

      {status?.enabled === false ? (
        <p className="muted sim-note">
          Set <code>VAPID_PUBLIC_KEY</code>, <code>VAPID_PRIVATE_KEY</code> and{' '}
          <code>VAPID_SUBJECT</code> on the deployment, then redeploy.
        </p>
      ) : (
        <>
          <p className="muted sim-note">
            Sends an obvious test notification to <strong>every</strong> subscribed device — a
            subscription carries no identity, so there is no way to send to just one.
          </p>
          <button type="button" className="btn" onClick={sendTest} disabled={busy || status?.subscribers === 0}>
            {busy ? 'Sending…' : 'Send test notification'}
          </button>
          {status?.subscribers === 0 && (
            <p className="muted sim-note">
              Nothing to send to yet. Turn notifications on from the scanner page first.
            </p>
          )}
        </>
      )}

      {result && (
        <p className={result.failed > 0 ? 'admin-error' : 'admin-note-ok'}>
          Sent {result.sent} of {result.subscribers}
          {result.failed > 0 && `, ${result.failed} failed`}
          {result.pruned > 0 && `, ${result.pruned} dead subscription${result.pruned === 1 ? '' : 's'} removed`}
          {result.skipped ? `, ${result.skipped} skipped on the time budget` : ''}.
          {result.errors?.length ? ` ${result.errors.join(' · ')}` : ''}
        </p>
      )}
      {error && <p className="admin-error">{error}</p>}
    </section>
  );
}
