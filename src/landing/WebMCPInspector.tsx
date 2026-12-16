import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { createDrawable, createTimeline, stagger, type DrawableSVGGeometry } from 'animejs';
import { prefersReducedMotion, useGSAP, gsap } from './motion';

type NodeId = 'harness' | 'relay' | 'tab' | 'worker';
type EdgeId = 'ab' | 'bc' | 'cd';
type FlowId = 'schedule' | 'slip' | 'audit' | 'guard';

interface Point {
  readonly x: number;
  readonly y: number;
}

const NODE_POINTS: Record<NodeId, Point> = {
  harness: { x: 140, y: 210 },
  relay: { x: 450, y: 88 },
  tab: { x: 760, y: 210 },
  worker: { x: 450, y: 338 },
};

const EDGES: Record<EdgeId, { readonly d: string; readonly from: NodeId; readonly to: NodeId }> = {
  ab: { d: 'M 140 210 L 450 88', from: 'harness', to: 'relay' },
  bc: { d: 'M 450 88 L 760 210', from: 'relay', to: 'tab' },
  cd: { d: 'M 760 210 L 450 338', from: 'tab', to: 'worker' },
};

const EDGE_IDS: readonly EdgeId[] = ['ab', 'bc', 'cd'];

const TOPO_NODES: readonly {
  readonly id: NodeId;
  readonly index: string;
  readonly title: string;
  readonly sub: string;
}[] = [
  { id: 'harness', index: '01', title: 'MCP Harness', sub: 'Claude / OpenCode' },
  { id: 'relay', index: '02', title: 'WebMCP Local Relay', sub: ':9333 · 127.0.0.1' },
  { id: 'tab', index: '03', title: 'Active Tab', sub: 'Opt-In Bridge / Native WebMCP' },
  { id: 'worker', index: '04', title: 'Data Worker + Log', sub: 'IndexedDB → SQLite replay' },
];

const NODE_CSS_VARS: Record<NodeId, CSSProperties> = {
  harness: { '--node-x': '15.6%', '--node-y': '48.8%' } as CSSProperties,
  relay: { '--node-x': '50%', '--node-y': '20.5%' } as CSSProperties,
  tab: { '--node-x': '84.4%', '--node-y': '48.8%' } as CSSProperties,
  worker: { '--node-x': '50%', '--node-y': '78.6%' } as CSSProperties,
};

interface Leg {
  readonly edge: EdgeId;
  readonly from: NodeId;
  readonly to: NodeId;
}

interface Flow {
  readonly id: FlowId;
  readonly index: string;
  readonly label: string;
  readonly tool: string;
  readonly summary: string;
  readonly request: string;
  readonly response: string;
  readonly guarantee: string;
  readonly badge: string;
  readonly badgeTone: 'agent' | 'refused';
  readonly requestLegs: readonly Leg[];
  readonly responseLegs: readonly Leg[];
}

const REQUEST_PATH: readonly Leg[] = [
  { edge: 'ab', from: 'harness', to: 'relay' },
  { edge: 'bc', from: 'relay', to: 'tab' },
  { edge: 'cd', from: 'tab', to: 'worker' },
];

const RESPONSE_PATH: readonly Leg[] = [
  { edge: 'cd', from: 'worker', to: 'tab' },
  { edge: 'bc', from: 'tab', to: 'relay' },
  { edge: 'ab', from: 'relay', to: 'harness' },
];

const GUARD_REQUEST: readonly Leg[] = [
  { edge: 'ab', from: 'harness', to: 'relay' },
  { edge: 'bc', from: 'relay', to: 'tab' },
];

const GUARD_RESPONSE: readonly Leg[] = [
  { edge: 'bc', from: 'tab', to: 'relay' },
  { edge: 'ab', from: 'relay', to: 'harness' },
];

const FLOWS: readonly Flow[] = [
  {
    id: 'schedule',
    index: '01',
    label: 'Schedule Focus',
    tool: 'schedule_focus',
    summary:
      'The harness asks the local relay to reserve 09:00–11:00 for deep work. The active tab validates the call, commits a block.created event to IndexedDB, and the worker replays it into SQLite.',
    request: `{
  "tool": "schedule_focus",
  "args": {
    "title": "Deep work",
    "start": "09:00",
    "end": "11:00"
  }
}`,
    response: `{
  "ok": true,
  "actor": "agent",
  "event": "block.created",
  "seq": 128,
  "block": { "id": "blk_09", "start": "09:00", "end": "11:00" }
}`,
    guarantee:
      'Attributed write — the event log records actor: \'agent\' for every agent call.',
    badge: "actor: 'agent'",
    badgeTone: 'agent',
    requestLegs: REQUEST_PATH,
    responseLegs: RESPONSE_PATH,
  },
  {
    id: 'slip',
    index: '02',
    label: 'Resolve Slip',
    tool: 'reschedule_block',
    summary:
      'A planned block slipped. The agent asks to move it to the next open hour; the bridge checks the day plan, writes a reschedule event, and returns the updated timeline.',
    request: `{
  "tool": "reschedule_block",
  "args": {
    "blockId": "blk_07",
    "reason": "slipped",
    "moveTo": "14:00"
  }
}`,
    response: `{
  "ok": true,
  "actor": "agent",
  "event": "block.rescheduled",
  "seq": 129,
  "from": "11:00",
  "to": "14:00",
  "backlogUntouched": true
}`,
    guarantee:
      'No silent overwrite — the change lands in the log with its cause and stays reversible.',
    badge: "actor: 'agent'",
    badgeTone: 'agent',
    requestLegs: REQUEST_PATH,
    responseLegs: RESPONSE_PATH,
  },
  {
    id: 'audit',
    index: '03',
    label: 'Audit Agent Actor',
    tool: 'read_event_log',
    summary:
      'The agent reads the event log to see what it changed. Every row carries an actor, so human and agent edits stay distinguishable in the same record.',
    request: `{
  "tool": "read_event_log",
  "args": {
    "filter": { "actor": "agent" },
    "limit": 3
  }
}`,
    response: `{
  "ok": true,
  "events": [
    { "seq": 128, "kind": "block.created", "actor": "agent" },
    { "seq": 129, "kind": "block.rescheduled", "actor": "agent" },
    { "seq": 130, "kind": "note.saved", "actor": "human" }
  ]
}`,
    guarantee: 'Actor is part of the record, not a decorative UI label.',
    badge: "actor: 'agent' | 'human'",
    badgeTone: 'agent',
    requestLegs: REQUEST_PATH,
    responseLegs: RESPONSE_PATH,
  },
  {
    id: 'guard',
    index: '04',
    label: 'Human-Only Guard (wipe / seal)',
    tool: 'wipe_all_data',
    summary:
      'Destructive calls like wiping storage or sealing a day are refused for agents. The bridge stops the request before it reaches the data worker and returns a typed refusal.',
    request: `{
  "tool": "wipe_all_data",
  "args": { "confirm": "wipe" }
}`,
    response: `{
  "ok": false,
  "code": "HUMAN_ONLY_GUARD",
  "actor": "agent",
  "refused": ["wipe", "seal"],
  "message": "Wipe and seal require a human gesture in the tab."
}`,
    guarantee:
      'Human-only guard — wipe and seal are refused before the data worker is reached.',
    badge: 'REFUSED · human-only',
    badgeTone: 'refused',
    requestLegs: GUARD_REQUEST,
    responseLegs: GUARD_RESPONSE,
  },
];

function edgesOf(legs: readonly Leg[]): string[] {
  return legs.map((leg) => leg.edge);
}

function CodeBlock({ source }: { readonly source: string }) {
  return (
    <pre className="inspector-code">
      <code>
        {source.split('\n').map((line, lineIndex) => (
          <span className="code-line" key={lineIndex}>
            <span className="code-line-no">{String(lineIndex + 1).padStart(2, '0')}</span>
            <span className="code-line-text">
              {line
                .split(/("(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?|\b(?:true|false|null)\b)/g)
                .map((part, partIndex) => {
                  if (!part) return null;
                  if (part.startsWith('"')) {
                    const rest = line.slice(line.indexOf(part) + part.length);
                    const isKey = /^\s*:/.test(rest);
                    return (
                      <span className={isKey ? 'tok-key' : 'tok-str'} key={partIndex}>
                        {part}
                      </span>
                    );
                  }
                  if (/^(true|false|null)$/.test(part) || /^-?\d/.test(part)) {
                    return (
                      <span className="tok-num" key={partIndex}>
                        {part}
                      </span>
                    );
                  }
                  return <span key={partIndex}>{part}</span>;
                })}
            </span>
          </span>
        ))}
      </code>
    </pre>
  );
}

export function WebMCPInspector() {
  const [activeId, setActiveId] = useState<FlowId>('schedule');
  const [entered, setEntered] = useState(false);
  const rootRef = useRef<HTMLElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const packetLayerRef = useRef<SVGGElement>(null);
  const nodeRefs = useRef<Record<NodeId, HTMLDivElement | null>>({
    harness: null,
    relay: null,
    tab: null,
    worker: null,
  });

  const activeFlow = FLOWS.find((flow) => flow.id === activeId) ?? FLOWS[0]!;

  useGSAP(
    () => {
      const root = rootRef.current;
      if (!root) return undefined;
      const mm = gsap.matchMedia();
      mm.add('(prefers-reduced-motion: no-preference)', () => {
        const stage = root.querySelector<HTMLElement>('.inspector-stage');
        const head = root.querySelector<HTMLElement>('.band-head');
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
        if (stage) {
          gsap.from(stage, {
            y: 26,
            opacity: 0,
            duration: 0.75,
            ease: 'power3.out',
            scrollTrigger: {
              trigger: stage,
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
    const stage = stageRef.current;
    if (!stage || typeof IntersectionObserver === 'undefined') {
      setEntered(true);
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setEntered(true);
          observer.disconnect();
        }
      },
      { threshold: 0.2 },
    );
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const stage = stageRef.current;
    const packetLayer = packetLayerRef.current;
    if (!stage || !packetLayer) return undefined;

    const requestPaths = {
      ab: stage.querySelector<SVGPathElement>('.topo-route-request[data-edge="ab"]'),
      bc: stage.querySelector<SVGPathElement>('.topo-route-request[data-edge="bc"]'),
      cd: stage.querySelector<SVGPathElement>('.topo-route-request[data-edge="cd"]'),
    };
    const responsePaths = {
      ab: stage.querySelector<SVGPathElement>('.topo-route-response[data-edge="ab"]'),
      bc: stage.querySelector<SVGPathElement>('.topo-route-response[data-edge="bc"]'),
      cd: stage.querySelector<SVGPathElement>('.topo-route-response[data-edge="cd"]'),
    };

    EDGE_IDS.forEach((edge) => {
      requestPaths[edge]?.setAttribute('draw', '0 0');
      responsePaths[edge]?.setAttribute('draw', '1 1');
    });

    const reduce = prefersReducedMotion();
    if (!entered || reduce) {
      activeFlow.requestLegs.forEach((leg) => {
        requestPaths[leg.edge]?.setAttribute('draw', '0 1');
      });
      activeFlow.responseLegs.forEach((leg) => {
        responsePaths[leg.edge]?.setAttribute('draw', '0 1');
      });
      Object.values(nodeRefs.current).forEach((node) => {
        if (node) node.style.transform = '';
      });
      return undefined;
    }

    const requestMap = new Map<EdgeId, DrawableSVGGeometry>();
    const responseMap = new Map<EdgeId, DrawableSVGGeometry>();
    EDGE_IDS.forEach((edge) => {
      const requestEl = requestPaths[edge];
      const responseEl = responsePaths[edge];
      if (requestEl) {
        const [drawable] = createDrawable(requestEl);
        if (drawable) requestMap.set(edge, drawable);
      }
      if (responseEl) {
        const [drawable] = createDrawable(responseEl);
        if (drawable) responseMap.set(edge, drawable);
      }
    });

    requestMap.forEach((drawable) => drawable.setAttribute('draw', '0 0'));
    responseMap.forEach((drawable) => drawable.setAttribute('draw', '1 1'));

    const timeline = createTimeline({ defaults: { ease: 'inOutSine' } });
    const packets: SVGCircleElement[] = [];
    const nodeButtons = Object.values(nodeRefs.current).filter(
      (node): node is HTMLDivElement => node !== null,
    );

    const addPacket = (kind: 'request' | 'response' | 'guard', from: Point, to: Point, at: number, duration: number) => {
      const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      circle.setAttribute('class', `topo-packet topo-packet-${kind}`);
      circle.setAttribute('r', '5');
      circle.setAttribute('cx', String(from.x));
      circle.setAttribute('cy', String(from.y));
      packetLayer.appendChild(circle);
      packets.push(circle);
      timeline.add(circle, { cx: to.x, cy: to.y, duration, ease: 'inOutSine' }, at);
      timeline.call(() => {
        circle.remove();
      }, at + duration + 30);
    };

    if (nodeButtons.length > 0) {
      timeline.add(
        nodeButtons,
        {
          scale: [1, 1.035, 1],
          duration: 260,
          delay: stagger(55),
          ease: 'out(3)',
        },
        0,
      );
    }

    let cursor = 220;
    activeFlow.requestLegs.forEach((leg) => {
      const from = NODE_POINTS[leg.from];
      const to = NODE_POINTS[leg.to];
      addPacket('request', from, to, cursor, 340);
      const drawable = requestMap.get(leg.edge);
      if (drawable) {
        timeline.add(drawable, { draw: ['0 0', '0 1'], duration: 360, ease: 'inOutSine' }, cursor);
      }
      const target = nodeRefs.current[leg.to];
      if (target) {
        timeline.add(
          target,
          { scale: [1, 1.065, 1], duration: 250, ease: 'out(3)' },
          cursor + 250,
        );
      }
      cursor += 310;
    });

    if (activeFlow.id === 'guard') {
      const tabNode = nodeRefs.current.tab;
      if (tabNode) {
        timeline.add(
          tabNode,
          { scale: [1, 1.09, 1.02, 1], duration: 420, ease: 'out(3)' },
          cursor,
        );
      }
      cursor += 240;
    } else {
      cursor += 80;
    }

    activeFlow.responseLegs.forEach((leg) => {
      const from = NODE_POINTS[leg.from];
      const to = NODE_POINTS[leg.to];
      const kind = activeFlow.id === 'guard' ? 'guard' : 'response';
      addPacket(kind, from, to, cursor, 320);
      const drawable = responseMap.get(leg.edge);
      if (drawable) {
        timeline.add(drawable, { draw: ['1 1', '0 1'], duration: 340, ease: 'inOutSine' }, cursor);
      }
      const target = nodeRefs.current[leg.to];
      if (target) {
        timeline.add(
          target,
          { scale: [1, 1.05, 1], duration: 230, ease: 'out(3)' },
          cursor + 230,
        );
      }
      cursor += 290;
    });

    return () => {
      timeline.revert();
      packets.forEach((packet) => packet.remove());
      Object.values(nodeRefs.current).forEach((node) => {
        if (node) node.style.transform = '';
      });
    };
  }, [activeFlow, entered]);

  const requestEdges = edgesOf(activeFlow.requestLegs);
  const responseEdges = edgesOf(activeFlow.responseLegs);

  return (
    <section className="band inspector-band" ref={rootRef} aria-labelledby="inspector-title">
      <div className="band-head">
        <p className="band-kicker">04 / Local agents</p>
        <h2 id="inspector-title" className="landing-section-title">
          Local agents, mapped to the wire
        </h2>
        <p className="band-lead">
          Optional WebMCP access stays on this machine: a harness talks to a local relay on
          127.0.0.1:9333, which forwards calls through the opt-in bridge in this tab to the data
          worker. Choose a flow to trace it.
        </p>
      </div>

      <div className="flow-tabs" role="group" aria-label="WebMCP scenarios">
        {FLOWS.map((flow) => (
          <button
            className="flow-tab"
            key={flow.id}
            type="button"
            aria-pressed={flow.id === activeFlow.id}
            onClick={() => setActiveId(flow.id)}
          >
            <span className="flow-tab-index">{flow.index}</span>
            <span className="flow-tab-label">{flow.label}</span>
          </button>
        ))}
      </div>

      <div className="inspector-layout">
        <figure className="inspector-diagram">
          <div
            className="inspector-stage"
            ref={stageRef}
            data-guard={activeFlow.id === 'guard' ? 'true' : 'false'}
          >
            <span className="inspector-stamp" aria-hidden="true">
              Simulated · no network
            </span>
            <span className="inspector-machine-tag" aria-hidden="true">
              Local machine · 127.0.0.1
            </span>
            {activeFlow.id === 'guard' ? (
              <span className="topo-guard-chip">Human-only guard stop</span>
            ) : null}
            <svg
              className="topo-svg"
              viewBox="0 0 900 430"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <g className="topo-wires">
                {EDGE_IDS.map((edge) => (
                  <path
                    className="topo-wire-base"
                    key={edge}
                    d={EDGES[edge].d}
                    vectorEffect="non-scaling-stroke"
                  />
                ))}
              </g>
              <g className="topo-routes">
                {EDGE_IDS.map((edge) => (
                  <path
                    className={`topo-route topo-route-request ${
                      requestEdges.includes(edge) ? 'is-active' : ''
                    }`}
                    data-edge={edge}
                    key={`request-${edge}`}
                    d={EDGES[edge].d}
                    vectorEffect="non-scaling-stroke"
                  />
                ))}
                {EDGE_IDS.map((edge) => (
                  <path
                    className={`topo-route topo-route-response ${
                      responseEdges.includes(edge) ? 'is-active' : ''
                    }`}
                    data-edge={edge}
                    key={`response-${edge}`}
                    d={EDGES[edge].d}
                    vectorEffect="non-scaling-stroke"
                  />
                ))}
              </g>
              <g className="topo-packets" ref={packetLayerRef} />
            </svg>

            {TOPO_NODES.map((node) => (
              <div
                className="topo-node"
                data-node={node.id}
                key={node.id}
                ref={(element) => {
                  nodeRefs.current[node.id] = element;
                }}
                style={NODE_CSS_VARS[node.id]}
              >
                <span className="topo-node-index">{node.index}</span>
                <strong className="topo-node-title">{node.title}</strong>
                <span className="topo-node-sub">{node.sub}</span>
              </div>
            ))}
          </div>
          <figcaption className="inspector-caption">
            <span className="inspector-caption-index">{activeFlow.index}</span>
            <p aria-live="polite">{activeFlow.summary}</p>
          </figcaption>
        </figure>

        <aside className="inspector-console" aria-label="Simulated tool calls">
          <div className="console-head">
            <span className="console-tool">
              <span className="console-tool-dot" aria-hidden="true" />
              tool · {activeFlow.tool}
            </span>
            <span className={`console-badge console-badge-${activeFlow.badgeTone}`}>
              {activeFlow.badge}
            </span>
          </div>
          <div className="console-block">
            <span className="console-label">Simulated call</span>
            <CodeBlock source={activeFlow.request} />
          </div>
          <div className="console-block">
            <span className="console-label">Simulated response</span>
            <CodeBlock source={activeFlow.response} />
          </div>
          <p className={`console-guarantee console-guarantee-${activeFlow.badgeTone}`}>
            <span className="guarantee-dot" aria-hidden="true" />
            {activeFlow.guarantee}
          </p>
        </aside>
      </div>
    </section>
  );
}
