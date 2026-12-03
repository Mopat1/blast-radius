import { useEffect, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { fmt, since } from '../lib/format';
import type { Repo } from '../lib/types';
import { Dialog } from './Dialog';
import { PlusIcon, RefreshIcon, TrashIcon } from './icons';
import { useToast } from './Toasts';

interface Props {
  open: boolean;
  repos: Repo[] | null;
  currentId: number | null;
  demo: boolean;
  onSelect: (id: number) => void;
  onAdd: (url?: string) => void;
  onChanged: () => void;
  onDeleted: (id: number) => void;
  onUpgrade: () => void;
}

export function RepoRail({ open, repos, currentId, demo, onSelect, onAdd, onChanged, onDeleted, onUpgrade }: Props) {
  const toast = useToast();
  const [confirm, setConfirm] = useState<Repo | null>(null);

  async function reanalyze(r: Repo) {
    try {
      await api.reanalyze(r.id);
      toast(`Re-mapping ${r.name}.`);
      onChanged();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : 'Could not start the analysis.', true);
    }
  }

  async function remove(r: Repo) {
    setConfirm(null);
    try {
      await api.deleteRepo(r.id);
      toast(`Deleted ${r.name}.`);
      onDeleted(r.id);
    } catch (e) {
      toast(e instanceof ApiError ? e.message : 'Could not delete the repository.', true);
    }
  }

  return (
    <nav className={'rail' + (open ? ' open' : '')} aria-label="Repositories">
      <div className="rail-head">
        <h2>Repositories</h2>
        {!demo && (
          <button className="icon-btn" aria-label="Add a repository" title="Add a repository" onClick={() => onAdd()}>
            <PlusIcon />
          </button>
        )}
      </div>

      {repos === null ? (
        <p className="rail-empty"><span className="spinner" style={{ display: 'inline-block', verticalAlign: -2 }} /> Loading</p>
      ) : repos.length === 0 ? (
        <p className="rail-empty">Nothing mapped yet. Add a public repository to see its call graph.</p>
      ) : (
        <ul className="repo-list">
          {repos.map((r) => (
            <li key={r.id} className="repo" aria-current={r.id === currentId}>
              <button className="repo-main" onClick={() => onSelect(r.id)}>
                <span className="repo-name">{r.name}</span>
                <RepoStatus repo={r} />
              </button>
              {!demo && (
                <span className="repo-actions">
                  <button className="icon-btn" aria-label={`Re-map ${r.name}`} title="Re-map from the latest commit"
                    disabled={r.status === 'pending' || r.status === 'analyzing'} onClick={() => reanalyze(r)}>
                    <RefreshIcon />
                  </button>
                  <button className="icon-btn" aria-label={`Delete ${r.name}`} title="Delete" onClick={() => setConfirm(r)}>
                    <TrashIcon />
                  </button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}

      {demo ? (
        <div className="demo-note">
          <span><strong>You're in the shared demo.</strong> It's read-only, so you can explore but not add repositories.</span>
          <button className="btn btn-primary btn-sm" onClick={onUpgrade}>Create a free account</button>
        </div>
      ) : (
        <div className="rail-foot">
          <button className="btn btn-block" onClick={() => onAdd()}><PlusIcon /> Add repository</button>
        </div>
      )}

      {confirm && (
        <Dialog onClose={() => setConfirm(null)} labelledBy="del-repo">
          <div className="dialog-body">
            <h2 id="del-repo">Delete {confirm.name}?</h2>
            <p className="muted">This removes the stored analysis. The repository itself isn't affected, and you can add it again later.</p>
          </div>
          <div className="dialog-actions">
            <button className="btn btn-quiet" onClick={() => setConfirm(null)}>Cancel</button>
            <button className="btn btn-danger" onClick={() => remove(confirm)}>Delete</button>
          </div>
        </Dialog>
      )}
    </nav>
  );
}

function RepoStatus({ repo }: { repo: Repo }) {
  const [, tick] = useState(0);
  const running = repo.status === 'pending' || repo.status === 'analyzing';
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [running]);

  if (repo.status === 'ready') {
    return <span className="repo-meta">{fmt(repo.n_nodes)} symbols, mapped {since(repo.analyzed_at)}</span>;
  }
  if (repo.status === 'failed') {
    return <span className="repo-meta failed" title={repo.error}>Failed: {repo.error || 'unknown error'}</span>;
  }
  return (
    <span className="repo-meta">
      <span className="spinner" style={{ width: 10, height: 10, borderWidth: 1.5 }} />
      {repo.status === 'pending' ? 'Queued' : 'Cloning and parsing'}
    </span>
  );
}
