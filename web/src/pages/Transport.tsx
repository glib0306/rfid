import React, { useState } from 'react';
import { Button, Grid, MenuItem, Paper, Stack, Tab, Tabs, TextField, Typography } from '@mui/material';
import { api } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { ErrorBox, PageHeader, StatCard, StatusChip, useNotify } from '../components/common';
import { DataTable, StudentPicker } from '../components/DataTable';
import { fmtDateTime, fmtTime, human } from '../lib/format';
import type { StudentRow } from './Students';

interface Bus { id: number; code: string; plateNo: string | null; capacity: number; isActive: number; driver: string | null; driverId: number | null; route: string | null; routeId: number | null; assigned: number; readersOnline: number; onBoard: number }
interface Rider { studentId: number; admissionNo: string; name: string; className: string | null; stop: string | null; lastEvent: string | null }
interface BusEvent { id: number; occurredAt: string; bus: string; eventType: string; trip: string; result: string; reason: string; who: string; admissionNo: string | null }

export function TransportPage() {
  const [tab, setTab] = useState(0);
  return (
    <>
      <PageHeader title="Transport" subtitle="Bus readers record boarding and alighting. A child is never refused boarding; problems are flagged instead." />
      <Tabs value={tab} onChange={(_e, v) => setTab(v)} sx={{ mb: 2 }}><Tab label="Buses" /><Tab label="Boarding log" /><Tab label="Drivers & routes" /></Tabs>
      {tab === 0 && <Buses />}
      {tab === 1 && <Log />}
      {tab === 2 && <DriversRoutes />}
    </>
  );
}

function Buses() {
  const { can } = useAuth();
  const notify = useNotify();
  const buses = useApi<Bus[]>('/transport/buses', { refreshMs: 30_000, liveEvents: ['bus.event'] });
  const [sel, setSel] = useState<number | null>(null);
  const riders = useApi<Rider[]>(sel ? `/transport/buses/${sel}/students` : null, { liveEvents: ['bus.event'] });
  const [student, setStudent] = useState<StudentRow | null>(null);
  const [stop, setStop] = useState('');
  const onBoard = (buses.data || []).reduce((a, b) => a + b.onBoard, 0);
  const assign = async (studentId: number, busId: number | null) => {
    try {
      await api('/transport/assignments', { method: 'POST', body: { studentId, busId, stopName: stop || undefined } });
      notify(busId ? 'Student assigned' : 'Student removed from bus'); setStudent(null); setStop(''); void riders.reload(); void buses.reload();
    } catch (e) { notify((e as Error).message, 'error'); }
  };
  return (
    <>
      <Grid container spacing={2} sx={{ mb: 2 }}>
        <Grid item xs={6} md={3}><StatCard label="Students on buses now" value={onBoard} /></Grid>
        <Grid item xs={6} md={3}><StatCard label="Buses" value={(buses.data || []).filter((b) => b.isActive).length} hint={`${(buses.data || []).filter((b) => b.readersOnline > 0).length} with reader online`} /></Grid>
      </Grid>
      <ErrorBox error={buses.error} />
      <DataTable rows={buses.data} rowKey={(r) => r.id} onRowClick={(b) => setSel(b.id)} selected={(b) => b.id === sel} columns={[
        { key: 'code', label: 'Bus' }, { key: 'plateNo', label: 'Plate' }, { key: 'route', label: 'Route' }, { key: 'driver', label: 'Driver' },
        { key: 'assigned', label: 'Assigned', align: 'right', render: (b) => `${b.assigned}/${b.capacity}` },
        { key: 'onBoard', label: 'On board', align: 'right' },
        { key: 'readersOnline', label: 'Reader', render: (b) => <StatusChip value={b.readersOnline ? 'online' : 'offline'} /> },
      ]} />
      {sel && (
        <Grid container spacing={2} sx={{ mt: 1 }}>
          <Grid item xs={12} lg={can('transport.write') ? 8 : 12}>
            <Typography fontWeight={600} sx={{ mb: 1 }}>Students on {(buses.data || []).find((b) => b.id === sel)?.code}</Typography>
            <DataTable rows={riders.data} rowKey={(r) => r.studentId} maxHeight={480} columns={[
              { key: 'name', label: 'Student', render: (r) => `${r.name} (${r.admissionNo})` }, { key: 'className', label: 'Class' }, { key: 'stop', label: 'Stop' },
              { key: 'lastEvent', label: 'Today', render: (r) => {
                if (!r.lastEvent) return '—';
                const [type, at] = r.lastEvent.split('|');
                return <><StatusChip value={type === 'board' ? 'in' : 'out'} label={type === 'board' ? 'on board' : 'got off'} /> {fmtTime(at.replace(' ', 'T'))}</>;
              } },
              ...(can('transport.write') ? [{ key: 'x', label: '', align: 'right' as const, render: (r: Rider) => <Button size="small" color="error" onClick={() => void assign(r.studentId, null)}>Remove</Button> }] : []),
            ]} />
          </Grid>
          {can('transport.write') && <Grid item xs={12} lg={4}>
            <Paper variant="outlined" sx={{ p: 2 }}>
              <Typography fontWeight={600} sx={{ mb: 1 }}>Assign a student to this bus</Typography>
              <Stack spacing={1.5}>
                <StudentPicker value={student} onChange={setStudent} />
                <TextField size="small" label="Stop" value={stop} onChange={(e) => setStop(e.target.value)} />
                <Button variant="contained" disabled={!student} onClick={() => student && void assign(student.id, sel)}>Assign</Button>
              </Stack>
            </Paper>
          </Grid>}
        </Grid>
      )}
    </>
  );
}

function Log() {
  const buses = useApi<Bus[]>('/transport/buses');
  const [busId, setBusId] = useState('');
  const ev = useApi<BusEvent[]>('/transport/events', { query: { busId: busId || undefined, limit: 300 }, liveEvents: ['bus.event'] });
  return (
    <>
      <TextField select size="small" label="Bus" value={busId} onChange={(e) => setBusId(e.target.value)} sx={{ mb: 2, minWidth: 160 }}>
        <MenuItem value="">All buses</MenuItem>{(buses.data || []).map((b) => <MenuItem key={b.id} value={b.id}>{b.code}</MenuItem>)}
      </TextField>
      <ErrorBox error={ev.error} />
      <DataTable rows={ev.data} rowKey={(r) => r.id} maxHeight={640} columns={[
        { key: 'occurredAt', label: 'Time', render: (r) => fmtDateTime(r.occurredAt) }, { key: 'bus', label: 'Bus' },
        { key: 'who', label: 'Student / card', render: (r) => `${r.who}${r.admissionNo ? ` (${r.admissionNo})` : ''}` },
        { key: 'eventType', label: 'Event', render: (r) => <StatusChip value={r.eventType === 'board' ? 'in' : 'out'} label={r.eventType} /> },
        { key: 'trip', label: 'Trip' },
        { key: 'result', label: 'Result', render: (r) => <><StatusChip value={r.result} /> {r.reason !== 'ok' && <Typography variant="caption">{human(r.reason)}</Typography>}</> },
      ]} />
    </>
  );
}

function DriversRoutes() {
  const { can } = useAuth();
  const notify = useNotify();
  const drivers = useApi<{ id: number; fullName: string; phone: string | null; licenseNo: string | null }[]>('/transport/drivers');
  const routes = useApi<{ id: number; code: string; name: string; stops: string | null }[]>('/transport/routes');
  const [d, setD] = useState({ fullName: '', phone: '', licenseNo: '' });
  const [r, setR] = useState({ code: '', name: '', stops: '' });
  const post = async (path: string, body: Record<string, string>, done: () => void, reload: () => Promise<void>) => {
    try { await api(path, { method: 'POST', body: Object.fromEntries(Object.entries(body).filter(([, v]) => v)) }); notify('Saved'); done(); void reload(); }
    catch (e) { notify((e as Error).message, 'error'); }
  };
  return (
    <Grid container spacing={2}>
      <Grid item xs={12} md={6}>
        <Typography fontWeight={600} sx={{ mb: 1 }}>Drivers</Typography>
        <DataTable rows={drivers.data} rowKey={(x) => x.id} columns={[{ key: 'fullName', label: 'Name' }, { key: 'phone', label: 'Phone' }, { key: 'licenseNo', label: 'Licence' }]} />
        {can('transport.write') && <Stack direction="row" spacing={1} sx={{ mt: 1.5 }}>
          <TextField size="small" label="Name" value={d.fullName} onChange={(e) => setD({ ...d, fullName: e.target.value })} />
          <TextField size="small" label="Phone" value={d.phone} onChange={(e) => setD({ ...d, phone: e.target.value })} />
          <TextField size="small" label="Licence" value={d.licenseNo} onChange={(e) => setD({ ...d, licenseNo: e.target.value })} />
          <Button variant="contained" disabled={!d.fullName} onClick={() => void post('/transport/drivers', d, () => setD({ fullName: '', phone: '', licenseNo: '' }), drivers.reload)}>Add</Button>
        </Stack>}
      </Grid>
      <Grid item xs={12} md={6}>
        <Typography fontWeight={600} sx={{ mb: 1 }}>Routes</Typography>
        <DataTable rows={routes.data} rowKey={(x) => x.id} columns={[{ key: 'code', label: 'Code' }, { key: 'name', label: 'Name' }, { key: 'stops', label: 'Stops' }]} />
        {can('transport.write') && <Stack direction="row" spacing={1} sx={{ mt: 1.5 }}>
          <TextField size="small" label="Code" value={r.code} onChange={(e) => setR({ ...r, code: e.target.value })} sx={{ width: 100 }} />
          <TextField size="small" label="Name" value={r.name} onChange={(e) => setR({ ...r, name: e.target.value })} />
          <TextField size="small" label="Stops (comma separated)" value={r.stops} onChange={(e) => setR({ ...r, stops: e.target.value })} sx={{ flexGrow: 1 }} />
          <Button variant="contained" disabled={!r.code || !r.name} onClick={() => void post('/transport/routes', r, () => setR({ code: '', name: '', stops: '' }), routes.reload)}>Add</Button>
        </Stack>}
      </Grid>
    </Grid>
  );
}
