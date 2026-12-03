import { useMemo, useState, type FormEvent } from 'react';
import { api, ApiError } from '../lib/api';
import { checkRepoUrl } from '../lib/format';
import type { Repo } from '../lib/types';
import { Dialog } from './Dialog';

export const SAMPLES = [
  { label: 'pallets/click', url: 'https://github.com/pallets/click' },
  { label: 'psf/requests', url: 'https://github.com/psf/requests' },
  { label: 'encode/httpx', url: 'https://github.com/encode/httpx' },
  { label: 'pallets/flask', url: 'https://github.com/pallets/flask' },
];

interface Props {
  initialUrl: string;
  hosts: string[];
  existing: string[];
  onClose: () => void;
  onAdded: (r: Repo) => void;
}

export function AddRepoDialog({ initialUrl, hosts, existing, onClose, onAdded }: Props) {
  const [url, setUrl] = useState(initialUrl);
  const [name, setName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const check = useMemo(() => checkRepoUrl(url, hosts), [url, hosts]);
  const derived = check.ok ? check.name : '';
  const finalName = (nameTouched ? name : derived).trim();
  const clash = existing.includes(finalName);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!check.ok || !finalName) return;
    setBusy(true);
    setError('');
    try {
      onAdded(await api.addRepo(finalName, check.url));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not add the repository.');
      setBusy(false);
    }
  }

  return (
    <Dialog onClose={onClose} labelledBy="add-title">
      <form onSubmit={submit}>
        <div className="dialog-body">
          <h2 id="add-title">Add a repository</h2>
          <div className="field">
            <label htmlFor="repo-url">Public repository address</label>
            <input id="repo-url" className="input" autoFocus placeholder="https://github.com/owner/repo" inputMode="url"
              spellCheck={false} autoComplete="off" value={url} maxLength={300}
              aria-invalid={!check.ok && !!check.reason} aria-describedby="repo-url-hint"
              onChange={(e) => setUrl(e.target.value)} />
            <span id="repo-url-hint" className={!check.ok && check.reason ? 'error' : 'hint'}>
              {!check.ok && check.reason ? check.reason : 'Python files are parsed on the server. Private repositories aren’t supported.'}
            </span>
          </div>
          <div className="samples" style={{ justifyContent: 'flex-start' }}>
            {SAMPLES.map((s) => (
              <button key={s.url} type="button" className="btn btn-sm" onClick={() => { setUrl(s.url); setNameTouched(false); }}>
                {s.label}
              </button>
            ))}
          </div>
          <div className="field">
            <label htmlFor="repo-name">Name in your workspace</label>
            <input id="repo-name" className="input" maxLength={80} value={nameTouched ? name : derived}
              aria-invalid={clash} onChange={(e) => { setName(e.target.value); setNameTouched(true); }} />
            {clash && <span className="error">You already have a repository with this name.</span>}
          </div>
          {error && <p className="error" role="alert">{error}</p>}
        </div>
        <div className="dialog-actions">
          <button type="button" className="btn btn-quiet" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={!check.ok || !finalName || clash || busy}>
            {busy && <span className="spinner" />} Add and map
          </button>
        </div>
      </form>
    </Dialog>
  );
}
