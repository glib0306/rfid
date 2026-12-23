import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { ah, HttpError, localDate } from '../lib/http.js';
import { query, one, exec, tx, isDuplicateKey } from '../lib/db.js';
import { requirePerm } from '../lib/auth.js';
import { audit } from '../lib/audit.js';
import { getSettings, setSetting, DEFAULT_SETTINGS } from '../services/settings.js';
import { campusOccupancy, gateTraffic } from '../services/crowd.js';

// ---------------- Dashboard (SRS 4.2) ----------------
export const dashboardRouter = Router();

dashboardRouter.get('/summary', requirePerm('dashboard.read'), ah(async (_req, res) => {
  const today = localDate();
  const total = await one<{ n: number }>(`SELECT COUNT(*) AS n FROM students WHERE status = 'active'`);
  const att = await query<{ status: string; n: number }>(`SELECT status, COUNT(*) AS n FROM attendance WHERE att_date = ? GROUP BY status`, [today]);
  const onCampus = await one<{ n: number }>(`SELECT COUNT(*) AS n FROM student_presence WHERE state = 'in' AND confirmed_at >= CURDATE()`);
  const departed = await one<{ n: number }>(`SELECT COUNT(*) AS n FROM student_presence WHERE state = 'out' AND confirmed_at >= CURDATE()`);
  const devices = await one<{ total: number; online: number }>(`SELECT COUNT(*) AS total, SUM(status = 'online') AS online FROM devices WHERE status <> 'disabled'`);
  const alerts = await one<{ open: number; critical: number }>(`SELECT COUNT(*) AS open, SUM(severity = 'critical') AS critical FROM alerts WHERE acknowledged_at IS NULL`);
  const events = await one<{ granted: number; denied: number }>(
    `SELECT SUM(result = 'granted') AS granted, SUM(result = 'denied') AS denied FROM access_events WHERE occurred_at >= CURDATE()`);
  const n = (s: string) => Number(att.find((a) => a.status === s)?.n ?? 0);
  const totalStudents = Number(total?.n ?? 0);
  res.json({
    date: today, totalStudents,
    present: n('present') + n('late'), late: n('late'), excused: n('excused'),
    absent: Math.max(0, totalStudents - n('present') - n('late') - n('excused')),
    onCampus: Number(onCampus?.n ?? 0), departed: Number(departed?.n ?? 0),
    devicesOnline: Number(devices?.online ?? 0), devicesTotal: Number(devices?.total ?? 0),
    openAlerts: Number(alerts?.open ?? 0), criticalAlerts: Number(alerts?.critical ?? 0),
    accessGrantedToday: Number(events?.granted ?? 0), accessDeniedToday: Number(events?.denied ?? 0),
    occupancy: await campusOccupancy(), gates: await gateTraffic(),
  });
}));

// ---------------- Audit (SRS 13) ----------------
export const auditRouter = Router();

auditRouter.get('/', requirePerm('audit.read'), ah(async (req, res) => {
  const q = z.object({ action: z.string().optional(), entity: z.string().optional(), userId: z.coerce.number().int().optional(),
    limit: z.coerce.number().int().min(1).max(1000).default(200) }).parse(req.query);
  const where: string[] = [];
  const params: unknown[] = [];
  if (q.action) { where.push('l.action LIKE ?'); params.push(`${q.action}%`); }
  if (q.entity) { where.push('l.entity = ?'); params.push(q.entity); }
  if (q.userId) { where.push('l.user_id = ?'); params.push(q.userId); }
  res.json(await query(
    `SELECT l.id, l.created_at AS createdAt, l.action, l.entity, l.entity_id AS entityId, l.details, l.ip_address AS ip,
            u.username, d.device_code AS device
       FROM audit_logs l LEFT JOIN users u ON u.id = l.user_id LEFT JOIN devices d ON d.id = l.device_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY l.id DESC LIMIT ?`, [...params, q.limit]));
}));

// ---------------- Settings ----------------
export const settingsRouter = Router();

settingsRouter.get('/', requirePerm('dashboard.read'), ah(async (_req, res) => {
  const s = await getSettings();
  res.json(Object.entries(DEFAULT_SETTINGS).map(([key, d]) => ({ key, value: s[key], description: d.description })));
}));

settingsRouter.put('/', requirePerm('settings.write'), ah(async (req, res) => {
  const b = z.record(z.string(), z.string().max(255)).parse(req.body);
  for (const [k, v] of Object.entries(b)) {
    if (!(k in DEFAULT_SETTINGS)) throw new HttpError(400, `Unknown setting ${k}`, 'bad_setting');
    if (k.endsWith('_time') && !/^\d{2}:\d{2}$/.test(v)) throw new HttpError(400, `${k} must be HH:MM`, 'bad_setting');
    if ((k.endsWith('_pct') || k.endsWith('_minutes') || k === 'campus_capacity') && !/^\d+$/.test(v)) throw new HttpError(400, `${k} must be a whole number`, 'bad_setting');
  }
  const before = await getSettings();
  for (const [k, v] of Object.entries(b)) await setSetting(k, v);
  await audit(req, 'settings.update', 'settings', null, { before: Object.fromEntries(Object.keys(b).map((k) => [k, before[k]])), after: b });
  res.json({ ok: true });
}));

// ---------------- Users and roles (SCM-016) ----------------
export const usersRouter = Router();

usersRouter.get('/', requirePerm('users.manage'), ah(async (_req, res) => {
  res.json(await query(
    `SELECT u.id, u.username, u.full_name AS fullName, u.is_active AS isActive, u.last_login_at AS lastLoginAt,
            u.locked_until AS lockedUntil, u.mfa_enabled AS mfaEnabled, GROUP_CONCAT(r.code ORDER BY r.code) AS roles
       FROM users u LEFT JOIN user_roles ur ON ur.user_id = u.id LEFT JOIN roles r ON r.id = ur.role_id
      GROUP BY u.id ORDER BY u.username`));
}));

usersRouter.get('/roles', requirePerm('users.manage'), ah(async (_req, res) => {
  res.json(await query(
    `SELECT r.code, r.name, GROUP_CONCAT(p.code ORDER BY p.code) AS permissions
       FROM roles r LEFT JOIN role_permissions rp ON rp.role_id = r.id LEFT JOIN permissions p ON p.id = rp.permission_id
      GROUP BY r.id ORDER BY r.name`));
}));

usersRouter.post('/', requirePerm('users.manage'), ah(async (req, res) => {
  const b = z.object({ username: z.string().trim().min(3).max(80).regex(/^[a-zA-Z0-9._-]+$/), fullName: z.string().trim().min(1).max(150),
    password: z.string().min(10).max(200), roles: z.array(z.string()).min(1) }).parse(req.body);
  try {
    const id = await tx(async (conn) => {
      const r = await exec('INSERT INTO users (username, password_hash, full_name) VALUES (?,?,?)', [b.username, await bcrypt.hash(b.password, 12), b.fullName], conn);
      for (const code of b.roles) {
        const role = await one<{ id: number }>('SELECT id FROM roles WHERE code = ?', [code], conn);
        if (!role) throw new HttpError(400, `Unknown role ${code}`, 'bad_role');
        await exec('INSERT INTO user_roles (user_id, role_id) VALUES (?,?)', [r.insertId, role.id], conn);
      }
      await audit(req, 'user.create', 'user', r.insertId, { username: b.username, roles: b.roles }, conn);
      return r.insertId;
    });
    res.status(201).json({ id });
  } catch (e) {
    if (isDuplicateKey(e)) throw new HttpError(409, 'Username already exists', 'duplicate');
    throw e;
  }
}));

usersRouter.put('/:id', requirePerm('users.manage'), ah(async (req, res) => {
  const id = Number(req.params.id);
  const b = z.object({
    isActive: z.boolean().optional(), roles: z.array(z.string()).optional(), unlock: z.boolean().optional(),
    // For a user who lost their authenticator device. They sign in with the password and set it up again.
    resetMfa: z.boolean().optional(), reason: z.string().trim().max(255).optional(),
  }).parse(req.body);
  if (id === req.user!.id && b.isActive === false) throw new HttpError(400, 'You cannot deactivate your own account', 'self');
  // Your own two-factor sign-in is turned off from Settings with your password and a code, not reset here.
  if (id === req.user!.id && b.resetMfa) throw new HttpError(400, 'Turn off your own two-factor sign-in in Settings', 'self');
  if (b.resetMfa && (!b.reason || b.reason.length < 5)) throw new HttpError(400, 'Give a reason (at least 5 characters) for resetting two-factor sign-in', 'reason_required');
  await tx(async (conn) => {
    if (b.isActive !== undefined) await exec('UPDATE users SET is_active = ?, token_version = token_version + 1 WHERE id = ?', [b.isActive ? 1 : 0, id], conn);
    if (b.unlock) await exec('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?', [id], conn);
    // Signs the user out everywhere, so a session opened with the lost device does not live on.
    if (b.resetMfa) await exec('UPDATE users SET mfa_enabled = 0, mfa_secret = NULL, token_version = token_version + 1 WHERE id = ?', [id], conn);
    if (b.roles) {
      await exec('DELETE FROM user_roles WHERE user_id = ?', [id], conn);
      for (const code of b.roles) {
        const role = await one<{ id: number }>('SELECT id FROM roles WHERE code = ?', [code], conn);
        if (!role) throw new HttpError(400, `Unknown role ${code}`, 'bad_role');
        await exec('INSERT INTO user_roles (user_id, role_id) VALUES (?,?)', [id, role.id], conn);
      }
    }
    await audit(req, 'user.update', 'user', id, b, conn);
  });
  res.json({ ok: true });
}));
