/* The only module that talks to the server.
 *
 * Security notes:
 * - The session lives in an HttpOnly cookie the browser sends automatically;
 *   this code never sees or stores it (nothing in localStorage).
 * - Writes carry the CSRF token, which is kept in memory only.
 */
import type { Ambiguous, Hotspot, Impact, IRGraph, Meta, Repo, Session } from './types';

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

let csrf = '';
let onUnauthorized: (() => void) | null = null;

export function setCsrf(token: string) {
  csrf = token;
}
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

function messageFrom(detail: unknown, fallback: string): string {
  if (typeof detail === 'string') return detail;
  if (Array.isArray(detail)) {
    return detail
      .map((d) => (d && typeof d === 'object' && 'msg' in d ? String((d as { msg: unknown }).msg) : ''))
      .filter(Boolean)
      .join('. ');
  }
  return fallback;
}

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET') headers['X-CSRF-Token'] = csrf;

  let res: Response;
  try {
    res = await fetch('/api' + path, {
      method,
      headers,
      credentials: 'same-origin',
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    throw new ApiError(0, 'Cannot reach the server. Check your connection and try again.');
  }

  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (res.ok) return data as T;

  if (res.status === 401 && !path.startsWith('/auth/')) onUnauthorized?.();
  if (res.status === 429) {
    const wait = Number(res.headers.get('Retry-After') || 0);
    const when = wait > 90 ? `${Math.ceil(wait / 60)} minutes` : `${wait || 'a few'} seconds`;
    throw new ApiError(429, `${messageFrom(data.detail, 'Too many requests.')} Try again in ${when}.`);
  }
  throw new ApiError(res.status, messageFrom(data.detail, `Request failed (${res.status}).`));
}

const enc = encodeURIComponent;

export const api = {
  meta: (signal?: AbortSignal) => request<Meta>('GET', '/meta', undefined, signal),

  me: () => request<Session>('GET', '/auth/me'),
  login: (email: string, password: string) => request<Session>('POST', '/auth/login', { email, password }),
  register: (email: string, password: string) => request<Session>('POST', '/auth/register', { email, password }),
  demo: () => request<Session>('POST', '/auth/demo'),
  logout: () => request<void>('POST', '/auth/logout'),
  deleteAccount: (password: string) => request<void>('DELETE', '/auth/me', { password }),

  repos: () => request<Repo[]>('GET', '/repos'),
  addRepo: (name: string, source: string) => request<Repo>('POST', '/repos', { name, source }),
  reanalyze: (id: number) => request<Repo>('POST', `/repos/${id}/analyze`),
  deleteRepo: (id: number) => request<void>('DELETE', `/repos/${id}`),

  graph: (id: number) => request<IRGraph>('GET', `/repos/${id}/graph`),
  impact: (id: number, target: string) => request<Impact | Ambiguous>('GET', `/repos/${id}/impact?target=${enc(target)}`),
  hotspots: (id: number) => request<{ hotspots: Hotspot[] }>('GET', `/repos/${id}/hotspots`),
  explain: (id: number, target: string) =>
    request<{ target: string; explanation: string; source: string }>('POST', `/repos/${id}/explain`, { target }),
};
