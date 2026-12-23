import { Router } from 'express';
import { z } from 'zod';
import ExcelJS from 'exceljs';
import { ah, HttpError, localDate } from '../lib/http.js';
import { query, one, exec, tx } from '../lib/db.js';
import { requirePerm } from '../lib/auth.js';
import { audit } from '../lib/audit.js';
import { broadcast } from '../lib/ws.js';
import { dayInfo, schoolDaysBetween } from '../services/calendar.js';

export const attendanceRouter = Router();

const dateParam = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const STATUS = z.enum(['present', 'late', 'absent', 'excused']);

/**
 * All active students for a date, with their attendance row if any. Students with no row
 * are shown as 'not_arrived' (before the day is closed) and count as absent.
 */
async function dayRoster(date: string, classId?: number) {
  return query<{ studentId: number; attendanceId: number | null; status: string }>(
    `SELECT s.id AS studentId, s.admission_no AS admissionNo, CONCAT(s.first_name, ' ', s.last_name) AS name,
            c.name AS className, a.id AS attendanceId, COALESCE(a.status, 'not_arrived') AS status,
            a.first_in AS firstIn, a.last_out AS lastOut, a.early_departure AS earlyDeparture, a.source, a.notes
       FROM students s
       LEFT JOIN student_enrollments e ON e.student_id = s.id AND e.is_current = 1
       LEFT JOIN classes c ON c.id = e.class_id
       LEFT JOIN attendance a ON a.student_id = s.id AND a.att_date = ?
      WHERE s.status = 'active' ${classId ? 'AND c.id = ?' : ''}
      ORDER BY c.name, s.last_name, s.first_name`, classId ? [date, classId] : [date]);
}

attendanceRouter.get('/', requirePerm('attendance.read'), ah(async (req, res) => {
  const q = z.object({ date: dateParam.default(localDate()), classId: z.coerce.number().int().optional(), status: z.string().optional() }).parse(req.query);
  let rows = await dayRoster(q.date, q.classId);
  if (q.status) rows = rows.filter((r) => r.status === q.status || (q.status === 'absent' && r.status === 'not_arrived'));
  res.json(rows);
}));

/** Daily summary (FR-ATT-003/012). */
attendanceRouter.get('/daily', requirePerm('attendance.read'), ah(async (req, res) => {
  const { date } = z.object({ date: dateParam.default(localDate()) }).parse(req.query);
  const rows = await dayRoster(date);
  const { isSchoolDay, holiday } = await dayInfo(date);
  const count = (st: string) => rows.filter((r) => r.status === st).length;
  const earlyDepartures = (await one<{ n: number }>('SELECT COUNT(*) AS n FROM attendance WHERE att_date = ? AND early_departure = 1', [date]))?.n ?? 0;
  const total = rows.length;
  const attended = count('present') + count('late');
  res.json({
    date, isSchoolDay, holiday, total, present: count('present'), late: count('late'), excused: count('excused'),
    absent: count('absent') + count('not_arrived'), notArrivedYet: count('not_arrived'), earlyDepartures: Number(earlyDepartures),
    attendanceRate: total ? +((attended / total) * 100).toFixed(1) : 0,
  });
}));

attendanceRouter.get('/absent', requirePerm('attendance.read'), ah(async (req, res) => {
  const { date } = z.object({ date: dateParam.default(localDate()) }).parse(req.query);
  res.json((await dayRoster(date)).filter((r) => r.status === 'absent' || r.status === 'not_arrived'));
}));

attendanceRouter.get('/late', requirePerm('attendance.read'), ah(async (req, res) => {
  const { date } = z.object({ date: dateParam.default(localDate()) }).parse(req.query);
  res.json((await dayRoster(date)).filter((r) => r.status === 'late'));
}));

/** Per-student percentages for a month (FR-ATT-011/012). */
attendanceRouter.get('/monthly', requirePerm('attendance.read'), ah(async (req, res) => {
  const { month } = z.object({ month: z.string().regex(/^\d{4}-\d{2}$/).default(localDate().slice(0, 7)) }).parse(req.query);
  const first = `${month}-01`;
  const last = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0);
  const today = localDate();
  const end = localDate(last) < today ? localDate(last) : today;
  const days = end >= first ? await schoolDaysBetween(first, end) : [];
  const rows = await query<{ studentId: number; admissionNo: string; name: string; className: string; present: number; late: number; excused: number }>(
    `SELECT s.id AS studentId, s.admission_no AS admissionNo, CONCAT(s.first_name, ' ', s.last_name) AS name, c.name AS className,
            SUM(a.status = 'present') AS present, SUM(a.status = 'late') AS late, SUM(a.status = 'excused') AS excused
       FROM students s
       LEFT JOIN student_enrollments e ON e.student_id = s.id AND e.is_current = 1
       LEFT JOIN classes c ON c.id = e.class_id
       LEFT JOIN attendance a ON a.student_id = s.id AND DATE_FORMAT(a.att_date, '%Y-%m') = ?
      WHERE s.status = 'active' GROUP BY s.id ORDER BY c.name, s.last_name`, [month]);
  res.json({
    month, schoolDays: days.length,
    rows: rows.map((r) => {
      const attended = Number(r.present) + Number(r.late);
      return { ...r, present: Number(r.present), late: Number(r.late), excused: Number(r.excused),
        absent: Math.max(0, days.length - attended - Number(r.excused)),
        percentage: days.length ? +((attended / days.length) * 100).toFixed(1) : null };
    }),
  });
}));

/** Manual entry, e.g. an excused absence (FR-ATT-008/009). */
attendanceRouter.post('/', requirePerm('attendance.write'), ah(async (req, res) => {
  const b = z.object({ studentId: z.number().int(), date: dateParam, status: STATUS, reason: z.string().trim().min(3).max(255) }).parse(req.body);
  const existing = await one<{ id: number }>('SELECT id FROM attendance WHERE student_id = ? AND att_date = ?', [b.studentId, b.date]);
  if (existing) throw new HttpError(409, 'A record already exists for that day; correct it instead', 'exists');
  const r = await exec(`INSERT INTO attendance (student_id, att_date, status, source, notes) VALUES (?,?,?,'manual',?)`, [b.studentId, b.date, b.status, b.reason]);
  await exec('INSERT INTO attendance_corrections (attendance_id, old_status, new_status, reason, corrected_by) VALUES (?,?,?,?,?)',
    [r.insertId, null, b.status, b.reason, req.user!.id]);
  await audit(req, 'attendance.create', 'attendance', r.insertId, b);
  broadcast('attendance.updated', { studentId: b.studentId, date: b.date });
  res.status(201).json({ id: r.insertId });
}));

/** Authorized correction with history (FR-ATT-010/014). */
attendanceRouter.put('/:id', requirePerm('attendance.write'), ah(async (req, res) => {
  const id = Number(req.params.id);
  const b = z.object({ status: STATUS, reason: z.string().trim().min(3).max(255) }).parse(req.body);
  await tx(async (conn) => {
    const a = await one<{ status: string; student_id: number }>('SELECT status, student_id FROM attendance WHERE id = ? FOR UPDATE', [id], conn);
    if (!a) throw new HttpError(404, 'Attendance record not found', 'not_found');
    await exec(`UPDATE attendance SET status = ?, source = 'manual', notes = ? WHERE id = ?`, [b.status, b.reason, id], conn);
    await exec('INSERT INTO attendance_corrections (attendance_id, old_status, new_status, reason, corrected_by) VALUES (?,?,?,?,?)',
      [id, a.status, b.status, b.reason, req.user!.id], conn);
    await audit(req, 'attendance.correct', 'attendance', id, { from: a.status, to: b.status, reason: b.reason }, conn);
  });
  res.json({ ok: true });
}));

attendanceRouter.get('/:id/corrections', requirePerm('attendance.read'), ah(async (req, res) => {
  res.json(await query(
    `SELECT c.old_status AS oldStatus, c.new_status AS newStatus, c.reason, c.corrected_at AS correctedAt, u.username AS correctedBy
       FROM attendance_corrections c JOIN users u ON u.id = c.corrected_by WHERE c.attendance_id = ? ORDER BY c.corrected_at DESC`, [Number(req.params.id)]));
}));

/** End of day: write 'absent' rows for active students who never arrived. */
attendanceRouter.post('/close-day', requirePerm('attendance.write'), ah(async (req, res) => {
  const { date, force } = z.object({ date: dateParam.default(localDate()), force: z.boolean().default(false) }).parse(req.body ?? {});
  const info = await dayInfo(date);
  if (!info.isSchoolDay && !force) {
    throw new HttpError(400, info.holiday ? `${date} is a holiday (${info.holiday}); nobody is marked absent` : `${date} is not a school day`, 'not_school_day');
  }
  const r = await exec(
    `INSERT INTO attendance (student_id, att_date, status, source)
     SELECT s.id, ?, 'absent', 'system' FROM students s
      WHERE s.status = 'active' AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.student_id = s.id AND a.att_date = ?)`, [date, date]);
  await audit(req, 'attendance.close_day', 'attendance', date, { absentRows: r.affectedRows });
  res.json({ date, absentRecorded: r.affectedRows });
}));

/** Excel export (SRS 3.18). */
attendanceRouter.get('/export', requirePerm('reports.export'), ah(async (req, res) => {
  const { date } = z.object({ date: dateParam.default(localDate()) }).parse(req.query);
  const rows = await dayRoster(date);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'SmartCampus RFID';
  const ws = wb.addWorksheet(`Attendance ${date}`);
  ws.columns = [
    { header: 'Admission No', key: 'admissionNo', width: 14 }, { header: 'Name', key: 'name', width: 28 },
    { header: 'Class', key: 'className', width: 14 }, { header: 'Status', key: 'status', width: 12 },
    { header: 'First In', key: 'firstIn', width: 20 }, { header: 'Last Out', key: 'lastOut', width: 20 },
    { header: 'Early Departure', key: 'earlyDeparture', width: 15 }, { header: 'Source', key: 'source', width: 10 },
    { header: 'Notes', key: 'notes', width: 30 },
  ];
  ws.getRow(1).font = { bold: true };
  for (const r of rows as Record<string, unknown>[]) {
    ws.addRow({ ...r, status: r.status === 'not_arrived' ? 'absent' : r.status, earlyDeparture: r.earlyDeparture ? 'Yes' : '' });
  }
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  await audit(req, 'report.export', 'attendance', date, { rows: rows.length, format: 'xlsx' });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="attendance-${date}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
}));
