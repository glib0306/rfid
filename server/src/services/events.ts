// Access and passage event processing (SCM-004, SCM-005, SCM-007).
//
// An access event is an authorization decision. A passage event is a physical
// crossing counted by a sensor. They are stored separately and matched on
// gate + lane + direction within a short time window. Only a matched pair is
// treated as a confirmed student movement, and only confirmed movements update
// presence and attendance.

import type { PoolConnection } from 'mysql2/promise';
import { pool, one, query, exec, tx, isDuplicateKey, type Db } from '../lib/db.js';
import { broadcast } from '../lib/ws.js';
import { config } from '../config.js';
import type { AuthDevice } from '../lib/auth.js';
import { decide, SECURITY_REASONS, type Decision, type Direction, type AntiPassback } from './decision.js';
import { raiseAlert } from './alerts.js';
import { getSettings, timeToMinutes, minutesOfDay } from './settings.js';
import { localDate } from '../lib/http.js';
import { notifyGuardians } from './notifications.js';

interface CardLookup {
  card_id: number;
  status: string;
  expires_at: Date | null;
  student_id: number | null;
  student_status: string | null;
  first_name: string | null;
  last_name: string | null;
  admission_no: string | null;
  presence_state?: Direction | null;
  presence_at?: Date | null;
}

async function lookupCard(credentialId: string, db: Db): Promise<CardLookup | undefined> {
  return one<CardLookup>(
    `SELECT c.id AS card_id, c.status, c.expires_at, s.id AS student_id, s.status AS student_status,
            s.first_name, s.last_name, s.admission_no
       FROM rfid_cards c
       LEFT JOIN card_assignments a ON a.card_id = c.id AND a.is_active = 1
       LEFT JOIN students s ON s.id = a.student_id
      WHERE c.credential_id = ?`,
    [credentialId],
    db,
  );
}

/** Card, student and today's presence in one round trip: the online decision path needs all three. */
async function lookupCardWithPresence(credentialId: string): Promise<CardLookup | undefined> {
  return one<CardLookup>(
    `SELECT c.id AS card_id, c.status, c.expires_at, s.id AS student_id, s.status AS student_status,
            s.first_name, s.last_name, s.admission_no, sp.state AS presence_state, sp.confirmed_at AS presence_at
       FROM rfid_cards c
       LEFT JOIN card_assignments a ON a.card_id = c.id AND a.is_active = 1
       LEFT JOIN students s ON s.id = a.student_id
       LEFT JOIN student_presence sp ON sp.student_id = s.id
      WHERE c.credential_id = ?`,
    [credentialId],
  );
}

type GateRules = { name: string; is_enabled: number; open_time: string | null; close_time: string | null; anti_passback: AntiPassback };
const gateCache = new Map<number, { at: number; row: GateRules | undefined }>();
/** Gate rules are read on every decision; cached for a few seconds and cleared when a gate is edited. */
export function invalidateGates() { gateCache.clear(); }
async function gateRules(gateId: number) {
  const hit = gateCache.get(gateId);
  if (hit && Date.now() - hit.at < 5_000) return hit.row;
  const row = await one<GateRules>('SELECT name, is_enabled, open_time, close_time, anti_passback FROM gates WHERE id = ?', [gateId]);
  gateCache.set(gateId, { at: Date.now(), row });
  return row;
}

function requireLaneDevice(device: AuthDevice) {
  if (device.gateId === null) throw new Error(`Device ${device.code} is not assigned to a gate`);
  return { gateId: device.gateId, lane: device.lane };
}

export interface AccessRequest {
  eventId: string;
  credentialId: string;
  direction: Direction;
  occurredAt?: Date;
  schemaVersion?: number;
}

export interface AccessResult {
  eventId: string;
  result: 'granted' | 'denied';
  reason: string;
  duplicate: boolean;
  student?: { id: number; name: string; admissionNo: string } | null;
}

/** Online authorization request from a controller (FR-ACC-003/004/007/008/009). */
export async function authorizeOnline(device: AuthDevice, r: AccessRequest): Promise<AccessResult> {
  const { gateId, lane } = requireLaneDevice(device);
  // A repeated eventId is caught by the unique key on insert (below), so no lookup first.
  const now = r.occurredAt ?? new Date();
  const [card, gate] = await Promise.all([lookupCardWithPresence(r.credentialId), gateRules(gateId)]);
  const presence = card?.student_id && card.presence_state && card.presence_at && localDate(card.presence_at) === localDate()
    ? card.presence_state : null;

  const decision: Decision = decide({
    now,
    direction: r.direction,
    card: card ? { status: card.status, expiresAt: card.expires_at } : null,
    student: card?.student_id ? { status: card.student_status! } : null,
    gate: {
      enabled: !!gate?.is_enabled,
      openTime: gate?.open_time ?? null,
      closeTime: gate?.close_time ?? null,
      antiPassback: gate?.anti_passback ?? 'off',
    },
    presence,
  });

  let accessId: number;
  try {
    const res = await exec(
      `INSERT INTO access_events (event_id, schema_version, device_id, gate_id, lane, direction, credential_id,
         card_id, student_id, result, reason, decided_offline, occurred_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,0,?)`,
      [r.eventId, r.schemaVersion ?? 1, device.id, gateId, lane, r.direction, r.credentialId,
        card?.card_id ?? null, card?.student_id ?? null, decision.result, decision.reason, now],
    );
    accessId = res.insertId;
  } catch (e) {
    if (isDuplicateKey(e)) {
      const row = await one<{ result: 'granted' | 'denied'; reason: string }>(
        'SELECT result, reason FROM access_events WHERE event_id = ?', [r.eventId]);
      return { eventId: r.eventId, result: row!.result, reason: row!.reason, duplicate: true };
    }
    throw e;
  }

  const student = card?.student_id
    ? { id: card.student_id, name: `${card.first_name} ${card.last_name}`, admissionNo: card.admission_no! }
    : null;
  // The decision is final once stored, so the controller gets its answer now. Alerts and passage
  // matching follow without holding up the gate; the reconciler catches any match this misses.
  void afterAccessRecorded(accessId, device, gateId, r.direction, decision.result, decision.reason, r.credentialId, student, false, now)
    .catch((e) => console.error('[access] post-decision processing failed for event', r.eventId, e));
  return { eventId: r.eventId, result: decision.result, reason: decision.reason, duplicate: false, student };
}

async function afterAccessRecorded(
  accessId: number, device: AuthDevice, gateId: number, direction: Direction,
  result: 'granted' | 'denied', reason: string, credentialId: string,
  student: { id: number; name: string; admissionNo: string } | null, offline: boolean, occurredAt?: Date,
) {
  const payload = { accessEventId: accessId, gateId, lane: device.lane, direction, result, reason, student, offline,
    credentialId: student ? undefined : credentialId };
  broadcast(result === 'granted' ? 'access.granted' : 'access.denied', payload);

  if (result === 'denied' && SECURITY_REASONS.has(reason)) {
    await raiseAlert({
      type: `access.${reason}`,
      severity: reason === 'card_lost' || reason === 'card_blocked' ? 'critical' : 'warning',
      message: student
        ? `Denied ${direction} for ${student.name} (${student.admissionNo}): ${reason.replace(/_/g, ' ')}`
        : `Denied ${direction}: ${reason.replace(/_/g, ' ')} (credential ${credentialId})`,
      gateId, deviceId: device.id, studentId: student?.id ?? null,
    }, { dedupeKey: `deny:${reason}:${credentialId}`, cooldownMs: 60_000 });
  }
  if (reason === 'ok_anti_passback_warning') {
    await raiseAlert({
      type: 'access.anti_passback_soft', severity: 'info',
      message: `Anti-passback warning: ${student?.name ?? credentialId} ${direction} twice in a row`,
      gateId, deviceId: device.id, studentId: student?.id ?? null,
    }, { dedupeKey: `apb:${credentialId}`, cooldownMs: 300_000 });
  }
  if (result === 'granted') await tryMatchAccess(accessId, occurredAt ? { gate_id: gateId, lane: device.lane, direction, occurred_at: occurredAt } : undefined);
}

export interface OfflineAccessEvent extends AccessRequest {
  result: 'granted' | 'denied';
  reason: string;
  occurredAt: Date;
}

/**
 * Events decided locally by a controller while the server was unreachable (SRS 10.3).
 * They are stored as decided. If the server would have decided differently (for example
 * the card was blocked after the controller's last policy sync) a security alert is raised.
 */
export async function ingestOfflineAccessEvents(device: AuthDevice, events: OfflineAccessEvent[]) {
  const { gateId, lane } = requireLaneDevice(device);
  let inserted = 0;
  let duplicates = 0;
  for (const e of events) {
    const card = await lookupCard(e.credentialId, pool);
    let accessId: number;
    try {
      const res = await exec(
        `INSERT INTO access_events (event_id, schema_version, device_id, gate_id, lane, direction, credential_id,
           card_id, student_id, result, reason, decided_offline, occurred_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,1,?)`,
        [e.eventId, e.schemaVersion ?? 1, device.id, gateId, lane, e.direction, e.credentialId,
          card?.card_id ?? null, card?.student_id ?? null, e.result, e.reason, e.occurredAt],
      );
      accessId = res.insertId;
      inserted++;
    } catch (err) {
      if (isDuplicateKey(err)) { duplicates++; continue; }
      throw err;
    }
    const student = card?.student_id
      ? { id: card.student_id, name: `${card.first_name} ${card.last_name}`, admissionNo: card.admission_no! }
      : null;
    const cardUsable = card && card.status === 'active' && card.student_id && (!card.expires_at || card.expires_at > e.occurredAt);
    if (e.result === 'granted' && !cardUsable) {
      await raiseAlert({
        type: 'access.offline_policy_mismatch', severity: 'warning',
        message: `Controller ${device.code} granted ${e.direction} offline to a credential the server would refuse (${card?.status ?? 'unknown card'})`,
        gateId, deviceId: device.id, studentId: student?.id ?? null, details: { eventId: e.eventId, credentialId: e.credentialId },
      });
    }
    await afterAccessRecorded(accessId, device, gateId, e.direction, e.result, e.reason, e.credentialId, student, true);
  }
  await updateCheckpoint(device.id, events, inserted, duplicates);
  return { inserted, duplicates };
}

export interface PassageInput {
  eventId: string;
  direction: Direction;
  count?: number;
  occurredAt: Date;
  schemaVersion?: number;
}

/** Physical passage events from a bidirectional counter (FR-PAS-001..007). */
export async function ingestPassageEvents(device: AuthDevice, events: PassageInput[]) {
  const { gateId, lane } = requireLaneDevice(device);
  let inserted = 0;
  let duplicates = 0;
  for (const e of events) {
    let passageId: number;
    try {
      const res = await exec(
        `INSERT INTO passage_events (event_id, schema_version, device_id, gate_id, lane, direction, person_count, occurred_at)
         VALUES (?,?,?,?,?,?,?,?)`,
        [e.eventId, e.schemaVersion ?? 1, device.id, gateId, lane, e.direction, Math.max(1, e.count ?? 1), e.occurredAt],
      );
      passageId = res.insertId;
      inserted++;
    } catch (err) {
      if (isDuplicateKey(err)) { duplicates++; continue; }
      throw err;
    }
    broadcast('passage.recorded', { passageEventId: passageId, gateId, lane, direction: e.direction, count: e.count ?? 1 });
    await tryMatchPassage(passageId);
  }
  await updateCheckpoint(device.id, events, inserted, duplicates);
  return { inserted, duplicates };
}

// Sync checkpoints (FR-DEV) are counted in memory and written every few seconds by flushCheckpoints().
const checkpoints = new Map<number, { latest: Date | null; inserted: number; duplicates: number }>();
async function updateCheckpoint(deviceId: number, events: { occurredAt?: Date }[], inserted: number, duplicates: number) {
  const latest = events.reduce<Date | null>((m, e) => (e.occurredAt && (!m || e.occurredAt > m) ? e.occurredAt : m), null);
  const c = checkpoints.get(deviceId) ?? { latest: null, inserted: 0, duplicates: 0 };
  c.inserted += inserted;
  c.duplicates += duplicates;
  if (latest && (!c.latest || latest > c.latest)) c.latest = latest;
  checkpoints.set(deviceId, c);
}
export async function flushCheckpoints() {
  if (!checkpoints.size) return;
  const rows = [...checkpoints];
  checkpoints.clear();
  for (const [deviceId, c] of rows) {
    await exec(
      `INSERT INTO device_sync_checkpoints (device_id, last_event_at, last_sync_at, events_received, duplicates_ignored)
       VALUES (?,?,NOW(3),?,?)
       ON DUPLICATE KEY UPDATE last_event_at = GREATEST(COALESCE(last_event_at, VALUES(last_event_at)), COALESCE(VALUES(last_event_at), last_event_at)),
         last_sync_at = NOW(3), events_received = events_received + VALUES(events_received),
         duplicates_ignored = duplicates_ignored + VALUES(duplicates_ignored)`,
      [deviceId, c.latest, c.inserted, c.duplicates],
    );
  }
}

// ---------------- Matching ----------------

const W = () => config.passageMatchWindowMs;
const EARLY_MS = 2_000; // a sensor may report a few hundred ms before the controller logs the grant

interface MatchedPair {
  accessId: number;
  passageId: number;
  studentId: number | null;
  gateId: number;
  direction: Direction;
  occurredAt: Date;
}

async function matchPassageInTx(conn: PoolConnection, passageId: number): Promise<MatchedPair[]> {
  const p = await one<{ id: number; gate_id: number; lane: number | null; direction: Direction; person_count: number; matched_count: number; occurred_at: Date }>(
    'SELECT id, gate_id, lane, direction, person_count, matched_count, occurred_at FROM passage_events WHERE id = ? FOR UPDATE',
    [passageId], conn);
  if (!p || p.matched_count >= p.person_count) return [];
  const need = p.person_count - p.matched_count;
  const grants = await query<{ id: number; student_id: number | null; occurred_at: Date }>(
    `SELECT id, student_id, occurred_at FROM access_events
      WHERE gate_id = ? AND lane <=> ? AND direction = ? AND result = 'granted' AND passage_event_id IS NULL
        AND occurred_at BETWEEN ? AND ?
      ORDER BY occurred_at ASC LIMIT ? FOR UPDATE`,
    [p.gate_id, p.lane, p.direction, new Date(p.occurred_at.getTime() - W()), new Date(p.occurred_at.getTime() + EARLY_MS), need],
    conn);
  const out: MatchedPair[] = [];
  for (const g of grants) {
    await exec('UPDATE access_events SET passage_event_id = ? WHERE id = ?', [p.id, g.id], conn);
    out.push({ accessId: g.id, passageId: p.id, studentId: g.student_id, gateId: p.gate_id, direction: p.direction, occurredAt: p.occurred_at });
  }
  if (out.length) {
    await exec(
      'UPDATE passage_events SET matched_count = matched_count + ?, access_event_id = COALESCE(access_event_id, ?) WHERE id = ?',
      [out.length, out[0].accessId, p.id], conn);
  }
  return out;
}

export async function tryMatchPassage(passageId: number) {
  const pairs = await tx((conn) => matchPassageInTx(conn, passageId));
  for (const pair of pairs) await confirmMovement(pair);
}

type AccessKey = { gate_id: number; lane: number | null; direction: Direction; occurred_at: Date };
export async function tryMatchAccess(accessId: number, known?: AccessKey) {
  const a = known ?? await one<AccessKey>('SELECT gate_id, lane, direction, occurred_at FROM access_events WHERE id = ?', [accessId]);
  if (!a) return;
  const p = await one<{ id: number }>(
    `SELECT id FROM passage_events
      WHERE gate_id = ? AND lane <=> ? AND direction = ? AND matched_count < person_count
        AND occurred_at BETWEEN ? AND ?
      ORDER BY occurred_at ASC LIMIT 1`,
    [a.gate_id, a.lane, a.direction, new Date(a.occurred_at.getTime() - EARLY_MS), new Date(a.occurred_at.getTime() + W())]);
  if (p) await tryMatchPassage(p.id);
}

type StudentName = { first_name: string; last_name: string; admission_no: string };
const names = new Map<number, { at: number; row: StudentName | undefined }>();
/** Names for live events and notifications; cached for a minute (a rename shows up within that time). */
async function studentName(id: number) {
  const hit = names.get(id);
  if (hit && Date.now() - hit.at < 60_000) return hit.row;
  const row = await one<StudentName>('SELECT first_name, last_name, admission_no FROM students WHERE id = ?', [id]);
  if (names.size > 20_000) names.clear();
  names.set(id, { at: Date.now(), row });
  return row;
}

/** A grant matched to a passage: the student really moved. Update presence and attendance. */
async function confirmMovement(m: MatchedPair) {
  if (!m.studentId) return;
  // Only move presence forward in time, so late-arriving buffered events don't overwrite newer state.
  await exec(
    `INSERT INTO student_presence (student_id, state, gate_id, confirmed_at, access_event_id) VALUES (?,?,?,?,?)
     ON DUPLICATE KEY UPDATE
       gate_id = IF(VALUES(confirmed_at) >= confirmed_at, VALUES(gate_id), gate_id),
       access_event_id = IF(VALUES(confirmed_at) >= confirmed_at, VALUES(access_event_id), access_event_id),
       state = IF(VALUES(confirmed_at) >= confirmed_at, VALUES(state), state),
       confirmed_at = GREATEST(confirmed_at, VALUES(confirmed_at))`,
    [m.studentId, m.direction, m.gateId, m.occurredAt, m.accessId]);

  await recordAttendanceMovement(m.studentId, m.direction, m.occurredAt);
  const s = await studentName(m.studentId);
  broadcast(m.direction === 'in' ? 'student.entry' : 'student.exit', {
    studentId: m.studentId, name: s ? `${s.first_name} ${s.last_name}` : null, admissionNo: s?.admission_no,
    gateId: m.gateId, at: m.occurredAt, accessEventId: m.accessId, passageEventId: m.passageId,
  });
  // Only notify for recent movements, not for old events uploaded from an offline buffer.
  if (s && Date.now() - m.occurredAt.getTime() < 15 * 60_000) {
    const gate = await gateRules(m.gateId);
    const time = m.occurredAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    // Delivery is off the device's request path; a failure is logged, never retried in a loop.
    void notifyGuardians(m.studentId, 'attendance',
      m.direction === 'in' ? `${s.first_name} arrived at school` : `${s.first_name} left school`,
      `${s.first_name} ${s.last_name} ${m.direction === 'in' ? 'entered' : 'left'} through ${gate?.name ?? 'a gate'} at ${time}.`)
      .catch((e) => console.error('[notify]', (e as Error).message));
  }
}

/** Campus attendance from confirmed movements (FR-ATT-001/002/006/007). */
export async function recordAttendanceMovement(studentId: number, direction: Direction, at: Date, db?: Db) {
  const s = await getSettings();
  const date = localDate(at);
  const lateAfter = timeToMinutes(s.late_after_time);
  const dismissal = timeToMinutes(s.dismissal_time);
  const mins = minutesOfDay(at);

  if (direction === 'in') {
    const status = mins > lateAfter ? 'late' : 'present';
    // Manual and excused statuses set by staff are kept; only times are filled in.
    await exec(
      `INSERT INTO attendance (student_id, att_date, status, first_in, source) VALUES (?,?,?,?,'rfid')
       ON DUPLICATE KEY UPDATE
         status = IF(source = 'manual' OR status = 'excused', status,
                     IF(first_in IS NULL OR VALUES(first_in) < first_in, VALUES(status), status)),
         source = IF(source = 'manual', source, 'rfid'),
         first_in = IF(first_in IS NULL OR VALUES(first_in) < first_in, VALUES(first_in), first_in),
         early_departure = IF(last_out IS NOT NULL AND VALUES(first_in) > last_out, 0, early_departure)`,
      [studentId, date, status, at], db);
  } else {
    const early = mins < dismissal ? 1 : 0;
    await exec(
      `INSERT INTO attendance (student_id, att_date, status, last_out, early_departure, source) VALUES (?,?,'present',?,?,'rfid')
       ON DUPLICATE KEY UPDATE
         early_departure = IF(last_out IS NULL OR VALUES(last_out) >= last_out, VALUES(early_departure), early_departure),
         last_out = IF(last_out IS NULL OR VALUES(last_out) > last_out, VALUES(last_out), last_out)`,
      [studentId, date, at, early], db);
  }
  broadcast('attendance.updated', { studentId, date, direction });
}

/**
 * Runs every few seconds. Retries matching that may have been missed when a grant and a
 * passage arrived at the same moment, then closes the window on old passages and raises
 * an alert for people who passed with no matching grant (tailgating or forced entry).
 */
export async function reconcilePassages() {
  // Matching normally happens as events arrive. This catches the race where a grant and its
  // passage were written at the same moment and each missed the other. Only passages that
  // still have a matchable grant get a (locking) retry, so the cost stays flat under load.
  const pending = await query<{ id: number }>(
    `SELECT DISTINCT p.id, p.occurred_at FROM passage_events p
       JOIN access_events a ON a.gate_id = p.gate_id AND a.lane <=> p.lane AND a.direction = p.direction
        AND a.result = 'granted' AND a.passage_event_id IS NULL
        AND a.occurred_at BETWEEN p.occurred_at - INTERVAL ? MICROSECOND AND p.occurred_at + INTERVAL ? MICROSECOND
      WHERE p.reconciled = 0 AND p.matched_count < p.person_count AND p.occurred_at > NOW(3) - INTERVAL 1 DAY
      ORDER BY p.occurred_at LIMIT 500`, [W() * 1000, EARLY_MS * 1000]);
  for (const p of pending) await tryMatchPassage(p.id);

  const closed = await query<{ id: number; gate_id: number; device_id: number; lane: number | null; direction: Direction; person_count: number; matched_count: number; occurred_at: Date; gate_name: string }>(
    `SELECT p.id, p.gate_id, p.device_id, p.lane, p.direction, p.person_count, p.matched_count, p.occurred_at, g.name AS gate_name
       FROM passage_events p JOIN gates g ON g.id = p.gate_id
      WHERE p.reconciled = 0 AND p.received_at < NOW(3) - INTERVAL ? SECOND
      ORDER BY p.id LIMIT 500`,
    [Math.ceil((W() + 5_000) / 1000)]);
  if (closed.length) await exec('UPDATE passage_events SET reconciled = 1 WHERE id IN (?)', [closed.map((p) => p.id)]);
  for (const p of closed) {
    const unmatched = p.person_count - p.matched_count;
    if (unmatched > 0) {
      await raiseAlert({
        type: 'passage.unmatched', severity: 'warning',
        message: `${unmatched} unauthorized ${p.direction === 'in' ? 'entry' : 'exit'} passage(s) at ${p.gate_name} lane ${p.lane ?? '-'} (no matching card grant)`,
        gateId: p.gate_id, deviceId: p.device_id, details: { passageEventId: p.id, occurredAt: p.occurred_at },
      });
    }
  }
}

/** Manual override by staff (FR-ACC-014): recorded as a granted access event with is_override. */
export async function recordOverride(
  userId: number, gateId: number, lane: number | null, direction: Direction, studentId: number | null, reason: string, eventId: string,
) {
  const controller = await one<{ id: number }>(
    `SELECT id FROM devices WHERE gate_id = ? AND device_type = 'controller' AND lane <=> ? LIMIT 1`, [gateId, lane]);
  if (!controller) throw new Error('No controller registered for that gate lane');
  const res = await exec(
    `INSERT INTO access_events (event_id, device_id, gate_id, lane, direction, credential_id, student_id, result, reason,
       is_override, override_by, occurred_at)
     VALUES (?,?,?,?,?,'MANUAL',?,'granted',?,1,?,NOW(3))`,
    [eventId, controller.id, gateId, lane, direction, studentId, `override: ${reason}`.slice(0, 60), userId]);
  broadcast('access.granted', { accessEventId: res.insertId, gateId, lane, direction, result: 'granted', reason: 'manual_override', override: true });
  await tryMatchAccess(res.insertId);
  return res.insertId;
}
