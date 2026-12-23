import React, { useMemo, useState } from 'react';
import {
  Alert, Button, Grid, MenuItem, Paper, Stack, Tab, Table, TableBody, TableCell, TableContainer, TableHead, TablePagination,
  TableRow, Tabs, TextField,
} from '@mui/material';
import DownloadIcon from '@mui/icons-material/Download';
import { api, download } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { EmptyRow, ErrorBox, PageHeader, ReasonDialog, StatCard, StatusChip, useNotify, type ReasonRequest } from '../components/common';
import { fmtTime, today } from '../lib/format';

interface Row {
  studentId: number; admissionNo: string; name: string; className: string | null; attendanceId: number | null; status: string;
  firstIn: string | null; lastOut: string | null; earlyDeparture: number | null; source: string | null; notes: string | null;
}
interface Daily { date: string; isSchoolDay: boolean; total: number; present: number; late: number; excused: number; absent: number; notArrivedYet: number; earlyDepartures: number; attendanceRate: number }
interface Monthly { month: string; schoolDays: number; rows: { studentId: number; admissionNo: string; name: string; className: string; present: number; late: number; excused: number; absent: number; percentage: number | null }[] }
interface ClassRow { id: number; name: string }

const FILTERS = [
  { value: '', label: 'All' }, { value: 'present', label: 'Present' }, { value: 'late', label: 'Late' },
  { value: 'absent', label: 'Absent / not arrived' }, { value: 'excused', label: 'Excused' },
];

export function AttendancePage() {
  const [tab, setTab] = useState(0);
  return (
    <>
      <PageHeader title="Attendance" subtitle="Campus attendance comes from confirmed gate entries (card grant + counted passage)." />
      <Tabs value={tab} onChange={(_e, v) => setTab(v)} sx={{ mb: 2 }}><Tab label="Daily" /><Tab label="Monthly" /></Tabs>
      {tab === 0 ? <DailyView /> : <MonthlyView />}
    </>
  );
}

function DailyView() {
  const { can } = useAuth();
  const notify = useNotify();
  const [date, setDate] = useState(today());
  const [status, setStatus] = useState('');
  const [classId, setClassId] = useState<number | ''>('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(0);
  const [reason, setReason] = useState<ReasonRequest | null>(null);
  const classes = useApi<ClassRow[]>('/academic/classes');
  const live = ['attendance.updated'];
  const summary = useApi<Daily>('/attendance/daily', { query: { date }, liveEvents: live });
  const rows = useApi<Row[]>('/attendance', { query: { date, status: status || undefined, classId: classId || undefined }, liveEvents: live });

  const filtered = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (rows.data || []).filter((r) => !t || r.name.toLowerCase().includes(t) || r.admissionNo.toLowerCase().includes(t));
  }, [rows.data, q]);

  const correct = (r: Row) => setReason({
    title: `Set attendance: ${r.name}`, optionLabel: 'Status', confirmLabel: 'Save',
    message: r.attendanceId ? `Currently ${r.status}. The change and reason are kept in the correction history.` : 'No record yet for this day; a manual record will be created.',
    options: ['present', 'late', 'absent', 'excused'].filter((s) => s !== r.status).map((s) => ({ label: s, value: s })),
    onConfirm: async (reasonText, s) => {
      if (r.attendanceId) await api(`/attendance/${r.attendanceId}`, { method: 'PUT', body: { status: s, reason: reasonText } });
      else await api('/attendance', { method: 'POST', body: { studentId: r.studentId, date, status: s, reason: reasonText } });
      void rows.reload(); void summary.reload();
    },
  });

  const closeDay = async () => {
    if (!window.confirm(`Mark every active student with no record on ${date} as absent?`)) return;
    try {
      const r = await api<{ absentRecorded: number }>('/attendance/close-day', { method: 'POST', body: { date } });
      notify(`${r.absentRecorded} absence(s) recorded`); void rows.reload(); void summary.reload();
    } catch (e) { notify((e as Error).message, 'error'); }
  };

  const s = summary.data;
  return (
    <>
      <Paper variant="outlined" sx={{ p: 2, mb: 2 }}>
        <Stack direction={{ xs: 'column', md: 'row' }} spacing={2} alignItems={{ md: 'center' }}>
          <TextField size="small" type="date" label="Date" InputLabelProps={{ shrink: true }} value={date} onChange={(e) => { setDate(e.target.value); setPage(0); }} />
          <TextField select size="small" label="Show" value={status} onChange={(e) => { setStatus(e.target.value); setPage(0); }} sx={{ minWidth: 180 }}>
            {FILTERS.map((f) => <MenuItem key={f.value} value={f.value}>{f.label}</MenuItem>)}
          </TextField>
          <TextField select size="small" label="Class" value={classId} onChange={(e) => { setClassId(e.target.value === '' ? '' : Number(e.target.value)); setPage(0); }} sx={{ minWidth: 150 }}>
            <MenuItem value="">All classes</MenuItem>
            {(classes.data || []).map((c) => <MenuItem key={c.id} value={c.id}>{c.name}</MenuItem>)}
          </TextField>
          <TextField size="small" label="Search" value={q} onChange={(e) => { setQ(e.target.value); setPage(0); }} sx={{ flex: 1 }} />
          {can('reports.export') && <Button startIcon={<DownloadIcon />} variant="outlined"
            onClick={() => download('/attendance/export', { date }, `attendance-${date}.xlsx`).catch((e) => notify(e.message, 'error'))}>Excel</Button>}
          {can('attendance.write') && <Button variant="outlined" color="warning" onClick={closeDay}>Close day</Button>}
        </Stack>
      </Paper>
      {s && !s.isSchoolDay && <Alert severity="info" sx={{ mb: 2 }}>{date} is not a configured school day.</Alert>}
      <Grid container spacing={2} sx={{ mb: 2 }}>
        <Grid item xs={6} md={2}><StatCard label="Attendance rate" value={s ? `${s.attendanceRate}%` : '–'} /></Grid>
        <Grid item xs={6} md={2}><StatCard label="Present" value={s?.present ?? '–'} color="#2e7d32" /></Grid>
        <Grid item xs={6} md={2}><StatCard label="Late" value={s?.late ?? '–'} color="#ed6c02" /></Grid>
        <Grid item xs={6} md={2}><StatCard label="Absent" value={s?.absent ?? '–'} color="#c62828" hint={s && s.notArrivedYet ? `${s.notArrivedYet} not arrived yet` : undefined} /></Grid>
        <Grid item xs={6} md={2}><StatCard label="Excused" value={s?.excused ?? '–'} /></Grid>
        <Grid item xs={6} md={2}><StatCard label="Early departures" value={s?.earlyDepartures ?? '–'} /></Grid>
      </Grid>
      <ErrorBox error={rows.error || summary.error} />
      <TableContainer component={Paper} variant="outlined">
        <Table size="small">
          <TableHead><TableRow>
            <TableCell>Admission no.</TableCell><TableCell>Name</TableCell><TableCell>Class</TableCell><TableCell>Status</TableCell>
            <TableCell>First in</TableCell><TableCell>Last out</TableCell><TableCell>Source</TableCell>{can('attendance.write') && <TableCell />}
          </TableRow></TableHead>
          <TableBody>
            {filtered.slice(page * 50, page * 50 + 50).map((r) => (
              <TableRow key={r.studentId} hover>
                <TableCell>{r.admissionNo}</TableCell><TableCell>{r.name}</TableCell><TableCell>{r.className || '—'}</TableCell>
                <TableCell><StatusChip value={r.status} /></TableCell>
                <TableCell>{fmtTime(r.firstIn)}</TableCell>
                <TableCell>{fmtTime(r.lastOut)}{r.earlyDeparture ? ' (early)' : ''}</TableCell>
                <TableCell>{r.source || '—'}{r.notes ? ` · ${r.notes}` : ''}</TableCell>
                {can('attendance.write') && <TableCell align="right"><Button size="small" onClick={() => correct(r)}>Correct</Button></TableCell>}
              </TableRow>
            ))}
            {rows.data && filtered.length === 0 && <EmptyRow cols={8} />}
          </TableBody>
        </Table>
        <TablePagination component="div" count={filtered.length} page={page} rowsPerPage={50} rowsPerPageOptions={[50]} onPageChange={(_e, p) => setPage(p)} />
      </TableContainer>
      <ReasonDialog req={reason} onClose={() => setReason(null)} />
    </>
  );
}

function MonthlyView() {
  const [month, setMonth] = useState(today().slice(0, 7));
  const [below, setBelow] = useState('');
  const [page, setPage] = useState(0);
  const m = useApi<Monthly>('/attendance/monthly', { query: { month } });
  const rows = (m.data?.rows || []).filter((r) => !below || (r.percentage !== null && r.percentage < Number(below)));
  return (
    <>
      <Paper variant="outlined" sx={{ p: 2, mb: 2 }}>
        <Stack direction="row" spacing={2}>
          <TextField size="small" type="month" label="Month" InputLabelProps={{ shrink: true }} value={month} onChange={(e) => { setMonth(e.target.value); setPage(0); }} />
          <TextField select size="small" label="Show" value={below} onChange={(e) => { setBelow(e.target.value); setPage(0); }} sx={{ minWidth: 200 }}>
            <MenuItem value="">All students</MenuItem><MenuItem value="90">Below 90%</MenuItem><MenuItem value="80">Below 80%</MenuItem><MenuItem value="70">Below 70%</MenuItem>
          </TextField>
        </Stack>
      </Paper>
      <ErrorBox error={m.error} />
      {m.data && <Alert severity="info" sx={{ mb: 2 }}>{m.data.schoolDays} school day(s) counted so far in {m.data.month}. {rows.length} student(s) shown.</Alert>}
      <TableContainer component={Paper} variant="outlined">
        <Table size="small">
          <TableHead><TableRow>
            <TableCell>Admission no.</TableCell><TableCell>Name</TableCell><TableCell>Class</TableCell>
            <TableCell align="right">Present</TableCell><TableCell align="right">Late</TableCell><TableCell align="right">Excused</TableCell>
            <TableCell align="right">Absent</TableCell><TableCell align="right">Attendance</TableCell>
          </TableRow></TableHead>
          <TableBody>
            {rows.slice(page * 50, page * 50 + 50).map((r) => (
              <TableRow key={r.studentId} hover>
                <TableCell>{r.admissionNo}</TableCell><TableCell>{r.name}</TableCell><TableCell>{r.className}</TableCell>
                <TableCell align="right">{r.present}</TableCell><TableCell align="right">{r.late}</TableCell><TableCell align="right">{r.excused}</TableCell>
                <TableCell align="right">{r.absent}</TableCell>
                <TableCell align="right" sx={{ fontWeight: 600, color: r.percentage !== null && r.percentage < 80 ? 'error.main' : undefined }}>
                  {r.percentage === null ? '—' : `${r.percentage}%`}
                </TableCell>
              </TableRow>
            ))}
            {m.data && rows.length === 0 && <EmptyRow cols={8} />}
          </TableBody>
        </Table>
        <TablePagination component="div" count={rows.length} page={page} rowsPerPage={50} rowsPerPageOptions={[50]} onPageChange={(_e, p) => setPage(p)} />
      </TableContainer>
    </>
  );
}
