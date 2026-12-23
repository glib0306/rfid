import React, { useState } from 'react';
import { MenuItem, Paper, Stack, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, TextField, Tooltip } from '@mui/material';
import { useApi } from '../lib/hooks';
import { EmptyRow, ErrorBox, PageHeader } from '../components/common';
import { fmtDateTime } from '../lib/format';

interface Row { id: number; createdAt: string; action: string; entity: string | null; entityId: string | null; details: string | null; ip: string | null; username: string | null; device: string | null }

const ACTIONS = ['', 'auth.', 'student.', 'card.', 'attendance.', 'gate.', 'alert.', 'incident.', 'emergency.', 'settings.', 'user.', 'report.', 'device.'];

export function AuditPage() {
  const [action, setAction] = useState('');
  const [limit, setLimit] = useState(200);
  const rows = useApi<Row[]>('/audit', { query: { action: action || undefined, limit } });
  return (
    <>
      <PageHeader title="Audit log" subtitle="Append-only record of sign-ins, record changes, card actions, overrides, exports and settings changes." />
      <Paper variant="outlined" sx={{ p: 2, mb: 2 }}>
        <Stack direction="row" spacing={2}>
          <TextField select size="small" label="Action" value={action} onChange={(e) => setAction(e.target.value)} sx={{ minWidth: 200 }}>
            {ACTIONS.map((a) => <MenuItem key={a} value={a}>{a ? a.replace('.', '') : 'All actions'}</MenuItem>)}
          </TextField>
          <TextField select size="small" label="Rows" value={limit} onChange={(e) => setLimit(Number(e.target.value))} sx={{ width: 120 }}>
            {[100, 200, 500, 1000].map((n) => <MenuItem key={n} value={n}>{n}</MenuItem>)}
          </TextField>
        </Stack>
      </Paper>
      <ErrorBox error={rows.error} />
      <TableContainer component={Paper} variant="outlined">
        <Table size="small">
          <TableHead><TableRow><TableCell>Time</TableCell><TableCell>Who</TableCell><TableCell>Action</TableCell><TableCell>Record</TableCell><TableCell>Details</TableCell><TableCell>IP</TableCell></TableRow></TableHead>
          <TableBody>
            {(rows.data || []).map((r) => (
              <TableRow key={r.id} hover>
                <TableCell sx={{ whiteSpace: 'nowrap' }}>{fmtDateTime(r.createdAt)}</TableCell>
                <TableCell>{r.username || (r.device ? `device ${r.device}` : 'system')}</TableCell>
                <TableCell>{r.action}</TableCell>
                <TableCell>{r.entity ? `${r.entity} ${r.entityId ?? ''}` : '—'}</TableCell>
                <TableCell sx={{ maxWidth: 380 }}>
                  {r.details ? <Tooltip title={<pre style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{pretty(r.details)}</pre>}>
                    <span style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: 'monospace', fontSize: 12 }}>{r.details}</span>
                  </Tooltip> : '—'}
                </TableCell>
                <TableCell>{r.ip || '—'}</TableCell>
              </TableRow>
            ))}
            {rows.data && rows.data.length === 0 && <EmptyRow cols={6} />}
          </TableBody>
        </Table>
      </TableContainer>
    </>
  );
}

function pretty(s: string) { try { return JSON.stringify(JSON.parse(s), null, 2); } catch { return s; } }
