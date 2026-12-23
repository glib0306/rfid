import React, { useState } from 'react';
import { Alert, Badge, Box, Button, Card, CardContent, CardHeader, Chip, Grid, Stack, Tab, Tabs, Typography } from '@mui/material';
import { api } from '../lib/api';
import { useApi } from '../lib/hooks';
import { ErrorBox, PageHeader, StatusChip, useNotify } from '../components/common';
import { DataTable } from '../components/DataTable';
import { fmtDateTime, fmtTime } from '../lib/format';

interface Child {
  id: number; firstName: string; lastName: string; admissionNo: string; className: string | null; relationship: string;
  canViewAttendance: number; canViewMovements: number; canViewTransport: number; todayStatus: string | null; arrivedAt: string | null; leftAt: string | null;
}
interface Notification { id: number; title: string; body: string; category: string; createdAt: string; readAt: string | null }

/** Parent portal (SCM-013): only the parent's own children, only what the school allows. */
export function ParentPage() {
  const children = useApi<Child[]>('/parent/children', { refreshMs: 60_000, liveEvents: ['notification'] });
  const notes = useApi<Notification[]>('/parent/notifications', { liveEvents: ['notification'] });
  const news = useApi<{ id: number; title: string; body: string; createdAt: string }[]>('/parent/announcements');
  const notify = useNotify();
  const [sel, setSel] = useState<number | null>(null);
  const kids = children.data || [];
  const child = kids.find((k) => k.id === sel) || kids[0];
  const unread = (notes.data || []).filter((n) => !n.readAt).length;
  const markRead = async () => { try { await api('/parent/notifications/read', { method: 'POST', body: {} }); void notes.reload(); } catch (e) { notify((e as Error).message, 'error'); } };

  return (
    <>
      <PageHeader title="My children" subtitle="Arrival, attendance and bus information from the school's card readers." />
      <ErrorBox error={children.error} />
      {children.data && !kids.length && <Alert severity="info">No students are linked to your account yet. Please contact the school office.</Alert>}
      <Grid container spacing={2}>
        {kids.map((k) => (
          <Grid item xs={12} sm={6} md={4} key={k.id}>
            <Card variant="outlined" sx={{ cursor: 'pointer', borderColor: child?.id === k.id ? 'primary.main' : undefined, borderWidth: child?.id === k.id ? 2 : 1 }} onClick={() => setSel(k.id)}>
              <CardContent>
                <Typography variant="h6">{k.firstName} {k.lastName}</Typography>
                <Typography variant="body2" color="text.secondary">{k.className || ''} · {k.admissionNo}</Typography>
                {k.canViewAttendance ? <Stack direction="row" spacing={1} sx={{ mt: 1.5 }} alignItems="center">
                  <StatusChip value={k.todayStatus || 'not_arrived'} label={k.todayStatus ? undefined : 'not arrived yet'} />
                  {k.arrivedAt && <Typography variant="body2">arrived {fmtTime(k.arrivedAt)}</Typography>}
                  {k.leftAt && <Typography variant="body2">· left {fmtTime(k.leftAt)}</Typography>}
                </Stack> : <Typography variant="caption" color="text.secondary">Attendance is not shared with this account.</Typography>}
              </CardContent>
            </Card>
          </Grid>
        ))}
      </Grid>
      {child && <ChildDetail key={child.id} child={child} />}
      <Grid container spacing={2} sx={{ mt: 1 }}>
        <Grid item xs={12} md={6}>
          <Card variant="outlined">
            <CardHeader title={<Badge color="error" badgeContent={unread}>Notifications&nbsp;&nbsp;</Badge>} titleTypographyProps={{ variant: 'subtitle1', fontWeight: 600 }}
              action={unread > 0 && <Button size="small" onClick={markRead} sx={{ mt: 1 }}>Mark all read</Button>} />
            <CardContent sx={{ maxHeight: 380, overflow: 'auto' }}>
              {(notes.data || []).map((n) => (
                <Box key={n.id} sx={{ mb: 1.5, opacity: n.readAt ? 0.7 : 1 }}>
                  <Typography variant="body2" fontWeight={n.readAt ? 400 : 600}>{n.title} <Chip size="small" label={n.category} variant="outlined" sx={{ ml: 0.5 }} /></Typography>
                  <Typography variant="caption" color="text.secondary">{fmtDateTime(n.createdAt)} · {n.body}</Typography>
                </Box>
              ))}
              {notes.data && !notes.data.length && <Typography variant="body2" color="text.secondary">No notifications yet.</Typography>}
            </CardContent>
          </Card>
        </Grid>
        <Grid item xs={12} md={6}>
          <Card variant="outlined">
            <CardHeader title="School announcements" titleTypographyProps={{ variant: 'subtitle1', fontWeight: 600 }} />
            <CardContent sx={{ maxHeight: 380, overflow: 'auto' }}>
              {(news.data || []).map((a) => (
                <Box key={a.id} sx={{ mb: 2 }}>
                  <Typography variant="body2" fontWeight={600}>{a.title}</Typography>
                  <Typography variant="caption" color="text.secondary" display="block">{fmtDateTime(a.createdAt)}</Typography>
                  <Typography variant="body2">{a.body}</Typography>
                </Box>
              ))}
              {news.data && !news.data.length && <Typography variant="body2" color="text.secondary">No announcements.</Typography>}
            </CardContent>
          </Card>
        </Grid>
      </Grid>
    </>
  );
}

function ChildDetail({ child }: { child: Child }) {
  const tabs = [
    child.canViewAttendance && 'attendance', child.canViewMovements && 'movements', child.canViewTransport && 'transport',
  ].filter(Boolean) as string[];
  const [tab, setTab] = useState(0);
  const which = tabs[Math.min(tab, tabs.length - 1)];
  const att = useApi<{ summary: { days: number; attended: number; late: number; absent: number; excused: number }; days: { date: string; status: string; arrivedAt: string | null; leftAt: string | null; earlyDeparture: number }[] }>(
    which === 'attendance' ? `/parent/children/${child.id}/attendance` : null);
  const mov = useApi<{ at: string; direction: string; gate: string }[]>(which === 'movements' ? `/parent/children/${child.id}/movements` : null);
  const bus = useApi<{ assignment: { bus: string; plateNo: string; route: string; stop: string; driver: string; driverPhone: string } | null; events: { at: string; eventType: string; trip: string; bus: string }[] }>(
    which === 'transport' ? `/parent/children/${child.id}/transport` : null);
  if (!tabs.length) return null;
  const s = att.data?.summary;
  return (
    <Card variant="outlined" sx={{ mt: 2 }}>
      <CardHeader title={`${child.firstName}'s records`} titleTypographyProps={{ variant: 'subtitle1', fontWeight: 600 }} />
      <CardContent>
        <Tabs value={Math.min(tab, tabs.length - 1)} onChange={(_e, v) => setTab(v)} sx={{ mb: 2 }}>
          {tabs.map((t) => <Tab key={t} label={t === 'movements' ? 'Arrivals & departures' : t === 'transport' ? 'Bus' : 'Attendance'} />)}
        </Tabs>
        {which === 'attendance' && <>
          {s && <Typography variant="body2" sx={{ mb: 1.5 }}>Last 60 days: attended {Number(s.attended)} of {Number(s.days)} recorded days{Number(s.days) ? ` (${Math.round((Number(s.attended) / Number(s.days)) * 100)}%)` : ''} · late {Number(s.late)} · absent {Number(s.absent)} · excused {Number(s.excused)}</Typography>}
          <DataTable rows={att.data?.days} maxHeight={360} columns={[
            { key: 'date', label: 'Date' }, { key: 'status', label: 'Status', render: (d) => <StatusChip value={d.status} /> },
            { key: 'arrivedAt', label: 'Arrived', render: (d) => fmtTime(d.arrivedAt) }, { key: 'leftAt', label: 'Left', render: (d) => <>{fmtTime(d.leftAt)}{d.earlyDeparture ? ' (early)' : ''}</> },
          ]} />
        </>}
        {which === 'movements' && <DataTable rows={mov.data} maxHeight={360} empty="No gate movements in the last 14 days" columns={[
          { key: 'at', label: 'Time', render: (m) => fmtDateTime(m.at) }, { key: 'direction', label: '', render: (m) => <StatusChip value={m.direction} label={m.direction === 'in' ? 'arrived' : 'left'} /> }, { key: 'gate', label: 'Gate' },
        ]} />}
        {which === 'transport' && <>
          {bus.data?.assignment
            ? <Typography variant="body2" sx={{ mb: 1.5 }}>Bus <b>{bus.data.assignment.bus}</b> ({bus.data.assignment.plateNo}) · {bus.data.assignment.route} · stop: {bus.data.assignment.stop || '—'} · driver {bus.data.assignment.driver} {bus.data.assignment.driverPhone}</Typography>
            : bus.data && <Alert severity="info" sx={{ mb: 1.5 }}>Not assigned to a school bus.</Alert>}
          <DataTable rows={bus.data?.events} maxHeight={320} empty="No bus taps in the last 14 days" columns={[
            { key: 'at', label: 'Time', render: (e) => fmtDateTime(e.at) }, { key: 'eventType', label: '', render: (e) => <StatusChip value={e.eventType === 'board' ? 'in' : 'out'} label={e.eventType === 'board' ? 'got on' : 'got off'} /> },
            { key: 'bus', label: 'Bus' }, { key: 'trip', label: 'Trip' },
          ]} />
        </>}
      </CardContent>
    </Card>
  );
}
