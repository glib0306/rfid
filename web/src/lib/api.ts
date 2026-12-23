const TOKEN_KEY = 'smartcampus.token';

export class ApiError extends Error {
  constructor(public status: number, message: string, public code?: string) { super(message); }
}

export function getToken() { return sessionStorage.getItem(TOKEN_KEY); }
export function setToken(t: string | null) {
  if (t) sessionStorage.setItem(TOKEN_KEY, t); else sessionStorage.removeItem(TOKEN_KEY);
}

type Query = Record<string, string | number | boolean | undefined | null>;

function buildUrl(path: string, query?: Query) {
  const qs = query ? Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&') : '';
  return `/api/v1${path}${qs ? `?${qs}` : ''}`;
}

export async function api<T = unknown>(path: string, opts: { method?: string; body?: unknown; query?: Query } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  const token = getToken();
  if (token) headers.authorization = `Bearer ${token}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(buildUrl(path, opts.query), {
    method: opts.method || 'GET', headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const d = (data || {}) as { message?: string; error?: string; issues?: { path: string[]; message: string }[] };
    if (res.status === 401 && path !== '/auth/login') {
      setToken(null);
      window.dispatchEvent(new Event('smartcampus:logout'));
    }
    const detail = d.issues && d.issues.length ? `: ${d.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}` : '';
    throw new ApiError(res.status, (d.message || `Request failed (${res.status})`) + detail, d.error);
  }
  return data as T;
}

/** Downloads a file (e.g. an Excel export) with the session token. */
export async function download(path: string, query: Query, filename: string) {
  const res = await fetch(buildUrl(path, query), { headers: { authorization: `Bearer ${getToken() || ''}` } });
  if (!res.ok) throw new ApiError(res.status, `Download failed (${res.status})`);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
