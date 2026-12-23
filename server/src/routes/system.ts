// System administration: backups (SRS 9.6), data import/export (SRS 10.2), device
// registration and secret rotation (SRS 8.3), and guardian portal accounts (SCM-013).
import { Router } from 'express';
import express from 'express';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { ah, HttpError } from '../lib/http.js';
import { query, one, exec, tx, isDuplicateKey } from '../lib/db.js';
import { requirePerm, invalidateDevices } from '../lib/auth.js';
import { audit } from '../lib/audit.js';
import { parseCsvObjects, toCsv } from '../lib/csv.js';
import { clearRecipients } from '../services/notifications.js';
import { runBackup, verifyBackup, restoreBackup, listBackups, BACKUP_DIR } from '../services/backup.js';

export const systemRouter = Router();

// ---------------- Backups ----------------
systemRouter.get('/backups', requirePerm('backup.manage'), ah(async (_req, res) => {
  res.json({ directory: BACKUP_DIR, encrypted: !!process.env.BACKUP_KEY, backups: await listBackups() });
}));

systemRouter.post('/backups', requirePerm('backup.manage'), ah(async (req, res) => {
  try {
    const r = await runBackup(req.user!.id, 'manual');
    await audit(req, 'backup.run', 'backup', (r as { id?: number }).id ?? null);
    res.status(201).json(r);
  } catch (e) {
    throw new HttpError(500, `Backup failed: ${(e as Error).message}`, 'backup_failed');
  }
}));

systemRouter.post('/backups/:id/verify', requirePerm('backup.manage'), ah(async (req, res) => {
  try {
    const r = await verifyBackup(Number(req.params.id));
    await audit(req, 'backup.verify', 'backup', req.params.id, r);
    res.json(r);
  } catch (e) {
    throw new HttpError(400, `Verification failed: ${(e as Error).message}`, 'verify_failed');
  }
}));

/** Replaces the whole database. Needs the typed word RESTORE and a reason, and is audited before and after. */
systemRouter.post('/backups/:id/restore', requirePerm('backup.manage'), ah(async (req, res) => {
  const b = z.object({ confirm: z.literal('RESTORE'), reason: z.string().trim().min(5).max(500) }).parse(req.body);
  const id = Number(req.params.id);
  await audit(req, 'backup.restore_started', 'backup', id, { reason: b.reason });
  try {
    const r = await restoreBackup(id, req.user!.id);
    await audit(req, 'backup.restore', 'backup', id, { reason: b.reason, ...r });
    res.json({ ok: true, ...r, message: 'Database restored. All users should log in again.' });
  } catch (e) {
    throw new HttpError(500, `Restore failed: ${(e as Error).message}`, 'restore_failed');
  }
}));

// ---------------- Import / export ----------------
const csvBody = express.text({ type: ['text/csv', 'text/plain', 'application/csv'], limit: '5mb' });

interface ImportRow {
  line: number; admissionNo: string; firstName: string; lastName: string; dateOfBirth: string | null; gender: string | null;
  classId: number | null; guardianName: string | null; guardianPhone: string | null; guardianEmail: string | null; relationship: string;
}

/**
 * Student import from CSV (SRS 10.2). Columns (header names, any order):
 * admission_no, first_name, last_name, date_of_birth (YYYY-MM-DD), gender, class (e.g. "Grade 7A"),
 * guardian_name, guardian_phone, guardian_email, relationship.
 * ?dryRun=1 validates everything and changes nothing. A real run is all-or-nothing.
 */
systemRouter.post('/import/students', requirePerm('data.import', 'students.write'), csvBody, ah(async (req, res) => {
  const dryRun = req.query.dryRun === '1' || req.query.dryRun === 'true';
  if (typeof req.body !== 'string' || !req.body.trim()) throw new HttpError(400, 'Send the CSV file as the request body (Content-Type: text/csv)', 'no_csv');
  const records = parseCsvObjects(req.body);
  if (!records.length) throw new HttpError(400, 'The file has a header but no rows', 'empty');
  if (records.length > 10_000) throw new HttpError(400, 'At most 10,000 rows per import', 'too_many');

  const classes = await query<{ id: number; name: string }>(
    'SELECT c.id, c.name FROM classes c JOIN academic_years y ON y.id = c.academic_year_id WHERE y.is_current = 1');
  const classByName = new Map(classes.map((c) => [c.name.toLowerCase().replace(/\s+/g, ''), c.id]));
  const existing = new Set((await query<{ admission_no: string }>('SELECT admission_no FROM students')).map((r) => r.admission_no.toLowerCase()));

  const errors: { line: number; field: string; message: string }[] = [];
  const rows: ImportRow[] = [];
  const seen = new Set<string>();
  records.forEach((r, i) => {
    const line = i + 2;
    const get = (k: string) => (r[k] ?? '').trim();
    const err = (field: string, message: string) => errors.push({ line, field, message });
    const admissionNo = get('admission_no');
    const firstName = get('first_name');
    const lastName = get('last_name');
    if (!admissionNo) err('admission_no', 'Required');
    else if (admissionNo.length > 30) err('admission_no', 'Longer than 30 characters');
    else if (existing.has(admissionNo.toLowerCase())) err('admission_no', `${admissionNo} already exists`);
    else if (seen.has(admissionNo.toLowerCase())) err('admission_no', `${admissionNo} appears twice in the file`);
    seen.add(admissionNo.toLowerCase());
    if (!firstName || firstName.length > 80) err('first_name', 'Required, at most 80 characters');
    if (!lastName || lastName.length > 80) err('last_name', 'Required, at most 80 characters');
    const dob = get('date_of_birth');
    if (dob && (!/^\d{4}-\d{2}-\d{2}$/.test(dob) || Number.isNaN(Date.parse(dob)))) err('date_of_birth', 'Use YYYY-MM-DD');
    const className = get('class');
    let classId: number | null = null;
    if (className) {
      classId = classByName.get(className.toLowerCase().replace(/\s+/g, '')) ?? null;
      if (!classId) err('class', `No class "${className}" in the current year`);
    }
    const guardianName = get('guardian_name');
    const guardianEmail = get('guardian_email');
    if (guardianEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(guardianEmail)) err('guardian_email', 'Not a valid email');
    if (!guardianName && (get('guardian_phone') || guardianEmail)) err('guardian_name', 'Needed when a guardian phone or email is given');
    rows.push({
      line, admissionNo, firstName, lastName, dateOfBirth: dob || null, gender: get('gender') || null, classId,
      guardianName: guardianName || null, guardianPhone: get('guardian_phone') || null, guardianEmail: guardianEmail || null,
      relationship: get('relationship') || 'guardian',
    });
  });

  if (errors.length || dryRun) {
    res.status(errors.length ? 422 : 200).json({ dryRun, valid: !errors.length, rows: rows.length, errors: errors.slice(0, 500), errorCount: errors.length });
    return;
  }
  try {
    await tx(async (conn) => {
      for (const r of rows) {
        const s = await exec('INSERT INTO students (admission_no, first_name, last_name, date_of_birth, gender) VALUES (?,?,?,?,?)',
          [r.admissionNo, r.firstName, r.lastName, r.dateOfBirth, r.gender], conn);
        if (r.classId) await exec('INSERT INTO student_enrollments (student_id, class_id, start_date) VALUES (?,?,CURDATE())', [s.insertId, r.classId], conn);
        if (r.guardianName) {
          const g = await exec('INSERT INTO guardians (full_name, phone, email) VALUES (?,?,?)', [r.guardianName, r.guardianPhone, r.guardianEmail], conn);
          await exec('INSERT INTO student_guardians (student_id, guardian_id, relationship, is_emergency_contact) VALUES (?,?,?,1)', [s.insertId, g.insertId, r.relationship], conn);
        }
        await exec('INSERT INTO student_history (student_id, change_type, details, changed_by) VALUES (?,?,?,?)',
          [s.insertId, 'registered', JSON.stringify({ source: 'csv_import', line: r.line }), req.user!.id], conn);
      }
      await audit(req, 'data.import_students', 'student', null, { rows: rows.length }, conn);
    });
  } catch (e) {
    if (isDuplicateKey(e)) throw new HttpError(409, 'A student in the file was added by someone else during the import; nothing was imported', 'duplicate');
    throw e;
  }
  res.status(201).json({ dryRun: false, valid: true, imported: rows.length, errors: [] });
}));

systemRouter.get('/import/students/template', requirePerm('data.import'), (_req, res) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="students-template.csv"');
  res.send(toCsv(
    ['admission_no', 'first_name', 'last_name', 'date_of_birth', 'gender', 'class', 'guardian_name', 'guardian_phone', 'guardian_email', 'relationship'].map((k) => ({ key: k, header: k })),
    [{ admission_no: 'A2026-0001', first_name: 'Sam', last_name: 'Example', date_of_birth: '2014-03-09', gender: 'F', class: 'Grade 7A', guardian_name: 'Alex Example', guardian_phone: '+1 555 0100', guardian_email: 'alex@example.com', relationship: 'mother' }]));
});

const EXPORTS: Record<string, { perm: string; sql: string }> = {
  students: {
    perm: 'students.read',
    sql: `SELECT s.admission_no, s.first_name, s.last_name, DATE_FORMAT(s.date_of_birth, '%Y-%m-%d') AS date_of_birth, s.gender, s.status, c.name AS class
            FROM students s LEFT JOIN student_enrollments e ON e.student_id = s.id AND e.is_current = 1 LEFT JOIN classes c ON c.id = e.class_id ORDER BY s.admission_no`,
  },
  guardians: {
    perm: 'students.read',
    sql: `SELECT s.admission_no, g.full_name AS guardian_name, g.phone AS guardian_phone, g.email AS guardian_email, sg.relationship,
                 sg.is_emergency_contact AS emergency_contact, IF(g.user_id IS NULL, 'no', 'yes') AS portal_account
            FROM student_guardians sg JOIN students s ON s.id = sg.student_id JOIN guardians g ON g.id = sg.guardian_id ORDER BY s.admission_no`,
  },
  cards: {
    perm: 'cards.read',
    sql: `SELECT rc.credential_id, rc.card_type, rc.status, DATE_FORMAT(rc.expires_at, '%Y-%m-%d') AS expires_at, s.admission_no
            FROM rfid_cards rc LEFT JOIN card_assignments a ON a.card_id = rc.id AND a.is_active = 1 LEFT JOIN students s ON s.id = a.student_id ORDER BY rc.id`,
  },
  devices: {
    perm: 'devices.read',
    sql: `SELECT d.device_code, d.device_type, g.code AS gate, d.lane, d.direction, r.code AS room, b.code AS bus, d.status, d.firmware, d.ip_address, d.last_seen_at
            FROM devices d LEFT JOIN gates g ON g.id = d.gate_id LEFT JOIN rooms r ON r.id = d.room_id LEFT JOIN buses b ON b.id = d.bus_id ORDER BY d.device_code`,
  },
};

systemRouter.get('/export/:what', requirePerm('data.import'), ah(async (req, res) => {
  const e = EXPORTS[req.params.what];
  if (!e) throw new HttpError(404, 'No such export', 'not_found');
  if (!req.user!.permissions.includes(e.perm)) throw new HttpError(403, `Missing permission: ${e.perm}`, 'forbidden');
  const rows = await query<Record<string, unknown>>(e.sql);
  const cols = rows.length ? Object.keys(rows[0]).map((k) => ({ key: k, header: k })) : [{ key: 'none', header: 'no rows' }];
  await audit(req, 'data.export', req.params.what, null, { rows: rows.length });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${req.params.what}-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(toCsv(cols, rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v])))));
}));

// ---------------- Devices ----------------
const newSecret = () => crypto.randomBytes(32).toString('hex');

systemRouter.get('/devices', requirePerm('devices.read'), ah(async (_req, res) => {
  res.json(await query(
    `SELECT d.id, d.device_code AS code, d.device_type AS type, d.gate_id AS gateId, g.name AS gate, d.lane, d.direction,
            d.room_id AS roomId, r.name AS room, d.bus_id AS busId, b.code AS bus, d.status, d.firmware, d.ip_address AS ip, d.last_seen_at AS lastSeenAt
       FROM devices d LEFT JOIN gates g ON g.id = d.gate_id LEFT JOIN rooms r ON r.id = d.room_id LEFT JOIN buses b ON b.id = d.bus_id
      ORDER BY d.device_type, d.device_code`));
}));

/** Registers a device. The secret is returned once and must be loaded into the device; it is never shown again. */
systemRouter.post('/devices', requirePerm('devices.write'), ah(async (req, res) => {
  const b = z.object({
    code: z.string().trim().regex(/^[A-Za-z0-9_.-]{3,50}$/, 'Letters, digits, _ . - only (3 to 50)'),
    type: z.enum(['controller', 'reader', 'counter', 'camera', 'gateway', 'room_reader', 'bus_reader']),
    gateId: z.number().int().positive().optional(), lane: z.number().int().min(1).max(20).optional(),
    direction: z.enum(['in', 'out', 'both']).optional(), roomId: z.number().int().positive().optional(),
    busId: z.number().int().positive().optional(), firmware: z.string().max(50).optional(),
  }).parse(req.body);
  if (['controller', 'reader', 'counter'].includes(b.type) && (!b.gateId || !b.lane || !b.direction)) {
    throw new HttpError(400, 'Gate devices need a gate, lane and direction', 'missing_location');
  }
  if (b.type === 'room_reader' && !b.roomId) throw new HttpError(400, 'Room readers need a room', 'missing_location');
  if (b.type === 'bus_reader' && !b.busId) throw new HttpError(400, 'Bus readers need a bus', 'missing_location');
  const secret = newSecret();
  try {
    const r = await exec(
      'INSERT INTO devices (device_code, device_type, gate_id, lane, direction, room_id, bus_id, secret, firmware) VALUES (?,?,?,?,?,?,?,?,?)',
      [b.code, b.type, b.gateId ?? null, b.lane ?? null, b.direction ?? (b.type === 'room_reader' || b.type === 'bus_reader' ? 'both' : null),
        b.roomId ?? null, b.busId ?? null, secret, b.firmware ?? null]);
    await audit(req, 'device.register', 'device', r.insertId, { ...b });
    res.status(201).json({ id: r.insertId, code: b.code, secret, note: 'Store this secret on the device now. It will not be shown again.' });
  } catch (e) {
    if (isDuplicateKey(e)) throw new HttpError(409, `Device ${b.code} already exists`, 'duplicate');
    throw e;
  }
}));

systemRouter.post('/devices/:id/rotate-secret', requirePerm('devices.write'), ah(async (req, res) => {
  const id = Number(req.params.id);
  const d = await one<{ device_code: string }>('SELECT device_code FROM devices WHERE id = ?', [id]);
  if (!d) throw new HttpError(404, 'Device not found', 'not_found');
  const secret = newSecret();
  await exec('UPDATE devices SET secret = ? WHERE id = ?', [secret, id]);
  invalidateDevices();
  await audit(req, 'device.rotate_secret', 'device', id);
  res.json({ id, code: d.device_code, secret, note: 'The old secret stopped working now. Load this one into the device.' });
}));

systemRouter.put('/devices/:id', requirePerm('devices.write'), ah(async (req, res) => {
  const id = Number(req.params.id);
  const b = z.object({ enabled: z.boolean().optional(), firmware: z.string().max(50).optional() }).parse(req.body);
  const d = await one<{ status: string }>('SELECT status FROM devices WHERE id = ?', [id]);
  if (!d) throw new HttpError(404, 'Device not found', 'not_found');
  if (b.enabled === false) await exec(`UPDATE devices SET status = 'disabled' WHERE id = ?`, [id]);
  if (b.enabled === true && d.status === 'disabled') await exec(`UPDATE devices SET status = 'unknown' WHERE id = ?`, [id]);
  if (b.firmware !== undefined) await exec('UPDATE devices SET firmware = ? WHERE id = ?', [b.firmware, id]);
  invalidateDevices();
  await audit(req, 'device.update', 'device', id, b);
  res.json({ ok: true });
}));

// ---------------- Guardians and portal accounts ----------------
systemRouter.get('/guardians', requirePerm('students.read'), ah(async (req, res) => {
  const q = String(req.query.q ?? '').trim();
  const like = `%${q}%`;
  res.json(await query(
    `SELECT g.id, g.full_name AS fullName, g.phone, g.email, g.user_id AS userId, u.username, u.is_active AS accountActive,
            GROUP_CONCAT(CONCAT(s.first_name, ' ', s.last_name, ' (', s.admission_no, ')') ORDER BY s.first_name SEPARATOR ', ') AS students
       FROM guardians g LEFT JOIN users u ON u.id = g.user_id
       LEFT JOIN student_guardians sg ON sg.guardian_id = g.id LEFT JOIN students s ON s.id = sg.student_id
      WHERE ? = '' OR g.full_name LIKE ? OR g.email LIKE ? OR g.phone LIKE ? OR s.admission_no LIKE ? OR CONCAT(s.first_name, ' ', s.last_name) LIKE ?
      GROUP BY g.id ORDER BY g.full_name LIMIT 100`, [q, like, like, like, like, like]));
}));

systemRouter.get('/guardians/:id/links', requirePerm('students.read'), ah(async (req, res) => {
  res.json(await query(
    `SELECT sg.student_id AS studentId, CONCAT(s.first_name, ' ', s.last_name) AS student, s.admission_no AS admissionNo, sg.relationship,
            sg.can_view_attendance AS canViewAttendance, sg.can_view_movements AS canViewMovements, sg.can_view_transport AS canViewTransport,
            sg.receive_notifications AS receiveNotifications, sg.is_emergency_contact AS isEmergencyContact
       FROM student_guardians sg JOIN students s ON s.id = sg.student_id WHERE sg.guardian_id = ?`, [Number(req.params.id)]));
}));

/** Creates the guardian's portal login with the parent role (FR-PAR-001). */
systemRouter.post('/guardians/:id/account', requirePerm('users.manage'), ah(async (req, res) => {
  const id = Number(req.params.id);
  const b = z.object({ username: z.string().trim().regex(/^[A-Za-z0-9_.@-]{3,80}$/), password: z.string().min(10).max(200) }).parse(req.body);
  const g = await one<{ full_name: string; user_id: number | null }>('SELECT full_name, user_id FROM guardians WHERE id = ?', [id]);
  if (!g) throw new HttpError(404, 'Guardian not found', 'not_found');
  if (g.user_id) throw new HttpError(409, 'This guardian already has a portal account', 'exists');
  const role = await one<{ id: number }>(`SELECT id FROM roles WHERE code = 'parent'`);
  if (!role) throw new HttpError(500, 'Parent role missing; restart the server to sync roles', 'no_role');
  try {
    const userId = await tx(async (conn) => {
      const u = await exec('INSERT INTO users (username, password_hash, full_name) VALUES (?,?,?)', [b.username, await bcrypt.hash(b.password, 12), g.full_name], conn);
      await exec('INSERT INTO user_roles (user_id, role_id) VALUES (?,?)', [u.insertId, role.id], conn);
      await exec('UPDATE guardians SET user_id = ? WHERE id = ?', [u.insertId, id], conn);
      await audit(req, 'guardian.account_create', 'guardian', id, { username: b.username }, conn);
      clearRecipients();
      return u.insertId;
    });
    res.status(201).json({ userId, username: b.username });
  } catch (e) {
    if (isDuplicateKey(e)) throw new HttpError(409, `Username ${b.username} is taken`, 'duplicate');
    throw e;
  }
}));

/** What a guardian may see for one child (FR-GUA-006, SRS 8.5). */
systemRouter.put('/guardians/:id/students/:studentId', requirePerm('students.write'), ah(async (req, res) => {
  const gid = Number(req.params.id);
  const sid = Number(req.params.studentId);
  const b = z.object({
    canViewAttendance: z.boolean().optional(), canViewMovements: z.boolean().optional(), canViewTransport: z.boolean().optional(),
    receiveNotifications: z.boolean().optional(), isEmergencyContact: z.boolean().optional(),
  }).parse(req.body);
  const map: Record<string, string> = {
    canViewAttendance: 'can_view_attendance', canViewMovements: 'can_view_movements', canViewTransport: 'can_view_transport',
    receiveNotifications: 'receive_notifications', isEmergencyContact: 'is_emergency_contact',
  };
  const sets = Object.entries(b).filter(([, v]) => v !== undefined);
  if (!sets.length) throw new HttpError(400, 'Nothing to change', 'empty');
  const r = await exec(`UPDATE student_guardians SET ${sets.map(([k]) => `${map[k]} = ?`).join(', ')} WHERE guardian_id = ? AND student_id = ?`,
    [...sets.map(([, v]) => (v ? 1 : 0)), gid, sid]);
  if (!r.affectedRows) throw new HttpError(404, 'That guardian is not linked to that student', 'not_found');
  clearRecipients();
  await audit(req, 'guardian.permissions', 'guardian', gid, { studentId: sid, ...b });
  res.json({ ok: true });
}));
