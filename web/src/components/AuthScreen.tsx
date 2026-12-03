import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError } from '../lib/api';
import type { Session } from '../lib/types';
import { Mark } from './icons';

export function AuthScreen({ onSignedIn, demoAvailable }: { onSignedIn: (s: Session) => void; demoAvailable: boolean }) {
  const [mode, setMode] = useState<'in' | 'up'>('in');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<'' | 'form' | 'demo'>('');

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setBusy('form');
    try {
      onSignedIn(mode === 'in' ? await api.login(email, password) : await api.register(email, password));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Something went wrong. Try again.');
      setBusy('');
    }
  }

  async function demo() {
    setError('');
    setBusy('demo');
    try {
      onSignedIn(await api.demo());
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The demo is unavailable right now.');
      setBusy('');
    }
  }

  return (
    <main className="auth">
      <section className="auth-stage" aria-label="About BlastRadius">
        <RippleField />
        <div className="brand">
          <Mark size={22} /> BlastRadius
        </div>
        <div className="auth-copy">
          <h1>See what breaks before you merge.</h1>
          <p>
            Map a Python repository into a call graph, pick any function, and watch the change ripple out to the
            callers, API endpoints and tests it reaches.
          </p>
          <div className="auth-legend" aria-hidden="true">
            <span><i className="dot" style={{ background: 'var(--blast)' }} /> Your change</span>
            <span><i className="dot" style={{ background: 'var(--hop1)' }} /> Direct callers</span>
            <span><i className="dot" style={{ background: 'var(--hop3)' }} /> Further out</span>
            <span><i className="dot" style={{ background: 'var(--test)' }} /> Tests</span>
          </div>
        </div>
      </section>

      <section className="auth-panel">
        <form className="auth-form" onSubmit={submit} noValidate>
          <h2>{mode === 'in' ? 'Sign in' : 'Create your account'}</h2>
          <div className="field">
            <label htmlFor="email">Email</label>
            <input id="email" className="input" type="email" autoComplete="email" required maxLength={254}
              value={email} onChange={(e) => setEmail(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="password">Password</label>
            <input id="password" className="input" type="password" required maxLength={128}
              autoComplete={mode === 'in' ? 'current-password' : 'new-password'}
              aria-describedby={mode === 'up' ? 'pw-hint' : undefined}
              value={password} onChange={(e) => setPassword(e.target.value)} />
            {mode === 'up' && <span id="pw-hint" className="hint">At least 8 characters. Common passwords are refused.</span>}
          </div>
          {error && <p className="error" role="alert">{error}</p>}
          <button className="btn btn-primary btn-block" disabled={!!busy || !email || !password}>
            {busy === 'form' && <span className="spinner" />}
            {mode === 'in' ? 'Sign in' : 'Create account'}
          </button>
          <p className="auth-switch">
            {mode === 'in' ? 'New to BlastRadius? ' : 'Already have an account? '}
            <button type="button" onClick={() => { setMode(mode === 'in' ? 'up' : 'in'); setError(''); }}>
              {mode === 'in' ? 'Create an account' : 'Sign in'}
            </button>
          </p>
          {demoAvailable && (
            <>
              <div className="divider">or</div>
              <button type="button" className="btn btn-block" onClick={demo} disabled={!!busy}>
                {busy === 'demo' && <span className="spinner" />}
                Explore the demo without an account
              </button>
              <p className="fine">The demo is a shared, read-only workspace with pallets/click already mapped.</p>
            </>
          )}
        </form>
      </section>
    </main>
  );
}

/* The one animated moment: a change at the center ripples out through a small
 * graph, lighting nodes ring by ring. Static when reduced motion is requested. */
function RippleField() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current!;
    const ctx = canvas.getContext('2d')!;
    const css = getComputedStyle(document.documentElement);
    const color = (v: string) => css.getPropertyValue(v).trim();
    const heat = [color('--blast'), color('--hop1'), color('--hop2'), color('--hop3'), color('--hop4')];
    const idle = color('--node');
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;

    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const nodes = Array.from({ length: 64 }, () => ({ x: rnd(), y: rnd() * 0.7, hop: -1 }));
    nodes[0] = { x: 0.62, y: 0.3, hop: 0 };
    const edges: [number, number][] = [];
    nodes.forEach((a, i) => {
      const near = nodes
        .map((b, j) => [j, (a.x - b.x) ** 2 + (a.y - b.y) ** 2] as const)
        .filter(([j]) => j !== i)
        .sort((p, q) => p[1] - q[1])
        .slice(0, 2);
      near.forEach(([j]) => edges.push([i, j]));
    });
    const queue = [0];
    while (queue.length) {
      const i = queue.shift()!;
      for (const [a, b] of edges) {
        const j = a === i ? b : b === i ? a : -1;
        if (j >= 0 && nodes[j].hop < 0) { nodes[j].hop = nodes[i].hop + 1; queue.push(j); }
      }
    }

    let raf = 0;
    let w = 0, h = 0;
    const resize = () => {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      w = canvas.clientWidth; h = canvas.clientHeight;
      canvas.width = w * dpr; canvas.height = h * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener('resize', resize);

    const STEP = 520, CYCLE = 7000;
    const draw = (t: number) => {
      const phase = reduce ? STEP * 3.2 : t % CYCLE;
      ctx.clearRect(0, 0, w, h);
      const P = (n: { x: number; y: number }) => [n.x * w, (n.y + 0.04) * h] as const;
      const [cx, cy] = P(nodes[0]);
      const front = phase / STEP;
      for (let r = 1; r <= 4; r++) {
        const reach = Math.min(1, Math.max(0, front - r + 1));
        if (reach <= 0) continue;
        ctx.beginPath();
        ctx.arc(cx, cy, r * Math.min(w, h) * 0.13 * (0.6 + 0.4 * reach), 0, Math.PI * 2);
        ctx.strokeStyle = heat[Math.min(r, 4)];
        ctx.globalAlpha = 0.22 * reach * (reduce ? 1 : Math.max(0, 1 - (phase - r * STEP) / (CYCLE * 0.75)));
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      for (const [a, b] of edges) {
        const [x1, y1] = P(nodes[a]);
        const [x2, y2] = P(nodes[b]);
        const lit = nodes[a].hop >= 0 && nodes[b].hop >= 0 && Math.max(nodes[a].hop, nodes[b].hop) <= front;
        ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2);
        ctx.strokeStyle = lit ? heat[Math.min(4, Math.max(nodes[a].hop, nodes[b].hop))] : idle;
        ctx.globalAlpha = lit ? 0.35 : 0.16;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      for (const n of nodes) {
        const [x, y] = P(n);
        const lit = n.hop >= 0 && n.hop <= front && n.hop <= 4;
        ctx.globalAlpha = lit ? 1 : 0.55;
        ctx.fillStyle = lit ? heat[Math.min(4, n.hop)] : idle;
        ctx.beginPath();
        ctx.arc(x, y, n.hop === 0 ? 6 : lit ? 3.6 : 2.6, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      if (!reduce) raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => { cancelAnimationFrame(raf); window.removeEventListener('resize', resize); };
  }, []);

  return <canvas ref={ref} aria-hidden="true" />;
}
