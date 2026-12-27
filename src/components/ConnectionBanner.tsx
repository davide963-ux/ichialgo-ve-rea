import { marketDataService } from '../services/marketData';
import { useMarketStore } from '../state/marketStore';
import { useNow } from '../hooks/useNow';
import type { Quote } from '../services/marketData/types';

/** When the oldest delayed price is from, or null when every price is live. */
export function oldestDelayed(quotes: Pick<Quote, 'delayed' | 'timestamp'>[]): number | null {
  const times = quotes.filter((q) => q.delayed).map((q) => q.timestamp);
  return times.length > 0 ? Math.min(...times) : null;
}

export function delayedText(at: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  const age = minutes < 1 ? 'less than a minute' : minutes === 1 ? '1 minute' : `${minutes} minutes`;
  // The proxy refuses a copy older than 15 minutes while the market is open.
  return minutes > 15
    ? 'Prices are from the last scan before the market closed.'
    : `Prices are from the last scan, ${age} ago. They update every 5 minutes for now.`;
}

/**
 * Explains non-healthy connection states and offers a retry.
 * Never shown when everything is ONLINE and there's nothing to say.
 */
export function ConnectionBanner() {
  const status = useMarketStore((s) => s.status);
  const message = useMarketStore((s) => s.statusMessage);
  const kind = useMarketStore((s) => s.errorKind);
  const provider = useMarketStore((s) => s.provider.label);
  const symbolErrors = useMarketStore((s) => s.symbolErrors);
  const nextRetryAt = useMarketStore((s) => s.nextRetryAt);
  const now = useNow();

  const delayedAt = useMarketStore((s) => oldestDelayed(Object.values(s.quotes)));

  const badSymbols = Object.keys(symbolErrors);
  const retryIn = nextRetryAt ? Math.max(0, Math.ceil((nextRetryAt - now) / 1000)) : null;

  if (status === 'LOADING') return null;

  if (status === 'ERROR' || status === 'OFFLINE') {
    const title =
      kind === 'config' || kind === 'auth'
        ? `${provider} is not set up`
        : status === 'OFFLINE'
          ? 'Market data offline — prices below are not live'
          : 'Market data unavailable';
    return (
      <div className="banner danger" role="alert">
        <div className="banner-body">
          <strong>{title}</strong>
          {message}
          {(kind === 'config' || kind === 'auth') && (
            <>
              {' '}See <code>.env.example</code> for the required variables.
            </>
          )}
          {retryIn !== null && status === 'OFFLINE' && <> Next attempt in {retryIn}s.</>}
        </div>
        <button className="btn" onClick={() => marketDataService.retry()}>
          Reconnect
        </button>
      </div>
    );
  }

  if (message || badSymbols.length || delayedAt !== null) {
    return (
      <div className="banner" role="status">
        <div className="banner-body">
          {message && <div>{message}</div>}
          {delayedAt !== null && <div>{delayedText(delayedAt, now)}</div>}
          {badSymbols.length > 0 && (
            <div>
              Unavailable from {provider}: {badSymbols.map((s) => `${s} (${symbolErrors[s]})`).join(', ')}
            </div>
          )}
        </div>
      </div>
    );
  }
  return null;
}
