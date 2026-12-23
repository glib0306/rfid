// Room readers for classrooms, labs and the library (SCM-009/010/011) and classroom
// attendance (FR-ATT-004/005, FR-CLS-006). Room access is recorded separately from
// campus gate access, and classroom attendance separately from campus attendance.

import { one, query, exec, isDuplicateKey } from '../lib/db.js';
import { broadcast } from '../lib/ws.js';
import { localDate } from '../lib/http.js';
import type { AuthDevice } from '../lib/auth.js';
import { raiseAlert } from './alerts.js';
import { getSettings, timeToMinutes, minutesOfDay } from './settings.js';
import { withinSchedule } from './decision.js';

export interface RoomTap { eventId: string; credentialId: string; occurredAt: Date }

interface CardInfo {
  card_id: number; status: string; expires_at: Date | null; student_id: number | null; student_status: string | null;
  first_name: string | null; last_name: string | null; admission_no: string | null; class_id: number | null;
}

export async function cardInfo(credentialId: string): Promise<CardInfo | undefined> {
  return one<CardInfo>(
    `SELECT c.id AS card_id, c.status, c.expires_at, s.id AS student_id, s.status AS student_status,
            s.first_name, s.last_name, s.admission_no, e.class_id
       FROM rfid_cards c
       LEFT JOIN card_assignments a ON a.card_id = c.id AND a.is_active = 1
       LEFT JOIN students s ON s.id = a.student_id
       LEFT JOIN student_enrollments e ON e.student_id = s.id AND e.is_current = 1
      WHERE c.credential_id = ?`, [credentialId]);
}

/** Card checks shared by room and bus readers. Returns a deny reason or null. */
export function cardProblem(c: CardInfo | undefined, at: Date): string | null {
  if (!c) return 'unknown_card';
  if (c.status !== 'active') return c.status === 'inventory' ? 'card_not_issued' : `card_${c.status}`;
  if (c.expires_at && c.expires_at.getTime() < at.getTime()) return 'card_expired';
  if (!c.student_id) return 'no_assignment';
  if (c.student_status !== 'active') return 'student_inactive';
  return null;
}

/** The lesson running in a room for a class at a time (10 minutes' grace before the start). */
export async function currentSession(roomId: number, classId: number | null, at: Date) {
  if (!classId) return undefined;
  const t = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}:00`;
  return one<{ id: number; start_time: string; end_time: string; subject: string }>(
    `SELECT tt.id, TIME_FORMAT(tt.start_time, '%H:%i') AS start_time, TIME_FORMAT(tt.end_time, '%H:%i') AS end_time, sub.name AS subject
       FROM timetables tt JOIN subjects sub ON sub.id = tt.subject_id
       JOIN academic_years y ON y.id = tt.academic_year_id AND y.is_current = 1
      WHERE tt.room_id = ? AND tt.class_id = ? AND tt.weekday = ?
        AND ? >= SUBTIME(tt.start_time, '00:10:00') AND ? < tt.end_time
      ORDER BY tt.start_time LIMIT 1`, [roomId, classId, at.getDay(), t, t]);
}

async function labAuthorized(roomId: number, c: CardInfo, at: Date): Promise<boolean> {
  const d = localDate(at);
  const row = await one(
    `SELECT id FROM lab_authorizations WHERE room_id = ? AND valid_from <= ? AND (valid_to IS NULL OR valid_to >= ?)
        AND (student_id = ? OR (class_id IS NOT NULL AND class_id = ?)) LIMIT 1`, [roomId, d, d, c.student_id, c.class_id]);
  if (row) return true;
  return !!(await currentSession(roomId, c.class_id, at));
}

export async function processRoomTap(device: AuthDevice & { roomId?: number | null }, tap: RoomTap) {
  const roomId = device.roomId;
  if (!roomId) throw new Error(`Device ${device.code} is not assigned to a room`);
  const dup = await one<{ result: string; reason: string; direction: string }>('SELECT result, reason, direction FROM room_events WHERE event_id = ?', [tap.eventId]);
  if (dup) return { ...dup, duplicate: true };

  const room = await one<{ id: number; name: string; room_type: string; open_time: string | null; close_time: string | null }>(
    `SELECT id, name, room_type, TIME_FORMAT(open_time, '%H:%i') AS open_time, TIME_FORMAT(close_time, '%H:%i') AS close_time FROM rooms WHERE id = ?`, [roomId]);
  if (!room) throw new Error('Room not found');
  const c = await cardInfo(tap.credentialId);
  const at = tap.occurredAt;

  // Readers marked 'both' toggle in/out from the student's last granted tap in this room today.
  let direction: 'in' | 'out' = device.direction === 'out' ? 'out' : 'in';
  if (device.direction === 'both' && c?.student_id) {
    const last = await one<{ direction: 'in' | 'out' }>(
      `SELECT direction FROM room_events WHERE room_id = ? AND student_id = ? AND result = 'granted' AND occurred_at >= ? ORDER BY occurred_at DESC LIMIT 1`,
      [roomId, c.student_id, localDate(at)]);
    direction = last?.direction === 'in' ? 'out' : 'in';
  }

  let reason = cardProblem(c, at);
  let session: Awaited<ReturnType<typeof currentSession>>;
  if (!reason && direction === 'in') {
    if (!withinSchedule(at, room.open_time, room.close_time)) reason = 'room_closed';
    else if (room.room_type === 'lab' && !(await labAuthorized(roomId, c!, at))) reason = 'lab_not_authorized';
  }
  if (!reason && c?.class_id) session = await currentSession(roomId, c.class_id, at);
  const result = reason ? 'denied' : 'granted';

  try {
    await exec(
      `INSERT INTO room_events (event_id, device_id, room_id, credential_id, card_id, student_id, direction, result, reason, timetable_id, occurred_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [tap.eventId, device.id, roomId, tap.credentialId, c?.card_id ?? null, c?.student_id ?? null, direction, result, reason ?? 'ok', session?.id ?? null, at]);
  } catch (e) {
    if (isDuplicateKey(e)) return { result, reason: reason ?? 'ok', direction, duplicate: true };
    throw e;
  }

  const name = c?.student_id ? `${c.first_name} ${c.last_name}` : null;
  if (result === 'granted' && direction === 'in' && session && c?.student_id) {
    await markClassAttendanceFromTap(c.student_id, session.id, session.start_time, at);
  }
  if (reason === 'lab_not_authorized' || reason === 'card_lost' || reason === 'card_blocked' || reason === 'unknown_card') {
    await raiseAlert({
      type: room.room_type === 'lab' ? 'lab.denied' : 'room.denied', severity: reason === 'card_lost' ? 'critical' : 'warning',
      message: `${room.name}: ${reason.replace(/_/g, ' ')}${name ? ` for ${name} (${c!.admission_no})` : ` (credential ${tap.credentialId})`}`,
      deviceId: device.id, studentId: c?.student_id ?? null,
    }, { dedupeKey: `room:${roomId}:${tap.credentialId}:${reason}`, cooldownMs: 120_000 });
  }
  broadcast('room.event', { roomId, room: room.name, roomType: room.room_type, direction, result, reason: reason ?? 'ok', studentId: c?.student_id ?? null, name, session: session?.subject ?? null });
  return { result, reason: reason ?? 'ok', direction, duplicate: false, student: name, session: session?.subject ?? null };
}

async function markClassAttendanceFromTap(studentId: number, timetableId: number, startTime: string, at: Date) {
  const s = await getSettings();
  const lateAfter = timeToMinutes(startTime) + (Number(s.classroom_late_minutes) || 10);
  const status = minutesOfDay(at) > lateAfter ? 'late' : 'present';
  // A teacher's manual mark always wins over a card tap.
  await exec(
    `INSERT INTO class_attendance (student_id, timetable_id, att_date, status, source, marked_at) VALUES (?,?,?,?,'rfid',?)
     ON DUPLICATE KEY UPDATE status = IF(source = 'manual', status, IF(status = 'absent', VALUES(status), status)),
       marked_at = IF(source = 'manual', marked_at, LEAST(marked_at, VALUES(marked_at)))`,
    [studentId, timetableId, localDate(at), status, at]);
}

/** Estimated occupancy per room: students whose latest granted room tap today was an entry there. */
export async function roomOccupancy() {
  const rows = await query<{ id: number; code: string; name: string; room_type: string; capacity: number | null; present: number; entries_today: number; denied_today: number }>(
    `SELECT r.id, r.code, r.name, r.room_type, r.capacity,
            COALESCE(p.n, 0) AS present, COALESCE(t.entries, 0) AS entries_today, COALESCE(t.denied, 0) AS denied_today
       FROM rooms r
       LEFT JOIN (
         SELECT e.room_id, COUNT(*) AS n FROM room_events e
           JOIN (SELECT student_id, MAX(id) AS mid FROM room_events WHERE result = 'granted' AND occurred_at >= CURDATE() GROUP BY student_id) l ON l.mid = e.id
          WHERE e.direction = 'in' GROUP BY e.room_id
       ) p ON p.room_id = r.id
       LEFT JOIN (
         SELECT room_id, SUM(result = 'granted' AND direction = 'in') AS entries, SUM(result = 'denied') AS denied
           FROM room_events WHERE occurred_at >= CURDATE() GROUP BY room_id
       ) t ON t.room_id = r.id
      ORDER BY r.room_type, r.code`);
  return rows.map((r) => ({ ...r, present: Number(r.present), entries_today: Number(r.entries_today), denied_today: Number(r.denied_today) }));
}
