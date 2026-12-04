/**
 * Whether to offer installing the app, and how.
 *
 * Chrome stopped guaranteeing an automatic prompt. Its own guidance is to
 * call preventDefault() on `beforeinstallprompt` and show your own control,
 * and newer versions gate the built-in banner behind a heuristic — so a
 * site with no install button of its own may simply never offer one, which
 * is exactly what happened here.
 *
 * iOS never fires that event at all. Safari can install a web app but only
 * through Share → Add to Home Screen, and nothing on the page can trigger
 * it, so the only thing to do there is say so.
 *
 * The decision is pulled out of the component because it is all edge cases
 * and none of them are reproducible by hand on a phone.
 */
export type InstallOffer = 'none' | 'prompt' | 'ios-manual';

export interface InstallState {
  /** A `beforeinstallprompt` event has been captured and is still usable. */
  hasPrompt: boolean;
  /** Already running as an installed app. */
  standalone: boolean;
  /** The user closed the invitation before. */
  dismissed: boolean;
  /** iOS Safari, where installing is possible but only by hand. */
  iosSafari: boolean;
}

export function installOffer(s: InstallState): InstallOffer {
  // Already installed: there is nothing to offer, and an install button
  // inside the installed app is the kind of thing that erodes trust in
  // everything else on the page.
  if (s.standalone) return 'none';
  if (s.dismissed) return 'none';
  if (s.hasPrompt) return 'prompt';
  return s.iosSafari ? 'ios-manual' : 'none';
}

/**
 * iOS Safari, as opposed to Chrome or Firefox on iOS.
 *
 * Every browser on iOS runs WebKit and reports a Safari-ish user agent, but
 * only Safari can add to the home screen — telling a Chrome-on-iOS user to
 * use the share sheet sends them to a button that does not have the option.
 * CriOS and FxiOS identify those two.
 */
export function isIosSafari(ua: string): boolean {
  const ios = /iphone|ipad|ipod/i.test(ua);
  if (!ios) return false;
  if (/crios|fxios|edgios|opt\//i.test(ua)) return false;
  return /safari/i.test(ua);
}

/** Already launched from the home screen rather than a browser tab. */
export function isStandalone(win: {
  matchMedia?: (q: string) => { matches: boolean };
  navigator?: unknown;
}): boolean {
  /**
   * iOS uses a non-standard `navigator.standalone`; everyone else answers
   * the display-mode media query. It is read through a cast because it is
   * not on the DOM's Navigator type — which is correct of the DOM types and
   * unhelpful here, since it is the only way to tell on iOS.
   */
  const nav = win.navigator as { standalone?: boolean } | undefined;
  if (nav?.standalone === true) return true;
  try {
    return win.matchMedia?.('(display-mode: standalone)').matches === true;
  } catch {
    return false;
  }
}
