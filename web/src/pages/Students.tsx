import React, { useState } from 'react';
import {
  Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Divider, Drawer, Grid, IconButton, MenuItem, Paper,
  Stack, Tab, Table, TableBody, TableCell, TableContainer, TableHead, TablePagination, TableRow, Tabs, TextField, Typography,
  FormControlLabel, Checkbox,
} from '@mui/material';
import CloseIcon from '@mui/icons-material/Close';
import AddIcon from '@mui/icons-material/Add';
import { api } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { EmptyRow, ErrorBox, PageHeader, ReasonDialog, StatusChip, useNotify, type ReasonRequest } from '../components/common';
import { fmtDateTime, fmtTime, human } from '../lib/format';

export interface StudentRow {
  id: number; admissionNo: string; firstName: string; lastName: string; dateOfBirth: string | null; gender: string | null;
  status: string; classId: number | null; className: string | null; cardId: number | null; credentialId: string | null;
  cardStatus: string | null; presence: 'in' | 'out' | null; presenceAt: string | null;
}
interface ClassRow { id: number; name: string; students: number }
interface Detail extends StudentRow {
  guardians: { id: number; fullName: string; phone: string | null; email: string | null; relationship: string; isEmergencyContact: number }[];
  history: { changeType: string; details: string | null; changedAt: string; changedBy: string | null }[];
}
interface CardRow { id: number; credentialId: string; cardType: string; expiresAt: string | null }

const STATUSES = ['active', 'suspended', 'transferred', 'graduated', 'withdrawn'];

export function StudentsPage() {
  const { can } = useAuth();
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('active');
  const [classId, setClassId] = useState<number | ''>('');
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(25);
  const [editing, setEditing] = useState<Partial<StudentRow> | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const classes = useApi<ClassRow[]>('/academic/classes');
  const list = useApi<{ total: number; rows: StudentRow[] }>('/students', {
    query: { q: q.trim() || undefined, status: status || undefined, classId: classId || undefined, page: page + 1, pageSize },
  });

  return (
    <>
      <PageHeader title="Students" subtitle={list.data ? `${list.data.total} matching` : undefined}
        actions={can('students.write') && <Button variant="contained" startIcon={<AddIcon />} onClick={() => setEditing({})}>Register student</Button>} />
      <Paper variant="outlined" sx={{ p: 2, mb: 2 }}>
        <Stack direction={{ xs: 'column', md: 'row' }} spacing={2}>
          <TextField size="small" label="Search name, admission no. or card" value={q} onChange={(e) => { setQ(e.target.value); setPage(0); }} sx={{ flex: 1 }} />
          <TextField select size="small" label="Status" value={status} onChange={(e) => { setStatus(e.target.value); setPage(0); }} sx={{ minWidth: 160 }}>
            <MenuItem value="">All</MenuItem>
            {STATUSES.map((s) => <MenuItem key={s} value={s}>{s}</MenuItem>)}
          </TextField>
          <TextField select size="small" label="Class" value={classId} onChange={(e) => { setClassId(e.target.value === '' ? '' : Number(e.target.value)); setPage(0); }} sx={{ minWidth: 160 }}>
            <MenuItem value="">All classes</MenuItem>
            {(classes.data || []).map((c) => <MenuItem key={c.id} value={c.id}>{c.name} ({c.students})</MenuItem>)}
          </TextField>
        </Stack>
      </Paper>
      <ErrorBox error={list.error} />
      <TableContainer component={Paper} variant="outlined">
        <Table size="small">
          <TableHead><TableRow>
            <TableCell>Admission no.</TableCell><TableCell>Name</TableCell><TableCell>Class</TableCell><TableCell>Status</TableCell>
            <TableCell>Card</TableCell><TableCell>Today</TableCell>
          </TableRow></TableHead>
          <TableBody>
            {(list.data?.rows || []).map((s) => (
              <TableRow key={s.id} hover sx={{ cursor: 'pointer' }} onClick={() => setSelected(s.id)}>
                <TableCell>{s.admissionNo}</TableCell>
                <TableCell>{s.firstName} {s.lastName}</TableCell>
                <TableCell>{s.className || '—'}</TableCell>
                <TableCell><StatusChip value={s.status} /></TableCell>
                <TableCell>{s.cardStatus ? <StatusChip value={s.cardStatus} label={`${s.cardStatus} · ${s.credentialId}`} /> : <Typography variant="caption" color="error">no card</Typography>}</TableCell>
                <TableCell>{s.presence ? <StatusChip value={s.presence} label={`${s.presence === 'in' ? 'on campus' : 'left'} ${fmtTime(s.presenceAt)}`} /> : '—'}</TableCell>
              </TableRow>
            ))}
            {list.data && list.data.rows.length === 0 && <EmptyRow cols={6} text="No students match." />}
          </TableBody>
        </Table>
        <TablePagination component="div" count={list.data?.total || 0} page={page} rowsPerPage={pageSize} rowsPerPageOptions={[25, 50, 100]}
          onPageChange={(_e, p) => setPage(p)} onRowsPerPageChange={(e) => { setPageSize(Number(e.target.value)); setPage(0); }} />
      </TableContainer>
      <StudentDialog student={editing} classes={classes.data || []} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void list.reload(); }} />
      <StudentDrawer id={selected} classes={classes.data || []} onClose={() => setSelected(null)} onChanged={() => void list.reload()} />
    </>
  );
}

function StudentDialog({ student, classes, onClose, onSaved }: { student: Partial<StudentRow> | null; classes: ClassRow[]; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState<Partial<StudentRow>>({});
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const notify = useNotify();
  React.useEffect(() => { setF(student || {}); setErr(null); }, [student]);
  if (!student) return null;
  const isNew = !student.id;
  const set = (k: keyof StudentRow) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });
  const save = async () => {
    setBusy(true); setErr(null);
    const body = { admissionNo: f.admissionNo, firstName: f.firstName, lastName: f.lastName, dateOfBirth: f.dateOfBirth || null,
      gender: f.gender || null, classId: f.classId ? Number(f.classId) : null };
    try {
      if (isNew) await api('/students', { method: 'POST', body }); else await api(`/students/${student.id}`, { method: 'PUT', body });
      notify(isNew ? 'Student registered' : 'Student updated');
      onSaved();
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>{isNew ? 'Register student' : 'Edit student'}</DialogTitle>
      <DialogContent>
        {err && <Alert severity="error" sx={{ mb: 2 }}>{err}</Alert>}
        <Grid container spacing={2} sx={{ mt: 0 }}>
          <Grid item xs={12} sm={6}><TextField fullWidth required label="Admission number" value={f.admissionNo || ''} onChange={set('admissionNo')} /></Grid>
          <Grid item xs={12} sm={6}>
            <TextField select fullWidth label="Class" value={f.classId || ''} onChange={set('classId')}>
              <MenuItem value="">None</MenuItem>
              {classes.map((c) => <MenuItem key={c.id} value={c.id}>{c.name}</MenuItem>)}
            </TextField>
          </Grid>
          <Grid item xs={12} sm={6}><TextField fullWidth required label="First name" value={f.firstName || ''} onChange={set('firstName')} /></Grid>
          <Grid item xs={12} sm={6}><TextField fullWidth required label="Last name" value={f.lastName || ''} onChange={set('lastName')} /></Grid>
          <Grid item xs={12} sm={6}><TextField fullWidth type="date" label="Date of birth" InputLabelProps={{ shrink: true }} value={f.dateOfBirth || ''} onChange={set('dateOfBirth')} /></Grid>
          <Grid item xs={12} sm={6}>
            <TextField select fullWidth label="Gender" value={f.gender || ''} onChange={set('gender')}>
              <MenuItem value="">Not recorded</MenuItem><MenuItem value="female">Female</MenuItem><MenuItem value="male">Male</MenuItem>
            </TextField>
          </Grid>
        </Grid>
        {!isNew && f.classId !== student.classId && <Alert severity="info" sx={{ mt: 2 }}>Changing the class records a transfer in the student's history.</Alert>}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="contained" onClick={save} disabled={busy || !f.admissionNo || !f.firstName || !f.lastName}>Save</Button>
      </DialogActions>
    </Dialog>
  );
}

function StudentDrawer({ id, classes, onClose, onChanged }: { id: number | null; classes: ClassRow[]; onClose: () => void; onChanged: () => void }) {
  const { can } = useAuth();
  const [tab, setTab] = useState(0);
  const [reason, setReason] = useState<ReasonRequest | null>(null);
  const [editing, setEditing] = useState<Partial<StudentRow> | null>(null);
  const [guardianOpen, setGuardianOpen] = useState(false);
  const [cardPick, setCardPick] = useState<'assign' | 'replace' | null>(null);
  const detail = useApi<Detail>(id ? `/students/${id}` : null);
  const attendance = useApi<{ id: number; date: string; status: string; firstIn: string | null; lastOut: string | null; earlyDeparture: number; source: string }[]>(
    id && tab === 1 ? `/students/${id}/attendance` : null);
  const movements = useApi<{ id: number; occurredAt: string; direction: string; result: string; reason: string; gate: string; lane: number; passageConfirmed: number; decidedOffline: number; isOverride: number }[]>(
    id && tab === 2 && can('movement.read') ? `/students/${id}/movements` : null);
  const d = detail.data;
  const changed = () => { void detail.reload(); onChanged(); };

  return (
    <Drawer anchor="right" open={!!id} onClose={onClose} PaperProps={{ sx: { width: { xs: '100%', md: 640 } } }}>
      <Box sx={{ p: 3 }}>
        <Stack direction="row" justifyContent="space-between" alignItems="flex-start">
          <Box>
            <Typography variant="h6">{d ? `${d.firstName} ${d.lastName}` : 'Loading…'}</Typography>
            {d && <Typography variant="body2" color="text.secondary">{d.admissionNo} · {d.className || 'no class'} · born {d.dateOfBirth || '—'}</Typography>}
          </Box>
          <IconButton onClick={onClose}><CloseIcon /></IconButton>
        </Stack>
        <ErrorBox error={detail.error} />
        {d && (
          <>
            <Stack direction="row" spacing={1} sx={{ my: 2 }} flexWrap="wrap" useFlexGap>
              <StatusChip value={d.status} />
              {d.presence && <StatusChip value={d.presence} label={`${d.presence === 'in' ? 'on campus since' : 'left at'} ${fmtTime(d.presenceAt)}`} />}
            </Stack>
            {can('students.write') && (
              <Stack direction="row" spacing={1} sx={{ mb: 2 }} flexWrap="wrap" useFlexGap>
                <Button size="small" variant="outlined" onClick={() => setEditing(d)}>Edit</Button>
                <Button size="small" variant="outlined" onClick={() => setReason({
                  title: 'Change student status', optionLabel: 'New status',
                  message: 'Transferred, graduated and withdrawn students lose their enrollment and their card is revoked.',
                  options: STATUSES.filter((s) => s !== d.status).map((s) => ({ label: s, value: s })),
                  onConfirm: async (r, s) => { await api(`/students/${d.id}/status`, { method: 'POST', body: { status: s, reason: r } }); changed(); },
                })}>Change status</Button>
                <Button size="small" variant="outlined" onClick={() => setGuardianOpen(true)}>Add guardian</Button>
              </Stack>
            )}
            <Paper variant="outlined" sx={{ p: 2, mb: 2 }}>
              <Typography variant="subtitle2" gutterBottom>RFID card</Typography>
              {d.cardId ? (
                <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
                  <Typography variant="body2" fontFamily="monospace">{d.credentialId}</Typography>
                  <StatusChip value={d.cardStatus} />
                  {can('cards.write') && <Button size="small" onClick={() => setCardPick('replace')}>Replace card</Button>}
                </Stack>
              ) : (
                <Stack direction="row" spacing={1} alignItems="center">
                  <Typography variant="body2" color="text.secondary">No active card.</Typography>
                  {can('cards.write') && d.status === 'active' && <Button size="small" variant="contained" onClick={() => setCardPick('assign')}>Issue card</Button>}
                </Stack>
              )}
            </Paper>
            <Tabs value={tab} onChange={(_e, v) => setTab(v)} sx={{ mb: 1 }}>
              <Tab label="Guardians & history" value={0} /><Tab label="Attendance" value={1} />{can('movement.read') && <Tab label="Movements" value={2} />}
            </Tabs>
            {tab === 0 && (
              <>
                {d.guardians.length === 0 && <Typography variant="body2" color="text.secondary" sx={{ my: 1 }}>No guardians recorded.</Typography>}
                {d.guardians.map((g) => (
                  <Box key={g.id} sx={{ mb: 1 }}>
                    <Typography variant="body2" fontWeight={600}>{g.fullName} · {g.relationship}{g.isEmergencyContact ? ' · emergency contact' : ''}</Typography>
                    <Typography variant="caption" color="text.secondary">{[g.phone, g.email].filter(Boolean).join(' · ') || 'no contact details'}</Typography>
                  </Box>
                ))}
                <Divider sx={{ my: 2 }} />
                <Typography variant="subtitle2" gutterBottom>Record history</Typography>
                {d.history.map((h, i) => (
                  <Typography key={i} variant="caption" display="block" color="text.secondary">
                    {fmtDateTime(h.changedAt)} · {human(h.changeType)}{h.changedBy ? ` by ${h.changedBy}` : ''}
                  </Typography>
                ))}
              </>
            )}
            {tab === 1 && (
              <Table size="small">
                <TableHead><TableRow><TableCell>Date</TableCell><TableCell>Status</TableCell><TableCell>In</TableCell><TableCell>Out</TableCell><TableCell>Source</TableCell></TableRow></TableHead>
                <TableBody>
                  {(attendance.data || []).map((a) => (
                    <TableRow key={a.id}><TableCell>{a.date}</TableCell><TableCell><StatusChip value={a.status} /></TableCell>
                      <TableCell>{fmtTime(a.firstIn)}</TableCell><TableCell>{fmtTime(a.lastOut)}{a.earlyDeparture ? ' (early)' : ''}</TableCell><TableCell>{a.source}</TableCell></TableRow>
                  ))}
                  {attendance.data && attendance.data.length === 0 && <EmptyRow cols={5} />}
                </TableBody>
              </Table>
            )}
            {tab === 2 && (
              <>
                <Typography variant="caption" color="text.secondary">Viewing movement history is recorded in the audit log.</Typography>
                <Table size="small">
                  <TableHead><TableRow><TableCell>Time</TableCell><TableCell>Gate</TableCell><TableCell>Dir.</TableCell><TableCell>Decision</TableCell><TableCell>Passed</TableCell></TableRow></TableHead>
                  <TableBody>
                    {(movements.data || []).map((m) => (
                      <TableRow key={m.id}>
                        <TableCell>{fmtDateTime(m.occurredAt)}</TableCell><TableCell>{m.gate} L{m.lane}</TableCell><TableCell>{m.direction}</TableCell>
                        <TableCell><StatusChip value={m.result} label={`${m.result}${m.reason !== 'ok' ? ` · ${human(m.reason)}` : ''}${m.decidedOffline ? ' · offline' : ''}`} /></TableCell>
                        <TableCell>{m.result === 'granted' ? (m.passageConfirmed ? 'confirmed' : 'not confirmed') : '—'}</TableCell>
                      </TableRow>
                    ))}
                    {movements.data && movements.data.length === 0 && <EmptyRow cols={5} />}
                  </TableBody>
                </Table>
              </>
            )}
          </>
        )}
      </Box>
      <ReasonDialog req={reason} onClose={() => setReason(null)} />
      <StudentDialog student={editing} classes={classes} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); changed(); }} />
      {d && <GuardianDialog open={guardianOpen} studentId={d.id} onClose={() => setGuardianOpen(false)} onSaved={() => { setGuardianOpen(false); changed(); }} />}
      {d && <CardPicker mode={cardPick} studentId={d.id} onClose={() => setCardPick(null)} onDone={() => { setCardPick(null); changed(); }} />}
    </Drawer>
  );
}

function GuardianDialog({ open, studentId, onClose, onSaved }: { open: boolean; studentId: number; onClose: () => void; onSaved: () => void }) {
  const [f, setF] = useState({ fullName: '', relationship: '', phone: '', email: '', isEmergencyContact: false });
  const [err, setErr] = useState<string | null>(null);
  React.useEffect(() => { if (open) { setF({ fullName: '', relationship: '', phone: '', email: '', isEmergencyContact: false }); setErr(null); } }, [open]);
  const save = async () => {
    try {
      await api(`/students/${studentId}/guardians`, { method: 'POST', body: { ...f, phone: f.phone || undefined, email: f.email || undefined } });
      onSaved();
    } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="xs">
      <DialogTitle>Add guardian</DialogTitle>
      <DialogContent>
        {err && <Alert severity="error" sx={{ mb: 2 }}>{err}</Alert>}
        <TextField fullWidth label="Full name" value={f.fullName} onChange={(e) => setF({ ...f, fullName: e.target.value })} sx={{ mt: 1, mb: 2 }} />
        <TextField fullWidth label="Relationship" placeholder="mother, father, guardian…" value={f.relationship} onChange={(e) => setF({ ...f, relationship: e.target.value })} sx={{ mb: 2 }} />
        <TextField fullWidth label="Phone" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} sx={{ mb: 2 }} />
        <TextField fullWidth label="Email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
        <FormControlLabel control={<Checkbox checked={f.isEmergencyContact} onChange={(e) => setF({ ...f, isEmergencyContact: e.target.checked })} />} label="Emergency contact" />
      </DialogContent>
      <DialogActions><Button onClick={onClose}>Cancel</Button><Button variant="contained" onClick={save} disabled={!f.fullName || !f.relationship}>Save</Button></DialogActions>
    </Dialog>
  );
}

/** Pick a card from inventory to issue, or to replace the student's current card. */
function CardPicker({ mode, studentId, onClose, onDone }: { mode: 'assign' | 'replace' | null; studentId: number; onClose: () => void; onDone: () => void }) {
  const [q, setQ] = useState('');
  const [cardId, setCardId] = useState<number | ''>('');
  const [oldStatus, setOldStatus] = useState('lost');
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const notify = useNotify();
  const cards = useApi<{ rows: CardRow[] }>(mode ? '/rfid/cards' : null, { query: { status: 'inventory', q: q || undefined, pageSize: 50 } });
  React.useEffect(() => { setCardId(''); setReason(''); setErr(null); }, [mode]);
  if (!mode) return null;
  const save = async () => {
    try {
      if (mode === 'assign') await api('/rfid/cards/assign', { method: 'POST', body: { cardId, studentId } });
      else await api('/rfid/cards/replace', { method: 'POST', body: { studentId, newCardId: cardId, reason, oldStatus } });
      notify(mode === 'assign' ? 'Card issued' : 'Card replaced; the old card no longer opens gates');
      onDone();
    } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="xs">
      <DialogTitle>{mode === 'assign' ? 'Issue card' : 'Replace card'}</DialogTitle>
      <DialogContent>
        {err && <Alert severity="error" sx={{ mb: 2 }}>{err}</Alert>}
        <TextField fullWidth size="small" label="Search inventory" value={q} onChange={(e) => setQ(e.target.value)} sx={{ mt: 1, mb: 2 }} />
        <TextField select fullWidth label="Card from inventory" value={cardId} onChange={(e) => setCardId(Number(e.target.value))} sx={{ mb: 2 }}>
          {(cards.data?.rows || []).map((c) => <MenuItem key={c.id} value={c.id}>{c.credentialId} · {c.cardType}{c.expiresAt ? ` · exp ${c.expiresAt}` : ''}</MenuItem>)}
          {cards.data && cards.data.rows.length === 0 && <MenuItem disabled value="">No cards in inventory</MenuItem>}
        </TextField>
        {mode === 'replace' && (
          <>
            <TextField select fullWidth label="Old card becomes" value={oldStatus} onChange={(e) => setOldStatus(e.target.value)} sx={{ mb: 2 }}>
              <MenuItem value="lost">Lost (use raises a critical alert)</MenuItem><MenuItem value="revoked">Revoked (damaged / returned)</MenuItem>
            </TextField>
            <TextField fullWidth label="Reason" value={reason} onChange={(e) => setReason(e.target.value)} />
          </>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="contained" onClick={save} disabled={!cardId || (mode === 'replace' && reason.trim().length < 3)}>{mode === 'assign' ? 'Issue' : 'Replace'}</Button>
      </DialogActions>
    </Dialog>
  );
}
