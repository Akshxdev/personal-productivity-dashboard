import { useRef, type CSSProperties } from 'react';
import { Icon } from '../ui/Icon';
import { gsap, useGSAP } from './motion';

const RIBBON_HOURS = ['08', '09', '10', '11', '12', '13', '14', '15', '16', '17'];

const SWEEP_ROWS = [
  { title: 'Write release notes', state: 'Deferred' },
  { title: 'Review PR 64', state: 'Scheduled 13:00' },
  { title: 'Plan tomorrow', state: 'Backlog' },
];

const CADENCE_DAYS = [
  { day: 'Mon', kind: 'clean', coverage: 92, state: 'Clean' },
  { day: 'Tue', kind: 'clean', coverage: 76, state: 'Clean' },
  { day: 'Wed', kind: 'off', coverage: 0, state: 'Off' },
  { day: 'Thu', kind: 'clean', coverage: 100, state: 'Clean' },
  { day: 'Fri', kind: 'clean', coverage: 84, state: 'Clean' },
  { day: 'Sat', kind: 'off', coverage: 0, state: 'Off' },
  { day: 'Sun', kind: 'clean', coverage: 68, state: 'Clean' },
] as const;

export function RhythmBand() {
  const rootRef = useRef<HTMLElement>(null);

  useGSAP(
    () => {
      const root = rootRef.current;
      if (!root) return undefined;
      const mm = gsap.matchMedia();
      mm.add('(prefers-reduced-motion: no-preference)', () => {
        const ribbon = root.querySelector<HTMLElement>('.ribbon-block');
        const ribbonGhost = root.querySelector<HTMLElement>('.ribbon-ghost');
        const cards = root.querySelectorAll<HTMLElement>('.rhythm-card');
        const rows = root.querySelectorAll<HTMLElement>('.sweep-row');
        const ring = root.querySelector<HTMLElement>('.live-pulse-ring');
        const progress = root.querySelector<HTMLElement>('.session-progress-fill');

        if (ribbon) {
          gsap.fromTo(
            ribbon,
            { xPercent: -18 },
            {
              xPercent: 16,
              ease: 'none',
              scrollTrigger: {
                trigger: root,
                start: 'top 78%',
                end: 'bottom 30%',
                scrub: 0.65,
                invalidateOnRefresh: true,
              },
            },
          );
        }
        if (ribbonGhost) {
          gsap.fromTo(
            ribbonGhost,
            { xPercent: 12, opacity: 0.35 },
            {
              xPercent: -14,
              opacity: 0.7,
              ease: 'none',
              scrollTrigger: {
                trigger: root,
                start: 'top 78%',
                end: 'bottom 30%',
                scrub: 0.65,
                invalidateOnRefresh: true,
              },
            },
          );
        }

        if (cards.length > 0) {
          gsap.from(cards, {
            y: 34,
            opacity: 0,
            duration: 0.72,
            ease: 'power3.out',
            stagger: 0.12,
            scrollTrigger: {
              trigger: root.querySelector('.rhythm-grid') ?? root,
              start: 'top 84%',
              toggleActions: 'play none none none',
            },
          });
        }

        if (rows.length > 0) {
          gsap.fromTo(
            rows,
            { x: 26, opacity: 0.25 },
            {
              x: 0,
              opacity: 1,
              ease: 'none',
              stagger: 0.28,
              scrollTrigger: {
                trigger: root.querySelector('.sweep-list') ?? root,
                start: 'top 88%',
                end: 'bottom 80%',
                scrub: 0.5,
              },
            },
          );
        }

        if (ring) {
          gsap.fromTo(
            ring,
            { scale: 1, opacity: 0.6 },
            {
              scale: 2.2,
              opacity: 0,
              duration: 2.4,
              ease: 'power1.out',
              repeat: -1,
            },
          );
        }

        if (progress) {
          gsap.fromTo(
            progress,
            { scaleX: 0.18 },
            {
              scaleX: 0.68,
              ease: 'none',
              scrollTrigger: {
                trigger: root,
                start: 'top 70%',
                end: 'bottom 35%',
                scrub: 0.6,
              },
            },
          );
        }
        return undefined;
      });
      return () => mm.revert();
    },
    { scope: rootRef },
  );

  return (
    <section className="band rhythm-band" ref={rootRef} aria-labelledby="rhythm-title">
      <div className="band-head">
        <p className="band-kicker">01 / Time-blocking</p>
        <h2 id="rhythm-title" className="landing-section-title">
          Time-blocking without friction
        </h2>
        <p className="band-lead">
          Drop a block into any hour, start the session in one press, and let unfinished work
          sweep cleanly back to the backlog — no forms, no friction, no lost minutes.
        </p>
      </div>

      <div className="rhythm-ribbon">
        <div className="ribbon-hours" aria-hidden="true">
          {RIBBON_HOURS.map((hour) => (
            <span key={hour}>{hour}:00</span>
          ))}
        </div>
        <div className="ribbon-track">
          <span className="ribbon-ghost" aria-hidden="true">
            Review · 14:00
          </span>
          <span className="ribbon-block">
            <span className="ribbon-block-label">Deep work</span>
            <span className="ribbon-block-time">09:00 — 11:00</span>
          </span>
        </div>
      </div>

      <div className="rhythm-grid">
        <article className="rhythm-card">
          <div className="rhythm-card-head">
            <span className="rhythm-card-index">A</span>
            <span className="rhythm-card-kicker">Kinetic slotting</span>
          </div>
          <h3 className="rhythm-card-title">Blocks find their hour</h3>
          <p className="rhythm-card-body">
            Every minute from 00:00 to 24:00 is a slot. Drag a block and it snaps into the grid.
          </p>
          <div className="mini-grid" aria-hidden="true">
            {['08', '09', '10', '11', '12'].map((hour) => (
              <span className="mini-grid-row" key={hour}>
                <span className="mini-grid-hour">{hour}</span>
                <span className="mini-grid-line" />
              </span>
            ))}
            <span className="mini-grid-block" />
          </div>
        </article>

        <article className="rhythm-card live-card">
          <div className="rhythm-card-head">
            <span className="rhythm-card-index">B</span>
            <span className="rhythm-card-kicker">Live session</span>
          </div>
          <h3 className="rhythm-card-title">Start, and the now line wakes</h3>
          <div className="live-session" aria-hidden="true">
            <span className="live-pulse">
              <span className="live-pulse-ring" />
              <span className="live-session-dot" />
            </span>
            <span className="live-copy">
              <strong>Deep work</strong>
              <span>09:00 — 11:00 · running</span>
            </span>
            <span className="live-timer">10:24</span>
          </div>
          <div className="session-progress" aria-hidden="true">
            <span className="session-progress-fill" />
          </div>
          <p className="rhythm-card-body">
            One press starts the timer and marks the block in progress; the event log records it.
          </p>
        </article>

        <article className="rhythm-card">
          <div className="rhythm-card-head">
            <span className="rhythm-card-index">C</span>
            <span className="rhythm-card-kicker">Backlog sweep</span>
          </div>
          <h3 className="rhythm-card-title">Unfinished work sweeps back</h3>
          <p className="rhythm-card-body">
            When a block slips, it returns to the quiet backlog queue with its cause and a better
            slot.
          </p>
          <ul className="sweep-list" aria-label="Example backlog states">
            {SWEEP_ROWS.map((row) => (
              <li className="sweep-row" key={row.title}>
                <span className="sweep-title">{row.title}</span>
                <span className="sweep-chip">{row.state}</span>
              </li>
            ))}
          </ul>
        </article>
      </div>
    </section>
  );
}

export function PrivacyBand() {
  const rootRef = useRef<HTMLElement>(null);

  useGSAP(
    () => {
      const root = rootRef.current;
      if (!root) return undefined;
      const mm = gsap.matchMedia();
      mm.add('(prefers-reduced-motion: no-preference)', () => {
        const pipeline = root.querySelector<HTMLElement>('.proof-pipeline');
        const wires = root.querySelectorAll<HTMLElement>('.proof-wire-fill');
        const nodes = root.querySelectorAll<HTMLElement>('.proof-node');
        const stamp = root.querySelector<HTMLElement>('.proof-stamp');
        const seal = root.querySelector<HTMLElement>('.proof-gate');

        if (pipeline && nodes.length > 0 && wires.length > 0) {
          const tl = gsap.timeline({
            scrollTrigger: {
              trigger: pipeline,
              start: 'top 86%',
              end: 'bottom 72%',
              scrub: 0.55,
            },
          });
          tl.fromTo(
            nodes,
            { opacity: 0.32, x: -7 },
            { opacity: 1, x: 0, duration: 0.5, stagger: 0.5, ease: 'none' },
            0,
          ).fromTo(
            wires,
            { scaleY: 0 },
            { scaleY: 1, duration: 0.5, stagger: 0.5, ease: 'none' },
            0.15,
          );
        }

        if (stamp) {
          gsap.fromTo(
            stamp,
            { scale: 1.22, rotate: -9, opacity: 0.35 },
            {
              scale: 1,
              rotate: -4,
              opacity: 1,
              ease: 'none',
              scrollTrigger: {
                trigger: root,
                start: 'top 72%',
                end: 'center 48%',
                scrub: 0.5,
              },
            },
          );
        }

        if (seal) {
          gsap.fromTo(
            seal,
            { opacity: 0.35, scale: 0.94 },
            {
              opacity: 1,
              scale: 1,
              ease: 'none',
              scrollTrigger: {
                trigger: root,
                start: 'top 72%',
                end: 'center 48%',
                scrub: 0.5,
              },
            },
          );
        }
        return undefined;
      });
      return () => mm.revert();
    },
    { scope: rootRef },
  );

  return (
    <section className="band privacy-band" ref={rootRef} aria-labelledby="privacy-title">
      <div className="band-head">
        <p className="band-kicker">02 / Local-first proof</p>
        <h2 id="privacy-title" className="landing-section-title">
          Privacy you can trace, line by line
        </h2>
        <p className="band-lead">
          No account, no analytics, no backend. The record stays on this machine, and the only
          copy that can leave is the backup you choose to download.
        </p>
      </div>

      <div className="proof-grid">
        <article className="proof-card proof-out">
          <header className="proof-card-head">
            <span className="proof-tag">Outbound</span>
            <h3 className="proof-title">What Leaves Your Device</h3>
          </header>
          <p className="proof-nothing">Nothing</p>
          <p className="proof-nothing-sub">0 bytes telemetry · 0 cookies · 0 accounts</p>
          <div className="proof-gate" aria-hidden="true">
            <svg className="proof-gate-svg" viewBox="0 0 260 96">
              <line x1="8" y1="48" x2="196" y2="48" stroke="currentColor" strokeWidth="1.5" strokeDasharray="4 5" />
              <circle cx="8" cy="48" r="4" fill="currentColor" />
              <circle cx="196" cy="48" r="18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="3 4" />
              <path d="M186 38 L206 58 M206 38 L186 58" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
              <path d="M104 34 V62 M88 48 H120" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
          </div>
          <div className="proof-stamp" aria-hidden="true">
            <span>0 bytes</span>
            <small>out</small>
          </div>
          <ul className="proof-list">
            <li>No tracking script, no remote font</li>
            <li>No cloud database or account</li>
            <li>No background network requests</li>
          </ul>
        </article>

        <article className="proof-card proof-desk">
          <header className="proof-card-head">
            <span className="proof-tag proof-tag-action">On this device</span>
            <h3 className="proof-title">What Lives on Your Desk</h3>
          </header>
          <ol className="proof-pipeline">
            <li className="proof-node">
              <span className="proof-node-index">01</span>
              <span className="proof-node-copy">
                <strong>Event Journal</strong>
                <span>IndexedDB · append-only source of truth</span>
              </span>
            </li>
            <li className="proof-wire" aria-hidden="true">
              <span className="proof-wire-fill" />
            </li>
            <li className="proof-node">
              <span className="proof-node-index">02</span>
              <span className="proof-node-copy">
                <strong>Worker SQLite Replay</strong>
                <span>View rebuilt from the log, never the source</span>
              </span>
            </li>
            <li className="proof-wire" aria-hidden="true">
              <span className="proof-wire-fill" />
            </li>
            <li className="proof-node">
              <span className="proof-node-index">03</span>
              <span className="proof-node-copy">
                <strong>Verified .zip Backup</strong>
                <span>Created only when you ask; verified before download</span>
              </span>
            </li>
          </ol>
          <p className="proof-radio-note">
            <span className="proof-radio-icon" aria-hidden="true">
              <Icon name="radio" size={16} />
            </span>
            <span>
              <strong>Nightride FM is opt-in.</strong> The stream loads only when you choose a
              station and press Play (<code>preload=&quot;none&quot;</code>). Built-in Focus Synth
              soundscapes are generated on-device.
            </span>
          </p>
        </article>
      </div>
    </section>
  );
}

export function CadenceBand() {
  const rootRef = useRef<HTMLElement>(null);

  useGSAP(
    () => {
      const root = rootRef.current;
      if (!root) return undefined;
      const mm = gsap.matchMedia();
      mm.add('(prefers-reduced-motion: no-preference)', () => {
        const chart = root.querySelector<HTMLElement>('.cadence-chart');
        const fills = root.querySelectorAll<HTMLElement>('.cadence-bar-fill');
        const offMarks = root.querySelectorAll<HTMLElement>('.cadence-off-mark');
        const labels = root.querySelectorAll<HTMLElement>('.cadence-day-label');
        const notes = root.querySelectorAll<HTMLElement>('.cadence-note');

        if (chart) {
          const tl = gsap.timeline({
            scrollTrigger: {
              trigger: chart,
              start: 'top 84%',
              end: 'bottom 66%',
              scrub: 0.55,
            },
          });
          if (fills.length > 0) {
            tl.fromTo(
              fills,
              { scaleY: 0 },
              { scaleY: 1, ease: 'none', stagger: 0.12 },
              0,
            );
          }
          if (offMarks.length > 0) {
            tl.fromTo(
              offMarks,
              { scaleY: 0.2, opacity: 0.35 },
              { scaleY: 1, opacity: 1, ease: 'none', stagger: 0.12 },
              0,
            );
          }
          if (labels.length > 0) {
            tl.fromTo(
              labels,
              { y: 6, opacity: 0.35 },
              { y: 0, opacity: 1, ease: 'none', stagger: 0.1 },
              0.08,
            );
          }
        }

        if (notes.length > 0) {
          gsap.from(notes, {
            y: 20,
            opacity: 0,
            duration: 0.6,
            ease: 'power3.out',
            stagger: 0.09,
            scrollTrigger: {
              trigger: root.querySelector('.cadence-notes') ?? root,
              start: 'top 88%',
              toggleActions: 'play none none none',
            },
          });
        }
        return undefined;
      });
      return () => mm.revert();
    },
    { scope: rootRef },
  );

  return (
    <section className="band cadence-band" ref={rootRef} aria-labelledby="cadence-title">
      <div className="band-head">
        <p className="band-kicker">03 / Week cadence</p>
        <h2 id="cadence-title" className="landing-section-title">
          Week cadence &amp; honest off days
        </h2>
        <p className="band-lead">
          Clean days earn their streak. Off days stay neutral and pause the rhythm without
          breaking it — no guilt, no penalty, no red marks.
        </p>
      </div>

      <div className="cadence-panel">
        <div
          className="cadence-chart"
          role="img"
          aria-label="Monday to Sunday cadence: Monday, Tuesday, Thursday, Friday and Sunday are clean days; Wednesday and Saturday are neutral off days."
        >
          {CADENCE_DAYS.map((day) => (
            <div className="cadence-day" key={day.day} data-kind={day.kind}>
              <span className="cadence-value">
                {day.kind === 'clean' ? `${day.coverage}%` : 'Pause'}
              </span>
              <div className="cadence-bar-track">
                {day.kind === 'clean' ? (
                  <span
                    className="cadence-bar-fill"
                    style={{ '--cadence-fill': `${day.coverage}%` } as CSSProperties}
                  />
                ) : (
                  <span className="cadence-off-mark" />
                )}
              </div>
              <span className="cadence-day-label">{day.day}</span>
              <span className="cadence-day-state">{day.state}</span>
            </div>
          ))}
        </div>

        <div className="cadence-legend">
          <span className="cadence-legend-item">
            <span className="cadence-swatch cadence-swatch-clean" aria-hidden="true" />
            Clean day
          </span>
          <span className="cadence-legend-item">
            <span className="cadence-swatch cadence-swatch-off" aria-hidden="true" />
            Off day — neutral, no penalty
          </span>
        </div>

        <div className="cadence-notes">
          <div className="cadence-note">
            <strong>5</strong>
            <span>clean days this week</span>
          </div>
          <div className="cadence-note">
            <strong>2</strong>
            <span>off days, zero guilt</span>
          </div>
          <div className="cadence-note cadence-note-wide">
            <strong>No reset</strong>
            <span>An off day pauses the streak instead of breaking it.</span>
          </div>
        </div>
      </div>
    </section>
  );
}
