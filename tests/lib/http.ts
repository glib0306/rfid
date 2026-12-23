// HTTP helpers for tests: JSON API calls with a user token, and HMAC-signed device calls.
import http from 'node:http';
import crypto from 'node:crypto';

export const BASE = process.env.TEST_API ?? 'http://127.0.0.1:4322';

export interface Res<T = any> { status: number; json: T; body: Buffer; headers: http.IncomingHttpHeaders }

export function request<T = any>(method: string, path: string, opts: { token?: string; body?: unknown; raw?: string; type?: string; headers?: Record<string, string> } = {}): Promise<Res<T>> {
  return new Promise((resolve, reject) => {
    const data = opts.raw ?? (opts.body === undefined ? null : JSON.stringify(opts.body));
    const headers: Record<string, string | number> = { ...(opts.headers || {}) };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    if (data !== null) { headers['content-type'] = opts.type ?? 'application/json'; headers['content-length'] = Buffer.byteLength(data); }
    const r = http.request(`${BASE}/api/v1${path}`, { method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        let json: any = null;
        try { json = JSON.parse(body.toString('utf8')); } catch { /* not JSON */ }
        resolve({ status: res.statusCode ?? 0, json, body, headers: res.headers });
      });
    });
    r.on('error', reject);
    if (data !== null) r.write(data);
    r.end();
  });
}

export const api = {
  get: <T = any>(path: string, token?: string) => request<T>('GET', path, { token }),
  post: <T = any>(path: string, body: unknown, token?: string) => request<T>('POST', path, { token, body }),
  put: <T = any>(path: string, body: unknown, token?: string) => request<T>('PUT', path, { token, body }),
};

/** `code` may be a function, so a retry gets a fresh time-based code rather than an expired one. */
export async function login(username: string, password: string, code?: string | (() => string)) {
  const c = () => (typeof code === 'function' ? code() : code);
  let r = await api.post('/auth/login', { username, password, code: c() });
  if (r.status === 429) {
    // The server allows 20 sign-ins a minute per address and the suite signs in often: wait for
    // the window to reset (RateLimit-Reset, in seconds) and try once more.
    const wait = Math.min(65, Number(r.headers['ratelimit-reset']) || 60);
    await new Promise((res) => setTimeout(res, (wait + 1) * 1000));
    r = await api.post('/auth/login', { username, password, code: c() });
  }
  if (r.status !== 200) throw new Error(`login ${username}: ${r.status} ${JSON.stringify(r.json)}`);
  return r.json.token as string;
}

const DEV = process.env.DEV_DEVICE_SECRET ?? 'dev-device-secret';
export const deviceSecret = (code: string) => crypto.createHmac('sha256', DEV).update(code).digest('hex');

/** Signed device request, as the gateway firmware sends it. */
export function device<T = any>(code: string, method: 'GET' | 'POST', path: string, body?: unknown, opts: { secret?: string; ts?: number; sig?: string } = {}) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const ts = String(opts.ts ?? Date.now());
  const sig = opts.sig ?? crypto.createHmac('sha256', opts.secret ?? deviceSecret(code)).update(`${ts}.${method}./api/v1${path}.${raw}`).digest('hex');
  return request<T>(method, path, { raw: body === undefined ? undefined : raw, headers: { 'x-device-id': code, 'x-timestamp': ts, 'x-signature': sig } });
}

export const uuid = () => crypto.randomBytes(16).toString('hex');
/** Credential ID of seeded card number i (1-based), same formula as seed.ts. */
export const card = (i: number) => `SC-${crypto.createHash('sha1').update(`card${i}`).digest('hex').slice(0, 12).toUpperCase()}`;
