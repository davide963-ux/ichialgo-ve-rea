/**
 * Turn signal notifications on for this device.
 *
 * WHY IT IS A BUTTON AND NOT A PROMPT ON LOAD
 * ───────────────────────────────────────────
 * The browser's permission dialog can be shown once. 'denied' is close to
 * permanent — nothing on the page can re-ask, and the way back is through
 * browser settings most people will never open. Firing it at a first-time
 * visitor spends that one chance on somebody who has not yet decided whether
 * they trust the site, so it is only ever shown as the direct result of
 * pressing this button.
 *
 * WHY IT RENDERS NOTHING RATHER THAN A DISABLED CONTROL
 * ────────────────────────────────────────────────────
 * On a browser with no push, or a deployment with no VAPID keys, there is no
 * action available and a greyed-out switch is just a question people cannot
 * answer. The one exception is iOS in a Safari tab, where push IS possible and
 * the only missing step is installing the app — that is worth saying, because
 * the alternative is an iPhone user deciding the feature does not exist.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  currentPushState,
  disablePush,
  enablePush,
  type PushState,
} from '../lib/push';

export function PushToggle() {
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    // A plain read: no permission prompt, no subscription created.
    currentPushState()
      .then((s) => live && setState(s))
      .catch(() => live && setState('unsupported'));
    return () => {
      live = false;
    };
  }, []);

  const flip = useCallback(async () => {
    if (busy || state === null) return;
    setBusy(true);
    setError(null);
    const out = state === 'on' ? await disablePush() : await enablePush();
    setState(out.state);
    if (out.error) setError(out.error);
    setBusy(false);
  }, [busy, state]);

  // Nothing decided yet, or nothing to offer.
  if (state === null || state === 'unsupported' || state === 'unconfigured') return null;

  if (state === 'needs-install') {
    return (
      <p className="push-note muted">
        Add Ichialgo to your home screen to get signal notifications — iOS only allows them in an
        installed app.
      </p>
    );
  }

  if (state === 'blocked') {
    return (
      <p className="push-note muted">
        Notifications are blocked for this site. Your browser’s site settings are the only place
        that can turn them back on.
      </p>
    );
  }

  const on = state === 'on';
  return (
    <div className="push-toggle">
      <button
        type="button"
        className={on ? 'btn-ghost' : 'btn'}
        onClick={flip}
        disabled={busy}
        aria-pressed={on}
      >
        {busy ? 'Working…' : on ? 'Notifications on — turn off' : 'Notify me of new signals'}
      </button>
      <span className="muted">
        {on
          ? 'This device will be told when a signal fires, a target banks or a trade closes.'
          : 'Entries, targets banked and closes, on this device.'}
      </span>
      {error && <span className="admin-error">{error}</span>}
    </div>
  );
}
