// Transportation management (SCM-012).
import { Router } from 'express';
import { z } from 'zod';
import { ah, HttpError } from '../lib/http.js';
import { query, one, exec, isDuplicateKey } from '../lib/db.js';
import { requireAuth, requirePerm, requireDevice } from '../lib/auth.js';
import { audit } from '../lib/audit.js';
import { processBusTap } from '../services/transport.js';

export const transportRouter = Router();
const dup = (e: unknown, msg: string) => { if (isDuplicateKey(e)) throw new HttpError(409, msg, 'duplicate'); throw e; };

/** Signed tap from an on-bus reader; buffered taps can be sent in one batch after the bus reconnects. */
transportRouter.post('/taps', requireDevice, ah(async (req, res) => {
  if (req.device!.type !== 'bus_reader') throw new HttpError(403, 'Only bus readers can post bus taps', 'forbidden');
  const b = z.object({ events: z.array(z.object({ eventId: z.string().min(8).max(64), credentialId: z.string().min(1).max(64), occurredAt: z.coerce.date() })).min(1).max(500) }).parse(req.body);
  const results = [];
  for (const e of b.events) results.push({ eventId: e.eventId, ...(await processBusTap(req.device!, e)) });
  res.json({ results });
}));

transportRouter.use(requireAuth);
const read = requirePerm('transport.read');
const write = requirePerm('transport.write');

transportRouter.get('/buses', read, ah(async (_req, res) => {
  const buses = await query<Record<string, unknown> & { id: number }>(
    `SELECT b.id, b.code, b.plate_no AS plateNo, b.capacity, b.is_active AS isActive, d.full_name AS driver, b.driver_id AS driverId,
            r.name AS route, b.route_id AS routeId, (SELECT COUNT(*) FROM student_transport st WHERE st.bus_id = b.id) AS assigned,
            (SELECT COUNT(*) FROM devices dv WHERE dv.bus_id = b.id AND dv.status = 'online') AS readersOnline
       FROM buses b LEFT JOIN drivers d ON d.id = b.driver_id LEFT JOIN bus_routes r ON r.id = b.route_id ORDER BY b.code`);
  // On board now = students whose latest granted tap today on that bus was a boarding.
  const onBoard = await query<{ bus_id: number; n: number }>(
    `SELECT x.bus_id, COUNT(*) AS n FROM (
       SELECT e.bus_id, e.student_id, SUBSTRING_INDEX(GROUP_CONCAT(e.event_type ORDER BY e.occurred_at DESC), ',', 1) AS last_type
         FROM bus_events e WHERE e.result = 'granted' AND e.occurred_at >= CURDATE() AND e.student_id IS NOT NULL GROUP BY e.bus_id, e.student_id) x
      WHERE x.last_type = 'board' GROUP BY x.bus_id`);
  res.json(buses.map((b) => ({ ...b, onBoard: Number(onBoard.find((o) => o.bus_id === b.id)?.n ?? 0) })));
}));
const busBody = z.object({ code: z.string().trim().min(1).max(30), plateNo: z.string().max(30).nullable().optional(), capacity: z.number().int().min(1).max(120).default(40),
  driverId: z.number().int().nullable().optional(), routeId: z.number().int().nullable().optional(), isActive: z.boolean().default(true) });
transportRouter.post('/buses', write, ah(async (req, res) => {
  const b = busBody.parse(req.body);
  try {
    const r = await exec('INSERT INTO buses (code, plate_no, capacity, driver_id, route_id, is_active) VALUES (?,?,?,?,?,?)', [b.code, b.plateNo ?? null, b.capacity, b.driverId ?? null, b.routeId ?? null, b.isActive ? 1 : 0]);
    await audit(req, 'bus.create', 'bus', r.insertId, b);
    res.status(201).json({ id: r.insertId });
  } catch (e) { dup(e, 'Bus code already exists'); }
}));
transportRouter.put('/buses/:id', write, ah(async (req, res) => {
  const b = busBody.partial().parse(req.body);
  await exec(`UPDATE buses SET plate_no = IF(?, ?, plate_no), capacity = COALESCE(?, capacity), driver_id = IF(?, ?, driver_id), route_id = IF(?, ?, route_id), is_active = COALESCE(?, is_active) WHERE id = ?`,
    [b.plateNo !== undefined, b.plateNo ?? null, b.capacity ?? null, b.driverId !== undefined, b.driverId ?? null, b.routeId !== undefined, b.routeId ?? null,
      b.isActive === undefined ? null : b.isActive ? 1 : 0, Number(req.params.id)]);
  await audit(req, 'bus.update', 'bus', req.params.id, b);
  res.json({ ok: true });
}));

transportRouter.get('/drivers', read, ah(async (_req, res) => { res.json(await query('SELECT id, full_name AS fullName, phone, license_no AS licenseNo FROM drivers ORDER BY full_name')); }));
transportRouter.post('/drivers', write, ah(async (req, res) => {
  const b = z.object({ fullName: z.string().trim().min(1).max(150), phone: z.string().max(40).optional(), licenseNo: z.string().max(50).optional() }).parse(req.body);
  try {
    const r = await exec('INSERT INTO drivers (full_name, phone, license_no) VALUES (?,?,?)', [b.fullName, b.phone ?? null, b.licenseNo ?? null]);
    await audit(req, 'driver.create', 'driver', r.insertId, b);
    res.status(201).json({ id: r.insertId });
  } catch (e) { dup(e, 'Licence number already registered'); }
}));

transportRouter.get('/routes', read, ah(async (_req, res) => { res.json(await query('SELECT id, code, name, stops FROM bus_routes ORDER BY code')); }));
transportRouter.post('/routes', write, ah(async (req, res) => {
  const b = z.object({ code: z.string().trim().min(1).max(30), name: z.string().trim().min(1).max(100), stops: z.string().max(2000).optional() }).parse(req.body);
  try {
    const r = await exec('INSERT INTO bus_routes (code, name, stops) VALUES (?,?,?)', [b.code, b.name, b.stops ?? null]);
    await audit(req, 'route.create', 'bus_route', r.insertId, b);
    res.status(201).json({ id: r.insertId });
  } catch (e) { dup(e, 'Route code already exists'); }
}));

transportRouter.get('/buses/:id/students', read, ah(async (req, res) => {
  res.json(await query(
    `SELECT s.id AS studentId, s.admission_no AS admissionNo, CONCAT(s.first_name, ' ', s.last_name) AS name, c.name AS className, st.stop_name AS stop,
            (SELECT CONCAT(e.event_type, '|', e.occurred_at) FROM bus_events e WHERE e.student_id = s.id AND e.result = 'granted' AND e.occurred_at >= CURDATE() ORDER BY e.occurred_at DESC LIMIT 1) AS lastEvent
       FROM student_transport st JOIN students s ON s.id = st.student_id
       LEFT JOIN student_enrollments en ON en.student_id = s.id AND en.is_current = 1 LEFT JOIN classes c ON c.id = en.class_id
      WHERE st.bus_id = ? ORDER BY st.stop_name, s.last_name`, [Number(req.params.id)]));
}));
transportRouter.post('/assignments', write, ah(async (req, res) => {
  const b = z.object({ studentId: z.number().int(), busId: z.number().int().nullable(), stopName: z.string().max(100).optional() }).parse(req.body);
  if (b.busId === null) await exec('DELETE FROM student_transport WHERE student_id = ?', [b.studentId]);
  else {
    const bus = await one<{ capacity: number; n: number }>('SELECT b.capacity, (SELECT COUNT(*) FROM student_transport WHERE bus_id = b.id AND student_id <> ?) AS n FROM buses b WHERE b.id = ?', [b.studentId, b.busId]);
    if (!bus) throw new HttpError(404, 'Bus not found', 'not_found');
    if (Number(bus.n) >= bus.capacity) throw new HttpError(409, 'Bus is full', 'full');
    await exec('INSERT INTO student_transport (student_id, bus_id, stop_name) VALUES (?,?,?) ON DUPLICATE KEY UPDATE bus_id = VALUES(bus_id), stop_name = VALUES(stop_name)', [b.studentId, b.busId, b.stopName ?? null]);
  }
  await audit(req, 'transport.assign', 'student', b.studentId, b);
  res.json({ ok: true });
}));

transportRouter.get('/events', read, ah(async (req, res) => {
  const q = z.object({ busId: z.coerce.number().int().optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }).parse(req.query);
  res.json(await query(
    `SELECT e.id, e.occurred_at AS occurredAt, b.code AS bus, e.event_type AS eventType, e.trip, e.result, e.reason,
            COALESCE(CONCAT(s.first_name, ' ', s.last_name), e.credential_id) AS who, s.admission_no AS admissionNo
       FROM bus_events e JOIN buses b ON b.id = e.bus_id LEFT JOIN students s ON s.id = e.student_id
      ${q.busId ? 'WHERE e.bus_id = ?' : ''} ORDER BY e.occurred_at DESC LIMIT ?`, q.busId ? [q.busId, q.limit] : [q.limit]));
}));
