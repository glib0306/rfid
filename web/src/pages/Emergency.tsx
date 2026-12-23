import React, { useMemo, useState } from 'react';
import {
  Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, Grid, MenuItem, Paper, Stack, Table, TableBody, TableCell,
  TableContainer, TableHead, TablePagination, TableRow, TextField, Typography,
} from '@mui/material';
import { api } from '../lib/api';
import { useApi } from '../lib/hooks';
import { EmptyRow, ErrorBox, PageHeader, StatCard, StatusChip, useNotify } from '../components/common';
import { fmtDateTime, fmtTime } from '../lib/format';

interface Active { emergency: { id: number; type: string; description: string | null; declaredAt: string; declaredBy: string } | null; disclaimer: string }
interface RosterRow {
  studentId: number; admissionNo: string; name: string; className: string | null; lastState: 'in' | 'out' | null; lastConfirmedAt: string | null;
  lastGate: string | null; headcount: 'accounted' | 'missing' | 'absent_today' | null; assemblyPoint: string | null; attendance: string | null;
}
interface Roster { disclaimer: string; summary: { lastKnownOnCampus: number; accounted: number; missing: number; unaccountedOnCampus: number }; rows: RosterRow[] }
interface Past { id: number; type: string; description: string | null; declaredAt: string; closedAt: string | null; declaredBy: string; accounted: number; missing: number }

const TYPES = ['fire', 'lockdown', 'evacuation', 'medical', 'weather', 'drill', 'other'];

export function EmergencyPage() {
  const notify = useNotify();
  const [declareOpen, setDeclareOpen] = useState(false);
  const active = useApi<Active>('/emergency/active', { liveEvents: ['emergency.declared', 'emergency.closed'] });
  const past = useApi<Past[]>('/emergency', { liveEvents: ['emergency.declared', 'emergency.closed'] });
  const em = active.data?.emergency;

  const close = async () => {
    if (!em || !window.confirm('Close this emergency? Do this only after every student has been accounted for in person.')) return;
    await api(`/emergency/${em.id}/close`, { method: 'POST' });
    notify('Emergency closed'); void active.reload(); void past.reload();
  };

  return (
    <>
      <PageHeader title="Emergency accountability"
        subtitle="Gate release and fire alarms work independently of this system. This page supports headcounts only."
        actions={em ? <Button variant="contained" color="inherit" onClick={close}>Close emergency</Button>
          : <Button variant="contained" color="error" onClick={() => setDeclareOpen(true)}>Declare emergency</Button>} />
      <ErrorBox error={active.error} />
      {active.data && <Alert severity="warning" sx={{ mb: 2 }}>{active.data.disclaimer}</Alert>}
      {em ? <RosterView id={em.id} title={`${em.type.toUpperCase()} declared ${fmtDateTime(em.declaredAt)} by ${em.declaredBy}${em.description ? ` — ${em.description}` : ''}`} /> : (
        <>
          <Typography variant="subtitle1" fontWeight={600} sx={{ mb: 1 }}>Past emergencies and drills</Typography>
          <TableContainer component={Paper} variant="outlined">
            <Table size="small">
              <TableHead><TableRow><TableCell>Declared</TableCell><TableCell>Type</TableCell><TableCell>Description</TableCell><TableCell>Closed</TableCell><TableCell align="right">Accounted</TableCell><TableCell align="right">Missing</TableCell><TableCell>By</TableCell></TableRow></TableHead>
              <TableBody>
                {(past.data || []).map((p) => (
                  <TableRow key={p.id}><TableCell>{fmtDateTime(p.declaredAt)}</TableCell><TableCell>{p.type}</TableCell><TableCell>{p.description || '—'}</TableCell>
                    <TableCell>{fmtDateTime(p.closedAt)}</TableCell><TableCell align="right">{p.accounted}</TableCell><TableCell align="right">{p.missing}</TableCell><TableCell>{p.declaredBy}</TableCell></TableRow>
                ))}
                {past.data && past.data.length === 0 && <EmptyRow cols={7} text="No emergencies recorded." />}
              </TableBody>
            </Table>
          </TableContainer>
        </>
      )}
      <DeclareDialog open={declareOpen} onClose={() => setDeclareOpen(false)} onDone={() => { setDeclareOpen(false); void active.reload(); void past.reload(); }} />
    </>
  );
}

function RosterView({ id, title }: { id: number; title: string }) {
  const notify = useNotify();
  const [filter, setFilter] = useState('unaccounted');
  const [q, setQ] = useState('');
  const [point, setPoint] = useState('Assembly point A');
  const [page, setPage] = useState(0);
  const roster = useApi<Roster>(`/emergency/${id}/roster`, { refreshMs: 10_000 });

  const rows = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (roster.data?.rows || []).filter((r) => {
      if (t && !r.name.toLowerCase().includes(t) && !r.admissionNo.toLowerCase().includes(t)) return false;
      if (filter === 'unaccounted') return r.lastState === 'in' && r.headcount !== 'accounted';
      if (filter === 'missing') return r.headcount === 'missing';
      if (filter === 'accounted') return r.headcount === 'accounted';
      return true;
    });
  }, [roster.data, filter, q]);

  const mark = async (r: RosterRow, status: string) => {
    try {
      await api(`/emergency/${id}/headcount`, { method: 'POST', body: { studentId: r.studentId, status, assemblyPoint: status === 'accounted' ? point : undefined } });
      void roster.reload();
    } catch (e) { notify((e as Error).message, 'error'); }
  };

  const s = roster.data?.summary;
  return (
    <>
      <Alert severity="error" sx={{ mb: 2 }}>{title}</Alert>
      <Grid container spacing={2} sx={{ mb: 2 }}>
        <Grid item xs={6} md={3}><StatCard label="Last confirmed on campus" value={s?.lastKnownOnCampus ?? '–'} hint="by gate records" /></Grid>
        <Grid item xs={6} md={3}><StatCard label="Accounted for" value={s?.accounted ?? '–'} color="#2e7d32" hint="confirmed by staff" /></Grid>
        <Grid item xs={6} md={3}><StatCard label="Not yet accounted" value={s?.unaccountedOnCampus ?? '–'} color="#c62828" hint="last seen on campus" /></Grid>
        <Grid item xs={6} md={3}><StatCard label="Reported missing" value={s?.missing ?? '–'} color="#c62828" /></Grid>
      </Grid>
      <Paper variant="outlined" sx={{ p: 2, mb: 2 }}>
        <Stack direction={{ xs: 'column', md: 'row' }} spacing={2}>
          <TextField select size="small" label="Show" value={filter} onChange={(e) => { setFilter(e.target.value); setPage(0); }} sx={{ minWidth: 240 }}>
            <MenuItem value="unaccounted">On campus, not accounted</MenuItem><MenuItem value="missing">Reported missing</MenuItem>
            <MenuItem value="accounted">Accounted</MenuItem><MenuItem value="all">All active students</MenuItem>
          </TextField>
          <TextField size="small" label="Search" value={q} onChange={(e) => { setQ(e.target.value); setPage(0); }} sx={{ flex: 1 }} />
          <TextField size="small" label="My assembly point" value={point} onChange={(e) => setPoint(e.target.value)} />
        </Stack>
      </Paper>
      <ErrorBox error={roster.error} />
      <TableContainer component={Paper} variant="outlined">
        <Table size="small">
          <TableHead><TableRow><TableCell>Student</TableCell><TableCell>Class</TableCell><TableCell>Last gate record</TableCell><TableCell>Headcount</TableCell><TableCell align="right">Mark</TableCell></TableRow></TableHead>
          <TableBody>
            {rows.slice(page * 50, page * 50 + 50).map((r) => (
              <TableRow key={r.studentId} hover>
                <TableCell>{r.name}<br /><Typography variant="caption" color="text.secondary">{r.admissionNo}</Typography></TableCell>
                <TableCell>{r.className || '—'}</TableCell>
                <TableCell>{r.lastState ? `${r.lastState === 'in' ? 'entered' : 'left'} ${fmtTime(r.lastConfirmedAt)} · ${r.lastGate}` : 'no gate record today'}</TableCell>
                <TableCell>{r.headcount ? <StatusChip value={r.headcount} label={`${r.headcount.replace('_', ' ')}${r.assemblyPoint ? ` · ${r.assemblyPoint}` : ''}`} /> : '—'}</TableCell>
                <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                  <Button size="small" color="success" onClick={() => void mark(r, 'accounted')}>Accounted</Button>
                  <Button size="small" color="error" onClick={() => void mark(r, 'missing')}>Missing</Button>
                  <Button size="small" onClick={() => void mark(r, 'absent_today')}>Absent today</Button>
                </TableCell>
              </TableRow>
            ))}
            {roster.data && rows.length === 0 && <EmptyRow cols={5} text="Nobody in this list." />}
          </TableBody>
        </Table>
        <TablePagination component="div" count={rows.length} page={page} rowsPerPage={50} rowsPerPageOptions={[50]} onPageChange={(_e, p) => setPage(p)} />
      </TableContainer>
    </>
  );
}

function DeclareDialog({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const [type, setType] = useState('drill');
  const [description, setDescription] = useState('');
  const [err, setErr] = useState<string | null>(null);
  React.useEffect(() => { if (open) { setType('drill'); setDescription(''); setErr(null); } }, [open]);
  const save = async () => {
    try { await api('/emergency/declare', { method: 'POST', body: { type, description: description || undefined } }); onDone(); } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="xs">
      <DialogTitle>Declare emergency</DialogTitle>
      <DialogContent>
        <Alert severity="warning" sx={{ mb: 2 }}>This alerts every signed-in staff member and opens a headcount. It does not open gates or sound alarms.</Alert>
        {err && <Alert severity="error" sx={{ mb: 2 }}>{err}</Alert>}
        <TextField select fullWidth label="Type" value={type} onChange={(e) => setType(e.target.value)} sx={{ mb: 2 }}>
          {TYPES.map((t) => <MenuItem key={t} value={t}>{t}</MenuItem>)}
        </TextField>
        <TextField fullWidth label="Description" value={description} onChange={(e) => setDescription(e.target.value)} />
      </DialogContent>
      <DialogActions><Button onClick={onClose}>Cancel</Button><Button variant="contained" color="error" onClick={save}>Declare</Button></DialogActions>
    </Dialog>
  );
}
