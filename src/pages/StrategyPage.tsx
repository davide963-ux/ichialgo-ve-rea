import { Link } from 'react-router-dom';
import { STRATEGY } from '../config/seo';
import { useSeo } from '../hooks/useSeo';

/**
 * /strategy: the rules, in words.
 *
 * Everything on it comes from config/seo.ts and config/strategyPage.ts, which
 * build the text from the live config — the same data the build pre-renders
 * into dist/strategy.html for search engines. So the page a crawler reads and
 * the page a visitor reads are one text, and neither can describe a rule the
 * scanner has stopped running.
 */
export function StrategyPage() {
  useSeo(STRATEGY);
  return (
    <main className="page strategy-page">
      <div className="page-head">
        <div>
          <h1>{STRATEGY.h1}</h1>
          {STRATEGY.paragraphs.map((p) => (
            <p key={p}>{p}</p>
          ))}
        </div>
        <div className="strategy-cta">
          <Link className="btn" to="/">
            Open the live scanner
          </Link>
          <Link className="btn btn-ghost" to="/history">
            See every signal
          </Link>
        </div>
      </div>

      {STRATEGY.sections?.map((s) => (
        <section key={s.heading} className="panel">
          <div className="panel-head">
            <h2 className="panel-title">{s.heading}</h2>
          </div>
          <div className="panel-body prose">
            {s.paragraphs?.map((p) => (
              <p key={p}>{p}</p>
            ))}
            {s.bullets && (
              <ul>
                {s.bullets.map((b) => (
                  <li key={b}>{b}</li>
                ))}
              </ul>
            )}
            {s.links && (
              <ul>
                {s.links.map((l) => (
                  <li key={l.href}>
                    <a href={l.href} target="_blank" rel="noopener noreferrer">
                      {l.label}
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      ))}

      {STRATEGY.faq && (
        <section className="panel">
          <div className="panel-head">
            <h2 className="panel-title">Questions</h2>
          </div>
          <div className="panel-body prose">
            {STRATEGY.faq.map((f) => (
              <div key={f.q} className="faq">
                <h3>{f.q}</h3>
                <p>{f.a}</p>
              </div>
            ))}
          </div>
        </section>
      )}
    </main>
  );
}
