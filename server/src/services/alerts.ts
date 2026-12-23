import { exec, type Db } from '../lib/db.js';
import { broadcast } from '../lib/ws.js';

export interface NewAlert {
  type: string;
  severity: 'info' | 'warning' | 'critical';
  message: string;
  gateId?: number | null;
  deviceId?: number | null;
  studentId?: number | null;
  details?: unknown;
}

// Stops the same alert from flooding the console (e.g. a congested gate every 5 s).
const lastRaised = new Map<string, number>();

export async function raiseAlert(a: NewAlert, opts: { dedupeKey?: string; cooldownMs?: number; db?: Db } = {}) {
  if (opts.dedupeKey) {
    const last = lastRaised.get(opts.dedupeKey) ?? 0;
    if (Date.now() - last < (opts.cooldownMs ?? 300_000)) return null;
    lastRaised.set(opts.dedupeKey, Date.now());
  }
  const res = await exec(
    `INSERT INTO alerts (alert_type, severity, message, gate_id, device_id, student_id, details)
     VALUES (?,?,?,?,?,?,?)`,
    [a.type, a.severity, a.message, a.gateId ?? null, a.deviceId ?? null, a.studentId ?? null,
      a.details === undefined ? null : JSON.stringify(a.details)],
    opts.db,
  );
  const payload = { id: res.insertId, ...a, createdAt: new Date().toISOString() };
  if (a.type.startsWith('crowd.')) {
    broadcast(a.severity === 'critical' ? 'crowd.critical' : 'crowd.warning', payload);
  }
  broadcast('security.alert', payload);
  return res.insertId;
}

export function clearAlertCooldown(dedupeKey: string) {
  lastRaised.delete(dedupeKey);
}
