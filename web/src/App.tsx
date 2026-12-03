import { useCallback, useEffect, useState } from 'react';
import { api, ApiError, setCsrf, setUnauthorizedHandler } from './lib/api';
import type { Meta, Session } from './lib/types';
import { AuthScreen } from './components/AuthScreen';
import { Workspace } from './components/Workspace';
import { WakeScreen } from './components/WakeScreen';
import { ToastProvider } from './components/Toasts';

type Phase = { kind: 'booting'; slow: boolean; failed: boolean } | { kind: 'out' } | { kind: 'in'; session: Session };

export function App() {
  const [phase, setPhase] = useState<Phase>({ kind: 'booting', slow: false, failed: false });
  const [meta, setMeta] = useState<Meta | null>(null);

  const signedIn = useCallback((s: Session) => {
    setCsrf(s.csrf);
    setPhase({ kind: 'in', session: s });
  }, []);

  const signedOut = useCallback(() => {
    setCsrf('');
    setPhase({ kind: 'out' });
  }, []);

  useEffect(() => setUnauthorizedHandler(signedOut), [signedOut]);

  // Boot: the free server sleeps when idle, so the first request can take a while.
  const boot = useCallback(async () => {
    setPhase({ kind: 'booting', slow: false, failed: false });
    const slowTimer = setTimeout(() => setPhase((p) => (p.kind === 'booting' ? { ...p, slow: true } : p)), 1500);
    try {
      let m: Meta | null = null;
      for (let attempt = 0; attempt < 8 && !m; attempt++) {
        try {
          m = await api.meta(AbortSignal.timeout(20000));
        } catch {
          await new Promise((r) => setTimeout(r, 2500));
        }
      }
      if (!m) throw new Error('unreachable');
      setMeta(m);
      try {
        signedIn(await api.me());
      } catch (e) {
        if (e instanceof ApiError && (e.status === 401 || e.status === 503)) signedOut();
        else throw e;
      }
    } catch {
      setPhase({ kind: 'booting', slow: true, failed: true });
    } finally {
      clearTimeout(slowTimer);
    }
  }, [signedIn, signedOut]);

  useEffect(() => {
    void boot();
  }, [boot]);

  return (
    <ToastProvider>
      {phase.kind === 'booting' && <WakeScreen slow={phase.slow} failed={phase.failed} onRetry={boot} />}
      {phase.kind === 'out' && <AuthScreen onSignedIn={signedIn} demoAvailable={meta?.demo ?? false} />}
      {phase.kind === 'in' && meta && (
        <Workspace session={phase.session} meta={meta} onSignedOut={signedOut} onUpgrade={signedOut} />
      )}
    </ToastProvider>
  );
}
