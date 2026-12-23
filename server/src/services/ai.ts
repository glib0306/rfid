// Bridge to the local Python AI engine (ai/engine.py) and the model lifecycle
// (FR-AI-008..014, SRS 11.4/11.5). Models go draft -> approved -> active; deploying
// keeps a pointer to the previous model so rollback is one step. The built-in
// seasonal average stays available as the fallback whenever no ML model is active.

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { query, one, exec } from '../lib/db.js';
import { localDate } from '../lib/http.js';
import { broadcast } from '../lib/ws.js';
import { raiseAlert } from './alerts.js';
import { forecastForDate, ensureBaselineModel, BASELINE_MODEL, type ForecastPoint } from './crowd.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const ENGINE = path.join(ROOT, 'ai', 'engine.py');
const ARTIFACTS = path.join(ROOT, 'ai', 'models');
const PYTHON = process.env.AI_PYTHON || 'python';
const ML_CODE = 'traffic-ml';
const TARGET = 'campus_entries_15min';

export function runEngine<T>(command: string, payload?: unknown, timeoutMs = 120_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON, [ENGINE, command], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`AI engine timed out after ${timeoutMs / 1000}s`)); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(`Cannot start Python (${PYTHON}): ${e.message}`)); });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const r = JSON.parse(out) as { ok: boolean; result?: T; error?: string };
        if (r.ok) resolve(r.result as T); else reject(new Error(r.error || 'AI engine failed'));
      } catch {
        reject(new Error(`AI engine returned no result. ${err.slice(-400)}`));
      }
    });
    if (payload !== undefined) child.stdin.end(JSON.stringify(payload)); else child.stdin.end();
  });
}

/** Campus entries per 15 minutes from counter data: the only data the engine sees. */
async function entrySeries(weeks: number, gateId?: number) {
  const rows = await query<{ ts: string; value: number; gate_id: number }>(
    `SELECT DATE_FORMAT(occurred_at, '%Y-%m-%d %H:') AS h, FLOOR(MINUTE(occurred_at) / 15) * 15 AS m, gate_id, SUM(person_count) AS value
       FROM passage_events WHERE direction = 'in' AND occurred_at >= CURDATE() - INTERVAL ? WEEK ${gateId ? 'AND gate_id = ?' : ''}
      GROUP BY h, m, gate_id`, gateId ? [weeks, gateId] : [weeks]);
  return (rows as unknown as { h: string; m: number; gate_id: number; value: number }[])
    .map((r) => ({ ts: `${r.h}${String(r.m).padStart(2, '0')}`, value: Number(r.value), gate_id: r.gate_id }));
}

interface TrainResult { algorithm: string; engine: string; artifactPath: string; evaluation: Record<string, unknown> & { mae: number; baseline_mae: number } }

export async function trainModel(algorithm: string, userId: number) {
  const rows = await entrySeries(10);
  const version = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const r = await runEngine<TrainResult>('train', { rows, algorithm, holdoutDays: 5, artifactDir: ARTIFACTS, modelCode: ML_CODE, version });
  const res = await exec(
    `INSERT INTO ai_models (model_code, version, algorithm, target, training_dataset_ref, trained_at, evaluation, artifact_path, approval_status, deployment_status)
     VALUES (?,?,?,?,?,NOW(3),?,?,'draft','inactive')`,
    [ML_CODE, version, `${r.algorithm} (${r.engine})`, TARGET,
      `passage_events entries, ${r.evaluation.first_day} to ${r.evaluation.last_day}, 15-min slots 06:00-18:00`,
      JSON.stringify(r.evaluation), r.artifactPath]);
  return { id: res.insertId, version, ...r, trainedBy: userId };
}

export async function approveModel(id: number, userId: number) {
  const m = await one<{ evaluation: string | null; approval_status: string }>('SELECT evaluation, approval_status FROM ai_models WHERE id = ?', [id]);
  if (!m) throw new Error('Model not found');
  // AC-014: a model must have evaluation results before it can be approved.
  if (!m.evaluation) throw new Error('Model has no evaluation results and cannot be approved');
  await exec(`UPDATE ai_models SET approval_status = 'approved', approved_by = ? WHERE id = ?`, [userId, id]);
}

export async function deployModel(id: number) {
  const m = await one<{ approval_status: string; target: string }>('SELECT approval_status, target FROM ai_models WHERE id = ?', [id]);
  if (!m) throw new Error('Model not found');
  if (m.approval_status !== 'approved') throw new Error('Only approved models can be deployed');
  const current = await one<{ id: number }>(`SELECT id FROM ai_models WHERE target = ? AND deployment_status = 'active' AND id <> ?`, [m.target, id]);
  if (current) await exec(`UPDATE ai_models SET deployment_status = 'inactive' WHERE id = ?`, [current.id]);
  await exec(`UPDATE ai_models SET deployment_status = 'active', deployed_at = NOW(3), previous_model_id = ? WHERE id = ?`, [current?.id ?? null, id]);
  cache.clear();
  broadcast('ai.forecast.updated', { modelId: id });
}

export async function rollbackModel() {
  const active = await one<{ id: number; previous_model_id: number | null; target: string }>(
    `SELECT id, previous_model_id, target FROM ai_models WHERE target = ? AND deployment_status = 'active' ORDER BY deployed_at DESC LIMIT 1`, [TARGET]);
  if (!active) throw new Error('No active model to roll back');
  const prev = active.previous_model_id ?? (await ensureBaselineModel());
  if (prev === active.id) throw new Error('The built-in baseline is already active');
  await exec(`UPDATE ai_models SET deployment_status = 'rolled_back' WHERE id = ?`, [active.id]);
  await exec(`UPDATE ai_models SET deployment_status = 'active', deployed_at = NOW(3) WHERE id = ?`, [prev]);
  cache.clear();
  broadcast('ai.forecast.updated', { modelId: prev });
  return { rolledBack: active.id, nowActive: prev };
}

const cache = new Map<string, { at: number; value: { model: string; modelId: number; points: ForecastPoint[]; engineError?: string } }>();

/** Forecast for a date from the active model, falling back to the seasonal average (FR-AI-014: shows a range). */
export async function activeForecast(date: string) {
  const baseline = await forecastForDate(date);
  const active = await one<{ id: number; model_code: string; version: string; algorithm: string; artifact_path: string | null }>(
    `SELECT id, model_code, version, algorithm, artifact_path FROM ai_models WHERE target = ? AND deployment_status = 'active' ORDER BY deployed_at DESC LIMIT 1`, [TARGET]);
  const baselineId = await ensureBaselineModel();
  if (!active || active.model_code === BASELINE_MODEL.code || !active.artifact_path) {
    return { model: `${BASELINE_MODEL.code} ${BASELINE_MODEL.version}`, modelId: baselineId, points: baseline };
  }
  const key = `${active.id}:${date}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) {
    return { ...hit.value, points: hit.value.points.map((p) => ({ ...p, actual: baseline.find((b) => b.slot === p.slot)?.actual ?? null })) };
  }
  try {
    const r = await runEngine<{ points: { slot: string; value: number; low: number; high: number }[] }>('predict',
      { artifactPath: active.artifact_path, rows: await entrySeries(6), date }, 60_000);
    const points = baseline.map((b) => {
      const p = r.points.find((x) => x.slot === b.slot);
      return p ? { ...b, predicted: Math.round(p.value), low: Math.round(p.low), high: Math.round(p.high) } : b;
    });
    const value = { model: `${active.model_code} ${active.version} · ${active.algorithm}`, modelId: active.id, points };
    cache.set(key, { at: Date.now(), value });
    return value;
  } catch (e) {
    return { model: `${BASELINE_MODEL.code} ${BASELINE_MODEL.version} (fallback: ${(e as Error).message.slice(0, 80)})`, modelId: baselineId, points: baseline, engineError: (e as Error).message };
  }
}

/** Saves the day's forecast so it can be scored against actuals later (FR-AI-009/010). */
export async function storeActiveForecast(date: string) {
  const f = await activeForecast(date);
  await exec(`DELETE FROM ai_predictions WHERE target = ? AND predicted_for >= ? AND predicted_for < ? + INTERVAL 1 DAY`, [TARGET, date, date]);
  for (const p of f.points) {
    if (p.samples === 0 && p.predicted === 0) continue;
    await exec('INSERT INTO ai_predictions (model_id, target, predicted_for, predicted_value, lower_bound, upper_bound) VALUES (?,?,?,?,?,?)',
      [f.modelId, TARGET, `${date} ${p.slot}:00`, p.predicted, p.low, p.high]);
  }
  broadcast('ai.forecast.updated', { date, modelId: f.modelId });
  return f;
}

/** Runs anomaly detection over per-gate 15-minute entries (FR-AI-005) and alerts new findings. */
export async function detectAnomalies() {
  const rows = await entrySeries(6);
  const r = await runEngine<{ engine: string; anomalies: { gate_id: number; ts: string; observed: number; expected: number; score: number; method: string }[] }>(
    'anomalies', { rows, days: 2, contamination: 0.01 });
  const gates = await query<{ id: number; name: string }>('SELECT id, name FROM gates');
  let created = 0;
  for (const a of r.anomalies) {
    const res = await exec(
      `INSERT IGNORE INTO ai_anomalies (gate_id, period_start, period_minutes, observed, expected, score, details) VALUES (?,?,15,?,?,?,?)`,
      [a.gate_id, `${a.ts}:00`, a.observed, a.expected, a.score, JSON.stringify({ method: a.method, engine: r.engine })]);
    if (res.affectedRows) {
      created++;
      const g = gates.find((x) => x.id === a.gate_id)?.name ?? `Gate ${a.gate_id}`;
      await raiseAlert({
        type: 'ai.traffic_anomaly', severity: 'info',
        message: `Unusual traffic at ${g} ${a.ts}: ${a.observed} entries vs about ${Math.round(a.expected)} expected (${a.method})`,
        gateId: a.gate_id, details: a,
      });
    }
  }
  return { engine: r.engine, found: r.anomalies.length, new: created, checkedAt: localDate() };
}
