import React, { useState } from 'react';
import { Alert, Box, Button, Card, CardContent, Chip, FormControlLabel, Grid, MenuItem, Stack, Switch, TextField, Typography } from '@mui/material';
import { api } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { ErrorBox, PageHeader, StatusChip, useNotify } from '../components/common';
import { DataTable } from '../components/DataTable';
import { fmtTime, today } from '../lib/format';

interface Session {
  id: number; classId: number; className: string; subject: string; startTime: string; endTime: string; room: string | null; teacher: string | null;
  enrolled: number; present: number; late: number; absent: number; excused: number;
}
interface RosterRow {
  studentId: number; admissionNo: string; name: string; status: string; source: string | null; markedAt: string | null; notes: string | null;
  campusStatus: string; campusIn: string | null; onCampus: 'in' | 'out' | null;
}

const MARKS = ['present', 'late', 'absent', 'excused'] as const;

/** Classroom / subject attendance (FR-ATT-004/005/013): card taps fill it in, teachers correct it. */
export function ClassroomPage() {
  const { can } = useAuth();
  const notify = useNotify();
  const [date, setDate] = useState(today());
  const [mine, setMine] = useState(true);
  const [sel, setSel] = useState<number | null>(null);
  const sessions = useApi<{ date: string; holiday: string | null; sessions: Session[] }>('/classroom/sessions',
    { query: { date, mine: mine ? '1' : undefined }, liveEvents: ['attendance.updated', 'room.event'] });
  const roster = useApi<{ session: Session; rows: RosterRow[] }>(sel ? `/classroom/sessions/${sel}/roster` : null,
    { query: { date }, liveEvents: ['attendance.updated', 'room.event', 'student.entry'] });
  const write = can('class_attendance.write');

  const mark = async (studentId: number, status: string) => {
    try { await api(`/classroom/sessions/${sel}/mark`, { method: 'POST', body: { date, studentId, status } }); void roster.reload(); void sessions.reload(); }
    catch (e) { notify((e as Error).message, 'error'); }
  };
  const bulk = async (status: 'present' | 'absent') => {
    try {
      const r = await api<{ marked: number }>(`/classroom/sessions/${sel}/bulk`, { method: 'POST', body: { date, status } });
      notify(`${r.marked} unmarked student(s) set to ${status}`); void roster.reload(); void sessions.reload();
    } catch (e) { notify((e as Error).message, 'error'); }
  };
  const list = sessions.data?.sessions || [];
  const current = list.find((s) => s.id === sel);

  return (
    <>
      <PageHeader title="Classroom attendance" subtitle="Room readers mark students present or late when they tap in during a lesson. A teacher's mark always overrides a tap."
        actions={<>
          <TextField size="small" type="date" label="Date" value={date} onChange={(e) => { setDate(e.target.value); setSel(null); }} InputLabelProps={{ shrink: true }} />
          <FormControlLabel control={<Switch checked={mine} onChange={(e) => setMine(e.target.checked)} />} label="My lessons" />
        </>} />
      {sessions.data?.holiday && <Alert severity="info" sx={{ mb: 2 }}>{date} is a holiday: {sessions.data.holiday}</Alert>}
      <ErrorBox error={sessions.error} />
      <Grid container spacing={2}>
        <Grid item xs={12} md={4}>
          <Stack spacing={1}>
            {list.map((s) => {
              const marked = s.present + s.late + s.absent + s.excused;
              return (
                <Card key={s.id} variant="outlined" sx={{ cursor: 'pointer', borderColor: sel === s.id ? 'primary.main' : undefined, borderWidth: sel === s.id ? 2 : 1 }} onClick={() => setSel(s.id)}>
                  <CardContent sx={{ py: 1.5, '&:last-child': { pb: 1.5 } }}>
                    <Stack direction="row" justifyContent="space-between">
                      <Typography fontWeight={600}>{s.startTime}–{s.endTime} · {s.subject}</Typography>
                      <Chip size="small" label={`${marked}/${s.enrolled}`} color={marked >= s.enrolled ? 'success' : 'default'} />
                    </Stack>
                    <Typography variant="body2" color="text.secondary">{s.className}{s.room ? ` · ${s.room}` : ''}{s.teacher ? ` · ${s.teacher}` : ''}</Typography>
                    {marked > 0 && <Typography variant="caption" color="text.secondary">present {s.present} · late {s.late} · absent {s.absent} · excused {s.excused}</Typography>}
                  </CardContent>
                </Card>
              );
            })}
            {!sessions.loading && !list.length && <Alert severity="info">No lessons on this day{mine ? ' for you. Turn off "My lessons" to see all.' : '.'}</Alert>}
          </Stack>
        </Grid>
        <Grid item xs={12} md={8}>
          {!sel && <Alert severity="info">Choose a lesson to see its class list.</Alert>}
          {sel && (
            <>
              <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 1.5 }} flexWrap="wrap" useFlexGap>
                <Typography variant="subtitle1" fontWeight={600} sx={{ flexGrow: 1 }}>{current ? `${current.className} · ${current.subject} ${current.startTime}` : ''}</Typography>
                {write && <Button size="small" variant="outlined" onClick={() => void bulk('present')}>Unmarked → present</Button>}
                {write && <Button size="small" variant="outlined" color="error" onClick={() => void bulk('absent')}>Unmarked → absent</Button>}
              </Stack>
              <ErrorBox error={roster.error} />
              <DataTable rows={roster.data?.rows} rowKey={(r) => r.studentId} maxHeight={620} columns={[
                { key: 'name', label: 'Student', render: (r) => <><Box component="span" fontWeight={500}>{r.name}</Box><Typography variant="caption" color="text.secondary" display="block">{r.admissionNo}</Typography></> },
                { key: 'campus', label: 'Campus', render: (r) => <><StatusChip value={r.campusStatus} /> {r.campusIn && <Typography variant="caption" color="text.secondary">in {fmtTime(r.campusIn)}</Typography>}</> },
                { key: 'status', label: 'Lesson', render: (r) => <><StatusChip value={r.status} />{r.source && <Typography variant="caption" color="text.secondary"> {r.source}</Typography>}</> },
                ...(write ? [{ key: 'mark', label: 'Mark', align: 'right' as const, render: (r: RosterRow) => (
                  <TextField select size="small" value={MARKS.includes(r.status as typeof MARKS[number]) ? r.status : ''} onChange={(e) => void mark(r.studentId, e.target.value)} sx={{ minWidth: 120 }}>
                    {MARKS.map((m) => <MenuItem key={m} value={m}>{m}</MenuItem>)}
                  </TextField>) }] : []),
              ]} />
            </>
          )}
        </Grid>
      </Grid>
    </>
  );
}
