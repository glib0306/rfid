import React, { useState } from 'react';
import { Alert, Button, Card, CardContent, CardHeader, Chip, Grid, MenuItem, Stack, TextField, Typography } from '@mui/material';
import { ResponsiveContainer, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ReferenceLine, Cell } from 'recharts';
import { api } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { ErrorBox, LoadingNote, PageHeader, StatusChip, useNotify } from '../components/common';
import { DataTable } from '../components/DataTable';
import { fmtDateTime, today } from '../lib/format';
import { ForecastChart, type ForecastPoint } from './Dashboard';

interface Model {
  id: number; code: string; version: string; algorithm: string; target: string; trainingDataset: string | null; trainedAt: string | null;
  evaluation: { mae?: number; rmse?: number; baseline_mae?: number; candidates?: { algorithm: string; mae: number }[]; train_rows?: number; test_rows?: number } | null;
  approvalStatus: string; deploymentStatus: string; deployedAt: string | null; approvedBy: string | null;
}
interface Congestion { date: string; model: string; capacityPer15Min: number; advice: string; points: { slot: string; predicted: number; high: number; utilizationPct: number; level: string }[] }
interface Anomaly { id: number; periodStart: string; observed: number; expected: number | null; score: number; gate: string | null; details: { method?: string } | null }

const LEVEL_COLOR: Record<string, string> = { normal: '#43a047', busy: '#fb8c00', congested: '#e53935' };

/** AI service (SCM-017): forecasts are advisory and never open or close gates. */
export function AiPage() {
  const { can } = useAuth();
  const notify = useNotify();
  const manage = can('ai.manage');
  const [date, setDate] = useState(today());
  const engine = useApi<{ available: boolean; engine?: string; python?: string; error?: string }>('/ai/engine');
  const models = useApi<Model[]>('/ai/models', { liveEvents: ['ai.forecast.updated'] });
  const forecast = useApi<{ model: string; points: ForecastPoint[] }>('/ai/predict/traffic', { query: { date }, liveEvents: ['ai.forecast.updated'] });
  const congestion = useApi<Congestion>('/ai/predict/congestion', { query: { date }, liveEvents: ['ai.forecast.updated'] });
  const anomalies = useApi<Anomaly[]>('/ai/anomalies', { query: { days: 14 } });
  const perf = useApi<{ modelId: number; date: string; mae: number; slots: number }[]>('/ai/model-performance');
  const [algorithm, setAlgorithm] = useState('auto');
  const [busy, setBusy] = useState<string | null>(null);

  const act = async (label: string, fn: () => Promise<unknown>, ok: string) => {
    setBusy(label);
    try { await fn(); notify(ok); void models.reload(); void forecast.reload(); void congestion.reload(); void anomalies.reload(); }
    catch (e) { notify((e as Error).message, 'error'); }
    finally { setBusy(null); }
  };
  const active = (models.data || []).find((m) => m.deploymentStatus === 'active');

  return (
    <>
      <PageHeader title="AI forecasting" subtitle="Models learn entry patterns from counter data only. They advise staff; they never change gate decisions."
        actions={<TextField size="small" type="date" label="Forecast date" value={date} onChange={(e) => setDate(e.target.value)} InputLabelProps={{ shrink: true }} />} />
      {engine.data && !engine.data.available && <Alert severity="warning" sx={{ mb: 2 }}>The Python AI engine is not reachable ({engine.data.error}). Forecasts use the built-in seasonal average.</Alert>}
      <Grid container spacing={2}>
        <Grid item xs={12} lg={7}>
          <Card variant="outlined">
            <CardHeader title="Campus entries forecast (per 15 minutes)" subheader={forecast.data?.model} titleTypographyProps={{ variant: 'subtitle1', fontWeight: 600 }} />
            <CardContent>
              {forecast.data ? <ForecastChart points={forecast.data.points} height={280} />
                : forecast.error ? <ErrorBox error={forecast.error} /> : <LoadingNote text="Calculating the forecast…" />}
            </CardContent>
          </Card>
        </Grid>
        <Grid item xs={12} lg={5}>
          <Card variant="outlined" sx={{ height: '100%' }}>
            <CardHeader title="Congestion forecast" subheader={congestion.data ? `Inbound capacity ${congestion.data.capacityPer15Min} people per 15 min` : undefined} titleTypographyProps={{ variant: 'subtitle1', fontWeight: 600 }} />
            <CardContent>
              {congestion.data && <>
                <ResponsiveContainer width="100%" height={200}>
                  <BarChart data={congestion.data.points.filter((p) => p.predicted > 0)} margin={{ top: 5, right: 10, left: -20, bottom: 0 }}>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} />
                    <XAxis dataKey="slot" tick={{ fontSize: 11 }} /><YAxis unit="%" tick={{ fontSize: 11 }} />
                    <Tooltip formatter={(v) => [`${v}%`, "of capacity"]} />
                    <ReferenceLine y={70} stroke="#fb8c00" strokeDasharray="4 4" /><ReferenceLine y={90} stroke="#e53935" strokeDasharray="4 4" />
                    <Bar dataKey="utilizationPct">{congestion.data.points.filter((p) => p.predicted > 0).map((p) => <Cell key={p.slot} fill={LEVEL_COLOR[p.level]} />)}</Bar>
                  </BarChart>
                </ResponsiveContainer>
                <Alert severity={congestion.data.points.some((p) => p.level !== 'normal') ? 'warning' : 'success'} sx={{ mt: 1 }}>{congestion.data.advice}</Alert>
              </>}
              {!congestion.data && !congestion.error && <LoadingNote text="Calculating the congestion forecast…" />}
              <ErrorBox error={congestion.error} />
            </CardContent>
          </Card>
        </Grid>

        <Grid item xs={12}>
          <Card variant="outlined">
            <CardHeader title="Model registry" titleTypographyProps={{ variant: 'subtitle1', fontWeight: 600 }}
              subheader={<>Engine: {engine.data?.available ? `${engine.data.engine} (Python ${engine.data.python})` : 'not available'}{active ? ` · Active: ${active.code} ${active.version}` : ''}</>}
              action={manage && <Stack direction="row" spacing={1} sx={{ mt: 1, mr: 1 }}>
                <TextField select size="small" value={algorithm} onChange={(e) => setAlgorithm(e.target.value)} sx={{ minWidth: 170 }}>
                  {['auto', 'linear_regression', 'random_forest', 'gradient_boosting'].map((a) => <MenuItem key={a} value={a}>{a.replace(/_/g, ' ')}</MenuItem>)}
                </TextField>
                <Button variant="contained" disabled={!!busy || !engine.data?.available} onClick={() => void act('train', () => api('/ai/models/train', { method: 'POST', body: { algorithm } }), 'Model trained. Review its evaluation, then approve it.')}>
                  {busy === 'train' ? 'Training…' : 'Train new model'}
                </Button>
                <Button variant="outlined" color="warning" disabled={!!busy} onClick={() => void act('rollback', () => api('/ai/models/rollback', { method: 'POST' }), 'Rolled back to the previous model')}>Roll back</Button>
              </Stack>} />
            <CardContent>
              <ErrorBox error={models.error} />
              <DataTable rows={models.data} rowKey={(m) => m.id} columns={[
                { key: 'code', label: 'Model', render: (m) => <><b>{m.code}</b> {m.version}<Typography variant="caption" color="text.secondary" display="block">{m.algorithm}</Typography></> },
                { key: 'trainedAt', label: 'Trained', render: (m) => fmtDateTime(m.trainedAt) },
                { key: 'eval', label: 'Hold-out error (MAE)', render: (m) => m.evaluation?.mae !== undefined
                  ? <>{m.evaluation.mae} <Typography variant="caption" color={m.evaluation.baseline_mae !== undefined && m.evaluation.mae <= m.evaluation.baseline_mae ? 'success.main' : 'error.main'}>vs baseline {m.evaluation.baseline_mae}</Typography></>
                  : <Typography variant="caption" color="text.secondary">built-in</Typography> },
                { key: 'approvalStatus', label: 'Approval', render: (m) => <StatusChip value={m.approvalStatus === 'approved' ? 'active' : m.approvalStatus === 'draft' ? 'inventory' : 'denied'} label={m.approvalStatus} /> },
                { key: 'deploymentStatus', label: 'Deployment', render: (m) => <StatusChip value={m.deploymentStatus === 'active' ? 'online' : 'out'} label={m.deploymentStatus.replace('_', ' ')} /> },
                ...(manage ? [{ key: 'x', label: '', align: 'right' as const, render: (m: Model) => <Stack direction="row" spacing={0.5} justifyContent="flex-end">
                  {m.approvalStatus === 'draft' && m.evaluation && <Button size="small" disabled={!!busy} onClick={() => void act('approve', () => api(`/ai/models/${m.id}/approve`, { method: 'POST' }), 'Model approved')}>Approve</Button>}
                  {m.approvalStatus === 'approved' && m.deploymentStatus !== 'active' && <Button size="small" variant="outlined" disabled={!!busy} onClick={() => void act('deploy', () => api(`/ai/models/${m.id}/deploy`, { method: 'POST' }), 'Model deployed')}>Deploy</Button>}
                </Stack> }] : []),
              ]} />
              <Typography variant="caption" color="text.secondary">Lifecycle: train → review evaluation → approve → deploy. Only approved models with evaluation results can be deployed; the previous model is kept for roll-back.</Typography>
              {!!perf.data?.length && <Stack direction="row" spacing={1} sx={{ mt: 1 }} flexWrap="wrap" useFlexGap>
                {perf.data.slice(-7).map((p) => <Chip key={`${p.modelId}-${p.date}`} size="small" variant="outlined" label={`${p.date}: MAE ${p.mae} (model ${p.modelId})`} />)}
              </Stack>}
            </CardContent>
          </Card>
        </Grid>

        <Grid item xs={12}>
          <Card variant="outlined">
            <CardHeader title="Traffic anomalies (last 14 days)" titleTypographyProps={{ variant: 'subtitle1', fontWeight: 600 }}
              action={manage && <Button sx={{ mt: 1, mr: 1 }} disabled={!!busy || !engine.data?.available} onClick={() => void act('scan', () => api('/ai/anomalies/run', { method: 'POST' }), 'Scan finished')}>{busy === 'scan' ? 'Scanning…' : 'Scan now'}</Button>} />
            <CardContent>
              <DataTable rows={anomalies.data} rowKey={(a) => a.id} empty="No unusual traffic found" maxHeight={360} columns={[
                { key: 'periodStart', label: 'Period', render: (a) => fmtDateTime(a.periodStart) }, { key: 'gate', label: 'Gate' },
                { key: 'observed', label: 'Entries', align: 'right' }, { key: 'expected', label: 'Expected', align: 'right', render: (a) => (a.expected === null ? '—' : Math.round(a.expected)) },
                { key: 'score', label: 'Score', align: 'right', render: (a) => a.score.toFixed(2) }, { key: 'method', label: 'Method', render: (a) => a.details?.method || '' },
              ]} />
            </CardContent>
          </Card>
        </Grid>
      </Grid>
    </>
  );
}
