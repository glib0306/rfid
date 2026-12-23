// Academic management (SCM-008) and classroom registration (SCM-009).
import { Router } from 'express';
import { z } from 'zod';
import { ah, HttpError } from '../lib/http.js';
import { query, one, exec, isDuplicateKey } from '../lib/db.js';
import { requirePerm } from '../lib/auth.js';
import { audit } from '../lib/audit.js';

export const academicRouter = Router();

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const time = z.string().regex(/^\d{2}:\d{2}$/);
const dup = (e: unknown, msg: string) => { if (isDuplicateKey(e)) throw new HttpError(409, msg, 'duplicate'); throw e; };
const read = requirePerm('academic.read');
const write = requirePerm('academic.write');

async function currentYearId() {
  const y = await one<{ id: number }>('SELECT id FROM academic_years WHERE is_current = 1');
  if (!y) throw new HttpError(400, 'No current academic year configured', 'no_year');
  return y.id;
}

// ---- Academic years and terms ----
academicRouter.get('/years', read, ah(async (_req, res) => {
  res.json(await query(`SELECT id, name, DATE_FORMAT(start_date, '%Y-%m-%d') AS startDate, DATE_FORMAT(end_date, '%Y-%m-%d') AS endDate, is_current AS isCurrent FROM academic_years ORDER BY start_date DESC`));
}));
academicRouter.post('/years', write, ah(async (req, res) => {
  const b = z.object({ name: z.string().trim().min(4).max(50), startDate: date, endDate: date, makeCurrent: z.boolean().default(false) }).parse(req.body);
  try {
    const r = await exec('INSERT INTO academic_years (name, start_date, end_date) VALUES (?,?,?)', [b.name, b.startDate, b.endDate]);
    if (b.makeCurrent) { await exec('UPDATE academic_years SET is_current = (id = ?)', [r.insertId]); }
    await audit(req, 'academic.year_create', 'academic_year', r.insertId, b);
    res.status(201).json({ id: r.insertId });
  } catch (e) { dup(e, 'That academic year already exists'); }
}));
academicRouter.post('/years/:id/current', write, ah(async (req, res) => {
  await exec('UPDATE academic_years SET is_current = (id = ?)', [Number(req.params.id)]);
  await audit(req, 'academic.year_current', 'academic_year', req.params.id);
  res.json({ ok: true });
}));
academicRouter.get('/terms', read, ah(async (_req, res) => {
  res.json(await query(`SELECT t.id, t.name, DATE_FORMAT(t.start_date, '%Y-%m-%d') AS startDate, DATE_FORMAT(t.end_date, '%Y-%m-%d') AS endDate, y.name AS academicYear
    FROM terms t JOIN academic_years y ON y.id = t.academic_year_id ORDER BY t.start_date`));
}));
academicRouter.post('/terms', write, ah(async (req, res) => {
  const b = z.object({ name: z.string().trim().min(1).max(50), startDate: date, endDate: date }).parse(req.body);
  try {
    const r = await exec('INSERT INTO terms (academic_year_id, name, start_date, end_date) VALUES (?,?,?,?)', [await currentYearId(), b.name, b.startDate, b.endDate]);
    await audit(req, 'academic.term_create', 'term', r.insertId, b);
    res.status(201).json({ id: r.insertId });
  } catch (e) { dup(e, 'That term already exists'); }
}));

// ---- Classes ----
academicRouter.get('/classes', requirePerm('students.read'), ah(async (_req, res) => {
  res.json(await query(
    `SELECT c.id, c.name, c.grade, c.section, y.name AS academicYear, u.full_name AS classTeacher, c.class_teacher_id AS classTeacherId,
            r.name AS homeRoom, c.home_room_id AS homeRoomId,
            (SELECT COUNT(*) FROM student_enrollments e JOIN students s ON s.id = e.student_id
              WHERE e.class_id = c.id AND e.is_current = 1 AND s.status = 'active') AS students
       FROM classes c JOIN academic_years y ON y.id = c.academic_year_id LEFT JOIN users u ON u.id = c.class_teacher_id LEFT JOIN rooms r ON r.id = c.home_room_id
      WHERE y.is_current = 1 ORDER BY c.grade + 0, c.section`));
}));
academicRouter.post('/classes', write, ah(async (req, res) => {
  const b = z.object({ grade: z.string().trim().min(1).max(20), section: z.string().trim().min(1).max(20), classTeacherId: z.number().int().nullable().optional(), homeRoomId: z.number().int().nullable().optional() }).parse(req.body);
  try {
    const r = await exec('INSERT INTO classes (academic_year_id, grade, section, name, class_teacher_id, home_room_id) VALUES (?,?,?,?,?,?)',
      [await currentYearId(), b.grade, b.section, `Grade ${b.grade}${b.section}`, b.classTeacherId ?? null, b.homeRoomId ?? null]);
    await audit(req, 'class.create', 'class', r.insertId, b);
    res.status(201).json({ id: r.insertId });
  } catch (e) { dup(e, 'That class already exists this year'); }
}));
academicRouter.put('/classes/:id', write, ah(async (req, res) => {
  const b = z.object({ classTeacherId: z.number().int().nullable().optional(), homeRoomId: z.number().int().nullable().optional() }).parse(req.body);
  await exec('UPDATE classes SET class_teacher_id = IF(?, ?, class_teacher_id), home_room_id = IF(?, ?, home_room_id) WHERE id = ?',
    [b.classTeacherId !== undefined, b.classTeacherId ?? null, b.homeRoomId !== undefined, b.homeRoomId ?? null, Number(req.params.id)]);
  await audit(req, 'class.update', 'class', req.params.id, b);
  res.json({ ok: true });
}));

// ---- Teachers (users with a teaching role) ----
academicRouter.get('/teachers', read, ah(async (_req, res) => {
  res.json(await query(
    `SELECT DISTINCT u.id, u.full_name AS fullName, u.username FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
      WHERE r.code IN ('teacher','class_teacher') AND u.is_active = 1 ORDER BY u.full_name`));
}));

// ---- Subjects ----
academicRouter.get('/subjects', read, ah(async (_req, res) => { res.json(await query('SELECT id, code, name FROM subjects ORDER BY name')); }));
academicRouter.post('/subjects', write, ah(async (req, res) => {
  const b = z.object({ code: z.string().trim().min(1).max(20), name: z.string().trim().min(1).max(100) }).parse(req.body);
  try {
    const r = await exec('INSERT INTO subjects (code, name) VALUES (?,?)', [b.code.toUpperCase(), b.name]);
    await audit(req, 'subject.create', 'subject', r.insertId, b);
    res.status(201).json({ id: r.insertId });
  } catch (e) { dup(e, 'Subject code already exists'); }
}));

// ---- Rooms (classrooms, labs, library) ----
academicRouter.get('/rooms', read, ah(async (_req, res) => {
  res.json(await query(
    `SELECT r.id, r.code, r.name, r.room_type AS roomType, r.capacity, b.name AS building, r.building_id AS buildingId,
            TIME_FORMAT(r.open_time, '%H:%i') AS openTime, TIME_FORMAT(r.close_time, '%H:%i') AS closeTime,
            (SELECT COUNT(*) FROM devices d WHERE d.room_id = r.id) AS readers
       FROM rooms r JOIN buildings b ON b.id = r.building_id ORDER BY r.room_type, r.code`));
}));
academicRouter.get('/buildings', read, ah(async (_req, res) => { res.json(await query('SELECT id, code, name FROM buildings ORDER BY name')); }));
const roomBody = z.object({
  code: z.string().trim().min(1).max(30), name: z.string().trim().min(1).max(100), buildingId: z.number().int(),
  roomType: z.enum(['classroom', 'lab', 'library', 'hall', 'other']), capacity: z.number().int().min(1).max(5000).nullable().optional(),
  openTime: time.nullable().optional(), closeTime: time.nullable().optional(),
});
academicRouter.post('/rooms', write, ah(async (req, res) => {
  const b = roomBody.parse(req.body);
  try {
    const r = await exec('INSERT INTO rooms (code, name, building_id, room_type, capacity, open_time, close_time) VALUES (?,?,?,?,?,?,?)',
      [b.code, b.name, b.buildingId, b.roomType, b.capacity ?? null, b.openTime ?? null, b.closeTime ?? null]);
    await audit(req, 'room.create', 'room', r.insertId, b);
    res.status(201).json({ id: r.insertId });
  } catch (e) { dup(e, 'Room code already exists'); }
}));
academicRouter.put('/rooms/:id', write, ah(async (req, res) => {
  const b = roomBody.partial().parse(req.body);
  await exec(`UPDATE rooms SET name = COALESCE(?, name), room_type = COALESCE(?, room_type), capacity = IF(?, ?, capacity),
      open_time = IF(?, ?, open_time), close_time = IF(?, ?, close_time) WHERE id = ?`,
    [b.name ?? null, b.roomType ?? null, b.capacity !== undefined, b.capacity ?? null, b.openTime !== undefined, b.openTime ?? null,
      b.closeTime !== undefined, b.closeTime ?? null, Number(req.params.id)]);
  await audit(req, 'room.update', 'room', req.params.id, b);
  res.json({ ok: true });
}));

// ---- Timetable ----
academicRouter.get('/timetable', read, ah(async (req, res) => {
  const q = z.object({ classId: z.coerce.number().int().optional(), teacherId: z.coerce.number().int().optional(), roomId: z.coerce.number().int().optional(), weekday: z.coerce.number().int().min(0).max(6).optional() }).parse(req.query);
  const where = ['y.is_current = 1'];
  const params: unknown[] = [];
  if (q.classId) { where.push('t.class_id = ?'); params.push(q.classId); }
  if (q.teacherId) { where.push('t.teacher_id = ?'); params.push(q.teacherId); }
  if (q.roomId) { where.push('t.room_id = ?'); params.push(q.roomId); }
  if (q.weekday !== undefined) { where.push('t.weekday = ?'); params.push(q.weekday); }
  res.json(await query(
    `SELECT t.id, t.weekday, TIME_FORMAT(t.start_time, '%H:%i') AS startTime, TIME_FORMAT(t.end_time, '%H:%i') AS endTime,
            t.class_id AS classId, c.name AS className, t.subject_id AS subjectId, s.name AS subject, t.teacher_id AS teacherId, u.full_name AS teacher,
            t.room_id AS roomId, r.name AS room
       FROM timetables t JOIN academic_years y ON y.id = t.academic_year_id JOIN classes c ON c.id = t.class_id JOIN subjects s ON s.id = t.subject_id
       LEFT JOIN users u ON u.id = t.teacher_id LEFT JOIN rooms r ON r.id = t.room_id
      WHERE ${where.join(' AND ')} ORDER BY t.weekday, t.start_time, c.name LIMIT 2000`, params));
}));
academicRouter.post('/timetable', write, ah(async (req, res) => {
  const b = z.object({ classId: z.number().int(), subjectId: z.number().int(), teacherId: z.number().int().nullable().optional(), roomId: z.number().int().nullable().optional(),
    weekday: z.number().int().min(0).max(6), startTime: time, endTime: time }).parse(req.body);
  if (b.endTime <= b.startTime) throw new HttpError(400, 'End time must be after start time', 'bad_time');
  // Refuse double-booking a class, teacher or room in overlapping slots.
  const clash = await one<{ what: string }>(
    `SELECT CASE WHEN t.class_id = ? THEN 'class' WHEN t.teacher_id = ? THEN 'teacher' ELSE 'room' END AS what
       FROM timetables t JOIN academic_years y ON y.id = t.academic_year_id AND y.is_current = 1
      WHERE t.weekday = ? AND t.start_time < ? AND t.end_time > ? AND (t.class_id = ? OR (t.teacher_id IS NOT NULL AND t.teacher_id = ?) OR (t.room_id IS NOT NULL AND t.room_id = ?))
      LIMIT 1`, [b.classId, b.teacherId ?? -1, b.weekday, b.endTime, b.startTime, b.classId, b.teacherId ?? -1, b.roomId ?? -1]);
  if (clash) throw new HttpError(409, `That slot overlaps another lesson for the same ${clash.what}`, 'clash');
  const r = await exec('INSERT INTO timetables (academic_year_id, class_id, subject_id, teacher_id, room_id, weekday, start_time, end_time) VALUES (?,?,?,?,?,?,?,?)',
    [await currentYearId(), b.classId, b.subjectId, b.teacherId ?? null, b.roomId ?? null, b.weekday, b.startTime, b.endTime]);
  await audit(req, 'timetable.create', 'timetable', r.insertId, b);
  res.status(201).json({ id: r.insertId });
}));
academicRouter.delete('/timetable/:id', write, ah(async (req, res) => {
  const id = Number(req.params.id);
  const used = await one('SELECT id FROM class_attendance WHERE timetable_id = ? LIMIT 1', [id]);
  if (used) throw new HttpError(409, 'This lesson already has attendance records and cannot be deleted', 'in_use');
  await exec('DELETE FROM timetables WHERE id = ?', [id]);
  await audit(req, 'timetable.delete', 'timetable', id);
  res.json({ ok: true });
}));

// ---- Holidays and calendar ----
academicRouter.get('/holidays', read, ah(async (_req, res) => {
  res.json(await query(`SELECT id, DATE_FORMAT(holiday_date, '%Y-%m-%d') AS date, name FROM holidays ORDER BY holiday_date`));
}));
academicRouter.post('/holidays', write, ah(async (req, res) => {
  const b = z.object({ date, name: z.string().trim().min(1).max(100) }).parse(req.body);
  try {
    const r = await exec('INSERT INTO holidays (holiday_date, name) VALUES (?,?)', [b.date, b.name]);
    await audit(req, 'holiday.create', 'holiday', r.insertId, b);
    res.status(201).json({ id: r.insertId });
  } catch (e) { dup(e, 'A holiday is already set on that date'); }
}));
academicRouter.delete('/holidays/:id', write, ah(async (req, res) => {
  await exec('DELETE FROM holidays WHERE id = ?', [Number(req.params.id)]);
  await audit(req, 'holiday.delete', 'holiday', req.params.id);
  res.json({ ok: true });
}));
