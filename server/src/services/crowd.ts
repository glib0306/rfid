// Occupancy, gate traffic, congestion and forecasting (SCM-006, SCM-017).

import { query, one, exec } from '../lib/db.js';
import { broadcast } from '../lib/ws.js';
import { raiseAlert } from './alerts.js';
import { getSettings } from './settings.js';
import { config } from '../config.js';
import { flushDeviceLastSeen } from '../lib/auth.js';

export type Confidence = 'high' | 'medium' | 'low';

export interface Occupancy {
  zoneId: number;
  zoneName: string;
  /** In minus out from bidirectional counters since midnight. Counts everyone, incl. staff/visitors. */
  counterOccupancy: number;
  /** Students whose last confirmed movement today was an entry. */
  rfidOccupancy: number;
  capacity: number | null;
  source: string;
  confidence: Confidence;
  confidenceReason: string;
  countersOnline: number;
  countersTotal: number;
  at: string;
}

/** FR-CROWD-002 and FR-CROWD-014: occupancy with its source and confidence. */
export async function campusOccupancy(): Promise<Occupancy[]> {
  const zones = await query<{ id: number; name: string; capacity: number | null }>(
    `SELECT DISTINCT z.id, z.name, z.capacity FROM zones z JOIN gates g ON g.zone_id = z.id`);
  const s = await getSettings();
  const out: Occupancy[] = [];
  for (const z of zones) {
    const c = await one<{ net: number | null }>(
      `SELECT SUM(IF(p.direction = 'in', p.person_count, -p.person_count)) AS net
         FROM passage_events p JOIN gates g ON g.id = p.gate_id
        WHERE g.zone_id = ? AND p.occurred_at >= CURDATE()`, [z.id]);
    const r = await one<{ n: number }>(
      `SELECT COUNT(*) AS n FROM student_presence sp JOIN gates g ON g.id = sp.gate_id
        WHERE g.zone_id = ? AND sp.state = 'in' AND sp.confirmed_at >= CURDATE()`, [z.id]);
    const d = await one<{ total: number; online: number }>(
      `SELECT COUNT(*) AS total, SUM(d.status = 'online') AS online
         FROM devices d JOIN gates g ON g.id = d.gate_id
        WHERE g.zone_id = ? AND d.device_type = 'counter' AND d.status <> 'disabled'`, [z.id]);
    const counter = Math.max(0, Number(c?.net ?? 0));
    const rfid = Number(r?.n ?? 0);
    const total = Number(d?.total ?? 0);
    const online = Number(d?.online ?? 0);

    let confidence: Confidence = 'high';
    let reason = 'All counters online; counter and RFID totals agree';
    if (total === 0) { confidence = 'low'; reason = 'No counters registered; RFID estimate only'; }
    else if (online < total) { confidence = 'low'; reason = `${total - online} of ${total} counters offline; counts may be missing`; }
    else if (counter < rfid) { confidence = 'medium'; reason = 'Counter total is below confirmed RFID presence; a counter may be missing passages'; }
    else if (counter - rfid > Math.max(25, rfid * 0.1)) {
      confidence = 'medium'; reason = 'Counter total well above RFID presence (staff, visitors or unauthorized passages)';
    }
    out.push({
      zoneId: z.id, zoneName: z.name, counterOccupancy: counter, rfidOccupancy: rfid,
      capacity: z.capacity ?? (Number(s.campus_capacity) || null),
      source: 'bidirectional counters (primary), RFID-confirmed students (cross-check)',
      confidence, confidenceReason: reason, countersOnline: online, countersTotal: total, at: new Date().toISOString(),
    });
  }
  return out;
}

export type CongestionLevel = 'normal' | 'busy' | 'congested';

export interface GateTraffic {
  gateId: number;
  code: string;
  name: string;
  lanes: number;
  inPerMin: number;
  outPerMin: number;
  utilizationPct: number;
  level: CongestionLevel;
  deniedLastWindow: number;
  /** Queue wait needs a queue-length sensor; none is installed, so this stays null (FR-CROWD-009). */
  queueWaitSeconds: number | null;
  recommendation: string | null;
}

export function classify(utilizationPct: number, warnPct: number, critPct: number): CongestionLevel {
  if (utilizationPct >= critPct) return 'congested';
  if (utilizationPct >= warnPct) return 'busy';
  return 'normal';
}

/** FR-CROWD-001/003/004/006/012. */
export async function gateTraffic(): Promise<GateTraffic[]> {
  const s = await getSettings();
  const windowMin = Math.max(1, Number(s.crowd_window_minutes) || 5);
  const warn = Number(s.congestion_warn_pct) || 70;
  const crit = Number(s.congestion_crit_pct) || 90;

  const gates = await query<{ id: number; code: string; name: string; lane_capacity_per_min: number; is_enabled: number; lanes: number }>(
    `SELECT g.id, g.code, g.name, g.lane_capacity_per_min, g.is_enabled,
            (SELECT COUNT(*) FROM devices d WHERE d.gate_id = g.id AND d.device_type = 'controller') AS lanes
       FROM gates g ORDER BY g.code`);
  const flows = await query<{ gate_id: number; direction: 'in' | 'out'; n: number }>(
    `SELECT gate_id, direction, SUM(person_count) AS n FROM passage_events
      WHERE occurred_at >= NOW(3) - INTERVAL ? MINUTE GROUP BY gate_id, direction`, [windowMin]);
  const denied = await query<{ gate_id: number; n: number }>(
    `SELECT gate_id, COUNT(*) AS n FROM access_events
      WHERE result = 'denied' AND occurred_at >= NOW(3) - INTERVAL ? MINUTE GROUP BY gate_id`, [windowMin]);

  const rows: GateTraffic[] = gates.map((g) => {
    const inN = Number(flows.find((f) => f.gate_id === g.id && f.direction === 'in')?.n ?? 0);
    const outN = Number(flows.find((f) => f.gate_id === g.id && f.direction === 'out')?.n ?? 0);
    const lanes = Math.max(1, Number(g.lanes));
    const capacity = lanes * g.lane_capacity_per_min;
    const perMin = (inN + outN) / windowMin;
    const util = Math.round((perMin / capacity) * 100);
    return {
      gateId: g.id, code: g.code, name: g.name, lanes,
      inPerMin: +(inN / windowMin).toFixed(1), outPerMin: +(outN / windowMin).toFixed(1),
      utilizationPct: util, level: g.is_enabled ? classify(util, warn, crit) : 'normal',
      deniedLastWindow: Number(denied.find((d) => d.gate_id === g.id)?.n ?? 0),
      queueWaitSeconds: null, recommendation: null,
    };
  });

  // Recommend the least-used open gate to staff when one is busy or congested.
  for (const r of rows) {
    if (r.level === 'normal') continue;
    const alt = rows.filter((o) => o.gateId !== r.gateId && o.level === 'normal').sort((a, b) => a.utilizationPct - b.utilizationPct)[0];
    if (alt) r.recommendation = `Direct students to ${alt.name} (${alt.utilizationPct}% utilized)`;
  }
  return rows;
}

/** Per-minute in/out counts for the last N minutes, per gate (FR-CROWD-005/010). */
export async function trafficSeries(minutes: number) {
  const rows = await query<{ minute: string; gate_id: number; direction: 'in' | 'out'; n: number }>(
    `SELECT DATE_FORMAT(occurred_at, '%Y-%m-%d %H:%i') AS minute, gate_id, direction, SUM(person_count) AS n
       FROM passage_events WHERE occurred_at >= NOW() - INTERVAL ? MINUTE
      GROUP BY minute, gate_id, direction ORDER BY minute`, [minutes]);
  return rows.map((r) => ({ ...r, n: Number(r.n) }));
}

// ---------------- Forecasting (FR-AI-001..003, FR-AI-008/009/014) ----------------
// Baseline model: average entries per 15-minute slot over the same weekday in recent
// weeks, with min/max as the uncertainty band. The Python ML service (SRS 5.5) can
// register better models later; this one stays as the fallback.

export const BASELINE_MODEL = { code: 'traffic-seasonal-avg', version: '1.0.0', algorithm: 'Seasonal moving average (same weekday, 15-min slots)' };

export async function ensureBaselineModel(): Promise<number> {
  const m = await one<{ id: number }>('SELECT id FROM ai_models WHERE model_code = ? AND version = ?', [BASELINE_MODEL.code, BASELINE_MODEL.version]);
  if (m) return m.id;
  const res = await exec(
    `INSERT INTO ai_models (model_code, version, algorithm, training_dataset_ref, trained_at, approval_status, deployment_status, artifact_path)
     VALUES (?,?,?,?,NOW(3),'approved','active','builtin:server/src/services/crowd.ts')`,
    [BASELINE_MODEL.code, BASELINE_MODEL.version, BASELINE_MODEL.algorithm, 'passage_events, previous 4 same weekdays']);
  return res.insertId;
}

export interface ForecastPoint { slot: string; predicted: number; low: number; high: number; actual: number | null; samples: number }

export async function forecastForDate(date: string, weeks = 4): Promise<ForecastPoint[]> {
  const hist = await query<{ d: string; slot: number; n: number }>(
    `SELECT DATE_FORMAT(occurred_at, '%Y-%m-%d') AS d,
            FLOOR((HOUR(occurred_at) * 60 + MINUTE(occurred_at)) / 15) AS slot,
            SUM(person_count) AS n
       FROM passage_events
      WHERE direction = 'in' AND DAYOFWEEK(occurred_at) = DAYOFWEEK(?)
        AND occurred_at >= ? - INTERVAL ? WEEK AND occurred_at < ?
      GROUP BY d, slot`, [date, date, weeks, date]);
  const actual = await query<{ slot: number; n: number }>(
    `SELECT FLOOR((HOUR(occurred_at) * 60 + MINUTE(occurred_at)) / 15) AS slot, SUM(person_count) AS n
       FROM passage_events WHERE direction = 'in' AND occurred_at >= ? AND occurred_at < ? + INTERVAL 1 DAY
      GROUP BY slot`, [date, date]);
  const days = [...new Set(hist.map((h) => h.d))];
  const points: ForecastPoint[] = [];
  for (let slot = 6 * 4; slot < 18 * 4; slot++) {
    const vals = days.map((d) => Number(hist.find((h) => h.d === d && Number(h.slot) === slot)?.n ?? 0));
    const predicted = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
    const a = actual.find((x) => Number(x.slot) === slot);
    const isPast = new Date(`${date}T00:00:00`).getTime() + (slot + 1) * 15 * 60_000 <= Date.now();
    points.push({
      slot: `${String(Math.floor(slot / 4)).padStart(2, '0')}:${String((slot % 4) * 15).padStart(2, '0')}`,
      predicted: Math.round(predicted), low: vals.length ? Math.min(...vals) : 0, high: vals.length ? Math.max(...vals) : 0,
      actual: a ? Number(a.n) : isPast ? 0 : null, samples: vals.length,
    });
  }
  return points;
}

/** Stores today's forecast so predictions can be compared with actuals later (FR-AI-009/010). */
export async function storeForecast(date: string) {
  const modelId = await ensureBaselineModel();
  const pts = await forecastForDate(date);
  await exec(`DELETE FROM ai_predictions WHERE model_id = ? AND target = 'campus_entries_15min' AND predicted_for >= ? AND predicted_for < ? + INTERVAL 1 DAY`, [modelId, date, date]);
  for (const p of pts) {
    if (p.samples === 0) continue;
    await exec(
      `INSERT INTO ai_predictions (model_id, target, predicted_for, predicted_value, lower_bound, upper_bound)
       VALUES (?,?,?,?,?,?)`, [modelId, 'campus_entries_15min', `${date} ${p.slot}:00`, p.predicted, p.low, p.high]);
  }
  broadcast('ai.forecast.updated', { date, modelId });
  return pts;
}

/** Mean absolute error of stored predictions against actual entries (FR-AI-010). */
export async function modelPerformance(days = 14) {
  const rows = await query<{ model_id: number; d: string; mae: number; n: number }>(
    `SELECT pr.model_id, DATE_FORMAT(pr.predicted_for, '%Y-%m-%d') AS d,
            AVG(ABS(pr.predicted_value - COALESCE(act.n, 0))) AS mae, COUNT(*) AS n
       FROM ai_predictions pr
       LEFT JOIN (
         SELECT DATE_FORMAT(occurred_at, '%Y-%m-%d %H:') AS h,
                FLOOR(MINUTE(occurred_at) / 15) AS q, SUM(person_count) AS n
           FROM passage_events WHERE direction = 'in' AND occurred_at >= CURDATE() - INTERVAL ? DAY
          GROUP BY h, q
       ) act ON act.h = DATE_FORMAT(pr.predicted_for, '%Y-%m-%d %H:') AND act.q = FLOOR(MINUTE(pr.predicted_for) / 15)
      WHERE pr.predicted_for >= CURDATE() - INTERVAL ? DAY AND pr.predicted_for < NOW() - INTERVAL 15 MINUTE
      GROUP BY pr.model_id, d ORDER BY d`, [days, days]);
  return rows.map((r) => ({ modelId: r.model_id, date: r.d, mae: +Number(r.mae).toFixed(2), slots: Number(r.n) }));
}

// ---------------- Background monitors ----------------

const lastLevel = new Map<number, CongestionLevel>();

export async function crowdTick() {
  const [occ, gates] = await Promise.all([campusOccupancy(), gateTraffic()]);
  broadcast('occupancy.updated', { zones: occ, gates });
  for (const g of gates) {
    const prev = lastLevel.get(g.gateId) ?? 'normal';
    lastLevel.set(g.gateId, g.level);
    if (g.level !== prev && g.level !== 'normal') {
      await raiseAlert({
        type: g.level === 'congested' ? 'crowd.critical' : 'crowd.warning',
        severity: g.level === 'congested' ? 'critical' : 'warning',
        message: `${g.name} is ${g.level} (${g.utilizationPct}% of lane capacity)${g.recommendation ? ` - ${g.recommendation}` : ''}`,
        gateId: g.gateId, details: g,
      }, { dedupeKey: `crowd:${g.gateId}:${g.level}`, cooldownMs: 120_000 });
    }
  }
}

export async function snapshotOccupancy() {
  for (const o of await campusOccupancy()) {
    await exec(
      'INSERT INTO occupancy_snapshots (zone_id, counter_occupancy, rfid_occupancy, source, confidence) VALUES (?,?,?,?,?)',
      [o.zoneId, o.counterOccupancy, o.rfidOccupancy, 'counters+rfid', o.confidence]);
  }
}

/** FR-ACC-012, FR-PAS-006: mark devices offline/online from their last contact time. */
export async function deviceHealthTick() {
  await flushDeviceLastSeen();
  const devs = await query<{ id: number; device_code: string; device_type: string; gate_id: number | null; status: string; last_seen_at: Date | null }>(
    `SELECT id, device_code, device_type, gate_id, status, last_seen_at FROM devices WHERE status <> 'disabled'`);
  const now = Date.now();
  for (const d of devs) {
    const fresh = d.last_seen_at && now - d.last_seen_at.getTime() < config.deviceOfflineAfterMs;
    if (fresh && d.status !== 'online') {
      await exec(`UPDATE devices SET status = 'online' WHERE id = ?`, [d.id]);
      broadcast('device.online', { deviceId: d.id, code: d.device_code });
      // Recovery closes the open offline alert (acknowledged_by NULL = by the system) instead of
      // adding another alert, so a server restart does not flood the alert list.
      if (d.status === 'offline') {
        await exec(`UPDATE alerts SET acknowledged_at = NOW(3), details = CONCAT(COALESCE(details, ''), ' [recovered automatically]')
                     WHERE device_id = ? AND alert_type = 'device.offline' AND acknowledged_at IS NULL`, [d.id]);
      }
    } else if (!fresh && d.status === 'online') {
      await exec(`UPDATE devices SET status = 'offline' WHERE id = ?`, [d.id]);
      broadcast('device.offline', { deviceId: d.id, code: d.device_code });
      await raiseAlert({
        type: 'device.offline', severity: d.device_type === 'controller' ? 'critical' : 'warning',
        message: `${d.device_type} ${d.device_code} stopped reporting${d.device_type === 'counter' ? ' - occupancy confidence reduced' : ''}`,
        deviceId: d.id, gateId: d.gate_id,
      });
    }
  }
}
