import React, { useState } from 'react';
import { Alert, Button, Grid, LinearProgress, MenuItem, Paper, Stack, Tab, Tabs, TextField, Typography } from '@mui/material';
import { api } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { ErrorBox, PageHeader, StatCard, StatusChip, useNotify } from '../components/common';
import { DataTable, StudentPicker } from '../components/DataTable';
import { fmtDateTime, human, today } from '../lib/format';
import type { StudentRow } from './Students';

interface RoomOcc { id: number; code: string; name: string; room_type: string; capacity: number | null; present: number; entries_today: number; denied_today: number }
interface RoomEvent { id: number; occurredAt: string; room: string; roomType: string; direction: string; result: string; reason: string; who: string; admissionNo: string | null; lesson: string | null }
interface LabAuth { id: number; lab: string; roomId: number; student: string | null; admissionNo: string | null; className: string | null; teacher: string | null; validFrom: string; validTo: string | null; note: string | null; grantedBy: string; current: number }
interface Loan { id: number; itemCode: string; title: string; borrowedAt: string; dueDate: string; returnedAt: string | null; student: string; admissionNo: string; overdue: number }

export function FacilitiesPage() {
  const [tab, setTab] = useState(0);
  return (
    <>
      <PageHeader title="Library & labs" subtitle="Room readers record entries to classrooms, laboratories and the library. Lab entry needs an authorization." />
      <Tabs value={tab} onChange={(_e, v) => setTab(v)} sx={{ mb: 2 }}>
        <Tab label="Rooms now" /><Tab label="Room taps" /><Tab label="Lab access" /><Tab label="Library loans" />
      </Tabs>
      {tab === 0 && <RoomsNow />}
      {tab === 1 && <RoomTaps />}
      {tab === 2 && <LabAccess />}
      {tab === 3 && <Loans />}
    </>
  );
}

function RoomsNow() {
  const occ = useApi<RoomOcc[]>('/facilities/occupancy', { refreshMs: 30_000, liveEvents: ['room.event'] });
  const withReaders = (occ.data || []).filter((r) => r.room_type !== 'classroom' || r.entries_today > 0 || r.present > 0);
  const total = (occ.data || []).reduce((a, r) => a + r.present, 0);
  const denied = (occ.data || []).reduce((a, r) => a + r.denied_today, 0);
  return (
    <>
      <Grid container spacing={2} sx={{ mb: 2 }}>
        <Grid item xs={6} md={3}><StatCard label="In tracked rooms now" value={total} hint="Last tap was an entry" /></Grid>
        <Grid item xs={6} md={3}><StatCard label="Denied taps today" value={denied} color={denied ? '#c62828' : undefined} /></Grid>
      </Grid>
      <ErrorBox error={occ.error} />
      <DataTable rows={withReaders} rowKey={(r) => r.id} empty="No room activity today" columns={[
        { key: 'name', label: 'Room' }, { key: 'room_type', label: 'Type', render: (r) => <StatusChip value={r.room_type} /> },
        { key: 'present', label: 'Inside now', render: (r) => (
          <Stack direction="row" alignItems="center" spacing={1} sx={{ minWidth: 160 }}>
            <Typography variant="body2" sx={{ width: 50 }}>{r.present}{r.capacity ? `/${r.capacity}` : ''}</Typography>
            {r.capacity ? <LinearProgress variant="determinate" value={Math.min(100, (r.present / r.capacity) * 100)} sx={{ flexGrow: 1 }} color={r.present > r.capacity ? 'error' : 'primary'} /> : null}
          </Stack>) },
        { key: 'entries_today', label: 'Entries today', align: 'right' }, { key: 'denied_today', label: 'Denied today', align: 'right' },
      ]} />
      <Typography variant="caption" color="text.secondary">Estimates from card taps: a student who leaves without tapping out still counts until their next tap elsewhere.</Typography>
    </>
  );
}

function RoomTaps() {
  const [result, setResult] = useState('');
  const ev = useApi<RoomEvent[]>('/facilities/events', { query: { result: result || undefined, limit: 200 }, liveEvents: ['room.event'] });
  return (
    <>
      <TextField select size="small" label="Result" value={result} onChange={(e) => setResult(e.target.value)} sx={{ mb: 2, minWidth: 160 }}>
        <MenuItem value="">All</MenuItem><MenuItem value="granted">Granted</MenuItem><MenuItem value="denied">Denied</MenuItem>
      </TextField>
      <ErrorBox error={ev.error} />
      <DataTable rows={ev.data} rowKey={(r) => r.id} maxHeight={640} columns={[
        { key: 'occurredAt', label: 'Time', render: (r) => fmtDateTime(r.occurredAt) }, { key: 'room', label: 'Room' },
        { key: 'who', label: 'Student / card', render: (r) => `${r.who}${r.admissionNo ? ` (${r.admissionNo})` : ''}` },
        { key: 'direction', label: 'Dir.', render: (r) => <StatusChip value={r.direction} /> },
        { key: 'result', label: 'Result', render: (r) => <><StatusChip value={r.result} /> {r.reason !== 'ok' && <Typography variant="caption">{human(r.reason)}</Typography>}</> },
        { key: 'lesson', label: 'Lesson', render: (r) => r.lesson || '—' },
      ]} />
    </>
  );
}

function LabAccess() {
  const { can } = useAuth();
  const notify = useNotify();
  const auths = useApi<LabAuth[]>('/facilities/labs/authorizations');
  const rooms = useApi<{ id: number; name: string; roomType: string }[]>(can('academic.read') ? '/academic/rooms' : null);
  const classes = useApi<{ id: number; name: string }[]>(can('students.read') ? '/academic/classes' : null);
  const labs = (rooms.data || []).filter((r) => r.roomType === 'lab');
  const [f, setF] = useState<{ roomId: string; target: 'class' | 'student'; classId: string; student: StudentRow | null; validTo: string; note: string }>(
    { roomId: '', target: 'class', classId: '', student: null, validTo: '', note: '' });
  const grant = async () => {
    try {
      await api('/facilities/labs/authorizations', { method: 'POST', body: { roomId: Number(f.roomId), classId: f.target === 'class' ? Number(f.classId) : undefined,
        studentId: f.target === 'student' ? f.student?.id : undefined, validFrom: today(), validTo: f.validTo || null, note: f.note || undefined } });
      notify('Access granted'); void auths.reload();
    } catch (e) { notify((e as Error).message, 'error'); }
  };
  const end = async (id: number) => {
    try { await api(`/facilities/labs/authorizations/${id}/end`, { method: 'POST' }); notify('Access ended'); void auths.reload(); } catch (e) { notify((e as Error).message, 'error'); }
  };
  return (
    <Grid container spacing={2}>
      <Grid item xs={12} lg={can('facilities.write') ? 8 : 12}>
        <ErrorBox error={auths.error} />
        <DataTable rows={auths.data} rowKey={(r) => r.id} columns={[
          { key: 'lab', label: 'Lab' },
          { key: 'who', label: 'Who', render: (r) => r.className ? `Class ${r.className}` : r.student ? `${r.student} (${r.admissionNo})` : `Staff: ${r.teacher}` },
          { key: 'valid', label: 'Valid', render: (r) => `${r.validFrom} → ${r.validTo || 'open'}` },
          { key: 'current', label: 'Status', render: (r) => <StatusChip value={r.current ? 'active' : 'revoked'} label={r.current ? 'current' : 'ended'} /> },
          { key: 'note', label: 'Note', render: (r) => r.note || '' },
          ...(can('facilities.write') ? [{ key: 'x', label: '', align: 'right' as const, render: (r: LabAuth) => r.current ? <Button size="small" color="error" onClick={() => void end(r.id)}>End</Button> : null }] : []),
        ]} />
      </Grid>
      {can('facilities.write') && <Grid item xs={12} lg={4}>
        <Paper variant="outlined" sx={{ p: 2 }}>
          <Typography fontWeight={600} sx={{ mb: 1 }}>Grant lab access</Typography>
          <Stack spacing={1.5}>
            <TextField select size="small" label="Lab" value={f.roomId} onChange={(e) => setF({ ...f, roomId: e.target.value })}>{labs.map((l) => <MenuItem key={l.id} value={l.id}>{l.name}</MenuItem>)}</TextField>
            <TextField select size="small" label="For" value={f.target} onChange={(e) => setF({ ...f, target: e.target.value as 'class' | 'student' })}>
              <MenuItem value="class">A whole class</MenuItem><MenuItem value="student">One student</MenuItem>
            </TextField>
            {f.target === 'class'
              ? <TextField select size="small" label="Class" value={f.classId} onChange={(e) => setF({ ...f, classId: e.target.value })}>{(classes.data || []).map((c) => <MenuItem key={c.id} value={c.id}>{c.name}</MenuItem>)}</TextField>
              : <StudentPicker value={f.student} onChange={(s) => setF({ ...f, student: s })} />}
            <TextField size="small" type="date" label="Until (optional)" value={f.validTo} onChange={(e) => setF({ ...f, validTo: e.target.value })} InputLabelProps={{ shrink: true }} />
            <TextField size="small" label="Note" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} />
            <Button variant="contained" onClick={grant} disabled={!f.roomId || (f.target === 'class' ? !f.classId : !f.student)}>Grant</Button>
          </Stack>
        </Paper>
      </Grid>}
    </Grid>
  );
}

function Loans() {
  const { can } = useAuth();
  const notify = useNotify();
  const [status, setStatus] = useState('open');
  const loans = useApi<Loan[]>('/facilities/library/loans', { query: { status } });
  const due = new Date(); due.setDate(due.getDate() + 14);
  const [f, setF] = useState({ credentialId: '', student: null as StudentRow | null, itemCode: '', title: '', dueDate: `${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, '0')}-${String(due.getDate()).padStart(2, '0')}` });
  const lend = async () => {
    try {
      await api('/facilities/library/loans', { method: 'POST', body: { credentialId: f.credentialId || undefined, studentId: f.credentialId ? undefined : f.student?.id,
        itemCode: f.itemCode, title: f.title, dueDate: f.dueDate } });
      notify('Loan recorded'); setF({ ...f, credentialId: '', student: null, itemCode: '', title: '' }); void loans.reload();
    } catch (e) { notify((e as Error).message, 'error'); }
  };
  const ret = async (id: number) => {
    try { await api(`/facilities/library/loans/${id}/return`, { method: 'POST' }); notify('Returned'); void loans.reload(); } catch (e) { notify((e as Error).message, 'error'); }
  };
  return (
    <Grid container spacing={2}>
      <Grid item xs={12} lg={can('facilities.write') ? 8 : 12}>
        <TextField select size="small" label="Show" value={status} onChange={(e) => setStatus(e.target.value)} sx={{ mb: 2, minWidth: 160 }}>
          {['open', 'overdue', 'returned', 'all'].map((s) => <MenuItem key={s} value={s}>{s}</MenuItem>)}
        </TextField>
        <ErrorBox error={loans.error} />
        <DataTable rows={loans.data} rowKey={(r) => r.id} maxHeight={600} columns={[
          { key: 'itemCode', label: 'Item' }, { key: 'title', label: 'Title' }, { key: 'student', label: 'Student', render: (r) => `${r.student} (${r.admissionNo})` },
          { key: 'borrowedAt', label: 'Borrowed', render: (r) => fmtDateTime(r.borrowedAt) },
          { key: 'dueDate', label: 'Due', render: (r) => r.overdue ? <StatusChip value="late" label={`overdue ${r.dueDate}`} /> : r.dueDate },
          { key: 'returnedAt', label: 'Returned', render: (r) => (r.returnedAt ? `${fmtDateTime(r.returnedAt)}` : can('facilities.write') ? <Button size="small" onClick={() => void ret(r.id)}>Return</Button> : '—') },
        ]} />
      </Grid>
      {can('facilities.write') && <Grid item xs={12} lg={4}>
        <Paper variant="outlined" sx={{ p: 2 }}>
          <Typography fontWeight={600} sx={{ mb: 1 }}>Lend an item</Typography>
          <Stack spacing={1.5}>
            <TextField size="small" label="Scan student card (credential ID)" value={f.credentialId} onChange={(e) => setF({ ...f, credentialId: e.target.value.trim() })}
              helperText="A desk reader in keyboard mode types the credential here" />
            {!f.credentialId && <StudentPicker value={f.student} onChange={(s) => setF({ ...f, student: s })} label="…or find the student" />}
            <TextField size="small" label="Item code" value={f.itemCode} onChange={(e) => setF({ ...f, itemCode: e.target.value })} />
            <TextField size="small" label="Title" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} />
            <TextField size="small" type="date" label="Due" value={f.dueDate} onChange={(e) => setF({ ...f, dueDate: e.target.value })} InputLabelProps={{ shrink: true }} />
            <Button variant="contained" onClick={lend} disabled={!f.itemCode || !f.title || (!f.credentialId && !f.student)}>Lend</Button>
          </Stack>
        </Paper>
        <Alert severity="info" sx={{ mt: 2 }}>Library time is not counted in attendance. Taps at the library door are shown under Room taps.</Alert>
      </Grid>}
    </Grid>
  );
}
