import React, { useState } from 'react';
import {
  Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, Grid, MenuItem, Paper, Stack, Switch, Tab, Tabs, TextField, Typography,
} from '@mui/material';
import { api, download, getToken } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { ErrorBox, PageHeader, StatusChip, useNotify } from '../components/common';
import { DataTable } from '../components/DataTable';
import { ago, fmtDateTime } from '../lib/format';

interface Backup { id: number; startedAt: string; finishedAt: string | null; status: string; sizeBytes: number | null; notes: string | null; initiatedBy: string | null; fileName: string | null; fileExists: boolean }
interface Device { id: number; code: string; type: string; gate: string | null; lane: number | null; direction: string | null; room: string | null; bus: string | null; status: string; firmware: string | null; ip: string | null; lastSeenAt: string | null }
interface Guardian { id: number; fullName: string; phone: string | null; email: string | null; userId: number | null; username: string | null; students: string | null }
interface Link { studentId: number; student: string; admissionNo: string; relationship: string; canViewAttendance: number; canViewMovements: number; canViewTransport: number; receiveNotifications: number; isEmergencyContact: number }

const mb = (n: number | null) => (n ? `${(n / 1048576).toFixed(1)} MB` : '—');

export function SystemPage() {
  const { can } = useAuth();
  const tabs = [
    can('backup.manage') && { key: 'backups', label: 'Backups', el: <Backups /> },
    can('data.import') && { key: 'data', label: 'Import / export', el: <ImportExport /> },
    can('devices.read') && { key: 'devices', label: 'Device registry', el: <Devices /> },
    can('students.read') && { key: 'guardians', label: 'Guardian accounts', el: <Guardians /> },
  ].filter(Boolean) as { key: string; label: string; el: React.ReactNode }[];
  const [tab, setTab] = useState(0);
  return (
    <>
      <PageHeader title="System" subtitle="Backups, data import and export, device registration and parent portal accounts." />
      <Tabs value={Math.min(tab, tabs.length - 1)} onChange={(_e, v) => setTab(v)} sx={{ mb: 2 }} variant="scrollable">{tabs.map((t) => <Tab key={t.key} label={t.label} />)}</Tabs>
      {tabs[Math.min(tab, tabs.length - 1)]?.el}
    </>
  );
}

function Backups() {
  const notify = useNotify();
  const b = useApi<{ directory: string; encrypted: boolean; backups: Backup[] }>('/system/backups');
  const [busy, setBusy] = useState(false);
  const [restore, setRestore] = useState<Backup | null>(null);
  const run = async () => {
    setBusy(true);
    try { await api('/system/backups', { method: 'POST' }); notify('Backup finished'); void b.reload(); } catch (e) { notify((e as Error).message, 'error'); } finally { setBusy(false); }
  };
  const verify = async (id: number) => {
    try { const r = await api<{ tables: number; sqlBytes: number }>(`/system/backups/${id}/verify`, { method: 'POST' }); notify(`Backup is readable: ${r.tables} tables, ${mb(r.sqlBytes)} of SQL`); }
    catch (e) { notify((e as Error).message, 'error'); }
  };
  const last = b.data?.backups.find((x) => x.status === 'success');
  return (
    <>
      <Stack direction="row" spacing={2} alignItems="center" sx={{ mb: 2 }} flexWrap="wrap" useFlexGap>
        <Button variant="contained" onClick={run} disabled={busy || !b.data?.encrypted}>{busy ? 'Backing up…' : 'Back up now'}</Button>
        <Typography variant="body2" color="text.secondary">Folder: {b.data?.directory} · Last good backup: {last ? ago(last.startedAt) : 'never'}</Typography>
      </Stack>
      {b.data && !b.data.encrypted && <Alert severity="error" sx={{ mb: 2 }}>BACKUP_KEY is not set on the server, so backups are disabled. Student data is never written to disk unencrypted.</Alert>}
      <ErrorBox error={b.error} />
      <DataTable rows={b.data?.backups} rowKey={(r) => r.id} maxHeight={560} columns={[
        { key: 'startedAt', label: 'Started', render: (r) => fmtDateTime(r.startedAt) }, { key: 'status', label: 'Status', render: (r) => <StatusChip value={r.status === 'success' ? 'ok' : r.status === 'failed' ? 'critical' : 'info'} label={r.status} /> },
        { key: 'sizeBytes', label: 'Size', align: 'right', render: (r) => mb(r.sizeBytes) }, { key: 'notes', label: 'Type / note', render: (r) => r.notes || '' },
        { key: 'initiatedBy', label: 'By', render: (r) => r.initiatedBy || 'schedule' },
        { key: 'x', label: '', align: 'right', render: (r) => r.status === 'success' && r.fileExists ? <Stack direction="row" spacing={0.5} justifyContent="flex-end">
          <Button size="small" onClick={() => void verify(r.id)}>Verify</Button>
          <Button size="small" color="error" onClick={() => setRestore(r)}>Restore…</Button>
        </Stack> : r.status === 'success' ? <Typography variant="caption" color="text.secondary">file missing</Typography> : null },
      ]} />
      <Typography variant="caption" color="text.secondary">Backups are compressed and encrypted (AES-256-GCM). Copy the backup folder to another disk or site regularly; a backup on the same server does not protect against disk failure.</Typography>
      {restore && <RestoreDialog backup={restore} onClose={() => setRestore(null)} />}
    </>
  );
}

function RestoreDialog({ backup, onClose }: { backup: Backup; onClose: () => void }) {
  const notify = useNotify();
  const [confirm, setConfirm] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const go = async () => {
    setBusy(true); setErr(null);
    try { const r = await api<{ message: string }>(`/system/backups/${backup.id}/restore`, { method: 'POST', body: { confirm, reason } }); notify(r.message); onClose(); }
    catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle>Restore the database</DialogTitle>
      <DialogContent>
        <Alert severity="error" sx={{ mb: 2 }}>This replaces ALL current data with the backup from {fmtDateTime(backup.startedAt)}. Everything recorded since then (taps, attendance, changes) is lost. Take a fresh backup first.</Alert>
        {err && <Alert severity="error" sx={{ mb: 2 }}>{err}</Alert>}
        <TextField fullWidth label="Reason (audit log)" value={reason} onChange={(e) => setReason(e.target.value)} sx={{ mb: 2 }} />
        <TextField fullWidth label='Type RESTORE to confirm' value={confirm} onChange={(e) => setConfirm(e.target.value)} />
      </DialogContent>
      <DialogActions><Button onClick={onClose} disabled={busy}>Cancel</Button><Button color="error" variant="contained" onClick={go} disabled={busy || confirm !== 'RESTORE' || reason.trim().length < 5}>{busy ? 'Restoring…' : 'Restore'}</Button></DialogActions>
    </Dialog>
  );
}

interface ImportResult { dryRun: boolean; valid: boolean; rows?: number; imported?: number; errors: { line: number; field: string; message: string }[]; errorCount?: number }

function ImportExport() {
  const { can } = useAuth();
  const notify = useNotify();
  const [csv, setCsv] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [result, setResult] = useState<ImportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const send = async (dryRun: boolean) => {
    if (!csv) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/v1/system/import/students${dryRun ? '?dryRun=1' : ''}`, { method: 'POST', headers: { 'content-type': 'text/csv', authorization: `Bearer ${getToken() || ''}` }, body: csv });
      const data = await res.json() as ImportResult & { message?: string };
      if (!res.ok && !data.errors) throw new Error(data.message || `Import failed (${res.status})`);
      setResult(data);
      if (!dryRun && data.imported) { notify(`${data.imported} students imported`); setCsv(null); setName(''); }
    } catch (e) { notify((e as Error).message, 'error'); } finally { setBusy(false); }
  };
  const pick = (f: File | undefined) => {
    if (!f) return;
    setName(f.name); setResult(null);
    const r = new FileReader(); r.onload = () => setCsv(String(r.result)); r.readAsText(f);
  };
  return (
    <Grid container spacing={2}>
      {can('students.write') && <Grid item xs={12} md={7}>
        <Paper variant="outlined" sx={{ p: 2 }}>
          <Typography fontWeight={600}>Import students from CSV</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>Check the file first; nothing is saved until you import, and an import with any error saves nothing.</Typography>
          <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
            <Button variant="outlined" onClick={() => void download('/system/import/students/template', {}, 'students-template.csv')}>Download template</Button>
            <Button variant="outlined" component="label">Choose file<input hidden type="file" accept=".csv,text/csv" onChange={(e) => pick(e.target.files?.[0])} /></Button>
            <Button variant="contained" disabled={!csv || busy} onClick={() => void send(true)}>Check file</Button>
            <Button variant="contained" color="success" disabled={!csv || busy || !result?.valid || !result.dryRun} onClick={() => void send(false)}>Import {result?.rows ?? ''} students</Button>
          </Stack>
          {name && <Typography variant="body2" sx={{ mt: 1 }}>File: {name}</Typography>}
          {result && (result.valid
            ? <Alert severity="success" sx={{ mt: 2 }}>{result.dryRun ? `All ${result.rows} rows are valid. Press Import to save them.` : `${result.imported} students imported.`}</Alert>
            : <Box sx={{ mt: 2 }}>
              <Alert severity="error" sx={{ mb: 1 }}>{result.errorCount} problem(s) in {result.rows} rows. Fix the file and check it again.</Alert>
              <DataTable rows={result.errors} maxHeight={300} columns={[{ key: 'line', label: 'Line' }, { key: 'field', label: 'Column' }, { key: 'message', label: 'Problem' }]} />
            </Box>)}
        </Paper>
      </Grid>}
      <Grid item xs={12} md={5}>
        <Paper variant="outlined" sx={{ p: 2 }}>
          <Typography fontWeight={600} sx={{ mb: 1 }}>Export (CSV)</Typography>
          <Stack spacing={1}>
            {[['students', 'Students', 'students.read'], ['guardians', 'Guardians and contacts', 'students.read'], ['cards', 'RFID cards', 'cards.read'], ['devices', 'Devices', 'devices.read']]
              .filter(([, , p]) => can(p)).map(([k, l]) => (
                <Button key={k} variant="outlined" onClick={() => void download(`/system/export/${k}`, {}, `${k}.csv`).catch((e) => notify((e as Error).message, 'error'))}>{l}</Button>
              ))}
          </Stack>
          <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 1 }}>Exports contain personal data and are recorded in the audit log. Store them securely.</Typography>
        </Paper>
      </Grid>
    </Grid>
  );
}

function Devices() {
  const { can } = useAuth();
  const notify = useNotify();
  const devices = useApi<Device[]>('/system/devices', { refreshMs: 15_000, liveEvents: ['device.online', 'device.offline'] });
  const gates = useApi<{ id: number; name: string }[]>('/access/gates');
  const rooms = useApi<{ id: number; name: string }[]>(can('academic.read') ? '/academic/rooms' : null);
  const buses = useApi<{ id: number; code: string }[]>(can('transport.read') ? '/transport/buses' : null);
  const [f, setF] = useState({ code: '', type: 'reader', gateId: '', lane: '1', direction: 'in', roomId: '', busId: '' });
  const [secret, setSecret] = useState<{ code: string; secret: string; note: string } | null>(null);
  const write = can('devices.write');
  const register = async () => {
    try {
      const gateDev = ['controller', 'reader', 'counter'].includes(f.type);
      const r = await api<{ code: string; secret: string; note: string }>('/system/devices', { method: 'POST', body: {
        code: f.code, type: f.type, gateId: gateDev && f.gateId ? Number(f.gateId) : undefined, lane: gateDev ? Number(f.lane) : undefined,
        direction: gateDev ? f.direction : undefined, roomId: f.type === 'room_reader' ? Number(f.roomId) : undefined, busId: f.type === 'bus_reader' ? Number(f.busId) : undefined } });
      setSecret(r); setF({ ...f, code: '' }); void devices.reload();
    } catch (e) { notify((e as Error).message, 'error'); }
  };
  const rotate = async (d: Device) => {
    if (!window.confirm(`Issue a new secret for ${d.code}? The device stops working until the new secret is loaded into it.`)) return;
    try { setSecret(await api(`/system/devices/${d.id}/rotate-secret`, { method: 'POST' })); } catch (e) { notify((e as Error).message, 'error'); }
  };
  const toggle = async (d: Device) => {
    try { await api(`/system/devices/${d.id}`, { method: 'PUT', body: { enabled: d.status === 'disabled' } }); void devices.reload(); } catch (e) { notify((e as Error).message, 'error'); }
  };
  return (
    <Grid container spacing={2}>
      <Grid item xs={12} lg={write ? 8 : 12}>
        <ErrorBox error={devices.error} />
        <DataTable rows={devices.data} rowKey={(d) => d.id} maxHeight={640} columns={[
          { key: 'code', label: 'Device', render: (d) => <Box component="span" sx={{ fontFamily: 'monospace' }}>{d.code}</Box> }, { key: 'type', label: 'Type', render: (d) => d.type.replace('_', ' ') },
          { key: 'where', label: 'Location', render: (d) => d.gate ? `${d.gate} L${d.lane} ${d.direction}` : d.room || d.bus || '—' },
          { key: 'status', label: 'Status', render: (d) => <StatusChip value={d.status} /> }, { key: 'lastSeenAt', label: 'Last seen', render: (d) => ago(d.lastSeenAt) },
          ...(write ? [{ key: 'x', label: '', align: 'right' as const, render: (d: Device) => <Stack direction="row" spacing={0.5} justifyContent="flex-end">
            <Button size="small" onClick={() => void rotate(d)}>New secret</Button>
            <Button size="small" color={d.status === 'disabled' ? 'primary' : 'error'} onClick={() => void toggle(d)}>{d.status === 'disabled' ? 'Enable' : 'Disable'}</Button>
          </Stack> }] : []),
        ]} />
      </Grid>
      {write && <Grid item xs={12} lg={4}>
        <Paper variant="outlined" sx={{ p: 2 }}>
          <Typography fontWeight={600} sx={{ mb: 1 }}>Register a device</Typography>
          <Stack spacing={1.5}>
            <TextField size="small" label="Device code" value={f.code} onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase() })} helperText="e.g. G-NORTH-L3-RD-IN" />
            <TextField select size="small" label="Type" value={f.type} onChange={(e) => setF({ ...f, type: e.target.value })}>
              {['controller', 'reader', 'counter', 'room_reader', 'bus_reader', 'camera', 'gateway'].map((t) => <MenuItem key={t} value={t}>{t.replace('_', ' ')}</MenuItem>)}
            </TextField>
            {['controller', 'reader', 'counter'].includes(f.type) && <>
              <TextField select size="small" label="Gate" value={f.gateId} onChange={(e) => setF({ ...f, gateId: e.target.value })}>{(gates.data || []).map((g) => <MenuItem key={g.id} value={g.id}>{g.name}</MenuItem>)}</TextField>
              <Stack direction="row" spacing={1}>
                <TextField size="small" type="number" label="Lane" value={f.lane} onChange={(e) => setF({ ...f, lane: e.target.value })} />
                <TextField select size="small" label="Direction" value={f.direction} onChange={(e) => setF({ ...f, direction: e.target.value })} fullWidth>{['in', 'out', 'both'].map((d) => <MenuItem key={d} value={d}>{d}</MenuItem>)}</TextField>
              </Stack>
            </>}
            {f.type === 'room_reader' && <TextField select size="small" label="Room" value={f.roomId} onChange={(e) => setF({ ...f, roomId: e.target.value })}>{(rooms.data || []).map((r) => <MenuItem key={r.id} value={r.id}>{r.name}</MenuItem>)}</TextField>}
            {f.type === 'bus_reader' && <TextField select size="small" label="Bus" value={f.busId} onChange={(e) => setF({ ...f, busId: e.target.value })}>{(buses.data || []).map((b) => <MenuItem key={b.id} value={b.id}>{b.code}</MenuItem>)}</TextField>}
            <Button variant="contained" onClick={register} disabled={!f.code}>Register</Button>
          </Stack>
        </Paper>
      </Grid>}
      {secret && (
        <Dialog open onClose={() => setSecret(null)} maxWidth="sm" fullWidth>
          <DialogTitle>Device secret for {secret.code}</DialogTitle>
          <DialogContent>
            <Alert severity="warning" sx={{ mb: 2 }}>{secret.note}</Alert>
            <TextField fullWidth multiline value={secret.secret} InputProps={{ readOnly: true, sx: { fontFamily: 'monospace' } }} onFocus={(e) => e.target.select()} />
          </DialogContent>
          <DialogActions>
            <Button onClick={() => { void navigator.clipboard?.writeText(secret.secret); notify('Copied'); }}>Copy</Button>
            <Button variant="contained" onClick={() => setSecret(null)}>I have stored it</Button>
          </DialogActions>
        </Dialog>
      )}
    </Grid>
  );
}

function Guardians() {
  const { can } = useAuth();
  const notify = useNotify();
  const [q, setQ] = useState('');
  const list = useApi<Guardian[]>('/system/guardians', { query: { q: q.trim() || undefined } });
  const [sel, setSel] = useState<Guardian | null>(null);
  const links = useApi<Link[]>(sel ? `/system/guardians/${sel.id}/links` : null);
  const [acct, setAcct] = useState({ username: '', password: '' });
  const create = async () => {
    if (!sel) return;
    try { await api(`/system/guardians/${sel.id}/account`, { method: 'POST', body: acct }); notify('Portal account created. Give the parent their username and password in person.'); setAcct({ username: '', password: '' }); void list.reload(); setSel(null); }
    catch (e) { notify((e as Error).message, 'error'); }
  };
  const setPerm = async (l: Link, key: string, value: boolean) => {
    try { await api(`/system/guardians/${sel!.id}/students/${l.studentId}`, { method: 'PUT', body: { [key]: value } }); void links.reload(); } catch (e) { notify((e as Error).message, 'error'); }
  };
  return (
    <Grid container spacing={2}>
      <Grid item xs={12} lg={6}>
        <TextField size="small" fullWidth label="Search guardian, phone, email or student" value={q} onChange={(e) => setQ(e.target.value)} sx={{ mb: 2 }} />
        <ErrorBox error={list.error} />
        <DataTable rows={list.data} rowKey={(g) => g.id} maxHeight={560} onRowClick={setSel} selected={(g) => g.id === sel?.id} columns={[
          { key: 'fullName', label: 'Guardian' }, { key: 'students', label: 'Children', render: (g) => g.students || '—' },
          { key: 'username', label: 'Portal', render: (g) => g.username ? <StatusChip value="active" label={g.username} /> : <StatusChip value="inventory" label="no account" /> },
        ]} />
      </Grid>
      <Grid item xs={12} lg={6}>
        {!sel && <Alert severity="info">Select a guardian to manage their portal account and what they may see.</Alert>}
        {sel && <Paper variant="outlined" sx={{ p: 2 }}>
          <Typography fontWeight={600}>{sel.fullName}</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>{[sel.phone, sel.email].filter(Boolean).join(' · ')}</Typography>
          {!sel.userId && can('users.manage') && <Stack direction="row" spacing={1} sx={{ mb: 2 }}>
            <TextField size="small" label="Username" value={acct.username} onChange={(e) => setAcct({ ...acct, username: e.target.value })} />
            <TextField size="small" label="Temporary password" type="password" value={acct.password} onChange={(e) => setAcct({ ...acct, password: e.target.value })} helperText="At least 10 characters" />
            <Button variant="contained" onClick={create} disabled={acct.username.length < 3 || acct.password.length < 10} sx={{ alignSelf: 'flex-start' }}>Create account</Button>
          </Stack>}
          {(links.data || []).map((l) => (
            <Box key={l.studentId} sx={{ borderTop: 1, borderColor: 'divider', pt: 1, mt: 1 }}>
              <Typography variant="body2" fontWeight={600}>{l.student} ({l.admissionNo}) · {l.relationship}</Typography>
              <Stack direction="row" flexWrap="wrap">
                {([['canViewAttendance', 'Attendance'], ['canViewMovements', 'Arrival/departure times'], ['canViewTransport', 'Bus'], ['receiveNotifications', 'Notifications'], ['isEmergencyContact', 'Emergency contact']] as const).map(([k, label]) => (
                  <FormControlLabel key={k} label={label} control={<Switch size="small" checked={!!l[k]} disabled={!can('students.write')} onChange={(e) => void setPerm(l, k, e.target.checked)} />} />
                ))}
              </Stack>
            </Box>
          ))}
        </Paper>}
      </Grid>
    </Grid>
  );
}
