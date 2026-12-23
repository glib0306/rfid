// Bus boarding and alighting from on-bus readers (SCM-012).
// A child is never refused boarding by software: problems are recorded and alerted,
// and the driver decides. Guardians get a notification for each board/alight.

import { one, exec, isDuplicateKey } from '../lib/db.js';
import { broadcast } from '../lib/ws.js';
import { localDate } from '../lib/http.js';
import type { AuthDevice } from '../lib/auth.js';
import { raiseAlert } from './alerts.js';
import { cardInfo, cardProblem, type RoomTap } from './facilities.js';
import { notifyGuardians } from './notifications.js';

export async function processBusTap(device: AuthDevice & { busId?: number | null }, tap: RoomTap) {
  const busId = device.busId;
  if (!busId) throw new Error(`Device ${device.code} is not assigned to a bus`);
  const dup = await one<{ result: string; reason: string; event_type: string }>('SELECT result, reason, event_type FROM bus_events WHERE event_id = ?', [tap.eventId]);
  if (dup) return { ...dup, duplicate: true };

  const bus = await one<{ code: string }>('SELECT code FROM buses WHERE id = ?', [busId]);
  const c = await cardInfo(tap.credentialId);
  const at = tap.occurredAt;
  const problem = cardProblem(c, at);

  let eventType: 'board' | 'alight' = 'board';
  if (c?.student_id) {
    const last = await one<{ event_type: 'board' | 'alight' }>(
      `SELECT event_type FROM bus_events WHERE bus_id = ? AND student_id = ? AND result = 'granted' AND occurred_at >= ? ORDER BY occurred_at DESC LIMIT 1`,
      [busId, c.student_id, localDate(at)]);
    eventType = last?.event_type === 'board' ? 'alight' : 'board';
  }
  let reason = problem ?? 'ok';
  let result: 'granted' | 'denied' = problem && problem !== 'card_expired' && problem !== 'card_blocked' ? 'denied' : 'granted';
  // Known students with expired or blocked cards still ride; the event is flagged.
  if (result === 'granted' && c?.student_id && !problem) {
    const assigned = await one<{ bus_id: number }>('SELECT bus_id FROM student_transport WHERE student_id = ?', [c.student_id]);
    if (!assigned || assigned.bus_id !== busId) reason = 'not_assigned_to_bus';
  }
  if (!c?.student_id) result = 'denied';
  const trip = at.getHours() < 12 ? 'morning' : at.getHours() < 19 ? 'afternoon' : 'other';

  try {
    await exec(
      `INSERT INTO bus_events (event_id, device_id, bus_id, credential_id, card_id, student_id, event_type, result, reason, trip, occurred_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [tap.eventId, device.id, busId, tap.credentialId, c?.card_id ?? null, c?.student_id ?? null, eventType, result, reason, trip, at]);
  } catch (e) {
    if (isDuplicateKey(e)) return { result, reason, event_type: eventType, duplicate: true };
    throw e;
  }

  const name = c?.student_id ? `${c.first_name} ${c.last_name}` : null;
  if (reason !== 'ok') {
    await raiseAlert({
      type: 'transport.' + reason, severity: reason === 'card_lost' || reason === 'unknown_card' ? 'warning' : 'info',
      message: `Bus ${bus?.code}: ${reason.replace(/_/g, ' ')}${name ? ` — ${name} (${c!.admission_no})` : ` (credential ${tap.credentialId})`}`,
      deviceId: device.id, studentId: c?.student_id ?? null,
    }, { dedupeKey: `bus:${busId}:${tap.credentialId}:${reason}`, cooldownMs: 600_000 });
  }
  broadcast('bus.event', { busId, bus: bus?.code, eventType, result, reason, studentId: c?.student_id ?? null, name, trip });
  if (result === 'granted' && c?.student_id && Date.now() - at.getTime() < 15 * 60_000) {
    const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    await notifyGuardians(c.student_id, 'transport',
      `${c.first_name} ${eventType === 'board' ? 'boarded' : 'got off'} bus ${bus?.code}`,
      `${name} ${eventType === 'board' ? 'boarded' : 'got off'} bus ${bus?.code} at ${time} (${trip} trip).`);
  }
  return { result, reason, event_type: eventType, duplicate: false, student: name };
}
