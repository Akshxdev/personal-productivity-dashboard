import { Fragment, useEffect, useRef, useState } from 'react';
import { createDrawable, createTimeline, type DrawableSVGGeometry } from 'animejs';
import { gsap, prefersReducedMotion, useGSAP } from './motion';

type Actor = 'you' | 'agent';
type ActionId = 'plan' | 'move' | 'reflect' | 'wipe';

interface SimBlock {
  readonly id: string;
  readonly time: string;
  readonly title: string;
  readonly actor: Actor;
}

interface SimLogEntry {
  readonly id: string;
  readonly time: string;
  readonly text: string;
  readonly actor: Actor;
  readonly tone: 'normal' | 'warn';
}

interface SimResult {
  readonly actionId: ActionId | null;
  readonly status: 'idle' | 'ok' | 'refused';
  readonly summary: string;
  readonly blocks: readonly SimBlock[];
  readonly note: string | null;
}

interface SampleAction {
  readonly id: ActionId;
  readonly label: string;
  /** How many bridges the request travels before it finishes or is refused. */
  readonly bridges: number;
  readonly result: SimResult;
  readonly log: Omit<SimLogEntry, 'id'>;
}

const STEPS = [
  { index: '01', title: 'AI Agent', sub: 'You decide' },
  { index: '02', title: 'Guard Check', sub: 'Explicit allow' },
  { index: '03', title: 'Open Tab', sub: 'While page is open' },
  { index: '04', title: 'Your Schedule', sub: 'Preview only' },
] as const;

const BRIDGE_COUNT = STEPS.length - 1;

const BASE_BLOCK: SimBlock = {
  id: 'base',
  time: '09:00 – 09:45',
  title: 'Reply to invoices',
  actor: 'you',
};

const INITIAL_RESULT: SimResult = {
  actionId: null,
  status: 'idle',
  summary:
    'Turn on Allow AI Agent, then pick a sample action. This sandbox never touches your real data.',
  blocks: [BASE_BLOCK],
  note: null,
};

const INITIAL_LOG: readonly SimLogEntry[] = [
  {
    id: 'initial-0',
    time: '09:00',
    text: 'You added Reply to invoices to today.',
    actor: 'you',
    tone: 'normal',
  },
];

const ACTIONS: readonly SampleAction[] = [
  {
    id: 'plan',
    label: 'Plan 2h Deep Work',
    bridges: 3,
    result: {
      actionId: 'plan',
      status: 'ok',
      summary: 'Planned a 2-hour Deep Work block for 10:30 – 12:30.',
      blocks: [
        BASE_BLOCK,
        {
          id: 'agent-plan',
          time: '10:30 – 12:30',
          title: 'Deep Work',
          actor: 'agent',
        },
      ],
      note: null,
    },
    log: {
      time: '10:24',
      text: 'AI planned Deep Work for 10:30 – 12:30.',
      actor: 'agent',
      tone: 'normal',
    },
  },
  {
    id: 'move',
    label: 'Move a Slipped Task',
    bridges: 3,
    result: {
      actionId: 'move',
      status: 'ok',
      summary: 'Moved the slipped block to 14:00 and kept the reason with it.',
      blocks: [
        {
          id: 'base',
          time: '14:00 – 14:45',
          title: 'Reply to invoices',
          actor: 'agent',
        },
      ],
      note: 'Moved from 09:00 after the morning slipped.',
    },
    log: {
      time: '10:26',
      text: 'AI moved Reply to invoices to 14:00 after it slipped.',
      actor: 'agent',
      tone: 'normal',
    },
  },
  {
    id: 'reflect',
    label: 'Add Day Reflection',
    bridges: 3,
    result: {
      actionId: 'reflect',
      status: 'ok',
      summary: "Saved a short reflection to today's note.",
      blocks: [BASE_BLOCK],
      note: 'Reflection · Calmer focus after a short walk.',
    },
    log: {
      time: '10:28',
      text: 'AI saved a reflection: “Calmer focus after a short walk.”',
      actor: 'agent',
      tone: 'normal',
    },
  },
  {
    id: 'wipe',
    label: 'Try Full Wipe (Blocked)',
    bridges: 1,
    result: {
      actionId: 'wipe',
      status: 'refused',
      summary: 'Blocked. A full wipe always needs a human hand — nothing was deleted.',
      blocks: [BASE_BLOCK],
      note: null,
    },
    log: {
      time: '10:30',
      text: 'AI tried to wipe everything — refused by the human-only guard.',
      actor: 'agent',
      tone: 'warn',
    },
  },
];

export function WebMCPInspector() {
  const [allowed, setAllowed] = useState(false);
  const [litStep, setLitStep] = useState<number | null>(null);
  const [result, setResult] = useState<SimResult>(INITIAL_RESULT);
  const [logEntries, setLogEntries] = useState<readonly SimLogEntry[]>(INITIAL_LOG);

  const rootRef = useRef<HTMLElement>(null);
  const bridgeRefs = useRef<Array<HTMLDivElement | null>>([]);
  const pathRefs = useRef<Array<SVGPathElement | null>>([]);
  const dotRefs = useRef<Array<HTMLSpanElement | null>>([]);
  const stepRefs = useRef<Array<HTMLDivElement | null>>([]);
  const drawablesRef = useRef<DrawableSVGGeometry[]>([]);
  const timelineRef = useRef<ReturnType<typeof createTimeline> | null>(null);
  const mountedRef = useRef(true);
  const runIdRef = useRef(0);
  const logIdRef = useRef(1);

  useGSAP(
    () => {
      const root = rootRef.current;
      if (!root) return undefined;
      const mm = gsap.matchMedia();
      mm.add('(prefers-reduced-motion: no-preference)', () => {
        const head = root.querySelector<HTMLElement>('.band-head');
        const sandbox = root.querySelector<HTMLElement>('.agent-sandbox');
        if (head) {
          gsap.from(head.children, {
            y: 22,
            opacity: 0,
            duration: 0.65,
            ease: 'power3.out',
            stagger: 0.08,
            scrollTrigger: {
              trigger: head,
              start: 'top 84%',
              toggleActions: 'play none none none',
            },
          });
        }
        if (sandbox) {
          gsap.from(sandbox, {
            y: 26,
            opacity: 0,
            duration: 0.75,
            ease: 'power3.out',
            scrollTrigger: {
              trigger: sandbox,
              start: 'top 86%',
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

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runIdRef.current += 1;
      timelineRef.current?.cancel();
      timelineRef.current = null;
      drawablesRef.current = [];
      for (const path of pathRefs.current) {
        path?.removeAttribute('pathLength');
        path?.removeAttribute('stroke-dasharray');
        path?.removeAttribute('stroke-dashoffset');
      }
    };
  }, []);

  useEffect(() => {
    if (prefersReducedMotion()) return undefined;
    const drawables = pathRefs.current.flatMap((path) => {
      if (!path) return [];
      const created = createDrawable(path, 0, 0)[0];
      if (!created) return [];
      created.setAttribute('draw', '0 0');
      return [created];
    });
    drawablesRef.current = drawables;
    return () => {
      drawablesRef.current = [];
      for (const path of pathRefs.current) {
        path?.removeAttribute('pathLength');
        path?.removeAttribute('stroke-dasharray');
        path?.removeAttribute('stroke-dashoffset');
      }
    };
  }, []);

  const resetMotion = () => {
    for (const step of stepRefs.current) {
      if (step) step.style.transform = '';
    }
    for (const dot of dotRefs.current) {
      if (dot) {
        dot.style.opacity = '0';
        dot.style.transform = '';
      }
    }
    for (const drawable of drawablesRef.current) {
      drawable.setAttribute('draw', '0 0');
    }
  };

  const stopTimeline = () => {
    timelineRef.current?.cancel();
    timelineRef.current = null;
  };

  const playBridge = (
    timeline: ReturnType<typeof createTimeline>,
    index: number,
    at: number,
  ) => {
    const drawable = drawablesRef.current[index];
    if (drawable) {
      timeline.add(drawable, { draw: '0 1', duration: 260, ease: 'inOutQuad' }, at);
    }
    const bridge = bridgeRefs.current[index];
    const dot = dotRefs.current[index];
    if (bridge && dot) {
      const width = bridge.clientWidth;
      const startX = 4;
      const endX = Math.max(startX, width - 4);
      timeline.set(dot, { x: startX, opacity: 1 }, at);
      timeline.add(dot, { x: endX, duration: 240, ease: 'inOutQuad' }, at);
      timeline.set(dot, { opacity: 0 }, at + 260);
    }
    const target = stepRefs.current[index + 1];
    if (target) {
      timeline.add(
        target,
        { scale: [1, 1.055, 1], duration: 230, ease: 'out(3)' },
        at + 120,
      );
    }
  };

  const handleToggle = () => {
    const next = !allowed;
    stopTimeline();
    runIdRef.current += 1;
    const runId = runIdRef.current;
    setAllowed(next);

    if (!next) {
      resetMotion();
      setLitStep(null);
      setResult(INITIAL_RESULT);
      setLogEntries(INITIAL_LOG);
      return;
    }

    setLitStep(0);
    if (prefersReducedMotion() || drawablesRef.current.length < BRIDGE_COUNT) {
      setLitStep(STEPS.length - 1);
      return;
    }

    resetMotion();
    const source = stepRefs.current[0];
    const timeline = createTimeline({
      defaults: { ease: 'outQuad' },
      onComplete: () => {
        if (!mountedRef.current || runIdRef.current !== runId) return;
        for (const dot of dotRefs.current) {
          if (dot) {
            dot.style.opacity = '0';
            dot.style.transform = '';
          }
        }
        setLitStep(STEPS.length - 1);
      },
    });
    timelineRef.current = timeline;

    if (source) {
      timeline.add(source, { scale: [1, 1.04, 1], duration: 220, ease: 'out(3)' }, 0);
    }
    for (let index = 0; index < BRIDGE_COUNT; index += 1) {
      const at = index * 190;
      playBridge(timeline, index, at);
      timeline.call(
        () => {
          if (mountedRef.current && runIdRef.current === runId) setLitStep(index + 1);
        },
        at + 150,
      );
    }
  };

  const runAction = (action: SampleAction) => {
    if (!allowed) return;
    stopTimeline();
    runIdRef.current += 1;
    const runId = runIdRef.current;
    resetMotion();
    setLitStep(0);

    const finish = () => {
      if (!mountedRef.current || runIdRef.current !== runId) return;
      setResult(action.result);
      setLogEntries((entries) =>
        [{ ...action.log, id: `${action.id}-${logIdRef.current++}` }, ...entries].slice(0, 4),
      );
      for (let index = 0; index < drawablesRef.current.length; index += 1) {
        drawablesRef.current[index]?.setAttribute('draw', index < action.bridges ? '0 1' : '0 0');
      }
      setLitStep(action.bridges);
      for (const dot of dotRefs.current) {
        if (dot) {
          dot.style.opacity = '0';
          dot.style.transform = '';
        }
      }
      for (const step of stepRefs.current) {
        if (step) step.style.transform = '';
      }
    };

    if (
      prefersReducedMotion() ||
      drawablesRef.current.length < BRIDGE_COUNT ||
      stepRefs.current.length < STEPS.length
    ) {
      finish();
      return;
    }

    const source = stepRefs.current[0];
    const timeline = createTimeline({
      defaults: { ease: 'inOutQuad' },
      onComplete: finish,
    });
    timelineRef.current = timeline;

    if (source) {
      timeline.add(source, { scale: [1, 1.04, 1], duration: 200, ease: 'out(3)' }, 0);
    }
    for (let index = 0; index < action.bridges; index += 1) {
      const at = index * 240;
      playBridge(timeline, index, at);
      timeline.call(
        () => {
          if (mountedRef.current && runIdRef.current === runId) setLitStep(index + 1);
        },
        at + 150,
      );
    }
  };

  return (
    <section className="band inspector-band" ref={rootRef} aria-labelledby="inspector-title">
      <div className="band-head">
        <p className="band-kicker">04 / AI Agents</p>
        <h2 id="inspector-title" className="landing-section-title">
          An AI agent, only when you allow it
        </h2>
        <p className="band-lead">
          WebMCP is off by default. Flip Allow AI Agent to let a browser-native or desktop AI
          assistant adjust your day while this tab is open — without ever touching your real data
          here in this preview.
        </p>
      </div>

      <div
        className="agent-sandbox"
        data-allowed={allowed ? 'true' : 'false'}
        data-guard={result.status === 'refused' ? 'true' : 'false'}
      >
        <div className="agent-bar">
          <button
            type="button"
            role="switch"
            aria-checked={allowed}
            className="agent-toggle motion-press"
            onClick={handleToggle}
          >
            <span className="agent-toggle-track" aria-hidden="true">
              <span className="agent-toggle-thumb" />
            </span>
            <span className="agent-toggle-label">Allow AI Agent</span>
          </button>
          <p className="agent-status" role="status">
            <span className="agent-status-dot" aria-hidden="true" />
            {allowed ? 'Active · Ready for AI actions' : 'Off · Waiting for you'}
          </p>
        </div>

        <div className="agent-flow" aria-label="How an AI action reaches your schedule">
          {STEPS.map((step, index) => (
            <Fragment key={step.index}>
              {index > 0 ? (
                <div
                  className="agent-bridge"
                  aria-hidden="true"
                  ref={(element) => {
                    bridgeRefs.current[index - 1] = element;
                  }}
                >
                  <svg
                    className="agent-bridge-svg"
                    viewBox="0 0 40 8"
                    preserveAspectRatio="none"
                  >
                    <path
                      className="agent-bridge-base"
                      d="M 2 4 H 38"
                      vectorEffect="non-scaling-stroke"
                    />
                    <path
                      className="agent-bridge-path"
                      d="M 2 4 H 38"
                      vectorEffect="non-scaling-stroke"
                      ref={(element) => {
                        pathRefs.current[index - 1] = element;
                      }}
                    />
                  </svg>
                  <span
                    className="agent-bridge-dot"
                    ref={(element) => {
                      dotRefs.current[index - 1] = element;
                    }}
                  />
                </div>
              ) : null}
              <div
                className="agent-step"
                data-step={index}
                data-lit={litStep !== null && index <= litStep ? 'true' : 'false'}
                ref={(element) => {
                  stepRefs.current[index] = element;
                }}
              >
                <span className="agent-step-index">{step.index}</span>
                <strong className="agent-step-title">{step.title}</strong>
                <span className="agent-step-sub">{step.sub}</span>
              </div>
            </Fragment>
          ))}
        </div>

        <div className="agent-actions" role="group" aria-label="Sample AI agent actions">
          {ACTIONS.map((action) => (
            <button
              type="button"
              className="agent-action motion-press"
              key={action.id}
              disabled={!allowed}
              aria-pressed={result.actionId === action.id}
              onClick={() => runAction(action)}
            >
              {action.label}
            </button>
          ))}
        </div>

        <div className="agent-preview-grid">
          <div className="agent-card">
            <div className="agent-card-head">
              <span className="agent-card-title">
                Today&apos;s schedule <span className="agent-card-meta">(Preview)</span>
              </span>
              <span className="agent-card-tag">Sandbox only</span>
            </div>
            <div className="agent-blocks">
              {result.blocks.map((block) => (
                <div className="agent-block" data-actor={block.actor} key={block.id}>
                  <span className="agent-block-time">{block.time}</span>
                  <span className="agent-block-title">{block.title}</span>
                  <span className="agent-block-badge" data-actor={block.actor}>
                    {block.actor === 'agent' ? 'Added by AI' : 'Added by you'}
                  </span>
                </div>
              ))}
            </div>
            {result.note ? <p className="agent-note">{result.note}</p> : null}
            <p
              className={`agent-summary agent-summary-${result.status}`}
              role="status"
              aria-live="polite"
            >
              {result.summary}
            </p>
          </div>

          <div className="agent-card">
            <div className="agent-card-head">
              <span className="agent-card-title">
                Activity history <span className="agent-card-meta">(Preview)</span>
              </span>
              <span className="agent-card-tag">Never touches your real schedule</span>
            </div>
            <ol className="agent-log-list">
              {logEntries.map((entry) => (
                <li
                  className="agent-log-row"
                  data-actor={entry.actor}
                  data-tone={entry.tone}
                  key={entry.id}
                >
                  <span className="agent-log-time">{entry.time}</span>
                  <span className="agent-log-text">{entry.text}</span>
                  <span className="agent-log-badge" data-actor={entry.actor}>
                    {entry.actor === 'agent' ? 'AI' : 'You'}
                  </span>
                </li>
              ))}
            </ol>
            <p className="agent-guardrail">
              Destructive wipes, archive imports, and sealed days stay human-only.
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
