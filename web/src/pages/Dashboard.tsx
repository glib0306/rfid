import React, { useState } from 'react';
import { Box, Card, CardContent, CardHeader, Grid, LinearProgress, List, ListItem, ListItemText, Stack, Typography, Tooltip } from '@mui/material';
import { ResponsiveContainer, ComposedChart, Area, Line, XAxis, YAxis, CartesianGrid, Tooltip as RTooltip, Legend } from 'recharts';
import { useApi } from '../lib/hooks';
import { useLive, type LiveMessage } from '../lib/live';
import { useAuth } from '../lib/auth';
import { ErrorBox, PageHeader, StatCard, StatusChip } from '../components/common';
import { fmtTime, human } from '../lib/format';

export interface Occupancy {
  zoneId: number; zoneName: string; counterOccupancy: number; rfidOccupancy: number; capacity: number | null;
  source: string; confidence: 'high' | 'medium' | 'low'; confidenceReason: string; countersOnline: number; countersTotal: number;
}
export interface GateTraffic {
  gateId: number; code: string; name: string; lanes: number; inPerMin: number; outPerMin: number; utilizationPct: number;
  level: 'normal' | 'busy' | 'congested'; deniedLastWindow: number; queueWaitSeconds: number | null; recommendation: string | null;
}
interface Summary {
  date: string; totalStudents: number; present: number; late: number; excused: number; absent: number; onCampus: number; departed: number;
  devicesOnline: number; devicesTotal: number; openAlerts: number; criticalAlerts: number; accessGrantedToday: number; accessDeniedToday: number;
  occupancy: Occupancy[]; gates: GateTraffic[];
}
export interface ForecastPoint { slot: string; predicted: number; low: number; high: number; actual: number | null; samples: number }

interface FeedItem { key: string; at: string; tone: 'in' | 'out' | 'denied' | 'alert'; text: string; sub?: string }

export function OccupancyCard({ o }: { o: Occupancy }) {
  const pct = o.capacity ? Math.min(100, Math.round((o.counterOccupancy / o.capacity) * 100)) : 0;
  return (
    <Card variant="outlined" sx={{ height: '100%' }}>
      <CardHeader title={`Occupancy · ${o.zoneName}`} titleTypographyProps={{ variant: 'subtitle1', fontWeight: 600 }}
        action={<Tooltip title={o.confidenceReason}><span><StatusChip value={o.confidence} label={`${o.confidence} confidence`} /></span></Tooltip>} />
      <CardContent sx={{ pt: 0 }}>
        <Stack direction="row" spacing={4} sx={{ mb: 1 }}>
          <Box>
            <Typography variant="h4" fontWeight={600}>{o.counterOccupancy}</Typography>
            <Typography variant="caption" color="text.secondary">people (counters)</Typography>
          </Box>
          <Box>
            <Typography variant="h4" fontWeight={600} color="primary">{o.rfidOccupancy}</Typography>
            <Typography variant="caption" color="text.secondary">students (RFID-confirmed)</Typography>
          </Box>
        </Stack>
        {o.capacity && <><LinearProgress variant="determinate" value={pct} sx={{ height: 8, borderRadius: 4, my: 1 }} color={pct > 90 ? 'error' : pct > 70 ? 'warning' : 'primary'} />
          <Typography variant="caption" color="text.secondary">{pct}% of capacity ({o.capacity})</Typography></>}
        <Typography variant="caption" display="block" color="text.secondary" sx={{ mt: 1 }}>
          Source: {o.source}. Counters online {o.countersOnline}/{o.countersTotal}. {o.confidenceReason}.
        </Typography>
      </CardContent>
    </Card>
  );
}

export function GateList({ gates }: { gates: GateTraffic[] }) {
  return (
    <Stack spacing={2}>
      {gates.map((g) => (
        <Box key={g.gateId}>
          <Stack direction="row" justifyContent="space-between" alignItems="center">
            <Typography variant="body2" fontWeight={600}>{g.name}</Typography>
            <StatusChip value={g.level} />
          </Stack>
          <LinearProgress variant="determinate" value={Math.min(100, g.utilizationPct)} sx={{ height: 8, borderRadius: 4, my: 0.5 }}
            color={g.level === 'congested' ? 'error' : g.level === 'busy' ? 'warning' : 'success'} />
          <Typography variant="caption" color="text.secondary">
            {g.utilizationPct}% of {g.lanes} lane(s) · in {g.inPerMin}/min · out {g.outPerMin}/min · denied {g.deniedLastWindow}
          </Typography>
          {g.recommendation && <Typography variant="caption" display="block" color="warning.main">{g.recommendation}</Typography>}
        </Box>
      ))}
    </Stack>
  );
}

export function ForecastChart({ points, height = 260 }: { points: ForecastPoint[]; height?: number }) {
  const data = points.map((p) => ({ ...p, band: [p.low, p.high] }));
  return (
    <ResponsiveContainer width="100%" height={height}>
      <ComposedChart data={data} margin={{ top: 5, right: 10, left: -10, bottom: 0 }}>
        <CartesianGrid strokeDasharray="3 3" vertical={false} />
        <XAxis dataKey="slot" interval={7} tick={{ fontSize: 11 }} />
        <YAxis tick={{ fontSize: 11 }} />
        <RTooltip />
        <Legend wrapperStyle={{ fontSize: 12 }} />
        <Area dataKey="band" name="Range (past weeks)" stroke="none" fill="#90caf9" fillOpacity={0.35} />
        <Line dataKey="predicted" name="Forecast" stroke="#1f5fbf" strokeDasharray="5 4" dot={false} />
        <Line dataKey="actual" name="Actual" stroke="#00897b" strokeWidth={2} dot={false} connectNulls={false} />
      </ComposedChart>
    </ResponsiveContainer>
  );
}

export function DashboardPage() {
  const { can } = useAuth();
  const summary = useApi<Summary>('/dashboard/summary', { refreshMs: 15_000, liveEvents: ['attendance.updated', 'device.offline', 'device.online', 'security.alert'] });
  const forecast = useApi<{ points: ForecastPoint[]; model: string }>(can('crowd.read') ? '/crowd/forecast' : null, { refreshMs: 120_000 });
  const [live, setLive] = useState<{ zones: Occupancy[]; gates: GateTraffic[] } | null>(null);
  const [feed, setFeed] = useState<FeedItem[]>([]);

  useLive((m) => setLive(m.data), ['occupancy.updated']);
  useLive((m: LiveMessage) => {
    const d = m.data;
    const gate = (id: number) => (live?.gates || summary.data?.gates || []).find((g) => g.gateId === id)?.name || `Gate ${id}`;
    let item: FeedItem | null = null;
    if (m.event === 'student.entry' || m.event === 'student.exit') {
      item = { key: `${m.event}-${d.accessEventId}`, at: m.at, tone: m.event === 'student.entry' ? 'in' : 'out',
        text: `${d.name || 'Student'} ${m.event === 'student.entry' ? 'entered' : 'left'}`, sub: `${gate(d.gateId)} · ${d.admissionNo || ''}` };
    } else if (m.event === 'access.denied') {
      item = { key: `deny-${d.accessEventId}`, at: m.at, tone: 'denied',
        text: `Denied: ${human(d.reason)}`, sub: `${gate(d.gateId)} · ${d.student ? d.student.name : d.credentialId || 'unknown card'}${d.offline ? ' · offline decision' : ''}` };
    } else if (m.event === 'security.alert' && !String(d.type).startsWith('access.')) {
      item = { key: `alert-${d.id}`, at: m.at, tone: 'alert', text: d.message, sub: human(d.type) };
    }
    if (item) setFeed((f) => [item!, ...f.filter((x) => x.key !== item!.key)].slice(0, 40));
  }, ['student.entry', 'student.exit', 'access.denied', 'security.alert']);

  const s = summary.data;
  const occupancy = live?.zones || s?.occupancy || [];
  const gates = live?.gates || s?.gates || [];
  const toneColor = { in: 'primary.main', out: 'text.secondary', denied: 'error.main', alert: 'warning.main' } as const;

  return (
    <>
      <PageHeader title="Campus overview" subtitle={s ? `Today, ${s.date}` : 'Loading…'} />
      <ErrorBox error={summary.error} />
      <Grid container spacing={2}>
        <Grid item xs={6} md={3}><StatCard label="Active students" value={s?.totalStudents ?? '–'} /></Grid>
        <Grid item xs={6} md={3}><StatCard label="Present today" value={s?.present ?? '–'} color="#2e7d32"
          hint={s ? `${s.late} late · ${s.excused} excused · ${s.totalStudents ? Math.round((s.present / s.totalStudents) * 100) : 0}%` : undefined} /></Grid>
        <Grid item xs={6} md={3}><StatCard label="Not present" value={s?.absent ?? '–'} color="#c62828" hint="No confirmed entry today" /></Grid>
        <Grid item xs={6} md={3}><StatCard label="On campus now" value={s?.onCampus ?? '–'} color="#1f5fbf" hint={s ? `${s.departed} have left` : undefined} /></Grid>
        <Grid item xs={6} md={3}><StatCard label="Access today" value={s ? s.accessGrantedToday : '–'} hint={s ? `${s.accessDeniedToday} denied` : undefined} /></Grid>
        <Grid item xs={6} md={3}><StatCard label="Devices online" value={s ? `${s.devicesOnline}/${s.devicesTotal}` : '–'}
          color={s && s.devicesOnline < s.devicesTotal ? '#ed6c02' : undefined} /></Grid>
        <Grid item xs={6} md={3}><StatCard label="Open alerts" value={s?.openAlerts ?? '–'} color={s && s.criticalAlerts ? '#c62828' : undefined}
          hint={s ? `${s.criticalAlerts} critical` : undefined} /></Grid>
        <Grid item xs={6} md={3}><StatCard label="Gates" value={gates.length ? `${gates.filter((g) => g.level === 'normal').length}/${gates.length}` : '–'} hint="flowing normally" /></Grid>

        {occupancy.map((o) => <Grid item xs={12} md={6} key={o.zoneId}><OccupancyCard o={o} /></Grid>)}
        <Grid item xs={12} md={6}>
          <Card variant="outlined" sx={{ height: '100%' }}>
            <CardHeader title="Gate traffic (last few minutes)" titleTypographyProps={{ variant: 'subtitle1', fontWeight: 600 }} />
            <CardContent sx={{ pt: 0 }}><GateList gates={gates} /></CardContent>
          </Card>
        </Grid>

        {forecast.data && (
          <Grid item xs={12} md={7}>
            <Card variant="outlined">
              <CardHeader title="Entries per 15 minutes: forecast vs actual" subheader={`Model: ${forecast.data.model}. Decision support only.`}
                titleTypographyProps={{ variant: 'subtitle1', fontWeight: 600 }} subheaderTypographyProps={{ variant: 'caption' }} />
              <CardContent sx={{ pt: 0 }}><ForecastChart points={forecast.data.points} /></CardContent>
            </Card>
          </Grid>
        )}
        <Grid item xs={12} md={forecast.data ? 5 : 12}>
          <Card variant="outlined" sx={{ height: '100%' }}>
            <CardHeader title="Live activity" titleTypographyProps={{ variant: 'subtitle1', fontWeight: 600 }} />
            <List dense sx={{ maxHeight: 300, overflow: 'auto', pt: 0 }}>
              {feed.length === 0 && <ListItem><ListItemText secondary="Waiting for gate events…" /></ListItem>}
              {feed.map((f) => (
                <ListItem key={f.key} divider>
                  <ListItemText primary={<Typography variant="body2" sx={{ color: toneColor[f.tone] }}>{f.text}</Typography>}
                    secondary={`${fmtTime(f.at)} · ${f.sub || ''}`} />
                </ListItem>
              ))}
            </List>
          </Card>
        </Grid>
      </Grid>
    </>
  );
}
