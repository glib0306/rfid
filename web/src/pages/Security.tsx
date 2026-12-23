import React, { useState } from 'react';
import {
  Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, Grid, MenuItem, Paper, Stack, Switch, Tab,
  Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Tabs, TextField,
} from '@mui/material';
import { api } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { EmptyRow, ErrorBox, PageHeader, StatCard, StatusChip, useNotify } from '../components/common';
import { fmtDateTime, human } from '../lib/format';

interface AlertRow { id: number; type: string; severity: string; message: string; createdAt: string; acknowledgedAt: string | null; acknowledgedBy: string | null; gate: string | null }
interface Summary { deniedToday: number; unmatchedPassagesToday: number; openAlerts: number; alertsByTypeToday: { type: string; count: number }[] }
interface AccessRow { id: number; occurredAt: string; direction: string; result: string; reason: string; credentialId: string; decidedOffline: number; isOverride: number; gate: string; lane: number; studentName: string | null; admissionNo: string | null }
interface Incident { id: number; title: string; description: string | null; severity: string; status: string; created_at: string; createdByName: string }

const TYPES = [
  { value: '', label: 'All types' }, { value: 'access.', label: 'Access denials' }, { value: 'passage.', label: 'Unmatched passages' },
  { value: 'crowd.', label: 'Crowd' }, { value: 'device.', label: 'Devices' },
];

export function SecurityPage() {
  const { can } = useAuth();
  const [tab, setTab] = useState(0);
  const summary = useApi<Summary>('/security/summary', { liveEvents: ['security.alert'], refreshMs: 30_000 });
  const s = summary.data;
  return (
    <>
      <PageHeader title="Security" subtitle="Denied cards, passages with no matching card grant, device failures and crowd alerts." />
      <Grid container spacing={2} sx={{ mb: 2 }}>
        <Grid item xs={6} md={3}><StatCard label="Open alerts" value={s?.openAlerts ?? '–'} color={s?.openAlerts ? '#c62828' : undefined} /></Grid>
        <Grid item xs={6} md={3}><StatCard label="Denied today" value={s?.deniedToday ?? '–'} /></Grid>
        <Grid item xs={6} md={3}><StatCard label="Unmatched passages today" value={s?.unmatchedPassagesToday ?? '–'} hint="possible tailgating or forced entry" /></Grid>
        <Grid item xs={6} md={3}><StatCard label="Top alert today" value={s?.alertsByTypeToday[0]?.count ?? 0} hint={s?.alertsByTypeToday[0] ? human(s.alertsByTypeToday[0].type) : 'none'} /></Grid>
      </Grid>
      <Tabs value={tab} onChange={(_e, v) => setTab(v)} sx={{ mb: 2 }}>
        <Tab label="Alerts" value={0} />{can('movement.read') && <Tab label="Denied access" value={1} />}<Tab label="Incidents" value={2} />
      </Tabs>
      {tab === 0 && <AlertsTab onChange={() => void summary.reload()} />}
      {tab === 1 && <DeniedTab />}
      {tab === 2 && <IncidentsTab />}
    </>
  );
}

function AlertsTab({ onChange }: { onChange: () => void }) {
  const { can } = useAuth();
  const notify = useNotify();
  const [open, setOpen] = useState(true);
  const [type, setType] = useState('');
  const [incidentFrom, setIncidentFrom] = useState<AlertRow | null>(null);
  const alerts = useApi<AlertRow[]>('/security/alerts', { query: { open: open ? '1' : undefined, type: type || undefined, limit: 200 }, liveEvents: ['security.alert'] });
  const ack = async (id: number) => {
    try { await api(`/security/alerts/${id}/ack`, { method: 'POST' }); void alerts.reload(); onChange(); } catch (e) { notify((e as Error).message, 'error'); }
  };
  const ackAll = async () => {
    if (!window.confirm(`Acknowledge all open ${type ? TYPES.find((t) => t.value === type)?.label.toLowerCase() : 'alerts'}?`)) return;
    const r = await api<{ acknowledged: number }>('/security/alerts/ack-all', { method: 'POST', body: { type: type || undefined } });
    notify(`${r.acknowledged} alert(s) acknowledged`); void alerts.reload(); onChange();
  };
  return (
    <>
      <Stack direction="row" spacing={2} sx={{ mb: 2 }} alignItems="center" flexWrap="wrap" useFlexGap>
        <FormControlLabel control={<Switch checked={open} onChange={(e) => setOpen(e.target.checked)} />} label="Open only" />
        <TextField select size="small" label="Type" value={type} onChange={(e) => setType(e.target.value)} sx={{ minWidth: 200 }}>
          {TYPES.map((t) => <MenuItem key={t.value} value={t.value}>{t.label}</MenuItem>)}
        </TextField>
        {can('security.write') && open && <Button variant="outlined" onClick={ackAll}>Acknowledge all shown</Button>}
      </Stack>
      <ErrorBox error={alerts.error} />
      <TableContainer component={Paper} variant="outlined">
        <Table size="small">
          <TableHead><TableRow><TableCell>Time</TableCell><TableCell>Severity</TableCell><TableCell>Type</TableCell><TableCell>Message</TableCell><TableCell>Gate</TableCell><TableCell /></TableRow></TableHead>
          <TableBody>
            {(alerts.data || []).map((a) => (
              <TableRow key={a.id} hover>
                <TableCell sx={{ whiteSpace: 'nowrap' }}>{fmtDateTime(a.createdAt)}</TableCell>
                <TableCell><StatusChip value={a.severity} /></TableCell>
                <TableCell>{human(a.type)}</TableCell>
                <TableCell>{a.message}</TableCell>
                <TableCell>{a.gate || '—'}</TableCell>
                <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                  {a.acknowledgedAt ? `ack by ${a.acknowledgedBy}` : can('security.write') && <>
                    <Button size="small" onClick={() => void ack(a.id)}>Acknowledge</Button>
                    <Button size="small" onClick={() => setIncidentFrom(a)}>Incident</Button>
                  </>}
                </TableCell>
              </TableRow>
            ))}
            {alerts.data && alerts.data.length === 0 && <EmptyRow cols={6} text="No alerts." />}
          </TableBody>
        </Table>
      </TableContainer>
      <IncidentDialog from={incidentFrom} onClose={() => setIncidentFrom(null)} onSaved={() => { setIncidentFrom(null); notify('Incident opened'); }} />
    </>
  );
}

function DeniedTab() {
  const rows = useApi<AccessRow[]>('/access/events', { query: { result: 'denied', limit: 200 }, liveEvents: ['access.denied'] });
  return (
    <TableContainer component={Paper} variant="outlined">
      <ErrorBox error={rows.error} />
      <Table size="small">
        <TableHead><TableRow><TableCell>Time</TableCell><TableCell>Gate</TableCell><TableCell>Dir.</TableCell><TableCell>Reason</TableCell><TableCell>Card / student</TableCell><TableCell>Mode</TableCell></TableRow></TableHead>
        <TableBody>
          {(rows.data || []).map((r) => (
            <TableRow key={r.id} hover>
              <TableCell sx={{ whiteSpace: 'nowrap' }}>{fmtDateTime(r.occurredAt)}</TableCell><TableCell>{r.gate} L{r.lane}</TableCell><TableCell>{r.direction}</TableCell>
              <TableCell><StatusChip value="denied" label={human(r.reason)} /></TableCell>
              <TableCell>{r.studentName ? `${r.studentName} (${r.admissionNo})` : <span style={{ fontFamily: 'monospace' }}>{r.credentialId}</span>}</TableCell>
              <TableCell>{r.decidedOffline ? 'offline (controller)' : 'online'}</TableCell>
            </TableRow>
          ))}
          {rows.data && rows.data.length === 0 && <EmptyRow cols={6} text="No denied attempts." />}
        </TableBody>
      </Table>
    </TableContainer>
  );
}

function IncidentsTab() {
  const { can } = useAuth();
  const [newOpen, setNewOpen] = useState(false);
  const list = useApi<Incident[]>('/security/incidents');
  const setStatus = async (i: Incident, status: string) => {
    const note = window.prompt(`Note for changing "${i.title}" to ${status} (optional)`) || undefined;
    await api(`/security/incidents/${i.id}`, { method: 'PUT', body: { status, note } });
    void list.reload();
  };
  return (
    <>
      {can('security.write') && <Button variant="contained" sx={{ mb: 2 }} onClick={() => setNewOpen(true)}>New incident</Button>}
      <TableContainer component={Paper} variant="outlined">
        <Table size="small">
          <TableHead><TableRow><TableCell>Opened</TableCell><TableCell>Title</TableCell><TableCell>Severity</TableCell><TableCell>Status</TableCell><TableCell>By</TableCell><TableCell /></TableRow></TableHead>
          <TableBody>
            {(list.data || []).map((i) => (
              <TableRow key={i.id} hover>
                <TableCell sx={{ whiteSpace: 'nowrap' }}>{fmtDateTime(i.created_at)}</TableCell>
                <TableCell>{i.title}<br /><span style={{ color: '#777', fontSize: 12, whiteSpace: 'pre-wrap' }}>{i.description}</span></TableCell>
                <TableCell><StatusChip value={i.severity === 'high' ? 'critical' : i.severity === 'medium' ? 'warning' : 'info'} label={i.severity} /></TableCell>
                <TableCell><StatusChip value={i.status === 'closed' ? 'ok' : i.status} label={i.status} /></TableCell>
                <TableCell>{i.createdByName}</TableCell>
                <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                  {can('security.write') && i.status !== 'closed' && <>
                    {i.status === 'open' && <Button size="small" onClick={() => void setStatus(i, 'investigating')}>Investigate</Button>}
                    <Button size="small" onClick={() => void setStatus(i, 'closed')}>Close</Button>
                  </>}
                </TableCell>
              </TableRow>
            ))}
            {list.data && list.data.length === 0 && <EmptyRow cols={6} text="No incidents recorded." />}
          </TableBody>
        </Table>
      </TableContainer>
      <IncidentDialog from={newOpen ? ({} as AlertRow) : null} onClose={() => setNewOpen(false)} onSaved={() => { setNewOpen(false); void list.reload(); }} />
    </>
  );
}

function IncidentDialog({ from, onClose, onSaved }: { from: AlertRow | null; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ title: '', description: '', severity: 'medium' });
  const [err, setErr] = useState<string | null>(null);
  React.useEffect(() => {
    if (from) setF({ title: from.message ? from.message.slice(0, 150) : '', description: from.message ? `From alert #${from.id} (${from.type})` : '', severity: from.severity === 'critical' ? 'high' : 'medium' });
    setErr(null);
  }, [from]);
  if (!from) return null;
  const save = async () => {
    try { await api('/security/incidents', { method: 'POST', body: { ...f, alertId: from.id || undefined } }); onSaved(); } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>Open incident</DialogTitle>
      <DialogContent>
        {err && <Alert severity="error" sx={{ mb: 2 }}>{err}</Alert>}
        <TextField fullWidth label="Title" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} sx={{ mt: 1, mb: 2 }} />
        <TextField fullWidth multiline minRows={3} label="Description" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} sx={{ mb: 2 }} />
        <TextField select fullWidth label="Severity" value={f.severity} onChange={(e) => setF({ ...f, severity: e.target.value })}>
          {['low', 'medium', 'high'].map((s) => <MenuItem key={s} value={s}>{s}</MenuItem>)}
        </TextField>
      </DialogContent>
      <DialogActions><Button onClick={onClose}>Cancel</Button><Button variant="contained" onClick={save} disabled={f.title.trim().length < 3}>Open incident</Button></DialogActions>
    </Dialog>
  );
}
