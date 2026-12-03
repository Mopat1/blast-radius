import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError } from '../lib/api';
import type { Session } from '../lib/types';
import { ChevronIcon } from './icons';
import { Dialog } from './Dialog';
import { useToast } from './Toasts';

export function AccountMenu({ session, onSignedOut }: { session: Session; onSignedOut: () => void }) {
  const [open, setOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const toast = useToast();

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);

  async function signOut() {
    try {
      await api.logout();
    } catch {
      /* the session may already be gone; sign out locally either way */
    }
    onSignedOut();
  }

  return (
    <div className="account" ref={box}>
      <button className="account-btn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {session.demo ? 'Demo workspace' : session.email}
        <ChevronIcon />
      </button>
      {open && (
        <div className="menu" role="menu">
          <div className="who">{session.demo ? 'Shared demo, read-only' : `Signed in as ${session.email}`}</div>
          {!session.demo && (
            <button role="menuitem" className="danger" onClick={() => { setOpen(false); setDeleting(true); }}>
              Delete account and data
            </button>
          )}
          <button role="menuitem" onClick={signOut}>
            {session.demo ? 'Leave the demo' : 'Sign out'}
          </button>
        </div>
      )}
      {deleting && (
        <DeleteAccount
          onClose={() => setDeleting(false)}
          onDeleted={() => {
            toast('Your account and repositories were deleted.');
            onSignedOut();
          }}
        />
      )}
    </div>
  );
}

function DeleteAccount({ onClose, onDeleted }: { onClose: () => void; onDeleted: () => void }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api.deleteAccount(password);
      onDeleted();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not delete the account.');
      setBusy(false);
    }
  }

  return (
    <Dialog onClose={onClose} labelledBy="del-title">
      <form onSubmit={submit}>
        <div className="dialog-body">
          <h2 id="del-title">Delete your account?</h2>
          <p className="muted">This permanently removes your account and every repository analysis stored for it. It can't be undone.</p>
          <div className="field">
            <label htmlFor="del-pw">Confirm with your password</label>
            <input id="del-pw" className="input" type="password" autoComplete="current-password" autoFocus
              value={password} onChange={(e) => setPassword(e.target.value)} />
          </div>
          {error && <p className="error" role="alert">{error}</p>}
        </div>
        <div className="dialog-actions">
          <button type="button" className="btn btn-quiet" onClick={onClose}>Keep my account</button>
          <button className="btn btn-danger" disabled={!password || busy}>
            {busy && <span className="spinner" />} Delete account
          </button>
        </div>
      </form>
    </Dialog>
  );
}
