import { LegalDialog } from '../legal/LegalDialog';
import { BrandMark } from '../ui/BrandMark';
import { dashboardHref, homeHref, manualHref } from '../routes';
import { DraftingHero } from './DraftingHero';
import { CadenceBand, PrivacyBand, RhythmBand } from './Bands';
import { WebMCPInspector } from './WebMCPInspector';
import '../ui/tokens.css';
import '../ui/icon.css';
import '../ui/motion.css';
import './LandingPage.css';

export function LandingPage() {
  return (
    <div className="landing">
      <header className="landing-top">
        <div className="landing-top-inner">
          <a className="landing-brand" href={homeHref()} aria-label="PPBoard Home">
            <span className="landing-brand-mark" aria-hidden="true">
              <BrandMark size={28} />
            </span>
            <span>PPBoard</span>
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
        <DraftingHero />
        <div className="landing-bands">
          <RhythmBand />
          <PrivacyBand />
          <CadenceBand />
          <WebMCPInspector />
        </div>
      </main>

      <footer className="landing-foot">
        <div className="landing-foot-inner">
          <div className="landing-foot-cta-block">
            <p className="landing-foot-kicker">Ready on this device</p>
            <h2 className="landing-foot-title">Open the desk. Nothing to sign up for.</h2>
            <div className="landing-actions">
              <a className="landing-foot-cta motion-press" href={dashboardHref()}>
                Open Dashboard
                <span aria-hidden="true">→</span>
              </a>
              <a className="landing-secondary" href={manualHref()}>
                Interactive Manual
              </a>
            </div>
          </div>
          <div className="landing-foot-meta">
            <p className="landing-foot-note">
              <BrandMark size={18} className="landing-foot-logo" />
              <span>© 2026 PPBoard · Local-first by design.</span>
            </p>
            <div className="landing-foot-legal">
              <LegalDialog />
            </div>
          </div>
        </div>
      </footer>
    </div>
  );
}
