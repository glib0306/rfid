import React, { useState } from 'react';
import {
  Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Grid, IconButton, MenuItem, Paper, Stack, Tab, Tabs,
  Table, TableBody, TableCell, TableContainer, TableHead, TableRow, TextField, Typography,
} from '@mui/material';
import DeleteIcon from '@mui/icons-material/Delete';
import AddIcon from '@mui/icons-material/Add';
import { api } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { ErrorBox, PageHeader, StatusChip, useNotify } from '../components/common';
import { DataTable } from '../components/DataTable';

interface Klass { id: number; name: string; grade: string; section: string; classTeacher: string | null; homeRoom: string | null; students: number }
interface Subject { id: number; code: string; name: string }
interface Room { id: number; code: string; name: string; roomType: string; capacity: number | null; building: string; buildingId: number; openTime: string | null; closeTime: string | null; readers: number }
interface Slot { id: number; weekday: number; startTime: string; endTime: string; classId: number; className: string; subjectId: number; subject: string; teacherId: number | null; teacher: string | null; roomId: number | null; room: string | null }
interface Teacher { id: number; fullName: string; username: string }

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export function AcademicPage() {
  const [tab, setTab] = useState(0);
  return (
    <>
      <PageHeader title="Academic setup" subtitle="Timetables drive classroom attendance; holidays are excluded from attendance percentages and day closing." />
      <Tabs value={tab} onChange={(_e, v) => setTab(v)} sx={{ mb: 2 }} variant="scrollable">
        <Tab label="Timetable" /><Tab label="Classes" /><Tab label="Subjects" /><Tab label="Rooms" /><Tab label="Holidays & terms" />
      </Tabs>
      {tab === 0 && <TimetableTab />}
      {tab === 1 && <ClassesTab />}
      {tab === 2 && <SubjectsTab />}
      {tab === 3 && <RoomsTab />}
      {tab === 4 && <CalendarTab />}
    </>
  );
}

function TimetableTab() {
  const { can } = useAuth();
  const notify = useNotify();
  const classes = useApi<Klass[]>('/academic/classes');
  const [classId, setClassId] = useState<number | ''>('');
  const cid = classId || classes.data?.[0]?.id;
  const slots = useApi<Slot[]>(cid ? '/academic/timetable' : null, { query: { classId: cid } });
  const [adding, setAdding] = useState(false);
  const times = [...new Set((slots.data || []).map((s) => `${s.startTime}-${s.endTime}`))].sort();
  const days = [1, 2, 3, 4, 5, ...new Set((slots.data || []).map((s) => s.weekday).filter((d) => d === 0 || d === 6))];
  const remove = async (id: number) => {
    try { await api(`/academic/timetable/${id}`, { method: 'DELETE' }); void slots.reload(); } catch (e) { notify((e as Error).message, 'error'); }
  };
  return (
    <>
      <Stack direction="row" spacing={1} sx={{ mb: 2 }}>
        <TextField select size="small" label="Class" value={cid ?? ''} onChange={(e) => setClassId(Number(e.target.value))} sx={{ minWidth: 200 }}>
          {(classes.data || []).map((c) => <MenuItem key={c.id} value={c.id}>{c.name}</MenuItem>)}
        </TextField>
        {can('academic.write') && <Button startIcon={<AddIcon />} variant="contained" onClick={() => setAdding(true)} disabled={!cid}>Add lesson</Button>}
      </Stack>
      <ErrorBox error={slots.error} />
      <TableContainer component={Paper} variant="outlined">
        <Table size="small">
          <TableHead><TableRow><TableCell>Time</TableCell>{days.map((d) => <TableCell key={d}>{DAYS[d]}</TableCell>)}</TableRow></TableHead>
          <TableBody>
            {times.map((t) => (
              <TableRow key={t}>
                <TableCell sx={{ whiteSpace: 'nowrap' }}>{t.replace('-', '–')}</TableCell>
                {days.map((d) => {
                  const s = (slots.data || []).find((x) => x.weekday === d && `${x.startTime}-${x.endTime}` === t);
                  return (
                    <TableCell key={d} sx={{ verticalAlign: 'top' }}>
                      {s && <Box>
                        <Typography variant="body2" fontWeight={600}>{s.subject}{can('academic.write') && <IconButton size="small" onClick={() => void remove(s.id)}><DeleteIcon fontSize="inherit" /></IconButton>}</Typography>
                        <Typography variant="caption" color="text.secondary" display="block">{s.room || 'no room'}{s.teacher ? ` · ${s.teacher}` : ''}</Typography>
                      </Box>}
                    </TableCell>
                  );
                })}
              </TableRow>
            ))}
            {slots.data && !slots.data.length && <TableRow><TableCell colSpan={days.length + 1} align="center">No lessons yet</TableCell></TableRow>}
          </TableBody>
        </Table>
      </TableContainer>
      {adding && cid && <AddLessonDialog classId={cid} onClose={(saved) => { setAdding(false); if (saved) void slots.reload(); }} />}
    </>
  );
}

function AddLessonDialog({ classId, onClose }: { classId: number; onClose: (saved: boolean) => void }) {
  const subjects = useApi<Subject[]>('/academic/subjects');
  const rooms = useApi<Room[]>('/academic/rooms');
  const teachers = useApi<Teacher[]>('/academic/teachers');
  const [f, setF] = useState({ subjectId: '', teacherId: '', roomId: '', weekday: '1', startTime: '08:30', endTime: '09:15' });
  const [err, setErr] = useState<string | null>(null);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });
  const save = async () => {
    try {
      await api('/academic/timetable', { method: 'POST', body: { classId, subjectId: Number(f.subjectId), teacherId: f.teacherId ? Number(f.teacherId) : null,
        roomId: f.roomId ? Number(f.roomId) : null, weekday: Number(f.weekday), startTime: f.startTime, endTime: f.endTime } });
      onClose(true);
    } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Dialog open onClose={() => onClose(false)} fullWidth maxWidth="sm">
      <DialogTitle>Add lesson</DialogTitle>
      <DialogContent>
        {err && <Alert severity="error" sx={{ mb: 2 }}>{err}</Alert>}
        <Grid container spacing={2} sx={{ mt: 0 }}>
          <Grid item xs={12} sm={6}><TextField select fullWidth label="Subject" value={f.subjectId} onChange={set('subjectId')}>{(subjects.data || []).map((s) => <MenuItem key={s.id} value={s.id}>{s.name}</MenuItem>)}</TextField></Grid>
          <Grid item xs={12} sm={6}><TextField select fullWidth label="Day" value={f.weekday} onChange={set('weekday')}>{DAYS.map((d, i) => <MenuItem key={d} value={i}>{d}</MenuItem>)}</TextField></Grid>
          <Grid item xs={6}><TextField fullWidth type="time" label="Start" value={f.startTime} onChange={set('startTime')} InputLabelProps={{ shrink: true }} /></Grid>
          <Grid item xs={6}><TextField fullWidth type="time" label="End" value={f.endTime} onChange={set('endTime')} InputLabelProps={{ shrink: true }} /></Grid>
          <Grid item xs={12} sm={6}><TextField select fullWidth label="Teacher" value={f.teacherId} onChange={set('teacherId')}><MenuItem value="">None</MenuItem>{(teachers.data || []).map((t) => <MenuItem key={t.id} value={t.id}>{t.fullName}</MenuItem>)}</TextField></Grid>
          <Grid item xs={12} sm={6}><TextField select fullWidth label="Room" value={f.roomId} onChange={set('roomId')}><MenuItem value="">None</MenuItem>{(rooms.data || []).map((r) => <MenuItem key={r.id} value={r.id}>{r.name}</MenuItem>)}</TextField></Grid>
        </Grid>
        <Typography variant="caption" color="text.secondary">Lessons that double-book the class, the teacher or the room are refused.</Typography>
      </DialogContent>
      <DialogActions><Button onClick={() => onClose(false)}>Cancel</Button><Button variant="contained" onClick={save} disabled={!f.subjectId}>Add</Button></DialogActions>
    </Dialog>
  );
}

function ClassesTab() {
  const { can } = useAuth();
  const notify = useNotify();
  const classes = useApi<Klass[]>('/academic/classes');
  const teachers = useApi<Teacher[]>(can('academic.write') ? '/academic/teachers' : null);
  const rooms = useApi<Room[]>(can('academic.write') ? '/academic/rooms' : null);
  const update = async (id: number, body: Record<string, unknown>) => {
    try { await api(`/academic/classes/${id}`, { method: 'PUT', body }); void classes.reload(); notify('Class updated'); } catch (e) { notify((e as Error).message, 'error'); }
  };
  return (
    <>
      <ErrorBox error={classes.error} />
      <DataTable rows={classes.data} rowKey={(r) => r.id} columns={[
        { key: 'name', label: 'Class' }, { key: 'students', label: 'Students', align: 'right' },
        { key: 'classTeacher', label: 'Class teacher', render: (c) => can('academic.write') ? (
          <TextField select size="small" value={(teachers.data || []).find((t) => t.fullName === c.classTeacher)?.id ?? ''} onChange={(e) => void update(c.id, { classTeacherId: e.target.value ? Number(e.target.value) : null })} sx={{ minWidth: 200 }}>
            <MenuItem value="">None</MenuItem>{(teachers.data || []).map((t) => <MenuItem key={t.id} value={t.id}>{t.fullName}</MenuItem>)}
          </TextField>) : c.classTeacher || '—' },
        { key: 'homeRoom', label: 'Home room', render: (c) => can('academic.write') ? (
          <TextField select size="small" value={(rooms.data || []).find((r) => r.name === c.homeRoom)?.id ?? ''} onChange={(e) => void update(c.id, { homeRoomId: e.target.value ? Number(e.target.value) : null })} sx={{ minWidth: 160 }}>
            <MenuItem value="">None</MenuItem>{(rooms.data || []).filter((r) => r.roomType === 'classroom').map((r) => <MenuItem key={r.id} value={r.id}>{r.name}</MenuItem>)}
          </TextField>) : c.homeRoom || '—' },
      ]} />
    </>
  );
}

function SubjectsTab() {
  const { can } = useAuth();
  const notify = useNotify();
  const subjects = useApi<Subject[]>('/academic/subjects');
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const add = async () => {
    try { await api('/academic/subjects', { method: 'POST', body: { code, name } }); setCode(''); setName(''); void subjects.reload(); notify('Subject added'); }
    catch (e) { notify((e as Error).message, 'error'); }
  };
  return (
    <Grid container spacing={2}>
      <Grid item xs={12} md={7}><DataTable rows={subjects.data} rowKey={(r) => r.id} columns={[{ key: 'code', label: 'Code' }, { key: 'name', label: 'Name' }]} /></Grid>
      {can('academic.write') && <Grid item xs={12} md={5}>
        <Paper variant="outlined" sx={{ p: 2 }}>
          <Typography fontWeight={600} sx={{ mb: 1 }}>New subject</Typography>
          <Stack spacing={1.5}>
            <TextField size="small" label="Code" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} />
            <TextField size="small" label="Name" value={name} onChange={(e) => setName(e.target.value)} />
            <Button variant="contained" onClick={add} disabled={!code || !name}>Add subject</Button>
          </Stack>
        </Paper>
      </Grid>}
    </Grid>
  );
}

function RoomsTab() {
  const { can } = useAuth();
  const notify = useNotify();
  const rooms = useApi<Room[]>('/academic/rooms');
  const buildings = useApi<{ id: number; name: string }[]>('/academic/buildings');
  const [f, setF] = useState({ code: '', name: '', roomType: 'classroom', capacity: '', openTime: '', closeTime: '' });
  const add = async () => {
    try {
      await api('/academic/rooms', { method: 'POST', body: { code: f.code, name: f.name, roomType: f.roomType, buildingId: buildings.data?.[0]?.id,
        capacity: f.capacity ? Number(f.capacity) : null, openTime: f.openTime || null, closeTime: f.closeTime || null } });
      setF({ code: '', name: '', roomType: 'classroom', capacity: '', openTime: '', closeTime: '' }); void rooms.reload(); notify('Room added');
    } catch (e) { notify((e as Error).message, 'error'); }
  };
  return (
    <Grid container spacing={2}>
      <Grid item xs={12} lg={8}>
        <DataTable rows={rooms.data} rowKey={(r) => r.id} maxHeight={600} columns={[
          { key: 'code', label: 'Code' }, { key: 'name', label: 'Name' }, { key: 'roomType', label: 'Type', render: (r) => <StatusChip value={r.roomType} /> },
          { key: 'capacity', label: 'Capacity', align: 'right' },
          { key: 'hours', label: 'Open', render: (r) => (r.openTime ? `${r.openTime}–${r.closeTime}` : 'any time') },
          { key: 'readers', label: 'Readers', align: 'right' },
        ]} />
      </Grid>
      {can('academic.write') && <Grid item xs={12} lg={4}>
        <Paper variant="outlined" sx={{ p: 2 }}>
          <Typography fontWeight={600} sx={{ mb: 1 }}>New room</Typography>
          <Stack spacing={1.5}>
            <TextField size="small" label="Code" value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} />
            <TextField size="small" label="Name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
            <TextField select size="small" label="Type" value={f.roomType} onChange={(e) => setF({ ...f, roomType: e.target.value })}>
              {['classroom', 'lab', 'library', 'hall', 'other'].map((t) => <MenuItem key={t} value={t}>{t}</MenuItem>)}
            </TextField>
            <TextField size="small" label="Capacity" type="number" value={f.capacity} onChange={(e) => setF({ ...f, capacity: e.target.value })} />
            <Stack direction="row" spacing={1}>
              <TextField size="small" type="time" label="Opens" value={f.openTime} onChange={(e) => setF({ ...f, openTime: e.target.value })} InputLabelProps={{ shrink: true }} fullWidth />
              <TextField size="small" type="time" label="Closes" value={f.closeTime} onChange={(e) => setF({ ...f, closeTime: e.target.value })} InputLabelProps={{ shrink: true }} fullWidth />
            </Stack>
            <Typography variant="caption" color="text.secondary">Opening hours apply to entry taps; leave empty for no limit.</Typography>
            <Button variant="contained" onClick={add} disabled={!f.code || !f.name}>Add room</Button>
          </Stack>
        </Paper>
      </Grid>}
    </Grid>
  );
}

function CalendarTab() {
  const { can } = useAuth();
  const notify = useNotify();
  const holidays = useApi<{ id: number; date: string; name: string }[]>('/academic/holidays');
  const terms = useApi<{ id: number; name: string; startDate: string; endDate: string; academicYear: string }[]>('/academic/terms');
  const years = useApi<{ id: number; name: string; startDate: string; endDate: string; isCurrent: number }[]>('/academic/years');
  const [h, setH] = useState({ date: '', name: '' });
  const [t, setT] = useState({ name: '', startDate: '', endDate: '' });
  const call = async (fn: () => Promise<unknown>, msg: string, reload: () => Promise<void>) => {
    try { await fn(); notify(msg); void reload(); } catch (e) { notify((e as Error).message, 'error'); }
  };
  return (
    <Grid container spacing={2}>
      <Grid item xs={12} md={6}>
        <Typography fontWeight={600} sx={{ mb: 1 }}>Holidays</Typography>
        <DataTable rows={holidays.data} rowKey={(r) => r.id} columns={[
          { key: 'date', label: 'Date' }, { key: 'name', label: 'Name' },
          ...(can('academic.write') ? [{ key: 'x', label: '', align: 'right' as const, render: (r: { id: number }) =>
            <IconButton size="small" onClick={() => void call(() => api(`/academic/holidays/${r.id}`, { method: 'DELETE' }), 'Holiday removed', holidays.reload)}><DeleteIcon fontSize="small" /></IconButton> }] : []),
        ]} />
        {can('academic.write') && <Stack direction="row" spacing={1} sx={{ mt: 1.5 }}>
          <TextField size="small" type="date" label="Date" value={h.date} onChange={(e) => setH({ ...h, date: e.target.value })} InputLabelProps={{ shrink: true }} />
          <TextField size="small" label="Name" value={h.name} onChange={(e) => setH({ ...h, name: e.target.value })} sx={{ flexGrow: 1 }} />
          <Button variant="contained" disabled={!h.date || !h.name} onClick={() => void call(() => api('/academic/holidays', { method: 'POST', body: h }).then(() => setH({ date: '', name: '' })), 'Holiday added', holidays.reload)}>Add</Button>
        </Stack>}
      </Grid>
      <Grid item xs={12} md={6}>
        <Typography fontWeight={600} sx={{ mb: 1 }}>Academic years</Typography>
        <DataTable rows={years.data} rowKey={(r) => r.id} columns={[
          { key: 'name', label: 'Year' }, { key: 'startDate', label: 'Starts' }, { key: 'endDate', label: 'Ends' },
          { key: 'isCurrent', label: '', render: (r) => (r.isCurrent ? <StatusChip value="active" label="current" /> : '') },
        ]} />
        <Typography fontWeight={600} sx={{ mb: 1, mt: 2 }}>Terms (current year)</Typography>
        <DataTable rows={terms.data} rowKey={(r) => r.id} columns={[{ key: 'name', label: 'Term' }, { key: 'startDate', label: 'Starts' }, { key: 'endDate', label: 'Ends' }]} />
        {can('academic.write') && <Stack direction="row" spacing={1} sx={{ mt: 1.5 }}>
          <TextField size="small" label="Term" value={t.name} onChange={(e) => setT({ ...t, name: e.target.value })} sx={{ width: 110 }} />
          <TextField size="small" type="date" label="Starts" value={t.startDate} onChange={(e) => setT({ ...t, startDate: e.target.value })} InputLabelProps={{ shrink: true }} />
          <TextField size="small" type="date" label="Ends" value={t.endDate} onChange={(e) => setT({ ...t, endDate: e.target.value })} InputLabelProps={{ shrink: true }} />
          <Button variant="contained" disabled={!t.name || !t.startDate || !t.endDate} onClick={() => void call(() => api('/academic/terms', { method: 'POST', body: t }).then(() => setT({ name: '', startDate: '', endDate: '' })), 'Term added', terms.reload)}>Add</Button>
        </Stack>}
      </Grid>
    </Grid>
  );
}
