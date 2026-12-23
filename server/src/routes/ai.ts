// AI service (SCM-017, SRS 6.4 /ai/*): model registry, training, approval, deployment,
// rollback, traffic and congestion prediction, anomaly detection.
import { Router } from 'express';
import { z } from 'zod';
import { ah, HttpError, localDate } from '../lib/http.js';
import { query } from '../lib/db.js';
import { requirePerm } from '../lib/auth.js';
import { audit } from '../lib/audit.js';
import { ensureBaselineModel, modelPerformance, classify } from '../services/crowd.js';
import { getSettings } from '../services/settings.js';
import { runEngine, trainModel, approveModel, deployModel, rollbackModel, activeForecast, storeActiveForecast, detectAnomalies } from '../services/ai.js';

export const aiRouter = Router();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const fail = (e: unknown, code: string, status = 400) => new HttpError(status, (e as Error).message, code);

aiRouter.get('/engine', requirePerm('crowd.read'), ah(async (_req, res) => {
  try {
    res.json({ available: true, ...(await runEngine<Record<string, unknown>>('info', undefined, 60_000)) });
  } catch (e) {
    res.json({ available: false, error: (e as Error).message });
  }
}));

aiRouter.get('/models', requirePerm('crowd.read'), ah(async (_req, res) => {
  await ensureBaselineModel();
  const rows = await query<Record<string, unknown> & { evaluation: string | null }>(
    `SELECT m.id, m.model_code AS code, m.version, m.algorithm, m.target, m.training_dataset_ref AS trainingDataset, m.trained_at AS trainedAt,
            m.evaluation, m.approval_status AS approvalStatus, m.deployment_status AS deploymentStatus, m.deployed_at AS deployedAt,
            m.previous_model_id AS previousModelId, u.full_name AS approvedBy
       FROM ai_models m LEFT JOIN users u ON u.id = m.approved_by ORDER BY m.id DESC`);
  res.json(rows.map((r) => ({ ...r, evaluation: r.evaluation ? JSON.parse(r.evaluation) : null })));
}));

aiRouter.post('/models/train', requirePerm('ai.manage'), ah(async (req, res) => {
  const { algorithm } = z.object({ algorithm: z.enum(['auto', 'linear_regression', 'random_forest', 'gradient_boosting']).default('auto') }).parse(req.body ?? {});
  try {
    const r = await trainModel(algorithm, req.user!.id);
    await audit(req, 'ai.model_train', 'ai_model', r.id, { algorithm: r.algorithm, engine: r.engine, mae: r.evaluation.mae, baselineMae: r.evaluation.baseline_mae });
    res.status(201).json(r);
  } catch (e) {
    throw fail(e, 'train_failed', 422);
  }
}));

aiRouter.post('/models/:id/approve', requirePerm('ai.manage'), ah(async (req, res) => {
  const id = Number(req.params.id);
  try { await approveModel(id, req.user!.id); } catch (e) { throw fail(e, 'approve_failed'); }
  await audit(req, 'ai.model_approve', 'ai_model', id);
  res.json({ ok: true });
}));

aiRouter.post('/models/:id/deploy', requirePerm('ai.manage'), ah(async (req, res) => {
  const id = Number(req.params.id);
  try { await deployModel(id); } catch (e) { throw fail(e, 'deploy_failed'); }
  await audit(req, 'ai.model_deploy', 'ai_model', id);
  res.json({ ok: true });
}));

aiRouter.post('/models/rollback', requirePerm('ai.manage'), ah(async (req, res) => {
  try {
    const r = await rollbackModel();
    await audit(req, 'ai.model_rollback', 'ai_model', r.rolledBack, r);
    res.json(r);
  } catch (e) {
    throw fail(e, 'rollback_failed');
  }
}));

aiRouter.post('/predict/traffic', requirePerm('crowd.read'), ah(async (req, res) => {
  const { date } = z.object({ date: day.default(localDate()) }).parse(req.body ?? {});
  const f = await storeActiveForecast(date);
  await audit(req, 'ai.forecast', 'ai_model', f.modelId, { date, points: f.points.length });
  res.json({ date, ...f });
}));

aiRouter.get('/predict/traffic', requirePerm('crowd.read'), ah(async (req, res) => {
  const { date } = z.object({ date: day.default(localDate()) }).parse(req.query);
  res.json({ date, ...(await activeForecast(date)) });
}));

/**
 * Congestion forecast: predicted entries per 15 minutes against what all inbound lanes can pass
 * in 15 minutes. Advisory only (FR-AI-012): it never changes gate behaviour.
 */
aiRouter.get('/predict/congestion', requirePerm('crowd.read'), ah(async (req, res) => {
  const { date } = z.object({ date: day.default(localDate()) }).parse(req.query);
  const [f, s, lanes] = await Promise.all([activeForecast(date), getSettings(), query<{ cap: number }>(
    `SELECT COALESCE(SUM(g.lane_capacity_per_min), 0) AS cap FROM gates g
       JOIN (SELECT DISTINCT gate_id, lane FROM devices WHERE device_type = 'counter' AND direction IN ('in','both') AND status <> 'disabled') l ON l.gate_id = g.id
      WHERE g.is_enabled = 1`)]);
  const capacity15 = Number(lanes[0]?.cap ?? 0) * 15;
  const warn = Number(s.congestion_warn_pct) || 70;
  const crit = Number(s.congestion_crit_pct) || 90;
  const points = f.points.map((p) => {
    const pct = capacity15 ? Math.round((p.high / capacity15) * 100) : 0;
    return { slot: p.slot, predicted: p.predicted, high: p.high, capacity: capacity15, utilizationPct: pct, level: classify(pct, warn, crit) };
  });
  const risky = points.filter((p) => p.level !== 'normal');
  res.json({
    date, model: f.model, capacityPer15Min: capacity15, points,
    advice: risky.length
      ? `Expect ${risky.some((p) => p.level === 'congested') ? 'congestion' : 'busy gates'} at ${risky.map((p) => p.slot).join(', ')}. Consider opening extra lanes or staggering arrival times.`
      : 'No congestion expected from the forecast.',
  });
}));

aiRouter.get('/predictions', requirePerm('crowd.read'), ah(async (req, res) => {
  const { date } = z.object({ date: day.default(localDate()) }).parse(req.query);
  res.json(await query(
    `SELECT p.predicted_for AS predictedFor, p.target, p.predicted_value AS value, p.lower_bound AS low, p.upper_bound AS high, m.model_code AS model, m.version
       FROM ai_predictions p JOIN ai_models m ON m.id = p.model_id
      WHERE p.predicted_for >= ? AND p.predicted_for < ? + INTERVAL 1 DAY ORDER BY p.predicted_for`, [date, date]));
}));

aiRouter.get('/model-performance', requirePerm('crowd.read'), ah(async (_req, res) => { res.json(await modelPerformance()); }));

aiRouter.get('/anomalies', requirePerm('crowd.read'), ah(async (req, res) => {
  const { days } = z.object({ days: z.coerce.number().int().min(1).max(90).default(14) }).parse(req.query);
  const rows = await query<Record<string, unknown> & { details: string | null }>(
    `SELECT a.id, a.period_start AS periodStart, a.period_minutes AS periodMinutes, a.observed, a.expected, a.score, a.details, g.name AS gate
       FROM ai_anomalies a LEFT JOIN gates g ON g.id = a.gate_id WHERE a.period_start >= CURDATE() - INTERVAL ? DAY ORDER BY a.period_start DESC LIMIT 500`, [days]);
  res.json(rows.map((r) => ({ ...r, details: r.details ? JSON.parse(r.details) : null })));
}));

aiRouter.post('/anomalies/run', requirePerm('ai.manage'), ah(async (req, res) => {
  try {
    const r = await detectAnomalies();
    await audit(req, 'ai.anomaly_scan', 'ai_model', null, r);
    res.json(r);
  } catch (e) {
    throw fail(e, 'engine_failed', 503);
  }
}));
