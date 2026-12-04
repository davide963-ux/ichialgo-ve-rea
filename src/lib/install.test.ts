/**
 * Deciding whether to invite someone to install.
 *
 * Every branch here is a platform quirk that cannot be reproduced by hand
 * on a phone in any reasonable time, which is exactly why the decision is
 * a pure function rather than scattered through a component.
 */
import { describe, expect, it } from 'vitest';
import { installOffer, isIosSafari, isStandalone, type InstallState } from './install';

const state = (over: Partial<InstallState> = {}): InstallState => ({
  hasPrompt: false,
  standalone: false,
  dismissed: false,
  iosSafari: false,
  ...over,
});

describe('installOffer', () => {
  it('offers the real prompt once the browser has given us one', () => {
    expect(installOffer(state({ hasPrompt: true }))).toBe('prompt');
  });

  /**
   * An install button inside the installed app is the kind of thing that
   * makes a reader distrust everything else on the page.
   */
  it('offers nothing once it is already installed', () => {
    expect(installOffer(state({ hasPrompt: true, standalone: true }))).toBe('none');
    expect(installOffer(state({ iosSafari: true, standalone: true }))).toBe('none');
  });

  it('stays closed once it has been closed', () => {
    expect(installOffer(state({ hasPrompt: true, dismissed: true }))).toBe('none');
    expect(installOffer(state({ iosSafari: true, dismissed: true }))).toBe('none');
  });

  /** iOS never fires the event, so the only thing left is to say where. */
  it('falls back to telling an iPhone where the button is', () => {
    expect(installOffer(state({ iosSafari: true }))).toBe('ios-manual');
  });

  it('says nothing on a browser that cannot install at all', () => {
    expect(installOffer(state())).toBe('none');
  });
});

describe('isIosSafari', () => {
  const SAFARI =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';

  it('knows Safari on an iPhone and on an iPad', () => {
    expect(isIosSafari(SAFARI)).toBe(true);
    expect(isIosSafari(SAFARI.replace('iPhone', 'iPad'))).toBe(true);
  });

  /**
   * THE ONE WORTH HAVING.
   *
   * Every browser on iOS is WebKit and says "Safari" in its user agent, but
   * only Safari has Add to Home Screen in its share sheet. Telling a
   * Chrome-on-iOS user to tap Share sends them to a menu without the
   * option, which reads as the site being broken.
   */
  it('does not mistake the other iOS browsers for Safari', () => {
    for (const marker of ['CriOS/122.0', 'FxiOS/124.0', 'EdgiOS/121.0', 'OPT/4.5']) {
      expect(isIosSafari(`${SAFARI} ${marker}`), marker).toBe(false);
    }
  });

  it('is false everywhere that is not iOS', () => {
    for (const ua of [
      'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/122 Mobile Safari/537.36',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.4 Safari/605.1.15',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/122',
      '',
    ]) {
      expect(isIosSafari(ua), ua.slice(0, 40)).toBe(false);
    }
  });
});

describe('isStandalone', () => {
  it('reads the display-mode media query', () => {
    expect(isStandalone({ matchMedia: () => ({ matches: true }) })).toBe(true);
    expect(isStandalone({ matchMedia: () => ({ matches: false }) })).toBe(false);
  });

  /** iOS answers a non-standard property instead of the media query. */
  it('reads navigator.standalone, which is how iOS says it', () => {
    expect(isStandalone({ navigator: { standalone: true }, matchMedia: () => ({ matches: false }) })).toBe(true);
  });

  it('is false, not a crash, where neither exists', () => {
    expect(isStandalone({})).toBe(false);
    expect(
      isStandalone({
        matchMedia: () => {
          throw new Error('unsupported');
        },
      }),
    ).toBe(false);
  });
});
