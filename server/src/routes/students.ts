import { Router } from 'express';
import { z } from 'zod';
import { ah, HttpError } from '../lib/http.js';
import { query, one, exec, tx, isDuplicateKey } from '../lib/db.js';
import { requirePerm } from '../lib/auth.js';
import { audit } from '../lib/audit.js';

export const studentsRouter = Router();

const STATUSES = ['active', 'suspended', 'transferred', 'graduated', 'withdrawn'] as const;

const studentBody = z.object({
  admissionNo: z.string().trim().min(1).max(30),
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  gender: z.string().max(20).nullable().optional(),
  photoUrl: z.string().max(255).nullable().optional(),
  classId: z.number().int().positive().nullable().optional(),
});

const SELECT_STUDENT = `
  SELECT s.id, s.admission_no AS admissionNo, s.first_name AS firstName, s.last_name AS lastName,
         DATE_FORMAT(s.date_of_birth, '%Y-%m-%d') AS dateOfBirth, s.gender, s.photo_url AS photoUrl, s.status,
         c.id AS classId, c.name AS className,
         rc.id AS cardId, rc.credential_id AS credentialId, rc.status AS cardStatus,
         sp.state AS presence, sp.confirmed_at AS presenceAt
    FROM students s
    LEFT JOIN student_enrollments e ON e.student_id = s.id AND e.is_current = 1
    LEFT JOIN classes c ON c.id = e.class_id
    LEFT JOIN card_assignments ca ON ca.student_id = s.id AND ca.is_active = 1
    LEFT JOIN rfid_cards rc ON rc.id = ca.card_id
    LEFT JOIN student_presence sp ON sp.student_id = s.id AND sp.confirmed_at >= CURDATE()`;

studentsRouter.get('/', requirePerm('students.read'), ah(async (req, res) => {
  const q = z.object({
    q: z.string().optional(), status: z.enum(STATUSES).optional(), classId: z.coerce.number().int().optional(),
    page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(25),
  }).parse(req.query);
  const where: string[] = [];
  const params: unknown[] = [];
  if (q.q) {
    where.push('(s.admission_no LIKE ? OR s.first_name LIKE ? OR s.last_name LIKE ? OR CONCAT(s.first_name, " ", s.last_name) LIKE ? OR rc.credential_id = ?)');
    const like = `%${q.q}%`;
    params.push(like, like, like, like, q.q);
  }
  if (q.status) { where.push('s.status = ?'); params.push(q.status); }
  if (q.classId) { where.push('c.id = ?'); params.push(q.classId); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = await one<{ n: number }>(`SELECT COUNT(*) AS n FROM (${SELECT_STUDENT} ${w}) t`, params);
  const rows = await query(`${SELECT_STUDENT} ${w} ORDER BY s.last_name, s.first_name LIMIT ? OFFSET ?`,
    [...params, q.pageSize, (q.page - 1) * q.pageSize]);
  res.json({ total: Number(total?.n ?? 0), page: q.page, pageSize: q.pageSize, rows });
}));

studentsRouter.post('/', requirePerm('students.write'), ah(async (req, res) => {
  const b = studentBody.parse(req.body);
  try {
    const id = await tx(async (conn) => {
      const r = await exec(
        'INSERT INTO students (admission_no, first_name, last_name, date_of_birth, gender, photo_url) VALUES (?,?,?,?,?,?)',
        [b.admissionNo, b.firstName, b.lastName, b.dateOfBirth ?? null, b.gender ?? null, b.photoUrl ?? null], conn);
      if (b.classId) {
        await exec('INSERT INTO student_enrollments (student_id, class_id, start_date) VALUES (?,?,CURDATE())', [r.insertId, b.classId], conn);
      }
      await exec('INSERT INTO student_history (student_id, change_type, details, changed_by) VALUES (?,?,?,?)',
        [r.insertId, 'registered', JSON.stringify(b), req.user!.id], conn);
      await audit(req, 'student.create', 'student', r.insertId, b, conn);
      return r.insertId;
    });
    res.status(201).json(await one(`${SELECT_STUDENT} WHERE s.id = ?`, [id]));
  } catch (e) {
    if (isDuplicateKey(e)) throw new HttpError(409, `Admission number ${b.admissionNo} already exists`, 'duplicate');
    throw e;
  }
}));

studentsRouter.get('/:id', requirePerm('students.read'), ah(async (req, res) => {
  const id = Number(req.params.id);
  const s = await one(`${SELECT_STUDENT} WHERE s.id = ?`, [id]);
  if (!s) throw new HttpError(404, 'Student not found', 'not_found');
  const guardians = await query(
    `SELECT g.id, g.full_name AS fullName, g.phone, g.email, sg.relationship, sg.is_emergency_contact AS isEmergencyContact
       FROM student_guardians sg JOIN guardians g ON g.id = sg.guardian_id WHERE sg.student_id = ?`, [id]);
  const history = await query(
    `SELECT h.change_type AS changeType, h.details, h.changed_at AS changedAt, u.username AS changedBy
       FROM student_history h LEFT JOIN users u ON u.id = h.changed_by WHERE h.student_id = ? ORDER BY h.changed_at DESC LIMIT 50`, [id]);
  res.json({ ...s, guardians, history });
}));

studentsRouter.put('/:id', requirePerm('students.write'), ah(async (req, res) => {
  const id = Number(req.params.id);
  const b = studentBody.partial().parse(req.body);
  const before = await one(`${SELECT_STUDENT} WHERE s.id = ?`, [id]);
  if (!before) throw new HttpError(404, 'Student not found', 'not_found');
  await tx(async (conn) => {
    await exec(
      `UPDATE students SET admission_no = COALESCE(?, admission_no), first_name = COALESCE(?, first_name),
         last_name = COALESCE(?, last_name), date_of_birth = IF(?, ?, date_of_birth), gender = IF(?, ?, gender),
         photo_url = IF(?, ?, photo_url) WHERE id = ?`,
      [b.admissionNo ?? null, b.firstName ?? null, b.lastName ?? null,
        b.dateOfBirth !== undefined, b.dateOfBirth ?? null, b.gender !== undefined, b.gender ?? null,
        b.photoUrl !== undefined, b.photoUrl ?? null, id], conn);
    if (b.classId !== undefined && b.classId !== (before as { classId: number | null }).classId) {
      // Class transfer (FR-STU-007): end the current enrollment and start a new one.
      await exec('UPDATE student_enrollments SET end_date = CURDATE(), is_current = NULL WHERE student_id = ? AND is_current = 1', [id], conn);
      if (b.classId) await exec('INSERT INTO student_enrollments (student_id, class_id, start_date) VALUES (?,?,CURDATE())', [id, b.classId], conn);
      await exec('INSERT INTO student_history (student_id, change_type, details, changed_by) VALUES (?,?,?,?)',
        [id, 'class_changed', JSON.stringify({ from: (before as { className: string }).className, toClassId: b.classId }), req.user!.id], conn);
    }
    await exec('INSERT INTO student_history (student_id, change_type, details, changed_by) VALUES (?,?,?,?)',
      [id, 'updated', JSON.stringify(b), req.user!.id], conn);
    await audit(req, 'student.update', 'student', id, { before, changes: b }, conn);
  });
  res.json(await one(`${SELECT_STUDENT} WHERE s.id = ?`, [id]));
}));

/** Status changes: suspension, transfer out, graduation, withdrawal (FR-STU-007/008/009). */
studentsRouter.post('/:id/status', requirePerm('students.write'), ah(async (req, res) => {
  const id = Number(req.params.id);
  const b = z.object({ status: z.enum(STATUSES), reason: z.string().trim().min(3).max(255) }).parse(req.body);
  const before = await one<{ status: string }>('SELECT status FROM students WHERE id = ?', [id]);
  if (!before) throw new HttpError(404, 'Student not found', 'not_found');
  await tx(async (conn) => {
    await exec('UPDATE students SET status = ? WHERE id = ?', [b.status, id], conn);
    if (b.status !== 'active' && b.status !== 'suspended') {
      // Leaving the school: close enrollment and end the card assignment so the card stops working.
      await exec('UPDATE student_enrollments SET end_date = CURDATE(), is_current = NULL WHERE student_id = ? AND is_current = 1', [id], conn);
      const a = await one<{ card_id: number }>('SELECT card_id FROM card_assignments WHERE student_id = ? AND is_active = 1', [id], conn);
      if (a) {
        await exec(`UPDATE card_assignments SET is_active = NULL, ended_at = NOW(3), end_reason = ? WHERE student_id = ? AND is_active = 1`, [`student ${b.status}`, id], conn);
        await exec(`UPDATE rfid_cards SET status = 'revoked' WHERE id = ?`, [a.card_id], conn);
        await exec('INSERT INTO card_status_history (card_id, old_status, new_status, reason, changed_by) VALUES (?,?,?,?,?)',
          [a.card_id, 'active', 'revoked', `student ${b.status}`, req.user!.id], conn);
      }
    }
    await exec('INSERT INTO student_history (student_id, change_type, details, changed_by) VALUES (?,?,?,?)',
      [id, 'status_changed', JSON.stringify({ from: before.status, to: b.status, reason: b.reason }), req.user!.id], conn);
    await audit(req, 'student.status', 'student', id, { from: before.status, to: b.status, reason: b.reason }, conn);
  });
  res.json(await one(`${SELECT_STUDENT} WHERE s.id = ?`, [id]));
}));

studentsRouter.post('/:id/guardians', requirePerm('students.write'), ah(async (req, res) => {
  const id = Number(req.params.id);
  const b = z.object({
    fullName: z.string().trim().min(1).max(150), phone: z.string().max(40).optional(), email: z.string().email().max(150).optional(),
    relationship: z.string().trim().min(1).max(40), isEmergencyContact: z.boolean().default(false),
  }).parse(req.body);
  await tx(async (conn) => {
    const g = await exec('INSERT INTO guardians (full_name, phone, email) VALUES (?,?,?)', [b.fullName, b.phone ?? null, b.email ?? null], conn);
    await exec('INSERT INTO student_guardians (student_id, guardian_id, relationship, is_emergency_contact) VALUES (?,?,?,?)',
      [id, g.insertId, b.relationship, b.isEmergencyContact ? 1 : 0], conn);
    await audit(req, 'guardian.create', 'student', id, { guardianId: g.insertId, relationship: b.relationship }, conn);
  });
  res.status(201).json({ ok: true });
}));

studentsRouter.get('/:id/attendance', requirePerm('attendance.read'), ah(async (req, res) => {
  const rows = await query(
    `SELECT id, DATE_FORMAT(att_date, '%Y-%m-%d') AS date, status, first_in AS firstIn, last_out AS lastOut,
            early_departure AS earlyDeparture, source, notes
       FROM attendance WHERE student_id = ? ORDER BY att_date DESC LIMIT 90`, [Number(req.params.id)]);
  res.json(rows);
}));

/** Movement history is restricted to roles with movement.read (SRS 8.5, 8.6). */
studentsRouter.get('/:id/movements', requirePerm('movement.read'), ah(async (req, res) => {
  const id = Number(req.params.id);
  const rows = await query(
    `SELECT a.id, a.occurred_at AS occurredAt, a.direction, a.result, a.reason, a.decided_offline AS decidedOffline,
            a.is_override AS isOverride, g.name AS gate, a.lane, a.passage_event_id IS NOT NULL AS passageConfirmed
       FROM access_events a JOIN gates g ON g.id = a.gate_id
      WHERE a.student_id = ? ORDER BY a.occurred_at DESC LIMIT 200`, [id]);
  await audit(req, 'student.movements_viewed', 'student', id);
  res.json(rows);
}));
