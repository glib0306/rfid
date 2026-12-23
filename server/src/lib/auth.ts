import type { Request, Response, NextFunction } from 'express';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { one, query, exec } from './db.js';
import { HttpError } from './http.js';

export interface AuthUser {
  id: number;
  username: string;
  fullName: string;
  roles: string[];
  permissions: string[];
}

export interface AuthDevice {
  id: number;
  code: string;
  type: string;
  gateId: number | null;
  lane: number | null;
  direction: 'in' | 'out' | 'both' | null;
  roomId?: number | null;
  busId?: number | null;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
      device?: AuthDevice;
      rawBody?: Buffer;
    }
  }
}

interface TokenPayload { sub: number; ver: number }

export function signToken(userId: number, tokenVersion: number): string {
  return jwt.sign({ sub: userId, ver: tokenVersion } satisfies TokenPayload, config.jwtSecret, {
    expiresIn: config.jwtTtlSeconds,
  });
}

export async function loadUser(userId: number): Promise<(AuthUser & { tokenVersion: number }) | null> {
  const u = await one<{ id: number; username: string; full_name: string; is_active: number; token_version: number }>(
    'SELECT id, username, full_name, is_active, token_version FROM users WHERE id = ?',
    [userId],
  );
  if (!u || !u.is_active) return null;
  const roles = await query<{ code: string }>(
    'SELECT r.code FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ?',
    [userId],
  );
  const perms = await query<{ code: string }>(
    `SELECT DISTINCT p.code FROM user_roles ur
       JOIN role_permissions rp ON rp.role_id = ur.role_id
       JOIN permissions p ON p.id = rp.permission_id
     WHERE ur.user_id = ?`,
    [userId],
  );
  return {
    id: u.id,
    username: u.username,
    fullName: u.full_name,
    roles: roles.map((r) => r.code),
    permissions: perms.map((p) => p.code),
    tokenVersion: u.token_version,
  };
}

export async function verifyToken(token: string): Promise<AuthUser> {
  let payload: TokenPayload;
  try {
    payload = jwt.verify(token, config.jwtSecret) as unknown as TokenPayload;
  } catch {
    throw new HttpError(401, 'Invalid or expired session', 'unauthorized');
  }
  const user = await loadUser(Number(payload.sub));
  // token_version is bumped on logout and password change, which ends old sessions.
  if (!user || user.tokenVersion !== payload.ver) throw new HttpError(401, 'Session ended', 'unauthorized');
  const { tokenVersion: _v, ...rest } = user;
  return rest;
}

export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  try {
    const h = req.headers.authorization;
    if (!h?.startsWith('Bearer ')) throw new HttpError(401, 'Login required', 'unauthorized');
    req.user = await verifyToken(h.slice(7));
    next();
  } catch (e) {
    next(e);
  }
}

export function requirePerm(...perms: string[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const have = new Set(req.user?.permissions ?? []);
    if (!perms.every((p) => have.has(p))) {
      return next(new HttpError(403, `Missing permission: ${perms.join(', ')}`, 'forbidden'));
    }
    next();
  };
}

// ---------------- Device authentication (SRS 6.8, 8.3) ----------------
// Each device signs: HMAC-SHA256(secret, `${timestamp}.${METHOD}.${path}.${body}`).
// Timestamps outside the skew window are refused, and a signature can be used only
// once within that window, which blocks replayed requests.

const seenSignatures = new Map<string, number>();
setInterval(() => {
  const cutoff = Date.now() - 2 * config.deviceClockSkewMs;
  for (const [sig, t] of seenSignatures) if (t < cutoff) seenSignatures.delete(sig);
}, 30_000).unref();

export function signDeviceRequest(secret: string, ts: string, method: string, path: string, body: string) {
  return crypto.createHmac('sha256', secret).update(`${ts}.${method.toUpperCase()}.${path}.${body}`).digest('hex');
}

interface DeviceRow {
  id: number; device_code: string; device_type: string; gate_id: number | null; lane: number | null;
  direction: 'in' | 'out' | 'both' | null; secret: string; status: string; room_id?: number | null; bus_id?: number | null;
}
// Device rows are read on every device request, so they are cached briefly. Anything that
// changes a device's secret or status calls invalidateDevices(), so changes apply at once.
const deviceCache = new Map<string, { at: number; row: DeviceRow | undefined }>();
const DEVICE_CACHE_MS = 5_000;
export function invalidateDevices() { deviceCache.clear(); }
async function deviceByCode(code: string) {
  const hit = deviceCache.get(code);
  if (hit && Date.now() - hit.at < DEVICE_CACHE_MS) return hit.row;
  const row = await one<DeviceRow>('SELECT * FROM devices WHERE device_code = ?', [code]);
  deviceCache.set(code, { at: Date.now(), row });
  return row;
}

// Last contact per device is kept in memory and written in one statement every few seconds
// (flushDeviceLastSeen, called by the device health job) instead of one commit per request.
const lastSeen = new Map<number, { at: Date; ip: string | null }>();
export async function flushDeviceLastSeen() {
  if (!lastSeen.size) return;
  const rows = [...lastSeen];
  lastSeen.clear();
  const ids = rows.map(([id]) => id);
  await exec(
    `UPDATE devices SET last_seen_at = CASE id ${rows.map(() => 'WHEN ? THEN ?').join(' ')} END,
                        ip_address = CASE id ${rows.map(() => 'WHEN ? THEN ?').join(' ')} END
      WHERE id IN (?)`,
    [...rows.flatMap(([id, v]) => [id, v.at]), ...rows.flatMap(([id, v]) => [id, v.ip]), ids]);
}

export async function requireDevice(req: Request, _res: Response, next: NextFunction) {
  try {
    const code = req.header('x-device-id');
    const ts = req.header('x-timestamp');
    const sig = req.header('x-signature');
    if (!code || !ts || !sig) throw new HttpError(401, 'Device credentials required', 'device_unauthorized');
    if (Math.abs(Date.now() - Number(ts)) > config.deviceClockSkewMs) {
      throw new HttpError(401, 'Device timestamp outside allowed window', 'device_clock_skew');
    }
    const dev = await deviceByCode(code);
    if (!dev || dev.status === 'disabled') throw new HttpError(401, 'Unknown or disabled device', 'device_unauthorized');
    const body = req.rawBody?.toString('utf8') ?? '';
    const expected = signDeviceRequest(dev.secret, ts, req.method, req.originalUrl.split('?')[0], body);
    const a = Buffer.from(expected, 'hex');
    const b = Buffer.from(sig, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new HttpError(401, 'Bad device signature', 'device_unauthorized');
    }
    if (seenSignatures.has(sig)) throw new HttpError(409, 'Replayed request', 'replay');
    seenSignatures.set(sig, Date.now());
    req.device = {
      id: dev.id, code: dev.device_code, type: dev.device_type, gateId: dev.gate_id, lane: dev.lane, direction: dev.direction,
      roomId: dev.room_id ?? null, busId: dev.bus_id ?? null,
    };
    lastSeen.set(dev.id, { at: new Date(), ip: req.ip ?? null });
    next();
  } catch (e) {
    next(e);
  }
}
