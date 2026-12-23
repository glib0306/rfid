import React, { useMemo, useState } from 'react';
import { Card, CardContent, CardHeader, Grid, MenuItem, Table, TableBody, TableCell, TableHead, TableRow, TextField, Typography, Alert } from '@mui/material';
import { ResponsiveContainer, LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend, BarChart, Bar } from 'recharts';
import { useApi } from '../lib/hooks';
import { useLive } from '../lib/live';
import { ErrorBox, LoadingNote, PageHeader, StatusChip } from '../components/common';
import { GateList, OccupancyCard, ForecastChart, type GateTraffic, type Occupancy, type ForecastPoint } from './Dashboard';
import { fmtDateTime, today } from '../lib/format';

interface TrafficRow { minute: string; gate_id: number; direction: 'in' | 'out'; n: number }
interface Model { id: number; code: string; version: string; algorithm: string; trainingDataset: string; approvalStatus: string; deploymentStatus: string; trainedAt: string }
interface Perf { modelId: number; date: string; mae: number; slots: number }
interface Snapshot { takenAt: string; counterOccupancy: number; rfidOccupancy: number; confidence: string }

const COLORS = ['#1f5fbf', '#00897b', '#f9a825', '#8e24aa', '#e53935'];

export function CrowdPage() {
  const [minutes, setMinutes] = useState(60);
  const [date, setDate] = useState(today());
  const occ = useApi<Occupancy[]>('/crowd/occupancy');
  const gates = useApi<GateTraffic[]>('/crowd/gates');
  const traffic = useApi<TrafficRow[]>('/crowd/traffic', { query: { minutes }, refreshMs: 30_000 });
  const forecast = useApi<{ points: ForecastPoint[]; model: string; unit: string }>('/crowd/forecast', { query: { date } });
  const models = useApi<Model[]>('/ai/models');
  const perf = useApi<Perf[]>('/ai/model-performance');
  const history = useApi<Snapshot[]>('/crowd/history', { query: { hours: 24 }, refreshMs: 60_000 });
  const [live, setLive] = useState<{ zones: Occupancy[]; gates: GateTraffic[] } | null>(null);
  useLive((m) => setLive(m.data), ['occupancy.updated']);

  const gateList = live?.gates || gates.data || [];
  const zones = live?.zones || occ.data || [];
  const gateName = (id: number) => gateList.find((g) => g.gateId === id)?.name || `Gate ${id}`;

  // Pivot per-minute rows into { minute, "<gate> in": n, ... } for the chart.
  const series = useMemo(() => {
    const byMinute = new Map<string, Record<string, number | string>>();
    for (const r of traffic.data || []) {
      const key = r.minute.slice(11);
      const row = byMinute.get(key) || { minute: key, totalIn: 0, totalOut: 0 };
      row[`${gateName(r.gate_id)}`] = ((row[`${gateName(r.gate_id)}`] as number) || 0) + r.n;
      if (r.direction === 'in') row.totalIn = (row.totalIn as number) + r.n; else row.totalOut = (row.totalOut as number) + r.n;
      byMinute.set(key, row);
    }
    return Array.from(byMinute.values());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [traffic.data, gateList.length]);

  const historySeries = (history.data || []).map((h) => ({ ...h, time: new Date(h.takenAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }));

  return (
    <>
      <PageHeader title="Crowd & gate traffic" subtitle="Counts come from the bidirectional people counters; RFID presence is shown as a cross-check."
        actions={<TextField select size="small" label="Window" value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} sx={{ width: 140 }}>
          {[30, 60, 180, 720].map((m) => <MenuItem key={m} value={m}>{m >= 60 ? `${m / 60} h` : `${m} min`}</MenuItem>)}
        </TextField>} />
      <ErrorBox error={occ.error || gates.error || traffic.error} />
      <Grid container spacing={2}>
        {zones.map((o) => <Grid item xs={12} md={6} key={o.zoneId}><OccupancyCard o={o} /></Grid>)}
        <Grid item xs={12} md={6}>
          <Card variant="outlined" sx={{ height: '100%' }}>
            <CardHeader title="Gate load and recommendations" titleTypographyProps={{ variant: 'subtitle1', fontWeight: 600 }} />
            <CardContent sx={{ pt: 0 }}>
              <GateList gates={gateList} />
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 2 }}>
                Queue wait times need queue-length sensors, which are not installed, so none are estimated.
              </Typography>
            </CardContent>
          </Card>
        </Grid>

        <Grid item xs={12} md={6}>
          <Card variant="outlined">
            <CardHeader title="Entries and exits per minute" titleTypographyProps={{ variant: 'subtitle1', fontWeight: 600 }} />
            <CardContent sx={{ pt: 0 }}>
              {series.length === 0 ? <Typography color="text.secondary" variant="body2">No passages in this window.</Typography> : (
                <ResponsiveContainer width="100%" height={260}>
                  <LineChart data={series} margin={{ left: -10, right: 10 }}>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} />
                    <XAxis dataKey="minute" tick={{ fontSize: 11 }} minTickGap={20} />
                    <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
                    <Tooltip /><Legend wrapperStyle={{ fontSize: 12 }} />
                    <Line dataKey="totalIn" name="Entries" stroke={COLORS[0]} dot={false} />
                    <Line dataKey="totalOut" name="Exits" stroke={COLORS[2]} dot={false} />
                  </LineChart>
                </ResponsiveContainer>
              )}
            </CardContent>
          </Card>
        </Grid>
        <Grid item xs={12} md={6}>
          <Card variant="outlined">
            <CardHeader title="Passages per gate per minute" titleTypographyProps={{ variant: 'subtitle1', fontWeight: 600 }} />
            <CardContent sx={{ pt: 0 }}>
              <ResponsiveContainer width="100%" height={260}>
                <BarChart data={series} margin={{ left: -10, right: 10 }}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} />
                  <XAxis dataKey="minute" tick={{ fontSize: 11 }} minTickGap={20} />
                  <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
                  <Tooltip /><Legend wrapperStyle={{ fontSize: 12 }} />
                  {gateList.map((g, i) => <Bar key={g.gateId} dataKey={g.name} stackId="g" fill={COLORS[i % COLORS.length]} />)}
                </BarChart>
              </ResponsiveContainer>
            </CardContent>
          </Card>
        </Grid>

        <Grid item xs={12} md={8}>
          <Card variant="outlined">
            <CardHeader title="Arrival forecast" subheader={forecast.data ? `${forecast.data.model} · ${forecast.data.unit}` : undefined}
              titleTypographyProps={{ variant: 'subtitle1', fontWeight: 600 }} subheaderTypographyProps={{ variant: 'caption' }}
              action={<TextField size="small" type="date" value={date} onChange={(e) => setDate(e.target.value)} />} />
            <CardContent sx={{ pt: 0 }}>
              {forecast.error && <Alert severity="warning">The forecast could not be loaded: {forecast.error}</Alert>}
              {!forecast.data && !forecast.error && <LoadingNote text="Calculating the forecast…" />}
              {forecast.data && forecast.data.points.every((p) => p.samples === 0)
                ? <Alert severity="info">Not enough history for this weekday yet.</Alert>
                : forecast.data && <ForecastChart points={forecast.data.points} height={280} />}
            </CardContent>
          </Card>
        </Grid>
        <Grid item xs={12} md={4}>
          <Card variant="outlined" sx={{ height: '100%' }}>
            <CardHeader title="Forecast models" titleTypographyProps={{ variant: 'subtitle1', fontWeight: 600 }} />
            <CardContent sx={{ pt: 0 }}>
              {(models.data || []).map((m) => (
                <div key={m.id} style={{ marginBottom: 12 }}>
                  <Typography variant="body2" fontWeight={600}>{m.code} v{m.version}</Typography>
                  <Typography variant="caption" color="text.secondary" display="block">{m.algorithm}</Typography>
                  <Typography variant="caption" color="text.secondary" display="block">Data: {m.trainingDataset}</Typography>
                  <StatusChip value={m.approvalStatus === 'approved' ? 'ok' : m.approvalStatus} label={m.approvalStatus} />{' '}
                  <StatusChip value={m.deploymentStatus === 'active' ? 'active' : 'inventory'} label={m.deploymentStatus} />
                </div>
              ))}
              <Typography variant="body2" fontWeight={600} sx={{ mt: 2 }}>Accuracy (mean absolute error per 15 min)</Typography>
              <Table size="small">
                <TableHead><TableRow><TableCell>Date</TableCell><TableCell align="right">MAE</TableCell><TableCell align="right">Slots</TableCell></TableRow></TableHead>
                <TableBody>
                  {(perf.data || []).slice(-7).map((p) => <TableRow key={p.date}><TableCell>{p.date}</TableCell><TableCell align="right">{p.mae}</TableCell><TableCell align="right">{p.slots}</TableCell></TableRow>)}
                  {perf.data && perf.data.length === 0 && <TableRow><TableCell colSpan={3}><Typography variant="caption" color="text.secondary">No scored predictions yet.</Typography></TableCell></TableRow>}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </Grid>

        <Grid item xs={12}>
          <Card variant="outlined">
            <CardHeader title="Occupancy over the last 24 hours" subheader={historySeries.length ? `Snapshots every minute · last ${fmtDateTime(historySeries[historySeries.length - 1].takenAt)}` : undefined}
              titleTypographyProps={{ variant: 'subtitle1', fontWeight: 600 }} subheaderTypographyProps={{ variant: 'caption' }} />
            <CardContent sx={{ pt: 0 }}>
              <ResponsiveContainer width="100%" height={220}>
                <LineChart data={historySeries} margin={{ left: -10, right: 10 }}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} />
                  <XAxis dataKey="time" tick={{ fontSize: 11 }} minTickGap={30} />
                  <YAxis tick={{ fontSize: 11 }} />
                  <Tooltip /><Legend wrapperStyle={{ fontSize: 12 }} />
                  <Line dataKey="counterOccupancy" name="Counters" stroke={COLORS[0]} dot={false} />
                  <Line dataKey="rfidOccupancy" name="RFID-confirmed students" stroke={COLORS[1]} dot={false} />
                </LineChart>
              </ResponsiveContainer>
            </CardContent>
          </Card>
        </Grid>
      </Grid>
    </>
  );
}
