import React, { useState } from 'react';
import {
  Alert, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, Grid, MenuItem, Paper, Stack, Table, TableBody,
  TableCell, TableContainer, TableHead, TablePagination, TableRow, TextField, Typography,
} from '@mui/material';
import AddIcon from '@mui/icons-material/Add';
import { api } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { EmptyRow, ErrorBox, PageHeader, ReasonDialog, StatusChip, useNotify, type ReasonRequest } from '../components/common';
import { fmtDateTime, human } from '../lib/format';
import type { StudentRow } from './Students';

interface Card {
  id: number; credentialId: string; cardType: string; status: string; expiresAt: string | null; createdAt: string;
  studentId: number | null; admissionNo: string | null; studentName: string | null; assignedAt: string | null;
}
interface History {
  card: Card;
  assignments: { assignedAt: string; endedAt: string | null; endReason: string | null; admissionNo: string; studentName: string; assignedBy: string | null }[];
  statuses: { oldStatus: string | null; newStatus: string; reason: string | null; changedAt: string; changedBy: string | null }[];
  authentications: { occurredAt: string; gate: string; direction: string; result: string; reason: string }[];
}

const STATUSES = ['inventory', 'active', 'blocked', 'lost', 'revoked'];

export function CardsPage() {
  const { can } = useAuth();
  const notify = useNotify();
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(25);
  const [reason, setReason] = useState<ReasonRequest | null>(null);
  const [registerOpen, setRegisterOpen] = useState(false);
  const [assignCard, setAssignCard] = useState<Card | null>(null);
  const [historyId, setHistoryId] = useState<number | null>(null);
  const list = useApi<{ total: number; rows: Card[]; counts: Record<string, number> }>('/rfid/cards', {
    query: { q: q.trim() || undefined, status: status || undefined, page: page + 1, pageSize },
  });

  const act = (c: Card, title: string, path: string, extra: Record<string, unknown> = {}, danger = false, message?: string) => setReason({
    title: `${title}: ${c.credentialId}`, danger, message, confirmLabel: title,
    onConfirm: async (r) => { await api(path, { method: 'POST', body: { cardId: c.id, reason: r, ...extra } }); void list.reload(); },
  });

  return (
    <>
      <PageHeader title="RFID cards" subtitle="Secure 13.56 MHz credentials (DESFire EV2/EV3 class). Gates authorize on the credential ID, not the card UID."
        actions={can('cards.write') && <Button variant="contained" startIcon={<AddIcon />} onClick={() => setRegisterOpen(true)}>Register card</Button>} />
      <Stack direction="row" spacing={1} sx={{ mb: 2 }} flexWrap="wrap" useFlexGap>
        {STATUSES.map((s) => (
          <Chip key={s} label={`${s}: ${list.data?.counts[s] ?? 0}`} color={status === s ? 'primary' : 'default'}
            variant={status === s ? 'filled' : 'outlined'} onClick={() => { setStatus(status === s ? '' : s); setPage(0); }} />
        ))}
      </Stack>
      <TextField size="small" fullWidth label="Search credential ID, admission no. or name" value={q} onChange={(e) => { setQ(e.target.value); setPage(0); }} sx={{ mb: 2, bgcolor: 'background.paper' }} />
      <ErrorBox error={list.error} />
      <TableContainer component={Paper} variant="outlined">
        <Table size="small">
          <TableHead><TableRow>
            <TableCell>Credential ID</TableCell><TableCell>Type</TableCell><TableCell>Status</TableCell><TableCell>Expires</TableCell>
            <TableCell>Assigned to</TableCell><TableCell align="right">Actions</TableCell>
          </TableRow></TableHead>
          <TableBody>
            {(list.data?.rows || []).map((c) => (
              <TableRow key={c.id} hover>
                <TableCell sx={{ fontFamily: 'monospace' }}>{c.credentialId}</TableCell>
                <TableCell>{c.cardType}</TableCell>
                <TableCell><StatusChip value={c.status} /></TableCell>
                <TableCell>{c.expiresAt || '—'}</TableCell>
                <TableCell>{c.studentName ? `${c.studentName} (${c.admissionNo})` : '—'}</TableCell>
                <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                  <Button size="small" onClick={() => setHistoryId(c.id)}>History</Button>
                  {can('cards.write') && c.status === 'inventory' && <Button size="small" onClick={() => setAssignCard(c)}>Assign</Button>}
                  {can('cards.write') && c.status === 'active' && <>
                    <Button size="small" color="warning" onClick={() => act(c, 'Block', '/rfid/cards/block', { status: 'blocked' }, false, 'A blocked card is refused at every gate until unblocked.')}>Block</Button>
                    <Button size="small" color="error" onClick={() => act(c, 'Report lost', '/rfid/cards/block', { status: 'lost' }, true, 'Any later use of this card raises a critical security alert. Issue a replacement from the student record.')}>Lost</Button>
                  </>}
                  {can('cards.write') && c.status === 'blocked' && <Button size="small" onClick={() => act(c, 'Unblock', '/rfid/cards/unblock')}>Unblock</Button>}
                  {can('cards.write') && c.status !== 'revoked' && <Button size="small" color="error" onClick={() => act(c, 'Revoke', '/rfid/cards/revoke', {}, true, 'Revoking is permanent and ends the card assignment.')}>Revoke</Button>}
                </TableCell>
              </TableRow>
            ))}
            {list.data && list.data.rows.length === 0 && <EmptyRow cols={6} text="No cards match." />}
          </TableBody>
        </Table>
        <TablePagination component="div" count={list.data?.total || 0} page={page} rowsPerPage={pageSize} rowsPerPageOptions={[25, 50, 100]}
          onPageChange={(_e, p) => setPage(p)} onRowsPerPageChange={(e) => { setPageSize(Number(e.target.value)); setPage(0); }} />
      </TableContainer>
      <ReasonDialog req={reason} onClose={() => setReason(null)} />
      <RegisterDialog open={registerOpen} onClose={() => setRegisterOpen(false)} onSaved={() => { setRegisterOpen(false); notify('Card added to inventory'); void list.reload(); }} />
      <AssignDialog card={assignCard} onClose={() => setAssignCard(null)} onSaved={() => { setAssignCard(null); notify('Card assigned'); void list.reload(); }} />
      <HistoryDialog id={historyId} onClose={() => setHistoryId(null)} />
    </>
  );
}

function RegisterDialog({ open, onClose, onSaved }: { open: boolean; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ credentialId: '', uid: '', cardType: 'DESFire EV3', expiresAt: '' });
  const [err, setErr] = useState<string | null>(null);
  React.useEffect(() => { if (open) { setF({ credentialId: '', uid: '', cardType: 'DESFire EV3', expiresAt: '' }); setErr(null); } }, [open]);
  const save = async () => {
    try {
      await api('/rfid/cards', { method: 'POST', body: { credentialId: f.credentialId.trim(), uid: f.uid.trim() || undefined, cardType: f.cardType, expiresAt: f.expiresAt || undefined } });
      onSaved();
    } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="xs">
      <DialogTitle>Register card</DialogTitle>
      <DialogContent>
        {err && <Alert severity="error" sx={{ mb: 2 }}>{err}</Alert>}
        <TextField fullWidth label="Credential ID (from card encoding)" value={f.credentialId} onChange={(e) => setF({ ...f, credentialId: e.target.value })} sx={{ mt: 1, mb: 2 }} />
        <TextField fullWidth label="Card UID (optional, stored hashed)" value={f.uid} onChange={(e) => setF({ ...f, uid: e.target.value })} sx={{ mb: 2 }} />
        <TextField select fullWidth label="Card type" value={f.cardType} onChange={(e) => setF({ ...f, cardType: e.target.value })} sx={{ mb: 2 }}>
          {['DESFire EV3', 'DESFire EV2'].map((t) => <MenuItem key={t} value={t}>{t}</MenuItem>)}
        </TextField>
        <TextField fullWidth type="date" label="Expires" InputLabelProps={{ shrink: true }} value={f.expiresAt} onChange={(e) => setF({ ...f, expiresAt: e.target.value })} />
      </DialogContent>
      <DialogActions><Button onClick={onClose}>Cancel</Button><Button variant="contained" onClick={save} disabled={f.credentialId.trim().length < 4}>Register</Button></DialogActions>
    </Dialog>
  );
}

function AssignDialog({ card, onClose, onSaved }: { card: Card | null; onClose: () => void; onSaved: () => void }) {
  const [q, setQ] = useState('');
  const [studentId, setStudentId] = useState<number | ''>('');
  const [err, setErr] = useState<string | null>(null);
  const students = useApi<{ rows: StudentRow[] }>(card && q.trim().length >= 2 ? '/students' : null, { query: { q: q.trim(), status: 'active', pageSize: 20 } });
  React.useEffect(() => { setQ(''); setStudentId(''); setErr(null); }, [card]);
  if (!card) return null;
  const save = async () => {
    try { await api('/rfid/cards/assign', { method: 'POST', body: { cardId: card.id, studentId } }); onSaved(); } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>Assign {card.credentialId}</DialogTitle>
      <DialogContent>
        {err && <Alert severity="error" sx={{ mb: 2 }}>{err}</Alert>}
        <TextField fullWidth autoFocus label="Find student (name or admission no.)" value={q} onChange={(e) => setQ(e.target.value)} sx={{ mt: 1, mb: 2 }} />
        <TextField select fullWidth label="Student" value={studentId} onChange={(e) => setStudentId(Number(e.target.value))}>
          {(students.data?.rows || []).map((s) => (
            <MenuItem key={s.id} value={s.id} disabled={!!s.cardId}>
              {s.firstName} {s.lastName} · {s.admissionNo} · {s.className || ''}{s.cardId ? ' · already has a card' : ''}
            </MenuItem>
          ))}
          {!students.data && <MenuItem disabled value="">Type at least 2 characters</MenuItem>}
        </TextField>
      </DialogContent>
      <DialogActions><Button onClick={onClose}>Cancel</Button><Button variant="contained" onClick={save} disabled={!studentId}>Assign</Button></DialogActions>
    </Dialog>
  );
}

function HistoryDialog({ id, onClose }: { id: number | null; onClose: () => void }) {
  const h = useApi<History>(id ? `/rfid/cards/${id}/history` : null);
  if (!id) return null;
  const d = h.data;
  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="md">
      <DialogTitle>Card history {d ? `· ${d.card.credentialId}` : ''}</DialogTitle>
      <DialogContent>
        <ErrorBox error={h.error} />
        {d && (
          <Grid container spacing={3}>
            <Grid item xs={12} md={6}>
              <Typography variant="subtitle2" gutterBottom>Assignments</Typography>
              {d.assignments.length === 0 && <Typography variant="body2" color="text.secondary">Never assigned.</Typography>}
              {d.assignments.map((a, i) => (
                <Typography key={i} variant="body2" sx={{ mb: 1 }}>
                  {a.studentName} ({a.admissionNo})<br />
                  <Typography component="span" variant="caption" color="text.secondary">
                    {fmtDateTime(a.assignedAt)} → {a.endedAt ? `${fmtDateTime(a.endedAt)} (${a.endReason})` : 'current'}{a.assignedBy ? ` · by ${a.assignedBy}` : ''}
                  </Typography>
                </Typography>
              ))}
              <Typography variant="subtitle2" gutterBottom sx={{ mt: 2 }}>Status changes</Typography>
              {d.statuses.map((s, i) => (
                <Typography key={i} variant="caption" display="block" color="text.secondary">
                  {fmtDateTime(s.changedAt)} · {s.oldStatus || 'new'} → {s.newStatus}{s.reason ? ` · ${s.reason}` : ''}{s.changedBy ? ` · ${s.changedBy}` : ''}
                </Typography>
              ))}
            </Grid>
            <Grid item xs={12} md={6}>
              <Typography variant="subtitle2" gutterBottom>Recent authentications</Typography>
              <Table size="small">
                <TableBody>
                  {d.authentications.map((a, i) => (
                    <TableRow key={i}>
                      <TableCell>{fmtDateTime(a.occurredAt)}</TableCell><TableCell>{a.gate}</TableCell><TableCell>{a.direction}</TableCell>
                      <TableCell><StatusChip value={a.result} label={a.reason === 'ok' ? a.result : human(a.reason)} /></TableCell>
                    </TableRow>
                  ))}
                  {d.authentications.length === 0 && <EmptyRow cols={4} text="Never used at a gate." />}
                </TableBody>
              </Table>
            </Grid>
          </Grid>
        )}
      </DialogContent>
      <DialogActions><Button onClick={onClose}>Close</Button></DialogActions>
    </Dialog>
  );
}
