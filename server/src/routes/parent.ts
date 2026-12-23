// Parent portal (SCM-013, SRS 4.6). A parent sees only the students linked to their guardian
// record, and only the kinds of data each link allows (FR-GUA-004/006, FR-PAR-002).
import { Router } from 'express';
import type { Request } from 'express';
import { z } from 'zod';
import { ah, HttpError } from '../lib/http.js';
import { query, one, exec } from '../lib/db.js';
import { requirePerm } from '../lib/auth.js';
import { audit } from '../lib/audit.js';

export const parentRouter = Router();
parentRouter.use(requirePerm('parent.portal'));

interface Link { student_id: number; can_view_attendance: number; can_view_movements: number; can_view_transport: number }

async function guardianId(req: Request) {
  const g = await one<{ id: number }>('SELECT id FROM guardians WHERE user_id = ?', [req.user!.id]);
  if (!g) throw new HttpError(403, 'This account is not linked to a guardian record', 'no_guardian');
  return g.id;
}

async function link(req: Request, studentId: number, need?: 'can_view_attendance' | 'can_view_movements' | 'can_view_transport'): Promise<Link> {
  const gid = await guardianId(req);
  const l = await one<Link>('SELECT student_id, can_view_attendance, can_view_movements, can_view_transport FROM student_guardians WHERE guardian_id = ? AND student_id = ?', [gid, studentId]);
  // Same answer for "not your child" and "no such student", so IDs can't be probed.
  if (!l) throw new HttpError(404, 'Student not found', 'not_found');
  if (need && !l[need]) throw new HttpError(403, 'The school has not enabled this information for your account', 'forbidden');
  return l;
}

parentRouter.get('/children', ah(async (req, res) => {
  const gid = await guardianId(req);
  res.json(await query(
    `SELECT s.id, s.first_name AS firstName, s.last_name AS lastName, s.admission_no AS admissionNo, c.name AS className, sg.relationship,
            sg.can_view_attendance AS canViewAttendance, sg.can_view_movements AS canViewMovements, sg.can_view_transport AS canViewTransport,
            IF(sg.can_view_attendance, a.status, NULL) AS todayStatus, IF(sg.can_view_attendance, a.first_in, NULL) AS arrivedAt,
            IF(sg.can_view_attendance, a.last_out, NULL) AS leftAt
       FROM student_guardians sg JOIN students s ON s.id = sg.student_id
       LEFT JOIN student_enrollments e ON e.student_id = s.id AND e.is_current = 1 LEFT JOIN classes c ON c.id = e.class_id
       LEFT JOIN attendance a ON a.student_id = s.id AND a.att_date = CURDATE()
      WHERE sg.guardian_id = ? AND s.status = 'active' ORDER BY s.first_name`, [gid]));
}));

parentRouter.get('/children/:id/attendance', ah(async (req, res) => {
  const id = Number(req.params.id);
  await link(req, id, 'can_view_attendance');
  const days = await query(
    `SELECT DATE_FORMAT(att_date, '%Y-%m-%d') AS date, status, first_in AS arrivedAt, last_out AS leftAt, early_departure AS earlyDeparture
       FROM attendance WHERE student_id = ? AND att_date >= CURDATE() - INTERVAL 60 DAY ORDER BY att_date DESC`, [id]);
  const summary = await one(
    `SELECT COUNT(*) AS days, SUM(status IN ('present','late')) AS attended, SUM(status = 'late') AS late, SUM(status = 'absent') AS absent, SUM(status = 'excused') AS excused
       FROM attendance WHERE student_id = ? AND att_date >= CURDATE() - INTERVAL 60 DAY`, [id]);
  res.json({ summary, days });
}));

/** Arrival and departure history (gate movements); restricted by guardian permission (SRS 8.5). */
parentRouter.get('/children/:id/movements', ah(async (req, res) => {
  const id = Number(req.params.id);
  await link(req, id, 'can_view_movements');
  await audit(req, 'parent.movements_viewed', 'student', id);
  res.json(await query(
    `SELECT a.occurred_at AS at, a.direction, g.name AS gate FROM access_events a JOIN gates g ON g.id = a.gate_id
      WHERE a.student_id = ? AND a.result = 'granted' AND a.passage_event_id IS NOT NULL AND a.occurred_at >= CURDATE() - INTERVAL 14 DAY
      ORDER BY a.occurred_at DESC LIMIT 100`, [id]));
}));

parentRouter.get('/children/:id/transport', ah(async (req, res) => {
  const id = Number(req.params.id);
  await link(req, id, 'can_view_transport');
  const assignment = await one(
    `SELECT b.code AS bus, b.plate_no AS plateNo, r.name AS route, st.stop_name AS stop, d.full_name AS driver, d.phone AS driverPhone
       FROM student_transport st JOIN buses b ON b.id = st.bus_id LEFT JOIN bus_routes r ON r.id = b.route_id LEFT JOIN drivers d ON d.id = b.driver_id
      WHERE st.student_id = ?`, [id]);
  const events = await query(
    `SELECT e.occurred_at AS at, e.event_type AS eventType, e.trip, b.code AS bus FROM bus_events e JOIN buses b ON b.id = e.bus_id
      WHERE e.student_id = ? AND e.result = 'granted' AND e.occurred_at >= CURDATE() - INTERVAL 14 DAY ORDER BY e.occurred_at DESC LIMIT 60`, [id]);
  res.json({ assignment: assignment ?? null, events });
}));

parentRouter.get('/notifications', ah(async (req, res) => {
  res.json(await query(
    `SELECT n.id, n.title, n.body, n.category, n.created_at AS createdAt, n.read_at AS readAt, n.student_id AS studentId
       FROM notifications n WHERE n.user_id = ? ORDER BY n.created_at DESC LIMIT 200`, [req.user!.id]));
}));
parentRouter.post('/notifications/read', ah(async (req, res) => {
  const { ids } = z.object({ ids: z.array(z.number().int()).max(500).optional() }).parse(req.body ?? {});
  const r = ids && ids.length
    ? await exec('UPDATE notifications SET read_at = NOW(3) WHERE user_id = ? AND read_at IS NULL AND id IN (?)', [req.user!.id, ids])
    : await exec('UPDATE notifications SET read_at = NOW(3) WHERE user_id = ? AND read_at IS NULL', [req.user!.id]);
  res.json({ marked: r.affectedRows });
}));

parentRouter.get('/announcements', ah(async (_req, res) => {
  res.json(await query(
    `SELECT id, title, body, created_at AS createdAt FROM announcements
      WHERE audience IN ('all','parents') AND (expires_at IS NULL OR expires_at >= CURDATE()) ORDER BY created_at DESC LIMIT 50`));
}));

// ---------------- Staff side: announcements ----------------
export const announcementsRouter = Router();

announcementsRouter.get('/', requirePerm('dashboard.read'), ah(async (_req, res) => {
  res.json(await query(
    `SELECT a.id, a.title, a.body, a.audience, a.created_at AS createdAt, DATE_FORMAT(a.expires_at, '%Y-%m-%d') AS expiresAt, u.full_name AS author
       FROM announcements a JOIN users u ON u.id = a.created_by ORDER BY a.created_at DESC LIMIT 100`));
}));
announcementsRouter.post('/', requirePerm('announcements.write'), ah(async (req, res) => {
  const b = z.object({ title: z.string().trim().min(3).max(150), body: z.string().trim().min(3).max(5000), audience: z.enum(['all', 'parents', 'staff']).default('all'),
    expiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).parse(req.body);
  const r = await exec('INSERT INTO announcements (title, body, audience, created_by, expires_at) VALUES (?,?,?,?,?)', [b.title, b.body, b.audience, req.user!.id, b.expiresAt ?? null]);
  await audit(req, 'announcement.create', 'announcement', r.insertId, { title: b.title, audience: b.audience });
  res.status(201).json({ id: r.insertId });
}));
announcementsRouter.delete('/:id', requirePerm('announcements.write'), ah(async (req, res) => {
  await exec('DELETE FROM announcements WHERE id = ?', [Number(req.params.id)]);
  await audit(req, 'announcement.delete', 'announcement', req.params.id);
  res.json({ ok: true });
}));
