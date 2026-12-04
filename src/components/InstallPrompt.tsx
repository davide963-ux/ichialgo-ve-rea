/**
 * The invitation to install.
 *
 * Shipped without one, the site met every install criterion and offered
 * nothing: Chrome no longer guarantees its own banner, and its guidance is
 * for the page to capture `beforeinstallprompt` and provide the control.
 * On iOS nothing can trigger the install at all, so there the only honest
 * move is to say where the button is.
 */
import { useCallback, useEffect, useState } from 'react';
import { installOffer, isIosSafari, isStandalone } from '../lib/install';

const DISMISSED = 'ichialgo.installDismissed';

/** The event Chrome fires; not in the DOM lib. */
interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

const readDismissed = (): boolean => {
  // localStorage throws in a private window; a banner that crashes the app
  // is far worse than a banner nobody sees.
  try {
    return localStorage.getItem(DISMISSED) === '1';
  } catch {
    return false;
  }
};

export function InstallPrompt() {
  const [deferred, setDeferred] = useState<BeforeInstallPromptEvent | null>(null);
  const [dismissed, setDismissed] = useState(readDismissed);
  const [installed, setInstalled] = useState(false);

  useEffect(() => {
    const onPrompt = (e: Event) => {
      /**
       * preventDefault is what suppresses Chrome's own mini-infobar, which
       * is the documented way to take over the invitation. Without it the
       * browser may show its banner AND this one.
       */
      e.preventDefault();
      setDeferred(e as BeforeInstallPromptEvent);
    };
    const onInstalled = () => {
      setInstalled(true);
      setDeferred(null);
    };
    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  const close = useCallback(() => {
    setDismissed(true);
    try {
      localStorage.setItem(DISMISSED, '1');
    } catch {
      /* private window: it will ask again next time, which is survivable */
    }
  }, []);

  const install = useCallback(async () => {
    if (!deferred) return;
    await deferred.prompt();
    const { outcome } = await deferred.userChoice;
    /**
     * The event is single-use whatever the answer, so it is cleared either
     * way. A declined install is remembered too: asking again on the next
     * page load is how a banner becomes something people learn to close
     * without reading.
     */
    setDeferred(null);
    if (outcome === 'dismissed') close();
  }, [deferred, close]);

  const offer = installOffer({
    hasPrompt: deferred !== null,
    standalone: installed || (typeof window !== 'undefined' && isStandalone(window)),
    dismissed,
    iosSafari: typeof navigator !== 'undefined' && isIosSafari(navigator.userAgent),
  });

  if (offer === 'none') return null;

  return (
    <div className="install-bar" role="region" aria-label="Install Ichialgo">
      <img src="/icon-192.png" alt="" width={32} height={32} />
      {offer === 'prompt' ? (
        <>
          <span>
            <strong>Install Ichialgo</strong>
            <span className="muted"> — signals on your home screen</span>
          </span>
          <button type="button" className="btn" onClick={install}>
            Install
          </button>
        </>
      ) : (
        <span>
          <strong>Add to Home Screen</strong>
          <span className="muted"> — tap Share, then “Add to Home Screen”</span>
        </span>
      )}
      <button type="button" className="install-close" onClick={close} aria-label="Not now">
        ×
      </button>
    </div>
  );
}
