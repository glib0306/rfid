// Classroom and subject attendance (FR-ATT-004/005/013, SCM-009, SRS 4.5 teacher dashboard).
import { Router } from 'express';
import type { Request } from 'express';
import { z } from 'zod';
import { ah, HttpError, localDate } from '../lib/http.js';
import { query, one, exec } from '../lib/db.js';
import { requirePerm } from '../lib/auth.js';
import { audit } from '../lib/audit.js';
import { broadcast } from '../lib/ws.js';

export const classroomRouter = Router();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** Staff without academic.write only see lessons they teach or classes they are class teacher of. */
function scope(req: Request) {
  if (req.user!.permissions.includes('academic.write') || req.user!.permissions.includes('attendance.write') && req.user!.roles.includes('attendance_officer')) {
    return { sql: '', params: [] as unknown[] };
  }
  return { sql: 'AND (t.teacher_id = ? OR c.class_teacher_id = ?)', params: [req.user!.id, req.user!.id] };
}

async function loadSession(req: Request, id: number) {
  const s = scope(req);
  const t = await one<{ id: number; class_id: number; className: string; subject: string; startTime: string; endTime: string; weekday: number; room: string | null; teacher: string | null }>(
    `SELECT t.id, t.class_id, c.name AS className, sub.name AS subject, TIME_FORMAT(t.start_time, '%H:%i') AS startTime,
            TIME_FORMAT(t.end_time, '%H:%i') AS endTime, t.weekday, r.name AS room, u.full_name AS teacher
       FROM timetables t JOIN classes c ON c.id = t.class_id JOIN subjects sub ON sub.id = t.subject_id
       LEFT JOIN rooms r ON r.id = t.room_id LEFT JOIN users u ON u.id = t.teacher_id
      WHERE t.id = ? ${s.sql}`, [id, ...s.params]);
  if (!t) throw new HttpError(404, 'Lesson not found or not one of yours', 'not_found');
  return t;
}

/** Lessons on a date with attendance counts (teacher dashboard). */
classroomRouter.get('/sessions', requirePerm('attendance.read'), ah(async (req, res) => {
  const q = z.object({ date: date.default(localDate()), mine: z.enum(['1', '0']).optional() }).parse(req.query);
  const weekday = new Date(`${q.date}T12:00:00`).getDay();
  const s = scope(req);
  const mine = q.mine === '1' ? 'AND (t.teacher_id = ? OR c.class_teacher_id = ?)' : '';
  const rows = await query(
    `SELECT t.id, c.id AS classId, c.name AS className, sub.name AS subject, TIME_FORMAT(t.start_time, '%H:%i') AS startTime,
            TIME_FORMAT(t.end_time, '%H:%i') AS endTime, r.name AS room, u.full_name AS teacher,
            (SELECT COUNT(*) FROM student_enrollments e JOIN students st ON st.id = e.student_id WHERE e.class_id = c.id AND e.is_current = 1 AND st.status = 'active') AS enrolled,
            SUM(ca.status = 'present') AS present, SUM(ca.status = 'late') AS late, SUM(ca.status = 'absent') AS absent, SUM(ca.status = 'excused') AS excused
       FROM timetables t JOIN academic_years y ON y.id = t.academic_year_id AND y.is_current = 1
       JOIN classes c ON c.id = t.class_id JOIN subjects sub ON sub.id = t.subject_id
       LEFT JOIN rooms r ON r.id = t.room_id LEFT JOIN users u ON u.id = t.teacher_id
       LEFT JOIN class_attendance ca ON ca.timetable_id = t.id AND ca.att_date = ?
      WHERE t.weekday = ? ${s.sql} ${mine}
      GROUP BY t.id ORDER BY t.start_time, c.name LIMIT 500`,
    [q.date, weekday, ...s.params, ...(mine ? [req.user!.id, req.user!.id] : [])]);
  const holiday = await one<{ name: string }>('SELECT name FROM holidays WHERE holiday_date = ?', [q.date]);
  res.json({ date: q.date, holiday: holiday?.name ?? null, sessions: (rows as Record<string, unknown>[]).map((r) => ({
    ...r, present: Number(r.present ?? 0), late: Number(r.late ?? 0), absent: Number(r.absent ?? 0), excused: Number(r.excused ?? 0), enrolled: Number(r.enrolled),
  })) });
}));

/** Class list for one lesson: classroom status next to campus status (FR-ATT-013). */
classroomRouter.get('/sessions/:id/roster', requirePerm('attendance.read'), ah(async (req, res) => {
  const id = Number(req.params.id);
  const { date: d } = z.object({ date: date.default(localDate()) }).parse(req.query);
  const t = await loadSession(req, id);
  const rows = await query(
    `SELECT s.id AS studentId, s.admission_no AS admissionNo, CONCAT(s.first_name, ' ', s.last_name) AS name,
            ca.id AS classAttendanceId, COALESCE(ca.status, 'unmarked') AS status, ca.source, ca.marked_at AS markedAt, ca.notes,
            COALESCE(a.status, 'not_arrived') AS campusStatus, a.first_in AS campusIn,
            IF(sp.confirmed_at >= ?, sp.state, NULL) AS onCampus
       FROM student_enrollments e JOIN students s ON s.id = e.student_id
       LEFT JOIN class_attendance ca ON ca.student_id = s.id AND ca.timetable_id = ? AND ca.att_date = ?
       LEFT JOIN attendance a ON a.student_id = s.id AND a.att_date = ?
       LEFT JOIN student_presence sp ON sp.student_id = s.id
      WHERE e.class_id = ? AND e.is_current = 1 AND s.status = 'active'
      ORDER BY s.last_name, s.first_name`, [d, id, d, d, t.class_id]);
  res.json({ session: t, date: d, rows });
}));

/** Teacher marks one student (manual marks override card taps). */
classroomRouter.post('/sessions/:id/mark', requirePerm('class_attendance.write'), ah(async (req, res) => {
  const id = Number(req.params.id);
  const b = z.object({ date: date.default(localDate()), studentId: z.number().int(), status: z.enum(['present', 'late', 'absent', 'excused']), notes: z.string().max(255).optional() }).parse(req.body);
  const t = await loadSession(req, id);
  if (b.date > localDate()) throw new HttpError(400, 'Cannot mark attendance for a future date', 'future');
  const enrolled = await one('SELECT 1 FROM student_enrollments WHERE student_id = ? AND class_id = ? AND is_current = 1', [b.studentId, t.class_id]);
  if (!enrolled) throw new HttpError(400, 'Student is not in this class', 'not_enrolled');
  const before = await one<{ status: string }>('SELECT status FROM class_attendance WHERE student_id = ? AND timetable_id = ? AND att_date = ?', [b.studentId, id, b.date]);
  await exec(
    `INSERT INTO class_attendance (student_id, timetable_id, att_date, status, source, marked_by, notes) VALUES (?,?,?,?,'manual',?,?)
     ON DUPLICATE KEY UPDATE status = VALUES(status), source = 'manual', marked_by = VALUES(marked_by), notes = VALUES(notes), marked_at = NOW(3)`,
    [b.studentId, id, b.date, b.status, req.user!.id, b.notes ?? null]);
  await audit(req, 'class_attendance.mark', 'timetable', id, { ...b, from: before?.status ?? null });
  broadcast('attendance.updated', { studentId: b.studentId, date: b.date, timetableId: id });
  res.json({ ok: true });
}));

/** Marks everyone in the class who has no mark yet as present, or as absent when the lesson ends. */
classroomRouter.post('/sessions/:id/bulk', requirePerm('class_attendance.write'), ah(async (req, res) => {
  const id = Number(req.params.id);
  const b = z.object({ date: date.default(localDate()), status: z.enum(['present', 'absent']) }).parse(req.body);
  const t = await loadSession(req, id);
  const r = await exec(
    `INSERT INTO class_attendance (student_id, timetable_id, att_date, status, source, marked_by)
     SELECT s.id, ?, ?, ?, 'manual', ? FROM student_enrollments e JOIN students s ON s.id = e.student_id
      WHERE e.class_id = ? AND e.is_current = 1 AND s.status = 'active'
        AND NOT EXISTS (SELECT 1 FROM class_attendance ca WHERE ca.student_id = s.id AND ca.timetable_id = ? AND ca.att_date = ?)`,
    [id, b.date, b.status, req.user!.id, t.class_id, id, b.date]);
  await audit(req, 'class_attendance.bulk', 'timetable', id, { ...b, marked: r.affectedRows });
  broadcast('attendance.updated', { date: b.date, timetableId: id });
  res.json({ marked: r.affectedRows });
}));

/** Per-subject attendance percentages for a student (FR-ATT-005/011). */
classroomRouter.get('/students/:id/subjects', requirePerm('attendance.read'), ah(async (req, res) => {
  res.json(await query(
    `SELECT sub.name AS subject, COUNT(*) AS lessons, SUM(ca.status IN ('present','late')) AS attended, SUM(ca.status = 'late') AS late,
            SUM(ca.status = 'absent') AS absent, SUM(ca.status = 'excused') AS excused,
            ROUND(100 * SUM(ca.status IN ('present','late')) / NULLIF(SUM(ca.status <> 'excused'), 0), 1) AS percentage
       FROM class_attendance ca JOIN timetables t ON t.id = ca.timetable_id JOIN subjects sub ON sub.id = t.subject_id
      WHERE ca.student_id = ? GROUP BY sub.id ORDER BY sub.name`, [Number(req.params.id)]));
}));
