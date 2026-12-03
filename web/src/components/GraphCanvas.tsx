import cytoscape, { type Core, type EventObject, type NodeSingular } from 'cytoscape';
import fcose from 'cytoscape-fcose';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { download, fmt, plural } from '../lib/format';
import { blastElements, overviewElements, type GraphIndex } from '../lib/graph';
import type { Impact, Repo } from '../lib/types';
import { SAMPLES } from './AddRepoDialog';
import { BackIcon, FitIcon, ImageIcon, PlusIcon, RefreshIcon } from './icons';

cytoscape.use(fcose);

type CanvasState = 'loading-repos' | 'no-repos' | 'pick' | 'failed' | 'analyzing' | 'loading-graph' | 'ready';

interface Props {
  state: CanvasState;
  repo: Repo | undefined;
  ix: GraphIndex | null;
  impact: Impact | null;
  busy: boolean;
  focus: { id: string; n: number } | null;
  demo: boolean;
  onDetonate: (id: string) => void;
  onClear: () => void;
  onAdd: (url?: string) => void;
  onRetry: () => void;
}

const LIMITS = [150, 300, 800, 0];
const RING_VARS = ['--blast', '--hop1', '--hop2', '--hop3', '--hop4'];

interface Ring { level: number; r: number; color: string; label: boolean }
interface Overlay { cx: number; cy: number; rings: Ring[]; key: string }

function css(name: string) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function stylesheet(): cytoscape.StylesheetJson {
  const c = (v: string) => css(v);
  return [
    { selector: 'node', style: {
      'background-color': c('--node'), width: 'data(size)', height: 'data(size)',
      label: 'data(label)', color: c('--muted'), 'font-family': 'IBM Plex Mono, monospace', 'font-size': 10,
      'text-valign': 'bottom', 'text-margin-y': 4, 'min-zoomed-font-size': 9,
      'text-outline-color': c('--canvas'), 'text-outline-width': 2, 'border-width': 0,
      'transition-property': 'opacity', 'transition-duration': 150,
    } },
    { selector: 'node[kind="class"]', style: { 'background-color': c('--class'), shape: 'round-rectangle' } },
    { selector: 'node[kind="test"]', style: { 'background-color': c('--test') } },
    { selector: 'node[kind="api_endpoint"]', style: { 'background-color': c('--endpoint'), shape: 'round-diamond' } },
    { selector: 'edge', style: {
      width: 1, 'line-color': c('--line'), opacity: 0.55, 'curve-style': 'haystack', 'haystack-radius': 0,
    } },
    { selector: 'edge[kind="TESTS"]', style: { 'line-color': c('--test'), opacity: 0.25 } },
    { selector: 'edge[kind="EXPOSES"]', style: { 'line-color': c('--endpoint'), opacity: 0.35 } },

    /* blast mode */
    { selector: '.origin', style: {
      'background-color': c('--blast'), width: 30, height: 30, 'border-width': 6,
      'border-color': c('--blast'), 'border-opacity': 0.25, color: c('--text'),
      'font-size': 13, 'font-weight': 600, 'min-zoomed-font-size': 0, 'z-index': 10,
    } },
    ...[1, 2, 3, 4].map((h) => ({
      selector: `.hop${h}`,
      style: {
        'background-color': c(RING_VARS[h]), width: 18 - h * 2, height: 18 - h * 2,
        'min-zoomed-font-size': h === 1 ? 0 : 15, color: h === 1 ? c('--text') : c('--muted'),
      },
    })),
    { selector: '.hop[kind="test"]', style: { 'background-color': c('--test') } },
    { selector: '.hop[kind="api_endpoint"]', style: { 'background-color': c('--endpoint') } },
    { selector: 'edge.blastedge', style: { 'line-color': c('--hop2'), opacity: 0.28 } },

    /* interaction */
    { selector: '.faded', style: { opacity: 0.12 } },
    { selector: 'node.focus', style: {
      'border-width': 3, 'border-color': c('--text'), 'border-opacity': 1, 'min-zoomed-font-size': 0, color: c('--text'), 'z-index': 20,
    } },
    { selector: 'node:active', style: { 'overlay-opacity': 0 } },
  ] as cytoscape.StylesheetJson;
}

export function GraphCanvas(props: Props) {
  const { state, repo, ix, impact, busy, focus, demo, onDetonate, onClear, onAdd, onRetry } = props;
  const host = useRef<HTMLDivElement>(null);
  const cyRef = useRef<Core | null>(null);
  const [limit, setLimit] = useState(300);
  const [hover, setHover] = useState<string | null>(null);
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const [laying, setLaying] = useState(false);
  const [shown, setShown] = useState({ shown: 0, total: 0 });
  const ringModel = useRef<{ center: string; rings: { level: number; r: number }[]; key: string } | null>(null);
  const handlers = useRef({ onDetonate });
  handlers.current = { onDetonate };

  /* create cytoscape once */
  useLayoutEffect(() => {
    const cy = cytoscape({
      container: host.current!, style: stylesheet(), minZoom: 0.05, maxZoom: 4,
      hideEdgesOnViewport: true, textureOnViewport: false, boxSelectionEnabled: false,
    });
    cyRef.current = cy;
    cy.on('tap', 'node', (e: EventObject) => handlers.current.onDetonate((e.target as NodeSingular).id()));
    cy.on('mouseover', 'node', (e: EventObject) => {
      const n = e.target as NodeSingular;
      setHover(n.id());
      if (!cy.container()?.classList.contains('blast')) {
        cy.elements().addClass('faded');
        n.closedNeighborhood().removeClass('faded');
      }
      host.current!.style.cursor = 'pointer';
    });
    cy.on('mouseout', 'node', () => {
      setHover(null);
      cy.elements().removeClass('faded');
      host.current!.style.cursor = '';
    });
    const sync = () => {
      const m = ringModel.current;
      if (!m) return setOverlay(null);
      const o = cy.getElementById(m.center);
      if (o.empty()) return setOverlay(null);
      const p = o.renderedPosition();
      const z = cy.zoom();
      let lastLabeled = -Infinity;
      const rings = m.rings.map((r) => {
        const rr = r.r * z;
        const label = rr > 36 && rr - lastLabeled >= 22;   // never stack labels on crowded bands
        if (label) lastLabeled = rr;
        return { level: r.level, r: rr, color: css(RING_VARS[Math.min(r.level, 4)]), label };
      });
      setOverlay({ cx: p.x, cy: p.y, key: m.key, rings });
    };
    let raf = 0;
    cy.on('viewport resize', () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(sync); });
    (cy as unknown as { _sync: () => void })._sync = sync;
    return () => { cancelAnimationFrame(raf); cy.destroy(); cyRef.current = null; };
  }, []);

  const fit = useCallback(() => cyRef.current?.animate({ fit: { eles: cyRef.current.elements(), padding: 48 } }, { duration: 250 }), []);

  /* draw overview or blast */
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy) return;
    const container = cy.container()!;
    if (!ix || state !== 'ready') {
      cy.elements().remove();
      ringModel.current = null;
      setOverlay(null);
      return;
    }
    setLaying(true);
    // let the "laying out" state paint before the synchronous layout runs
    const t = setTimeout(() => {
      cy.batch(() => {
        cy.elements().remove();
        if (impact) {
          const b = blastElements(ix, impact);
          cy.add(b.elements);
          setShown({ shown: b.shown, total: b.total });
          container.classList.add('blast');
          cy.layout({ name: 'preset', fit: false } as cytoscape.LayoutOptions).run();
          const rings = b.rings;
          ringModel.current = { center: impact.target, rings, key: impact.target };
        } else {
          const els = overviewElements(ix, limit);
          cy.add(els);
          setShown({ shown: cy.nodes().length, total: ix.symbols.length });
          container.classList.remove('blast');
          ringModel.current = null;
          const n = cy.nodes().length;
          cy.layout({
            name: 'fcose', quality: n > 700 ? 'draft' : 'default', randomize: true, animate: false, fit: false,
            nodeRepulsion: () => 7000, idealEdgeLength: () => 70, nodeSeparation: 90, packComponents: true,
            numIter: n > 700 ? 1200 : 2500,
          } as cytoscape.LayoutOptions).run();
        }
      });
      cy.fit(cy.elements(), 48);
      if (cy.zoom() > 1.25) {           // tiny graphs: don't blow three nodes up to poster size
        cy.zoom(1.25);
        cy.center();
      }
      (cy as unknown as { _sync: () => void })._sync();
      setLaying(false);
    }, 30);
    return () => clearTimeout(t);
  }, [ix, impact, limit, state]);

  /* focus a node from the panel */
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy || !focus) return;
    const n = cy.getElementById(focus.id);
    if (n.empty()) return;
    cy.nodes('.focus').removeClass('focus');
    n.addClass('focus');
    cy.animate({ center: { eles: n }, zoom: Math.max(cy.zoom(), 1.3) }, { duration: 300 });
    const t = setTimeout(() => n.removeClass('focus'), 2600);
    return () => clearTimeout(t);
  }, [focus]);

  function exportPng() {
    const cy = cyRef.current;
    if (!cy) return;
    const blob = cy.png({ output: 'blob', full: true, scale: 2, bg: css('--canvas') }) as unknown as Blob;
    const base = (impact ? impact.target : repo?.name ?? 'graph').replace(/[^a-z0-9_.-]/gi, '_');
    download(`${base}-blastradius.png`, blob);
  }

  const hovered = hover && ix ? ix.nodes.get(hover) : null;

  return (
    <section className="canvas" aria-label="Dependency graph">
      <div ref={host} className="cy" style={{ visibility: state === 'ready' ? 'visible' : 'hidden' }} />

      {overlay && state === 'ready' && impact && (
        <svg className="rings" aria-hidden="true">
          <g key={overlay.key} className="anim" style={{ transformOrigin: `${overlay.cx}px ${overlay.cy}px` }}>
            {overlay.rings.map((r) => (
              <g key={r.level}>
                <circle cx={overlay.cx} cy={overlay.cy} r={r.r} stroke={r.color} strokeOpacity={0.45}
                  strokeDasharray={r.level > 1 ? '2 5' : undefined} />
                {r.label && (
                  <text x={overlay.cx + r.r * 0.5 + 6} y={overlay.cy - r.r * 0.866 - 4} textAnchor="start" fill={r.color}>
                    {r.level === 1 ? '1 hop' : `${r.level} hops`}
                  </text>
                )}
              </g>
            ))}
          </g>
        </svg>
      )}

      {state === 'ready' && (
        <>
          <div className="canvas-bar">
            {impact ? (
              <>
                <button className="chip" onClick={onClear}><BackIcon /> All symbols</button>
                <span className="chip">
                  {shown.shown < shown.total
                    ? `Showing the nearest ${fmt(shown.shown)} of ${fmt(shown.total)} affected symbols`
                    : plural(shown.total - 1, 'affected symbol')}
                </span>
              </>
            ) : (
              <label className="chip">
                <span className="muted">Show</span>
                <select value={limit} onChange={(e) => setLimit(Number(e.target.value))} aria-label="How many symbols to draw">
                  {LIMITS.map((l) => (
                    <option key={l} value={l} disabled={l > 0 && l >= (ix?.symbols.length ?? 0) * 2}>
                      {l === 0 ? `all ${fmt(ix?.symbols.length ?? 0)} symbols` : `${l} most connected`}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <span className="spacer" />
          </div>

          <div className="canvas-tools">
            <button className="icon-btn" onClick={fit} aria-label="Fit graph to screen" title="Fit to screen"><FitIcon /></button>
            <button className="icon-btn" onClick={exportPng} aria-label="Download graph as PNG" title="Download PNG"><ImageIcon /></button>
          </div>

          <div className="legend" aria-label="Legend">
            {impact ? (
              <>
                <span><i className="dot" style={{ background: 'var(--blast)' }} /> Your change</span>
                <span><i className="dot" style={{ background: 'var(--hop1)' }} /> 1 hop</span>
                <span><i className="dot" style={{ background: 'var(--hop2)' }} /> 2 hops</span>
                <span><i className="dot" style={{ background: 'var(--hop3)' }} /> 3 hops</span>
                <span><i className="dot" style={{ background: 'var(--hop4)' }} /> 4 or more</span>
                <span><i className="dot" style={{ background: 'var(--test)' }} /> Test</span>
                <span><i className="dot" style={{ background: 'var(--endpoint)' }} /> Endpoint</span>
              </>
            ) : (
              <>
                <span><i className="dot" style={{ background: 'var(--node)' }} /> Function</span>
                <span><i className="dot" style={{ background: 'var(--class)' }} /> Class</span>
                <span><i className="dot" style={{ background: 'var(--test)' }} /> Test</span>
                <span><i className="dot" style={{ background: 'var(--endpoint)' }} /> Endpoint</span>
                <span className="muted">Click any symbol to see its blast radius</span>
              </>
            )}
          </div>

          {hovered && (
            <div className="hover-card" role="status">
              <span className="mono">{hovered.id}</span> <span className="muted">in {hovered.file}:{hovered.line}</span>
            </div>
          )}
        </>
      )}

      {(busy || laying) && state === 'ready' && (
        <div className="busy" aria-live="polite"><div><span className="spinner" /> {busy ? 'Tracing callers' : 'Laying out the graph'}</div></div>
      )}

      {state !== 'ready' && (
        <div className="canvas-empty">
          <EmptyState state={state} repo={repo} demo={demo} onAdd={onAdd} onRetry={onRetry} />
        </div>
      )}
    </section>
  );
}

function EmptyState({ state, repo, demo, onAdd, onRetry }: {
  state: CanvasState; repo: Repo | undefined; demo: boolean; onAdd: (url?: string) => void; onRetry: () => void;
}) {
  switch (state) {
    case 'loading-repos':
    case 'loading-graph':
      return <div className="status-line"><span className="spinner" /> {state === 'loading-graph' ? 'Loading the graph' : 'Loading your workspace'}</div>;
    case 'no-repos':
      return (
        <div>
          <h2>Map your first repository</h2>
          <p>Paste a public GitHub address, or start with a well-known Python project.</p>
          {!demo && (
            <>
              <button className="btn btn-primary" onClick={() => onAdd()}><PlusIcon /> Add repository</button>
              <div className="samples">
                {SAMPLES.map((s) => <button key={s.url} className="btn btn-sm" onClick={() => onAdd(s.url)}>{s.label}</button>)}
              </div>
            </>
          )}
        </div>
      );
    case 'pick':
      return <div><h2>Pick a repository</h2><p>Choose one from the list to draw its call graph.</p></div>;
    case 'analyzing':
      return (
        <div>
          <div className="status-line"><span className="spinner" /> Mapping {repo?.name}</div>
          <p>Cloning the repository, parsing every Python file and resolving calls. Large projects take up to a minute.</p>
        </div>
      );
    case 'failed':
      return (
        <div>
          <h2>Couldn't map {repo?.name}</h2>
          <p>{repo?.error || 'The analysis failed.'}</p>
          {!demo && <button className="btn" onClick={onRetry}><RefreshIcon /> Try again</button>}
        </div>
      );
    default:
      return null;
  }
}
