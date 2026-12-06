/**
 * The social links.
 *
 * A dead or mistyped link in a footer is the kind of thing nobody notices
 * for months, so the shape of each one is pinned here — and so is the
 * `rel` policy, which is a security property rather than a style choice.
 */
import { describe, expect, it } from 'vitest';
/**
 * The component's own source, through Vite's `?raw` rather than node:fs:
 * this file is compiled by the browser tsconfig, which has no node types,
 * and `seo.test.ts` reads App.tsx the same way for the same reason.
 */
import source from './SocialLinks.tsx?raw';
import { SOCIALS } from './SocialLinks';

describe('SOCIALS', () => {
  it('has the three accounts', () => {
    expect(SOCIALS.map((s) => s.name)).toEqual(['X', 'Telegram', 'Instagram']);
  });

  it('points at the real Ichialgo accounts', () => {
    const by = Object.fromEntries(SOCIALS.map((s) => [s.name, s.href]));
    expect(by.X).toBe('https://x.com/ICHIALGO');
    expect(by.Telegram).toBe('https://t.me/+462ivcXfbR8xMTQ0');
    expect(by.Instagram).toBe('https://www.instagram.com/ichialgo_');
  });

  it('is https everywhere', () => {
    for (const s of SOCIALS) expect(new URL(s.href).protocol, s.name).toBe('https:');
  });

  /**
   * The share link Instagram's app produces carries a parameter identifying
   * the share, not the profile. It does not belong on a public page.
   */
  it('carries no tracking parameters', () => {
    for (const s of SOCIALS) expect(new URL(s.href).search, s.name).toBe('');
  });

  it('has a drawable icon path for each', () => {
    for (const s of SOCIALS) {
      expect(s.d.length, s.name).toBeGreaterThan(40);
      expect(s.d.startsWith('M'), s.name).toBe(true);
    }
  });

  /**
   * Without `noopener` the opened tab can reach back through
   * `window.opener`; `noreferrer` keeps our URLs out of its referrer.
   * Both, on every external link, with no exceptions to forget.
   */
  it('opens every link with noopener and noreferrer', () => {
    expect(source).toContain('rel="noopener noreferrer"');
    expect(source).toContain('target="_blank"');
    expect(source.match(/target="_blank"/g)).toHaveLength(1); // one shared <a>, not three to drift
  });

  /** The icons are decorative; the link needs its name for a screen reader. */
  it('labels each link', () => {
    expect(source).toContain('aria-label={`Ichialgo on ${s.name}`}');
    expect(source).toContain('aria-hidden="true"');
  });

  /** currentColor is what lets the palette drive them from CSS. */
  it('fills from currentColor rather than a hard-coded brand colour', () => {
    expect(source).toContain('fill="currentColor"');
    expect(source).not.toMatch(/fill="#[0-9a-f]{3,6}"/i);
  });
});
