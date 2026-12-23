import { Router } from 'express';
import { z } from 'zod';
import { ah, HttpError, localDate } from '../lib/http.js';
import { requireAuth, requirePerm, requireDevice } from '../lib/auth.js';
import { ingestPassageEvents } from '../services/events.js';
import { campusOccupancy, gateTraffic, trafficSeries } from '../services/crowd.js';
import { activeForecast } from '../services/ai.js';
import { query } from '../lib/db.js';

export const crowdRouter = Router();

/** Passage events from bidirectional counters. Idempotent on eventId (FR-PAS-007). */
crowdRouter.post('/sensor-events', requireDevice, ah(async (req, res) => {
  if (req.device!.type !== 'counter') throw new HttpError(403, 'Only counting sensors can post passage events', 'forbidden');
  const b = z.object({
    events: z.array(z.object({
      eventId: z.string().trim().min(8).max(64), direction: z.enum(['in', 'out']),
      count: z.number().int().min(1).max(20).default(1), occurredAt: z.coerce.date(), schemaVersion: z.number().int().default(1),
    })).max(1000),
  }).parse(req.body);
  res.json(await ingestPassageEvents(req.device!, b.events));
}));

crowdRouter.get('/occupancy', requireAuth, requirePerm('crowd.read'), ah(async (_req, res) => { res.json(await campusOccupancy()); }));
crowdRouter.get('/gates', requireAuth, requirePerm('crowd.read'), ah(async (_req, res) => { res.json(await gateTraffic()); }));
crowdRouter.get('/congestion', requireAuth, requirePerm('crowd.read'), ah(async (_req, res) => {
  const gates = await gateTraffic();
  res.json({ level: gates.some((g) => g.level === 'congested') ? 'congested' : gates.some((g) => g.level === 'busy') ? 'busy' : 'normal', gates });
}));

crowdRouter.get('/traffic', requireAuth, requirePerm('crowd.read'), ah(async (req, res) => {
  const { minutes } = z.object({ minutes: z.coerce.number().int().min(5).max(24 * 60).default(60) }).parse(req.query);
  res.json(await trafficSeries(minutes));
}));

crowdRouter.get('/forecast', requireAuth, requirePerm('crowd.read'), ah(async (req, res) => {
  const { date } = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).default(localDate()) }).parse(req.query);
  const f = await activeForecast(date);
  res.json({ date, model: f.model, unit: 'entries per 15 minutes', points: f.points });
}));

crowdRouter.get('/history', requireAuth, requirePerm('crowd.read'), ah(async (req, res) => {
  const { hours } = z.object({ hours: z.coerce.number().int().min(1).max(24 * 31).default(24) }).parse(req.query);
  res.json(await query(
    `SELECT taken_at AS takenAt, zone_id AS zoneId, counter_occupancy AS counterOccupancy, rfid_occupancy AS rfidOccupancy, confidence
       FROM occupancy_snapshots WHERE taken_at >= NOW() - INTERVAL ? HOUR ORDER BY taken_at`, [hours]));
}));

export const deviceRouter = Router();
/** Heartbeat from any device. requireDevice records last_seen_at; the health monitor does the rest. */
deviceRouter.post('/heartbeat', requireDevice, ah(async (req, res) => {
  const b = z.object({ firmware: z.string().max(50).optional(), bufferedEvents: z.number().int().optional() }).parse(req.body ?? {});
  if (b.firmware) await query('UPDATE devices SET firmware = ? WHERE id = ?', [b.firmware, req.device!.id]);
  res.json({ ok: true, serverTime: new Date().toISOString() });
}));
