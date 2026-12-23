import React, { useState } from 'react';
import {
  Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, Grid, MenuItem, Paper, Switch, Table, TableBody,
  TableCell, TableContainer, TableHead, TableRow, TextField, Typography,
} from '@mui/material';
import { api } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { EmptyRow, ErrorBox, PageHeader, StatusChip, useNotify } from '../components/common';
import { ago, fmtDateTime } from '../lib/format';

interface Device {
  id: number; code: string; type: string; gate: string | null; lane: number | null; direction: string | null; status: string;
  lastSeenAt: string | null; firmware: string | null; ipAddress: string | null; lastSyncAt: string | null; eventsReceived: number | null; duplicatesIgnored: number | null;
}
interface Gate {
  id: number; code: string; name: string; zone: string; openTime: string | null; closeTime: string | null; antiPassback: 'off' | 'soft' | 'hard';
  laneCapacityPerMin: number; isEnabled: number; lanes: number; devicesOnline: number; devicesTotal: number;
}

export function DevicesPage() {
  const { can } = useAuth();
  const [editGate, setEditGate] = useState<Gate | null>(null);
  const [overrideOpen, setOverrideOpen] = useState(false);
  const liveEvents = ['device.online', 'device.offline'];
  const devices = useApi<Device[]>('/access/devices/status', { refreshMs: 15_000, liveEvents });
  const gates = useApi<Gate[]>('/access/gates', { liveEvents });
  const online = (devices.data || []).filter((d) => d.status === 'online').length;

  return (
    <>
      <PageHeader title="Devices & gates" subtitle={devices.data ? `${online} of ${devices.data.length} devices online. A device is marked offline after 30 s without contact.` : undefined}
        actions={can('gate.control') && <Button variant="outlined" color="warning" onClick={() => setOverrideOpen(true)}>Record manual override</Button>} />
      <ErrorBox error={devices.error || gates.error} />
      <Typography variant="subtitle1" fontWeight={600} sx={{ mb: 1 }}>Gates</Typography>
      <TableContainer component={Paper} variant="outlined" sx={{ mb: 3 }}>
        <Table size="small">
          <TableHead><TableRow>
            <TableCell>Gate</TableCell><TableCell>Zone</TableCell><TableCell>Entry hours</TableCell><TableCell>Anti-passback</TableCell>
            <TableCell align="right">Lanes</TableCell><TableCell align="right">Capacity / lane</TableCell><TableCell>Devices</TableCell><TableCell>Enabled</TableCell>{can('devices.write') && <TableCell />}
          </TableRow></TableHead>
          <TableBody>
            {(gates.data || []).map((g) => (
              <TableRow key={g.id} hover>
                <TableCell>{g.name} <Typography component="span" variant="caption" color="text.secondary">{g.code}</Typography></TableCell>
                <TableCell>{g.zone}</TableCell>
                <TableCell>{g.openTime && g.closeTime ? `${g.openTime}–${g.closeTime}` : 'always'}</TableCell>
                <TableCell><StatusChip value={g.antiPassback === 'off' ? 'inventory' : g.antiPassback} label={g.antiPassback} /></TableCell>
                <TableCell align="right">{g.lanes}</TableCell>
                <TableCell align="right">{g.laneCapacityPerMin}/min</TableCell>
                <TableCell><StatusChip value={g.devicesOnline === g.devicesTotal ? 'online' : g.devicesOnline === 0 ? 'offline' : 'warning'} label={`${g.devicesOnline}/${g.devicesTotal} online`} /></TableCell>
                <TableCell>{g.isEnabled ? 'yes' : 'no'}</TableCell>
                {can('devices.write') && <TableCell align="right"><Button size="small" onClick={() => setEditGate(g)}>Edit</Button></TableCell>}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableContainer>
      <Typography variant="subtitle1" fontWeight={600} sx={{ mb: 1 }}>Devices</Typography>
      <TableContainer component={Paper} variant="outlined">
        <Table size="small">
          <TableHead><TableRow>
            <TableCell>Device</TableCell><TableCell>Type</TableCell><TableCell>Gate / lane</TableCell><TableCell>Status</TableCell><TableCell>Last seen</TableCell>
            <TableCell>Last sync</TableCell><TableCell align="right">Events</TableCell><TableCell align="right">Duplicates ignored</TableCell><TableCell>Firmware / IP</TableCell>
          </TableRow></TableHead>
          <TableBody>
            {(devices.data || []).map((d) => (
              <TableRow key={d.id} hover>
                <TableCell sx={{ fontFamily: 'monospace' }}>{d.code}</TableCell>
                <TableCell>{d.type}{d.direction && d.type === 'reader' ? ` (${d.direction})` : ''}</TableCell>
                <TableCell>{d.gate || '—'}{d.lane ? ` · L${d.lane}` : ''}</TableCell>
                <TableCell><StatusChip value={d.status} /></TableCell>
                <TableCell title={fmtDateTime(d.lastSeenAt)}>{ago(d.lastSeenAt)}</TableCell>
                <TableCell>{d.lastSyncAt ? ago(d.lastSyncAt) : '—'}</TableCell>
                <TableCell align="right">{d.eventsReceived ?? '—'}</TableCell>
                <TableCell align="right">{d.duplicatesIgnored ?? '—'}</TableCell>
                <TableCell>{d.firmware || '—'} · {d.ipAddress || '—'}</TableCell>
              </TableRow>
            ))}
            {devices.data && devices.data.length === 0 && <EmptyRow cols={9} text="No devices registered." />}
          </TableBody>
        </Table>
      </TableContainer>
      <GateDialog gate={editGate} onClose={() => setEditGate(null)} onSaved={() => { setEditGate(null); void gates.reload(); }} />
      <OverrideDialog open={overrideOpen} gates={gates.data || []} onClose={() => setOverrideOpen(false)} />
    </>
  );
}

function GateDialog({ gate, onClose, onSaved }: { gate: Gate | null; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState<Partial<Gate>>({});
  const [always, setAlways] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  React.useEffect(() => { if (gate) { setF(gate); setAlways(!gate.openTime); setErr(null); } }, [gate]);
  if (!gate) return null;
  const save = async () => {
    try {
      await api(`/access/gates/${gate.id}`, { method: 'PUT', body: {
        openTime: always ? null : f.openTime, closeTime: always ? null : f.closeTime, antiPassback: f.antiPassback,
        laneCapacityPerMin: Number(f.laneCapacityPerMin), isEnabled: !!f.isEnabled,
      } });
      onSaved();
    } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>Edit {gate.name}</DialogTitle>
      <DialogContent>
        {err && <Alert severity="error" sx={{ mb: 2 }}>{err}</Alert>}
        <FormControlLabel control={<Switch checked={always} onChange={(e) => setAlways(e.target.checked)} />} label="Entry allowed at any time" />
        {!always && (
          <Grid container spacing={2} sx={{ mb: 1 }}>
            <Grid item xs={6}><TextField fullWidth type="time" label="Entry opens" InputLabelProps={{ shrink: true }} value={f.openTime || ''} onChange={(e) => setF({ ...f, openTime: e.target.value })} /></Grid>
            <Grid item xs={6}><TextField fullWidth type="time" label="Entry closes" InputLabelProps={{ shrink: true }} value={f.closeTime || ''} onChange={(e) => setF({ ...f, closeTime: e.target.value })} /></Grid>
          </Grid>
        )}
        <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 2 }}>Exits are never refused because of the schedule.</Typography>
        <TextField select fullWidth label="Anti-passback" value={f.antiPassback || 'off'} onChange={(e) => setF({ ...f, antiPassback: e.target.value as Gate['antiPassback'] })} sx={{ mb: 2 }}
          helperText="Soft: allow and warn. Hard: refuse a second entry without an exit in between.">
          <MenuItem value="off">Off</MenuItem><MenuItem value="soft">Soft</MenuItem><MenuItem value="hard">Hard</MenuItem>
        </TextField>
        <TextField fullWidth type="number" label="Lane capacity (people per minute)" value={f.laneCapacityPerMin || ''} onChange={(e) => setF({ ...f, laneCapacityPerMin: Number(e.target.value) })} sx={{ mb: 2 }}
          helperText="Used to compute gate utilization and congestion levels." />
        <FormControlLabel control={<Switch checked={!!f.isEnabled} onChange={(e) => setF({ ...f, isEnabled: e.target.checked ? 1 : 0 })} />} label="Gate enabled for entry" />
      </DialogContent>
      <DialogActions><Button onClick={onClose}>Cancel</Button><Button variant="contained" onClick={save}>Save</Button></DialogActions>
    </Dialog>
  );
}

function OverrideDialog({ open, gates, onClose }: { open: boolean; gates: Gate[]; onClose: () => void }) {
  const notify = useNotify();
  const [f, setF] = useState({ gateId: 0, lane: 1, direction: 'in', reason: '' });
  const [err, setErr] = useState<string | null>(null);
  React.useEffect(() => { if (open) { setF({ gateId: gates[0]?.id || 0, lane: 1, direction: 'in', reason: '' }); setErr(null); } }, [open, gates]);
  const save = async () => {
    try {
      await api('/access/override', { method: 'POST', body: { gateId: f.gateId, lane: f.lane, direction: f.direction, reason: f.reason } });
      notify('Override recorded'); onClose();
    } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="xs">
      <DialogTitle>Record manual override</DialogTitle>
      <DialogContent>
        <Alert severity="info" sx={{ mb: 2 }}>Records a staff-authorized passage so it is not flagged as tailgating. It does not send a command to the gate.</Alert>
        {err && <Alert severity="error" sx={{ mb: 2 }}>{err}</Alert>}
        <TextField select fullWidth label="Gate" value={f.gateId} onChange={(e) => setF({ ...f, gateId: Number(e.target.value) })} sx={{ mb: 2 }}>
          {gates.map((g) => <MenuItem key={g.id} value={g.id}>{g.name}</MenuItem>)}
        </TextField>
        <Grid container spacing={2} sx={{ mb: 2 }}>
          <Grid item xs={6}><TextField select fullWidth label="Lane" value={f.lane} onChange={(e) => setF({ ...f, lane: Number(e.target.value) })}>
            {[1, 2].map((l) => <MenuItem key={l} value={l}>{l}</MenuItem>)}</TextField></Grid>
          <Grid item xs={6}><TextField select fullWidth label="Direction" value={f.direction} onChange={(e) => setF({ ...f, direction: e.target.value })}>
            <MenuItem value="in">Entry</MenuItem><MenuItem value="out">Exit</MenuItem></TextField></Grid>
        </Grid>
        <TextField fullWidth multiline minRows={2} label="Reason" value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} />
      </DialogContent>
      <DialogActions><Button onClick={onClose}>Cancel</Button><Button variant="contained" color="warning" onClick={save} disabled={!f.gateId || f.reason.trim().length < 5}>Record</Button></DialogActions>
    </Dialog>
  );
}
