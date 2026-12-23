import { Router } from 'express';
import { uuidv4 } from '../lib/uuid.js';
import { z } from 'zod';
import { ah, HttpError } from '../lib/http.js';
import { query, exec } from '../lib/db.js';
import { requireAuth, requirePerm, requireDevice } from '../lib/auth.js';
import { audit } from '../lib/audit.js';
import { authorizeOnline, ingestOfflineAccessEvents, recordOverride, invalidateGates } from '../services/events.js';

export const accessRouter = Router();

const eventId = z.string().trim().min(8).max(64);
const direction = z.enum(['in', 'out']);
const isoDate = z.coerce.date();

// ---- Device endpoints (signed requests from controllers) ----

accessRouter.post('/authorize', requireDevice, ah(async (req, res) => {
  if (req.device!.type !== 'controller') throw new HttpError(403, 'Only controllers can request authorization', 'forbidden');
  const b = z.object({
    eventId, credentialId: z.string().trim().min(1).max(64), direction,
    occurredAt: isoDate.optional(), schemaVersion: z.number().int().default(1),
  }).parse(req.body);
  res.json(await authorizeOnline(req.device!, b));
}));

/** Buffered events uploaded after a controller reconnects. Idempotent on eventId. */
accessRouter.post('/events', requireDevice, ah(async (req, res) => {
  if (req.device!.type !== 'controller') throw new HttpError(403, 'Only controllers can upload access events', 'forbidden');
  const b = z.object({
    events: z.array(z.object({
      eventId, credentialId: z.string().trim().min(1).max(64), direction, occurredAt: isoDate,
      result: z.enum(['granted', 'denied']), reason: z.string().max(60), schemaVersion: z.number().int().default(1),
    })).max(1000),
  }).parse(req.body);
  const r = await ingestOfflineAccessEvents(req.device!, b.events);
  if (r.inserted) await audit(req, 'device.offline_sync', 'device', req.device!.id, r, undefined, req.device!.id);
  res.json(r);
}));

/**
 * Policy snapshot a controller caches for offline decisions (SRS 10.3, HRS-ACCESS-008).
 * Contains only opaque credential IDs, never names.
 */
accessRouter.get('/policy', requireDevice, ah(async (req, res) => {
  const gate = await query<{ open_time: string | null; close_time: string | null; anti_passback: string; is_enabled: number }>(
    'SELECT open_time, close_time, anti_passback, is_enabled FROM gates WHERE id = ?', [req.device!.gateId]);
  const creds = await query<{ credential_id: string; expires_at: Date | null }>(
    `SELECT c.credential_id, c.expires_at FROM rfid_cards c
       JOIN card_assignments a ON a.card_id = c.id AND a.is_active = 1
       JOIN students s ON s.id = a.student_id
      WHERE c.status = 'active' AND s.status = 'active'`);
  res.json({
    generatedAt: new Date().toISOString(),
    gate: gate[0] ?? null,
    offlineMode: 'allow_cached_credentials',
    credentials: creds.map((c) => ({ id: c.credential_id, expiresAt: c.expires_at })),
  });
}));

// ---- Staff endpoints ----

accessRouter.get('/events', requireAuth, requirePerm('movement.read'), ah(async (req, res) => {
  const q = z.object({
    result: z.enum(['granted', 'denied']).optional(), gateId: z.coerce.number().int().optional(),
    from: isoDate.optional(), to: isoDate.optional(), limit: z.coerce.number().int().min(1).max(500).default(100),
  }).parse(req.query);
  const where: string[] = [];
  const params: unknown[] = [];
  if (q.result) { where.push('a.result = ?'); params.push(q.result); }
  if (q.gateId) { where.push('a.gate_id = ?'); params.push(q.gateId); }
  if (q.from) { where.push('a.occurred_at >= ?'); params.push(q.from); }
  if (q.to) { where.push('a.occurred_at < ?'); params.push(q.to); }
  const rows = await query(
    `SELECT a.id, a.event_id AS eventId, a.occurred_at AS occurredAt, a.direction, a.result, a.reason,
            a.credential_id AS credentialId, a.decided_offline AS decidedOffline, a.is_override AS isOverride,
            a.passage_event_id IS NOT NULL AS passageConfirmed, g.name AS gate, a.lane, d.device_code AS device,
            s.id AS studentId, s.admission_no AS admissionNo, CONCAT(s.first_name, ' ', s.last_name) AS studentName
       FROM access_events a JOIN gates g ON g.id = a.gate_id JOIN devices d ON d.id = a.device_id
       LEFT JOIN students s ON s.id = a.student_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY a.occurred_at DESC LIMIT ?`, [...params, q.limit]);
  res.json(rows);
}));

accessRouter.get('/gates', requireAuth, requirePerm('devices.read'), ah(async (_req, res) => {
  res.json(await query(
    `SELECT g.id, g.code, g.name, z.name AS zone, TIME_FORMAT(g.open_time, '%H:%i') AS openTime, TIME_FORMAT(g.close_time, '%H:%i') AS closeTime,
            g.anti_passback AS antiPassback, g.lane_capacity_per_min AS laneCapacityPerMin, g.is_enabled AS isEnabled,
            SUM(d.device_type = 'controller') AS lanes, SUM(d.status = 'online') AS devicesOnline, COUNT(d.id) AS devicesTotal
       FROM gates g JOIN zones z ON z.id = g.zone_id LEFT JOIN devices d ON d.gate_id = g.id
      GROUP BY g.id ORDER BY g.code`));
}));

accessRouter.put('/gates/:id', requireAuth, requirePerm('devices.write'), ah(async (req, res) => {
  const b = z.object({
    openTime: z.string().regex(/^\d{2}:\d{2}$/).nullable().optional(), closeTime: z.string().regex(/^\d{2}:\d{2}$/).nullable().optional(),
    antiPassback: z.enum(['off', 'soft', 'hard']).optional(), laneCapacityPerMin: z.number().int().min(1).max(120).optional(),
    isEnabled: z.boolean().optional(),
  }).parse(req.body);
  const id = Number(req.params.id);
  await exec(
    `UPDATE gates SET open_time = IF(?, ?, open_time), close_time = IF(?, ?, close_time), anti_passback = COALESCE(?, anti_passback),
       lane_capacity_per_min = COALESCE(?, lane_capacity_per_min), is_enabled = COALESCE(?, is_enabled) WHERE id = ?`,
    [b.openTime !== undefined, b.openTime ?? null, b.closeTime !== undefined, b.closeTime ?? null, b.antiPassback ?? null,
      b.laneCapacityPerMin ?? null, b.isEnabled === undefined ? null : b.isEnabled ? 1 : 0, id]);
  invalidateGates();
  await audit(req, 'gate.update', 'gate', id, b);
  res.json({ ok: true });
}));

accessRouter.get('/devices/status', requireAuth, requirePerm('devices.read'), ah(async (_req, res) => {
  res.json(await query(
    `SELECT d.id, d.device_code AS code, d.device_type AS type, g.name AS gate, d.lane, d.direction, d.status,
            d.last_seen_at AS lastSeenAt, d.firmware, d.ip_address AS ipAddress,
            k.last_sync_at AS lastSyncAt, k.events_received AS eventsReceived, k.duplicates_ignored AS duplicatesIgnored
       FROM devices d LEFT JOIN gates g ON g.id = d.gate_id LEFT JOIN device_sync_checkpoints k ON k.device_id = d.id
      ORDER BY g.code, d.lane, d.device_type`));
}));

/** Records a staff-authorized passage (FR-ACC-014). Needs gate.control and a reason. */
accessRouter.post('/override', requireAuth, requirePerm('gate.control'), ah(async (req, res) => {
  const b = z.object({
    gateId: z.number().int(), lane: z.number().int().nullable().default(null), direction,
    studentId: z.number().int().nullable().default(null), reason: z.string().trim().min(5).max(200),
  }).parse(req.body);
  const id = await recordOverride(req.user!.id, b.gateId, b.lane, b.direction, b.studentId, b.reason, `ovr-${uuidv4()}`);
  await audit(req, 'gate.manual_override', 'access_event', id, b);
  res.status(201).json({ accessEventId: id });
}));
