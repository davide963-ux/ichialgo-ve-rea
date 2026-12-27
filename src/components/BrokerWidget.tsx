/**
 * IC Markets' own price widget, carrying our partner code.
 *
 * It is their page in a frame: their prices, straight from them, so it costs
 * no Twelve Data credits. It is drawn at a fixed 273 x 480 and shown at exactly
 * that, never scaled.
 */
const PARTNER = '98595';

export function BrokerWidget() {
  return (
    <aside className="broker" aria-label="IC Markets, our partner broker">
      <div className="broker-box">
        <iframe
          src={`https://secure.ic.com//Partner/Widget/PriceWidget/${PARTNER}`}
          title="IC Markets live prices"
          width={273}
          height={480}
          loading="lazy"
        />
        {/* Their logo links inside the frame, where their site refuses to
            load. This sits over it and opens the same address in a new tab. */}
        <a
          className="broker-logo"
          href={`https://ic.com/?camp=${PARTNER}`}
          target="_blank"
          rel="sponsored noopener"
          aria-label="Visit IC Markets (partner link)"
        />
      </div>
      <p className="broker-note">Partner link. We may earn a commission.</p>
    </aside>
  );
}
