import { useState } from 'react';
import { api, ApiError } from '../lib/api';
import { download, fmt, hopLabel, markdownReport, parseNote, plural, type NoteSection } from '../lib/format';
import { callersByHop, leafName, pytestCommand, type GraphIndex } from '../lib/graph';
import type { Hotspot, Impact, Repo } from '../lib/types';
import { Dialog } from './Dialog';
import { BackIcon, CopyIcon, DownloadIcon, LinkIcon, SparkIcon } from './icons';
import { useToast } from './Toasts';

interface Props {
  repo: Repo | undefined;
  ix: GraphIndex | null;
  impact: Impact | null;
  hotspots: Hotspot[] | null;
  aiAvailable: boolean;
  onDetonate: (id: string) => void;
  onFocus: (id: string) => void;
  onClear: () => void;
}

const HOP_COLOR = (h: number) => `var(--hop${Math.min(h, 4)})`;

async function copy(text: string, toast: (t: string, e?: boolean) => void, what: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`Copied ${what}.`);
  } catch {
    toast('Your browser blocked clipboard access.', true);
  }
}

export function ImpactPanel(props: Props) {
  const { repo, ix, impact } = props;
  return (
    <aside className="panel" aria-label="Details">
      <div className="panel-inner">
        {!repo || !ix ? (
          <p className="note">Pick a repository, then click any symbol in the graph to trace everything that depends on it.</p>
        ) : impact ? (
          <BlastDetails {...props} impact={impact} ix={ix} />
        ) : (
          <RepoOverview {...props} ix={ix} />
        )}
      </div>
    </aside>
  );
}

/* ---------------- repository overview ---------------- */

function RepoOverview({ repo, ix, hotspots, onDetonate }: Props & { ix: GraphIndex }) {
  const c = ix.counts;
  return (
    <>
      <div className="target">
        <span className="leaf" style={{ fontFamily: 'var(--font-sans)', fontWeight: 600 }}>{repo!.name}</span>
        {repo!.source.startsWith('https://') ? (
          <a className="qual" href={repo!.source} target="_blank" rel="noopener noreferrer">{repo!.source.replace('https://', '')}</a>
        ) : (
          <span className="qual">{repo!.source}</span>
        )}
      </div>
      <div className="stats">
        <div><b>{fmt((c.function ?? 0) + (c.method ?? 0))}</b><span>functions</span></div>
        <div><b>{fmt(c.class ?? 0)}</b><span>classes</span></div>
        <div><b>{fmt(c.test ?? 0)}</b><span>tests</span></div>
        <div><b>{fmt(c.api_endpoint ?? 0)}</b><span>endpoints</span></div>
      </div>
      <section className="hotspots">
        <h3>Riskiest functions to change <span className="count">by score</span></h3>
        {hotspots === null ? (
          <div className="status-line"><span className="spinner" /> Scoring every function</div>
        ) : hotspots.length === 0 ? (
          <p className="note">No functions with callers were found.</p>
        ) : (
          <ul className="list">
            {hotspots.map((h) => (
              <li key={h.id}>
                <button onClick={() => onDetonate(h.id)} title={h.id}>
                  <span className="num">{h.risk}</span>
                  <span className="name">{leafName(h.id)}</span>
                  <span className="sub">{plural(h.callers, 'caller')}, {plural(h.tests, 'test')} in {h.file}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <p className="note">
        Click a symbol in the graph, pick one above, or press <kbd>⌘K</kbd> to search. Press <kbd>Esc</kbd> to come back here.
      </p>
    </>
  );
}

/* ---------------- blast radius ---------------- */

function BlastDetails({ repo, ix, impact: d, aiAvailable, onDetonate, onFocus, onClear }: Props & { impact: Impact; ix: GraphIndex }) {
  const toast = useToast();
  const [note, setNote] = useState<'closed' | 'loading' | NoteSection[] | string>('closed');
  const [noteSource, setNoteSource] = useState('');
  const node = ix.nodes.get(d.target);
  const groups = callersByHop(d);
  const pytest = pytestCommand(ix, d.affected_tests);
  const b = d.risk_breakdown;
  const factors = [
    { key: 'callers', label: `${plural(d.affected_functions.length, 'caller')} × 0.4`, value: b.callers, color: 'var(--hop1)' },
    { key: 'endpoints', label: `${plural(d.affected_endpoints.length, 'endpoint')} × 0.3`, value: b.endpoints, color: 'var(--endpoint)' },
    { key: 'tests', label: `${plural(d.affected_tests.length, 'test')} × 0.2`, value: b.tests, color: 'var(--test)' },
    { key: 'depth', label: `call depth ${d.call_depth} × 0.1`, value: b.depth, color: 'var(--hop3)' },
    { key: 'coupled', label: `${plural(d.coupled_files.length, 'hidden dependency', 'hidden dependencies')} × 0.15`, value: b.coupled, color: 'var(--class)' },
  ];
  const total = Math.max(0.0001, factors.reduce((a, f) => a + f.value, 0));

  async function explain() {
    setNote('loading');
    try {
      const r = await api.explain(repo!.id, d.target);
      setNoteSource(r.source);
      setNote(parseNote(r.explanation));
    } catch (e) {
      setNote(e instanceof ApiError ? e.message : 'The AI reviewer is unavailable.');
    }
  }

  return (
    <>
      <button className="btn btn-quiet btn-sm back" onClick={onClear}><BackIcon /> Repository overview</button>

      <div className="target">
        <span className="leaf">{leafName(d.target)}</span>
        <span className="qual">{d.target}</span>
        {node && <span className="where">{node.kind === 'api_endpoint' ? 'endpoint' : node.kind} in {node.file}, line {node.line}</span>}
      </div>

      <section className="risk" aria-label="Risk score">
        <div className="risk-head">
          <span className={`risk-score risk-${d.risk_level}`}>{d.risk_score}</span>
          <span className={`risk-level risk-${d.risk_level}`}>{d.risk_level.toLowerCase()} risk</span>
        </div>
        <div className="bar" role="img" aria-label="Share of the score from each factor">
          {factors.filter((f) => f.value > 0).map((f) => (
            <span key={f.key} style={{ width: `${(f.value / total) * 100}%`, background: f.color }} />
          ))}
        </div>
        <ul className="factors">
          {factors.map((f) => (
            <li key={f.key}>
              <i className="dot" style={{ background: f.color, opacity: f.value ? 1 : 0.3 }} />
              <span>{f.label}</span>
              <b>{f.value}</b>
            </li>
          ))}
        </ul>
      </section>

      <div className="actions">
        {aiAvailable && (
          <button className="btn btn-sm" onClick={explain}><SparkIcon /> Explain this change</button>
        )}
        <button className="btn btn-sm" onClick={() => download(`${d.target.replace(/[^a-z0-9_.-]/gi, '_')}-impact.md`,
          new Blob([markdownReport(d, repo, pytest)], { type: 'text/markdown' }))}>
          <DownloadIcon /> Report
        </button>
        <button className="btn btn-sm" onClick={() => copy(location.href, toast, 'the link')}><LinkIcon /> Copy link</button>
      </div>

      <section>
        <h3>Tests to run <span className="count">{fmt(d.affected_tests.length)}</span></h3>
        {pytest ? (
          <>
            <pre className="code">{pytest}</pre>
            <div className="actions" style={{ marginTop: 8 }}>
              <button className="btn btn-sm" onClick={() => copy(pytest, toast, 'the pytest command')}><CopyIcon /> Copy pytest command</button>
            </div>
          </>
        ) : (
          <p className="note">No tests reach this code. A change here is unguarded, so consider adding one first.</p>
        )}
      </section>

      {d.affected_endpoints.length > 0 && (
        <section>
          <h3>Endpoints your users hit <span className="count">{fmt(d.affected_endpoints.length)}</span></h3>
          <ul className="list">
            {d.affected_endpoints.map((e) => (
              <li key={e}><button onClick={() => onFocus(e)}><i className="dot" style={{ background: 'var(--endpoint)' }} /><span className="name">{leafName(e)}</span></button></li>
            ))}
          </ul>
        </section>
      )}

      <section>
        <h3>Code that depends on it <span className="count">{fmt(d.affected_functions.length)}</span></h3>
        {groups.length === 0 && <p className="note">Nothing calls this symbol. Changing it can't break other code through calls.</p>}
        {groups.map(([hop, ids]) => <HopGroup key={hop} hop={hop} ids={ids} ix={ix} onFocus={onFocus} onDetonate={onDetonate} />)}
      </section>

      {d.coupled_files.length > 0 && (
        <section>
          <h3>Usually changed together <span className="count">{fmt(d.coupled_files.length)}</span></h3>
          <p className="note" style={{ marginBottom: 8 }}>Git history shows these files changing in the same commits, even though no call connects them.</p>
          <ul className="list">
            {d.coupled_files.map((f) => <li key={f}><span className="row"><i className="dot" style={{ background: 'var(--class)' }} /><span className="name">{f}</span></span></li>)}
          </ul>
        </section>
      )}

      <details className="hop-group">
        <summary>Files touched <span className="count">{fmt(d.affected_files.length)}</span></summary>
        <ul className="list">
          {d.affected_files.map((f) => <li key={f}><span className="row"><i /><span className="name">{f}</span></span></li>)}
        </ul>
      </details>

      {note !== 'closed' && (
        <Dialog onClose={() => setNote('closed')} labelledBy="note-title" className="note-dialog">
          <div className="dialog-body">
            <h2 id="note-title">Reviewer note for <span className="mono">{leafName(d.target)}</span></h2>
            {note === 'loading' && <div className="status-line"><span className="spinner" /> Writing the note</div>}
            {typeof note === 'string' && note !== 'loading' && <p className="error">{note}</p>}
            {Array.isArray(note) && note.map((s) => (
              <div key={s.title} className="ai-sec">
                <h4>{s.title}</h4>
                {s.prose && <p>{s.prose}</p>}
                {s.bullets.length > 0 && <ul>{s.bullets.map((x, i) => <li key={i}>{x}</li>)}</ul>}
                {!s.prose && s.bullets.length === 0 && <p className="muted">Nothing else stands out.</p>}
              </div>
            ))}
            {Array.isArray(note) && (
              <p className="fine">
                {noteSource === 'built-in'
                  ? 'Written from the impact data without AI, because no AI provider answered. Try again later for an AI note.'
                  : `Written by ${noteSource} from the impact summary only. Your source code isn't sent. Check before relying on it.`}
              </p>
            )}
          </div>
          <div className="dialog-actions">
            {Array.isArray(note) && (
              <button className="btn btn-sm" onClick={() => copy(note.map((s) => `${s.title}\n${s.prose}\n${s.bullets.map((x) => '- ' + x).join('\n')}`).join('\n\n'), toast, 'the note')}>
                <CopyIcon /> Copy
              </button>
            )}
            <button className="btn btn-sm btn-primary" onClick={() => setNote('closed')}>Done</button>
          </div>
        </Dialog>
      )}
    </>
  );
}

function HopGroup({ hop, ids, ix, onFocus, onDetonate }: {
  hop: number; ids: string[]; ix: GraphIndex; onFocus: (id: string) => void; onDetonate: (id: string) => void;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? ids : ids.slice(0, 25);
  return (
    <details className="hop-group" open={hop <= 2}>
      <summary>
        <i className="dot" style={{ background: HOP_COLOR(hop) }} /> {hopLabel(hop)}
        <span className="count">{fmt(ids.length)}</span>
      </summary>
      <ul className="list">
        {shown.map((id) => {
          const n = ix.nodes.get(id);
          return (
            <li key={id}>
              <button onClick={() => onFocus(id)} onDoubleClick={() => onDetonate(id)} title={`${id}\nDouble-click to trace this one instead`}>
                <i className="dot" style={{ background: n?.kind === 'test' ? 'var(--test)' : HOP_COLOR(hop) }} />
                <span className="name">{leafName(id)}</span>
                {n && <span className="sub">{n.file}:{n.line}</span>}
              </button>
            </li>
          );
        })}
      </ul>
      {ids.length > shown.length && <button className="more" onClick={() => setAll(true)}>Show all {fmt(ids.length)}</button>}
    </details>
  );
}
