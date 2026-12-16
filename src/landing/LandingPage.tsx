import { LegalDialog } from '../legal/LegalDialog';
import { Icon } from '../ui/Icon';
import { dashboardHref, homeHref, manualHref } from '../routes';
import '../ui/tokens.css';
import '../ui/icon.css';
import '../ui/motion.css';
import './LandingPage.css';

const HIGHLIGHTS = [
  {
    icon: 'day' as const,
    title: 'One honest timeline',
    body: 'Plan a day from 00:00 to 24:00, start a session, and let the now line show where you actually are.',
  },
  {
    icon: 'backlog' as const,
    title: 'A backlog that waits',
    body: 'Unfinished blocks land in one quiet queue with their cause, ready for a better slot.',
  },
  {
    icon: 'habits' as const,
    title: 'Rhythm that respects off days',
    body: 'Habits are ticked by the day. Off days stay neutral, and notes, ideas and history live beside them.',
  },
] as const;

export function LandingPage() {
  return (
    <div className="landing">
      <header className="landing-top">
        <div className="landing-top-inner">
          <a className="landing-brand" href={homeHref()} aria-label="Personal Productivity Home">
            <span className="landing-brand-mark" aria-hidden="true">
              <Icon name="home" size={16} />
            </span>
            <span>Personal Productivity</span>
          </a>
          <nav className="landing-nav" aria-label="Primary">
            <a className="landing-nav-link" href={manualHref()}>
              Interactive Manual
            </a>
            <a className="landing-nav-link landing-nav-cta motion-press" href={dashboardHref()}>
              Open Dashboard
            </a>
          </nav>
        </div>
      </header>

      <main className="landing-main">
        <section className="landing-hero" aria-labelledby="landing-title">
          <p className="landing-eyebrow">Local-first · zero-cookie · offline-capable</p>
          <h1 id="landing-title" className="landing-title">
            Your quiet desk.
          </h1>
          <p className="landing-lead">
            A time-blocked schedule, backlog, notes and an honest event log — all on this device,
            in this browser. No account. No cloud. No tracking.
          </p>
          <div className="landing-actions">
            <a className="landing-cta motion-press" href={dashboardHref()}>
              Open Dashboard
              <span aria-hidden="true">→</span>
            </a>
            <a className="landing-secondary" href={manualHref()}>
              Interactive Manual
            </a>
          </div>
          <dl className="landing-facts" aria-label="At a glance">
            <div className="landing-fact">
              <dt>Storage</dt>
              <dd>IndexedDB + SQLite WASM</dd>
            </div>
            <div className="landing-fact">
              <dt>Cookies</dt>
              <dd>Zero</dd>
            </div>
            <div className="landing-fact">
              <dt>Offline</dt>
              <dd>Works after first load</dd>
            </div>
          </dl>
        </section>

        <section className="landing-highlights" aria-labelledby="landing-highlights-title">
          <h2 id="landing-highlights-title" className="landing-section-title">
            A calm place for the work that matters
          </h2>
          <div className="landing-grid">
            {HIGHLIGHTS.map((highlight) => (
              <article className="landing-card" key={highlight.title}>
                <span className="landing-card-icon" aria-hidden="true">
                  <Icon name={highlight.icon} size={20} />
                </span>
                <h3 className="landing-card-title">{highlight.title}</h3>
                <p className="landing-card-body">{highlight.body}</p>
              </article>
            ))}
          </div>
        </section>

        <section className="landing-privacy" aria-labelledby="landing-privacy-title">
          <div className="landing-privacy-copy">
            <h2 id="landing-privacy-title" className="landing-section-title">
              Your data stays yours
            </h2>
            <p>
              Every event is written to IndexedDB in this browser and replayed into an in-browser
              SQLite WASM view. There are zero cookies, zero accounts, zero analytics, and no
              backend. Nightride FM is the only optional network request, and only when you choose
              a station and press Play.
            </p>
            <p>
              Optional AI agent access is opt-in and stays on your machine through a local relay.
              An export is the one copy that survives a cleared browser.
            </p>
          </div>
          <div className="landing-privacy-actions">
            <a className="landing-secondary" href={manualHref()}>
              Read the manual
            </a>
            <a className="landing-text-link" href={manualHref()}>
              Explore interactive previews
            </a>
          </div>
        </section>
      </main>

      <footer className="landing-foot">
        <div className="landing-foot-inner">
          <p className="landing-foot-note">
            © 2026 Personal Productivity Dashboard. Local-first by design.
          </p>
          <div className="landing-foot-legal">
            <LegalDialog />
          </div>
        </div>
      </footer>
    </div>
  );
}
