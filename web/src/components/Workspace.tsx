import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { indexGraph, type GraphIndex } from '../lib/graph';
import type { Hotspot, Impact, Meta, Repo, Session } from '../lib/types';
import { AccountMenu } from './AccountMenu';
import { AddRepoDialog } from './AddRepoDialog';
import { GraphCanvas } from './GraphCanvas';
import { ImpactPanel } from './ImpactPanel';
import { MenuIcon, Mark } from './icons';
import { RepoRail } from './RepoRail';
import { SymbolSearch } from './SymbolSearch';
import { useToast } from './Toasts';

interface Props {
  session: Session;
  meta: Meta;
  onSignedOut: () => void;
  onUpgrade: () => void;
}

function readHash(): { repo: number | null; target: string | null } {
  const m = location.hash.match(/^#\/r\/(\d+)(?:\/(.+))?$/);
  return m ? { repo: Number(m[1]), target: m[2] ? decodeURIComponent(m[2]) : null } : { repo: null, target: null };
}

function writeHash(repo: number | null, target: string | null) {
  const h = repo == null ? '' : `#/r/${repo}` + (target ? `/${encodeURIComponent(target)}` : '');
  if (location.hash !== h) history.replaceState(null, '', h || location.pathname);
}

export function Workspace({ session, meta, onSignedOut, onUpgrade }: Props) {
  const toast = useToast();
  const [repos, setRepos] = useState<Repo[] | null>(null);
  const [repoId, setRepoId] = useState<number | null>(() => readHash().repo);
  const [index, setIndex] = useState<{ repo: number; ix: GraphIndex } | null>(null);
  const [graphState, setGraphState] = useState<'idle' | 'loading' | 'error'>('idle');
  const [impact, setImpact] = useState<Impact | null>(null);
  const [detonating, setDetonating] = useState(false);
  const [hotspots, setHotspots] = useState<Hotspot[] | null>(null);
  const [focus, setFocus] = useState<{ id: string; n: number } | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [railOpen, setRailOpen] = useState(false);
  const pendingTarget = useRef<string | null>(readHash().target);

  const repo = repos?.find((r) => r.id === repoId);

  /* ---- repositories: load, then poll only while something is running ---- */
  const loadRepos = useCallback(async () => {
    try {
      const list = await api.repos();
      setRepos(list);
      return list;
    } catch (e) {
      if (e instanceof ApiError && e.status !== 401) toast(e.message, true);
      return null;
    }
  }, [toast]);

  useEffect(() => {
    void loadRepos().then((list) => {
      if (!list?.length) return;
      setRepoId((cur) => (cur != null && list.some((r) => r.id === cur) ? cur : list[0].id));
    });
  }, [loadRepos]);

  const running = repos?.some((r) => r.status === 'pending' || r.status === 'analyzing');
  useEffect(() => {
    if (!running) return;
    const t = setInterval(loadRepos, 3000);
    return () => clearInterval(t);
  }, [running, loadRepos]);

  /* ---- graph for the selected repo ---- */
  const readyStamp = repo?.status === 'ready' ? repo.analyzed_at : null;
  useEffect(() => {
    setImpact(null);
    setHotspots(null);
    if (repoId == null || !readyStamp) {
      setIndex(null);
      setGraphState('idle');
      return;
    }
    let cancelled = false;
    setGraphState('loading');
    api.graph(repoId)
      .then((g) => {
        if (cancelled) return;
        setIndex({ repo: repoId, ix: indexGraph(g) });
        setGraphState('idle');
        const t = pendingTarget.current;
        pendingTarget.current = null;
        if (t) void detonate(t, repoId);
      })
      .catch((e) => {
        if (cancelled) return;
        setGraphState('error');
        toast(e instanceof ApiError ? e.message : 'Could not load the graph.', true);
      });
    api.hotspots(repoId).then((h) => !cancelled && setHotspots(h.hotspots)).catch(() => !cancelled && setHotspots([]));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repoId, readyStamp]);

  useEffect(() => {
    if (!impact) writeHash(repoId, null);
  }, [repoId, impact]);

  /* ---- blast radius ---- */
  const detonate = useCallback(
    async (target: string, rid = repoId) => {
      if (rid == null) return;
      setDetonating(true);
      try {
        const d = await api.impact(rid, target);
        if (d.ambiguous) {
          toast(`Several symbols match “${target}”. Pick one from search.`);
          return;
        }
        setImpact(d);
        writeHash(rid, d.target);
      } catch (e) {
        toast(e instanceof ApiError ? e.message : 'Could not compute the blast radius.', true);
      } finally {
        setDetonating(false);
      }
    },
    [repoId, toast],
  );

  const clear = useCallback(() => {
    setImpact(null);
    writeHash(repoId, null);
  }, [repoId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('dialog[open]')) clear();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [clear]);

  const selectRepo = (id: number) => {
    setRailOpen(false);
    if (id !== repoId) {
      pendingTarget.current = null;
      setRepoId(id);
    }
  };

  const ix = index && index.repo === repoId ? index.ix : null;
  const focusOn = useCallback((id: string) => setFocus((f) => ({ id, n: (f?.n ?? 0) + 1 })), []);

  const canvasState = useMemo(() => {
    if (repos === null) return 'loading-repos' as const;
    if (!repos.length) return 'no-repos' as const;
    if (!repo) return 'pick' as const;
    if (repo.status === 'failed') return 'failed' as const;
    if (repo.status !== 'ready') return 'analyzing' as const;
    if (graphState === 'loading' || !ix) return 'loading-graph' as const;
    return 'ready' as const;
  }, [repos, repo, graphState, ix]);

  return (
    <div className="shell">
      <header className="topbar">
        <button className="icon-btn rail-toggle" aria-label="Show repositories" aria-expanded={railOpen}
          onClick={() => setRailOpen((o) => !o)}>
          <MenuIcon />
        </button>
        <span className="brand"><Mark /> <span className="brand-name">BlastRadius</span></span>
        <SymbolSearch ix={ix} disabled={!ix} onPick={(id) => void detonate(id)} />
        <span className="spacer" />
        <AccountMenu session={session} onSignedOut={onSignedOut} />
      </header>

      <RepoRail
        open={railOpen}
        repos={repos}
        currentId={repoId}
        demo={session.demo}
        onSelect={selectRepo}
        onAdd={(url) => setAdding(url ?? '')}
        onChanged={loadRepos}
        onDeleted={(id) => {
          if (id === repoId) setRepoId(null);
          void loadRepos();
        }}
        onUpgrade={onUpgrade}
      />

      <GraphCanvas
        state={canvasState}
        repo={repo}
        ix={ix}
        impact={impact}
        busy={detonating}
        focus={focus}
        demo={session.demo}
        onDetonate={(id) => void detonate(id)}
        onClear={clear}
        onAdd={(url) => setAdding(url ?? '')}
        onRetry={async () => {
          if (!repo) return;
          try {
            await api.reanalyze(repo.id);
            void loadRepos();
          } catch (e) {
            toast(e instanceof ApiError ? e.message : 'Could not start the analysis.', true);
          }
        }}
      />

      <ImpactPanel
        repo={repo}
        ix={ix}
        impact={impact}
        hotspots={hotspots}
        aiAvailable={meta.ai}
        onDetonate={(id) => void detonate(id)}
        onFocus={focusOn}
        onClear={clear}
      />

      {adding !== null && (
        <AddRepoDialog
          initialUrl={adding}
          hosts={meta.git_hosts}
          existing={repos?.map((r) => r.name) ?? []}
          onClose={() => setAdding(null)}
          onAdded={(r) => {
            setAdding(null);
            setRepos((list) => [...(list ?? []), r]);
            setRepoId(r.id);
            toast(`Added ${r.name}. Mapping it now.`);
          }}
        />
      )}
    </div>
  );
}
