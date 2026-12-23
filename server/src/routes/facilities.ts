// Library and laboratory management, room readers (SCM-009/010/011).
import { Router } from 'express';
import { z } from 'zod';
import { ah, HttpError, localDate } from '../lib/http.js';
import { query, one, exec } from '../lib/db.js';
import { requireAuth, requirePerm, requireDevice } from '../lib/auth.js';
import { audit } from '../lib/audit.js';
import { processRoomTap, roomOccupancy } from '../services/facilities.js';

export const facilitiesRouter = Router();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** Signed tap from a classroom, lab or library reader. Idempotent on eventId. */
facilitiesRouter.post('/taps', requireDevice, ah(async (req, res) => {
  if (req.device!.type !== 'room_reader') throw new HttpError(403, 'Only room readers can post room taps', 'forbidden');
  const b = z.object({ events: z.array(z.object({ eventId: z.string().min(8).max(64), credentialId: z.string().min(1).max(64), occurredAt: z.coerce.date() })).min(1).max(500) }).parse(req.body);
  const results = [];
  for (const e of b.events) results.push({ eventId: e.eventId, ...(await processRoomTap(req.device!, e)) });
  res.json({ results });
}));

facilitiesRouter.use(requireAuth);

facilitiesRouter.get('/occupancy', requirePerm('facilities.read'), ah(async (_req, res) => { res.json(await roomOccupancy()); }));

facilitiesRouter.get('/events', requirePerm('facilities.read'), ah(async (req, res) => {
  const q = z.object({ roomId: z.coerce.number().int().optional(), result: z.enum(['granted', 'denied']).optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }).parse(req.query);
  const where: string[] = [];
  const params: unknown[] = [];
  if (q.roomId) { where.push('e.room_id = ?'); params.push(q.roomId); }
  if (q.result) { where.push('e.result = ?'); params.push(q.result); }
  res.json(await query(
    `SELECT e.id, e.occurred_at AS occurredAt, r.name AS room, r.room_type AS roomType, e.direction, e.result, e.reason,
            COALESCE(CONCAT(s.first_name, ' ', s.last_name), e.credential_id) AS who, s.admission_no AS admissionNo, sub.name AS lesson
       FROM room_events e JOIN rooms r ON r.id = e.room_id LEFT JOIN students s ON s.id = e.student_id
       LEFT JOIN timetables t ON t.id = e.timetable_id LEFT JOIN subjects sub ON sub.id = t.subject_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY e.occurred_at DESC LIMIT ?`, [...params, q.limit]));
}));

// ---- Lab authorizations ----
facilitiesRouter.get('/labs/authorizations', requirePerm('facilities.read'), ah(async (req, res) => {
  const { roomId } = z.object({ roomId: z.coerce.number().int().optional() }).parse(req.query);
  res.json(await query(
    `SELECT la.id, r.name AS lab, la.room_id AS roomId, CONCAT(s.first_name, ' ', s.last_name) AS student, s.admission_no AS admissionNo,
            c.name AS className, u.full_name AS teacher, DATE_FORMAT(la.valid_from, '%Y-%m-%d') AS validFrom,
            DATE_FORMAT(la.valid_to, '%Y-%m-%d') AS validTo, la.note, g.username AS grantedBy,
            (la.valid_to IS NULL OR la.valid_to >= CURDATE()) AS current
       FROM lab_authorizations la JOIN rooms r ON r.id = la.room_id LEFT JOIN students s ON s.id = la.student_id
       LEFT JOIN classes c ON c.id = la.class_id LEFT JOIN users u ON u.id = la.user_id JOIN users g ON g.id = la.granted_by
      ${roomId ? 'WHERE la.room_id = ?' : ''} ORDER BY la.created_at DESC`, roomId ? [roomId] : []));
}));
facilitiesRouter.post('/labs/authorizations', requirePerm('facilities.write'), ah(async (req, res) => {
  const b = z.object({ roomId: z.number().int(), studentId: z.number().int().optional(), classId: z.number().int().optional(), userId: z.number().int().optional(),
    validFrom: date.default(localDate()), validTo: date.nullable().optional(), note: z.string().max(255).optional() }).parse(req.body);
  if ([b.studentId, b.classId, b.userId].filter(Boolean).length !== 1) throw new HttpError(400, 'Give exactly one of student, class or teacher', 'bad_target');
  const room = await one<{ room_type: string }>('SELECT room_type FROM rooms WHERE id = ?', [b.roomId]);
  if (room?.room_type !== 'lab') throw new HttpError(400, 'That room is not a lab', 'not_lab');
  const r = await exec('INSERT INTO lab_authorizations (room_id, student_id, class_id, user_id, valid_from, valid_to, note, granted_by) VALUES (?,?,?,?,?,?,?,?)',
    [b.roomId, b.studentId ?? null, b.classId ?? null, b.userId ?? null, b.validFrom, b.validTo ?? null, b.note ?? null, req.user!.id]);
  await audit(req, 'lab.authorize', 'lab_authorization', r.insertId, b);
  res.status(201).json({ id: r.insertId });
}));
facilitiesRouter.post('/labs/authorizations/:id/end', requirePerm('facilities.write'), ah(async (req, res) => {
  await exec('UPDATE lab_authorizations SET valid_to = LEAST(COALESCE(valid_to, CURDATE() - INTERVAL 1 DAY), CURDATE() - INTERVAL 1 DAY) WHERE id = ?', [Number(req.params.id)]);
  await audit(req, 'lab.authorization_end', 'lab_authorization', req.params.id);
  res.json({ ok: true });
}));

// ---- Library loans (borrowing integration) ----
facilitiesRouter.get('/library/loans', requirePerm('facilities.read'), ah(async (req, res) => {
  const q = z.object({ status: z.enum(['open', 'overdue', 'returned', 'all']).default('open'), studentId: z.coerce.number().int().optional() }).parse(req.query);
  const where = [q.status === 'open' ? 'l.returned_at IS NULL' : q.status === 'overdue' ? 'l.returned_at IS NULL AND l.due_date < CURDATE()' : q.status === 'returned' ? 'l.returned_at IS NOT NULL' : '1=1'];
  const params: unknown[] = [];
  if (q.studentId) { where.push('l.student_id = ?'); params.push(q.studentId); }
  res.json(await query(
    `SELECT l.id, l.item_code AS itemCode, l.title, l.borrowed_at AS borrowedAt, DATE_FORMAT(l.due_date, '%Y-%m-%d') AS dueDate, l.returned_at AS returnedAt,
            CONCAT(s.first_name, ' ', s.last_name) AS student, s.admission_no AS admissionNo, (l.returned_at IS NULL AND l.due_date < CURDATE()) AS overdue
       FROM library_loans l JOIN students s ON s.id = l.student_id WHERE ${where.join(' AND ')} ORDER BY l.borrowed_at DESC LIMIT 500`, params));
}));
/** Lend by student card (credential ID from the desk reader) or student ID. */
facilitiesRouter.post('/library/loans', requirePerm('facilities.write'), ah(async (req, res) => {
  const b = z.object({ studentId: z.number().int().optional(), credentialId: z.string().optional(), itemCode: z.string().trim().min(1).max(50),
    title: z.string().trim().min(1).max(200), dueDate: date }).parse(req.body);
  let studentId = b.studentId;
  if (!studentId && b.credentialId) {
    const c = await one<{ student_id: number; status: string }>(
      `SELECT a.student_id, c.status FROM rfid_cards c JOIN card_assignments a ON a.card_id = c.id AND a.is_active = 1 WHERE c.credential_id = ?`, [b.credentialId]);
    if (!c) throw new HttpError(404, 'Card is not assigned to a student', 'unknown_card');
    if (c.status !== 'active') throw new HttpError(409, `Card is ${c.status}`, 'card_inactive');
    studentId = c.student_id;
  }
  if (!studentId) throw new HttpError(400, 'Give a student or a card', 'no_student');
  const open = await one('SELECT id FROM library_loans WHERE item_code = ? AND returned_at IS NULL', [b.itemCode]);
  if (open) throw new HttpError(409, 'That item is already on loan', 'on_loan');
  const r = await exec('INSERT INTO library_loans (student_id, item_code, title, due_date, created_by) VALUES (?,?,?,?,?)', [studentId, b.itemCode, b.title, b.dueDate, req.user!.id]);
  await audit(req, 'library.loan', 'library_loan', r.insertId, { ...b, studentId });
  res.status(201).json({ id: r.insertId });
}));
facilitiesRouter.post('/library/loans/:id/return', requirePerm('facilities.write'), ah(async (req, res) => {
  const r = await exec('UPDATE library_loans SET returned_at = NOW(3) WHERE id = ? AND returned_at IS NULL', [Number(req.params.id)]);
  if (!r.affectedRows) throw new HttpError(404, 'Loan not found or already returned', 'not_found');
  await audit(req, 'library.return', 'library_loan', req.params.id);
  res.json({ ok: true });
}));
