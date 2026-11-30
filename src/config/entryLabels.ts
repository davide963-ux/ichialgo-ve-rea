/**
 * What each of the system's entries is called, in one place.
 *
 * Every component used to spell these out with a two-way ternary, which
 * quietly labelled any third entry as the second one. A Record keyed by
 * EntryType makes the compiler name every place a new entry needs words.
 */
import type { EntryType } from './ichimokuStrategy';

/** Short upper-case tag for rows and chips. */
export const ENTRY_TAG: Record<EntryType, string> = {
  breakout: 'KUMO BREAK',
  pullback: 'PULLBACK',
  retest: 'KUMO RETEST',
};

/** The entry's full name. */
export const ENTRY_NAME: Record<EntryType, string> = {
  breakout: 'Kumo breakout',
  pullback: 'Tenkan/Kijun pullback',
  retest: 'Kumo retest',
};

/** Who the rules come from. */
export const ENTRY_SOURCE: Record<EntryType, string> = {
  breakout: 'OANDA',
  pullback: 'OANDA',
  retest: 'HowToTrade',
};

/** What happened, in a sentence. */
export const ENTRY_WHAT: Record<EntryType, string> = {
  breakout: 'price left the Kumo and the cloud ahead turned with it — a trend change after consolidation',
  pullback: 'price clear of the Kumo came back to the lines and closed back through Kijun — a trend resuming',
  retest: 'price clear of the Kumo came back to the cloud, held its far edge and closed back out — the cloud holding as support',
};

/** The structure the stop sits beyond. */
export const STOP_LEVEL: Record<EntryType, string> = {
  breakout: 'the far cloud edge',
  pullback: 'Kijun-sen',
  retest: 'the retest low',
};

/** The pair-page state line while a setup waits for its second event. */
export const PENDING_TAG: Record<EntryType, string> = {
  breakout: 'BREAK PENDING',
  pullback: 'PULLBACK PENDING',
  retest: 'RETEST PENDING',
};
export const PENDING_TEXT: Record<EntryType, string> = {
  breakout: 'BREAK — waiting for the span twist',
  pullback: 'PULLBACK — waiting for a close through Kijun',
  retest: 'RETEST — waiting for a close back out of the cloud',
};

/** Tag for a stored row, whose entry_type is free text (null on retired rows). */
export const entryTag = (entryType: string | null, fallback: string): string =>
  entryType === null ? fallback : (ENTRY_TAG as Record<string, string>)[entryType] ?? entryType.toUpperCase();
