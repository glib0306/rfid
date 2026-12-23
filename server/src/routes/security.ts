import { Router } from 'express';
import { z } from 'zod';
import { ah, HttpError } from '../lib/http.js';
import { query, one, exec } from '../lib/db.js';
import { requirePerm } from '../lib/auth.js';
import { audit } from '../lib/audit.js';
import { broadcast } from '../lib/ws.js';

export const securityRouter = Router();

securityRouter.get('/alerts', requirePerm('security.read'), ah(async (req, res) => {
  const q = z.object({ open: z.enum(['1', '0']).optional(), type: z.string().optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }).parse(req.query);
  const where: string[] = [];
  const params: unknown[] = [];
  if (q.open === '1') where.push('a.acknowledged_at IS NULL');
  if (q.type) { where.push('a.alert_type LIKE ?'); params.push(`${q.type}%`); }
  res.json(await query(
    `SELECT a.id, a.alert_type AS type, a.severity, a.message, a.created_at AS createdAt, a.acknowledged_at AS acknowledgedAt,
            u.username AS acknowledgedBy, g.name AS gate, a.student_id AS studentId
       FROM alerts a LEFT JOIN users u ON u.id = a.acknowledged_by LEFT JOIN gates g ON g.id = a.gate_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY a.created_at DESC LIMIT ?`, [...params, q.limit]));
}));

securityRouter.post('/alerts/:id/ack', requirePerm('security.write'), ah(async (req, res) => {
  const id = Number(req.params.id);
  const r = await exec('UPDATE alerts SET acknowledged_by = ?, acknowledged_at = NOW(3) WHERE id = ? AND acknowledged_at IS NULL', [req.user!.id, id]);
  if (!r.affectedRows) throw new HttpError(404, 'Alert not found or already acknowledged', 'not_found');
  await audit(req, 'alert.acknowledge', 'alert', id);
  res.json({ ok: true });
}));

securityRouter.post('/alerts/ack-all', requirePerm('security.write'), ah(async (req, res) => {
  const { type } = z.object({ type: z.string().optional() }).parse(req.body ?? {});
  const r = await exec(`UPDATE alerts SET acknowledged_by = ?, acknowledged_at = NOW(3) WHERE acknowledged_at IS NULL ${type ? 'AND alert_type LIKE ?' : ''}`,
    type ? [req.user!.id, `${type}%`] : [req.user!.id]);
  await audit(req, 'alert.acknowledge_all', 'alert', null, { type, count: r.affectedRows });
  res.json({ acknowledged: r.affectedRows });
}));

securityRouter.get('/summary', requirePerm('security.read'), ah(async (_req, res) => {
  const byType = await query<{ type: string; n: number }>(
    `SELECT alert_type AS type, COUNT(*) AS n FROM alerts WHERE created_at >= CURDATE() GROUP BY alert_type ORDER BY n DESC`);
  const denied = await one<{ n: number }>(`SELECT COUNT(*) AS n FROM access_events WHERE result = 'denied' AND occurred_at >= CURDATE()`);
  const unmatched = await one<{ n: number }>(
    `SELECT COALESCE(SUM(person_count - matched_count), 0) AS n FROM passage_events WHERE reconciled = 1 AND occurred_at >= CURDATE()`);
  const open = await one<{ n: number }>('SELECT COUNT(*) AS n FROM alerts WHERE acknowledged_at IS NULL');
  res.json({ deniedToday: Number(denied?.n ?? 0), unmatchedPassagesToday: Number(unmatched?.n ?? 0), openAlerts: Number(open?.n ?? 0),
    alertsByTypeToday: byType.map((b) => ({ type: b.type, count: Number(b.n) })) });
}));

securityRouter.get('/incidents', requirePerm('security.read'), ah(async (_req, res) => {
  res.json(await query(`SELECT i.*, u.username AS createdByName FROM incidents i JOIN users u ON u.id = i.created_by ORDER BY i.created_at DESC LIMIT 200`));
}));

securityRouter.post('/incidents', requirePerm('security.write'), ah(async (req, res) => {
  const b = z.object({ title: z.string().trim().min(3).max(150), description: z.string().max(5000).optional(),
    severity: z.enum(['low', 'medium', 'high']).default('medium'), alertId: z.number().int().optional() }).parse(req.body);
  const r = await exec('INSERT INTO incidents (title, description, severity, alert_id, created_by) VALUES (?,?,?,?,?)',
    [b.title, b.description ?? null, b.severity, b.alertId ?? null, req.user!.id]);
  await audit(req, 'incident.create', 'incident', r.insertId, b);
  res.status(201).json({ id: r.insertId });
}));

securityRouter.put('/incidents/:id', requirePerm('security.write'), ah(async (req, res) => {
  const b = z.object({ status: z.enum(['open', 'investigating', 'closed']), note: z.string().max(2000).optional() }).parse(req.body);
  const id = Number(req.params.id);
  await exec(`UPDATE incidents SET status = ?, closed_at = IF(? = 'closed', NOW(3), NULL),
     description = IF(? IS NULL, description, CONCAT(COALESCE(description, ''), '\n[', NOW(), '] ', ?)) WHERE id = ?`,
    [b.status, b.status, b.note ?? null, b.note ?? null, id]);
  await audit(req, 'incident.update', 'incident', id, b);
  res.json({ ok: true });
}));

// ---------------- Emergency (SCM-015) ----------------
export const emergencyRouter = Router();

const DISCLAIMER = 'RFID shows the last confirmed gate movement only. It does not prove a student is safe or has evacuated. Confirm every student in person.';

emergencyRouter.get('/active', requirePerm('dashboard.read'), ah(async (_req, res) => {
  const e = await one<{ id: number }>(
    `SELECT e.id, e.emergency_type AS type, e.description, e.declared_at AS declaredAt, u.username AS declaredBy
       FROM emergency_events e JOIN users u ON u.id = e.declared_by WHERE e.closed_at IS NULL ORDER BY e.id DESC LIMIT 1`);
  res.json({ emergency: e ?? null, disclaimer: DISCLAIMER });
}));

emergencyRouter.post('/declare', requirePerm('emergency.manage'), ah(async (req, res) => {
  const b = z.object({ type: z.enum(['fire', 'lockdown', 'evacuation', 'medical', 'weather', 'drill', 'other']), description: z.string().max(255).optional() }).parse(req.body);
  const open = await one('SELECT id FROM emergency_events WHERE closed_at IS NULL');
  if (open) throw new HttpError(409, 'An emergency is already active', 'exists');
  const r = await exec('INSERT INTO emergency_events (emergency_type, description, declared_by) VALUES (?,?,?)', [b.type, b.description ?? null, req.user!.id]);
  await audit(req, 'emergency.declare', 'emergency', r.insertId, b);
  broadcast('emergency.declared', { id: r.insertId, ...b });
  res.status(201).json({ id: r.insertId, disclaimer: DISCLAIMER });
}));

emergencyRouter.post('/:id/close', requirePerm('emergency.manage'), ah(async (req, res) => {
  const id = Number(req.params.id);
  await exec('UPDATE emergency_events SET closed_at = NOW(3), closed_by = ? WHERE id = ? AND closed_at IS NULL', [req.user!.id, id]);
  await audit(req, 'emergency.close', 'emergency', id);
  broadcast('emergency.closed', { id });
  res.json({ ok: true });
}));

/** Roster for accountability: last confirmed movement plus headcount status (missing-person report). */
emergencyRouter.get('/:id/roster', requirePerm('emergency.manage'), ah(async (req, res) => {
  const id = Number(req.params.id);
  const rows = await query<{ lastState: string | null; headcount: string | null }>(
    `SELECT s.id AS studentId, s.admission_no AS admissionNo, CONCAT(s.first_name, ' ', s.last_name) AS name, c.name AS className,
            IF(sp.confirmed_at >= CURDATE(), sp.state, NULL) AS lastState, IF(sp.confirmed_at >= CURDATE(), sp.confirmed_at, NULL) AS lastConfirmedAt,
            g.name AS lastGate, h.status AS headcount, h.assembly_point AS assemblyPoint, h.recorded_at AS recordedAt, a.status AS attendance
       FROM students s
       LEFT JOIN student_enrollments e ON e.student_id = s.id AND e.is_current = 1
       LEFT JOIN classes c ON c.id = e.class_id
       LEFT JOIN student_presence sp ON sp.student_id = s.id
       LEFT JOIN gates g ON g.id = sp.gate_id
       LEFT JOIN emergency_headcounts h ON h.student_id = s.id AND h.emergency_id = ?
       LEFT JOIN attendance a ON a.student_id = s.id AND a.att_date = CURDATE()
      WHERE s.status = 'active'
      ORDER BY (h.status = 'accounted'), (sp.state = 'in' AND sp.confirmed_at >= CURDATE()) DESC, c.name, s.last_name`, [id]);
  const lastKnownOnCampus = rows.filter((r) => r.lastState === 'in').length;
  const accounted = rows.filter((r) => r.headcount === 'accounted').length;
  const missing = rows.filter((r) => r.headcount === 'missing').length;
  const unaccountedOnCampus = rows.filter((r) => r.lastState === 'in' && r.headcount !== 'accounted').length;
  res.json({ disclaimer: DISCLAIMER, summary: { lastKnownOnCampus, accounted, missing, unaccountedOnCampus }, rows });
}));

emergencyRouter.post('/:id/headcount', requirePerm('emergency.manage'), ah(async (req, res) => {
  const id = Number(req.params.id);
  const b = z.object({ studentId: z.number().int(), status: z.enum(['accounted', 'missing', 'absent_today']), assemblyPoint: z.string().max(80).optional() }).parse(req.body);
  await exec(
    `INSERT INTO emergency_headcounts (emergency_id, student_id, status, assembly_point, recorded_by) VALUES (?,?,?,?,?)
     ON DUPLICATE KEY UPDATE status = VALUES(status), assembly_point = VALUES(assembly_point), recorded_by = VALUES(recorded_by), recorded_at = NOW(3)`,
    [id, b.studentId, b.status, b.assemblyPoint ?? null, req.user!.id]);
  await audit(req, 'emergency.headcount', 'emergency', id, b);
  res.json({ ok: true });
}));

emergencyRouter.get('/', requirePerm('emergency.manage'), ah(async (_req, res) => {
  res.json(await query(
    `SELECT e.id, e.emergency_type AS type, e.description, e.declared_at AS declaredAt, e.closed_at AS closedAt, u.username AS declaredBy,
            (SELECT COUNT(*) FROM emergency_headcounts h WHERE h.emergency_id = e.id AND h.status = 'accounted') AS accounted,
            (SELECT COUNT(*) FROM emergency_headcounts h WHERE h.emergency_id = e.id AND h.status = 'missing') AS missing
       FROM emergency_events e JOIN users u ON u.id = e.declared_by ORDER BY e.id DESC LIMIT 50`));
}));
