import React, { useState } from 'react';
import {
  Alert, Box, Button, Card, CardContent, CardHeader, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, FormGroup,
  Grid, Paper, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, TextField, Typography,
} from '@mui/material';
import { api } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { ErrorBox, PageHeader, ReasonDialog, StatusChip, useNotify, type ReasonRequest } from '../components/common';
import { fmtDateTime } from '../lib/format';
import { QrCode } from '../components/QrCode';

interface Setting { key: string; value: string; description: string }
interface UserRow { id: number; username: string; fullName: string; isActive: number; lastLoginAt: string | null; lockedUntil: string | null; mfaEnabled: number; roles: string | null }
interface Role { code: string; name: string; permissions: string | null }

export function SettingsPage() {
  const { can } = useAuth();
  return (
    <>
      <PageHeader title="Settings & users" />
      <Grid container spacing={2}>
        {can('dashboard.read') && <Grid item xs={12} lg={5}><SettingsCard editable={can('settings.write')} /></Grid>}
        <Grid item xs={12} lg={can('dashboard.read') ? 7 : 6}><PasswordCard /><MfaCard /></Grid>
        {can('users.manage') && <Grid item xs={12}><UsersCard /></Grid>}
      </Grid>
    </>
  );
}

function SettingsCard({ editable }: { editable: boolean }) {
  const notify = useNotify();
  const s = useApi<Setting[]>('/settings');
  const [values, setValues] = useState<Record<string, string>>({});
  const [err, setErr] = useState<string | null>(null);
  React.useEffect(() => { if (s.data) setValues(Object.fromEntries(s.data.map((x) => [x.key, x.value]))); }, [s.data]);
  const changed = (s.data || []).filter((x) => values[x.key] !== x.value);
  const save = async () => {
    try {
      await api('/settings', { method: 'PUT', body: Object.fromEntries(changed.map((x) => [x.key, values[x.key]])) });
      notify('Settings saved'); setErr(null); void s.reload();
    } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Card variant="outlined">
      <CardHeader title="School rules" titleTypographyProps={{ variant: 'subtitle1', fontWeight: 600 }}
        action={editable && <Button variant="contained" size="small" disabled={!changed.length} onClick={save}>Save {changed.length || ''}</Button>} />
      <CardContent sx={{ pt: 0 }}>
        <ErrorBox error={err || s.error} />
        {(s.data || []).map((x) => (
          <TextField key={x.key} fullWidth size="small" label={x.key.replace(/_/g, ' ')} helperText={x.description} value={values[x.key] ?? ''}
            onChange={(e) => setValues({ ...values, [x.key]: e.target.value })} disabled={!editable} sx={{ mb: 2 }} />
        ))}
      </CardContent>
    </Card>
  );
}

function PasswordCard() {
  const { logout } = useAuth();
  const [cur, setCur] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const save = async () => {
    try {
      await api('/auth/change-password', { method: 'POST', body: { currentPassword: cur, newPassword: next } });
      window.alert('Password changed. Please sign in again.');
      await logout();
    } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Card variant="outlined">
      <CardHeader title="Change my password" titleTypographyProps={{ variant: 'subtitle1', fontWeight: 600 }} />
      <CardContent sx={{ pt: 0 }}>
        {err && <Alert severity="error" sx={{ mb: 2 }}>{err}</Alert>}
        <TextField fullWidth size="small" type="password" label="Current password" value={cur} onChange={(e) => setCur(e.target.value)} sx={{ mb: 2 }} />
        <TextField fullWidth size="small" type="password" label="New password (at least 10 characters)" value={next} onChange={(e) => setNext(e.target.value)} sx={{ mb: 2 }} />
        <TextField fullWidth size="small" type="password" label="Repeat new password" value={again} onChange={(e) => setAgain(e.target.value)} sx={{ mb: 2 }}
          error={!!again && again !== next} helperText={again && again !== next ? 'Does not match' : ' '} />
        <Button variant="contained" disabled={!cur || next.length < 10 || next !== again} onClick={save}>Change password</Button>
        <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 1 }}>Changing your password signs out all your sessions.</Typography>
      </CardContent>
    </Card>
  );
}

/** TOTP two-factor sign-in (SRS 8.1): required in practice for administrators and security managers. */
function MfaCard() {
  const { logout } = useAuth();
  const me = useApi<{ mfaEnabled: boolean; mfaRecommended: boolean }>('/auth/me');
  const [setup, setSetup] = useState<{ secret: string; otpauthUrl: string } | null>(null);
  const [code, setCode] = useState('');
  const [pw, setPw] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const call = async (fn: () => Promise<void>) => { setErr(null); try { await fn(); } catch (e) { setErr((e as Error).message); } };
  const on = me.data?.mfaEnabled;
  return (
    <Card variant="outlined" sx={{ mt: 2 }}>
      <CardHeader title="Two-factor sign-in" titleTypographyProps={{ variant: 'subtitle1', fontWeight: 600 }}
        action={me.data && <StatusChip value={on ? 'active' : me.data.mfaRecommended ? 'warning' : 'inventory'} label={on ? 'on' : 'off'} />} />
      <CardContent sx={{ pt: 0 }}>
        {err && <Alert severity="error" sx={{ mb: 2 }}>{err}</Alert>}
        {!on && me.data?.mfaRecommended && <Alert severity="warning" sx={{ mb: 2 }}>Your role can change security settings. Turn on two-factor sign-in.</Alert>}
        {!on && !setup && <Button variant="outlined" onClick={() => void call(async () => setSetup(await api('/auth/mfa/setup', { method: 'POST' })))}>Set up with an authenticator app</Button>}
        {!on && setup && <>
          <Typography variant="body2" sx={{ mb: 1.5 }}>
            1. Open your authenticator app (Google Authenticator, Microsoft Authenticator, Aegis…) and scan this code.
          </Typography>
          <Box sx={{ display: 'inline-block', p: 1, mb: 1.5, border: 1, borderColor: 'divider', borderRadius: 1 }}>
            <QrCode text={setup.otpauthUrl} label="QR code for your authenticator app" />
          </Box>
          <Typography variant="body2" sx={{ mb: 1 }}>Can't scan? Add an account by hand with this key, type "time-based":</Typography>
          <TextField fullWidth size="small" value={setup.secret} InputProps={{ readOnly: true, sx: { fontFamily: 'monospace', letterSpacing: 2 } }} sx={{ mb: 2 }} onFocus={(e) => e.target.select()} />
          <Typography variant="body2" sx={{ mb: 1 }}>2. Type the 6-digit code the app shows, then turn it on.</Typography>
          <TextField size="small" label="Code from the app" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} sx={{ mr: 1 }} />
          <Button variant="contained" disabled={code.length !== 6} onClick={() => void call(async () => { await api('/auth/mfa/enable', { method: 'POST', body: { code } }); window.alert('Two-factor sign-in is on. Please sign in again.'); await logout(); })}>Turn on</Button>
        </>}
        {on && <>
          <Typography variant="body2" sx={{ mb: 1.5 }}>You need a code from your authenticator app each time you sign in. To turn it off, confirm with your password and a current code.</Typography>
          <TextField size="small" type="password" label="Password" value={pw} onChange={(e) => setPw(e.target.value)} sx={{ mr: 1, mb: 1 }} />
          <TextField size="small" label="Code" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} sx={{ mr: 1, mb: 1, width: 110 }} />
          <Button color="error" variant="outlined" disabled={!pw || code.length !== 6} onClick={() => void call(async () => { await api('/auth/mfa/disable', { method: 'POST', body: { password: pw, code } }); setPw(''); setCode(''); void me.reload(); })}>Turn off</Button>
        </>}
      </CardContent>
    </Card>
  );
}

function UsersCard() {
  const notify = useNotify();
  const { user } = useAuth();
  const users = useApi<UserRow[]>('/users');
  const roles = useApi<Role[]>('/users/roles');
  const [editing, setEditing] = useState<UserRow | 'new' | null>(null);
  const [reasonReq, setReasonReq] = useState<ReasonRequest | null>(null);
  const update = async (u: UserRow, body: Record<string, unknown>, msg: string) => {
    try { await api(`/users/${u.id}`, { method: 'PUT', body }); notify(msg); void users.reload(); } catch (e) { notify((e as Error).message, 'error'); }
  };
  const resetMfa = (u: UserRow) => setReasonReq({
    title: `Reset two-factor sign-in for ${u.username}`,
    message: 'Use this when the user has lost the phone or app that makes their codes. They are signed out everywhere, sign in again with their password only, and should set up two-factor sign-in again straight away. Confirm who is asking before you do this.',
    confirmLabel: 'Reset', danger: true,
    onConfirm: async (reason) => {
      await api(`/users/${u.id}`, { method: 'PUT', body: { resetMfa: true, reason } });
      notify('Two-factor sign-in reset; the user has been signed out'); void users.reload();
    },
  });
  return (
    <Card variant="outlined">
      <CardHeader title="Users" titleTypographyProps={{ variant: 'subtitle1', fontWeight: 600 }}
        action={<Button variant="contained" size="small" onClick={() => setEditing('new')}>Add user</Button>} />
      <CardContent sx={{ pt: 0 }}>
        <ErrorBox error={users.error} />
        <TableContainer component={Paper} variant="outlined">
          <Table size="small">
            <TableHead><TableRow><TableCell>Username</TableCell><TableCell>Name</TableCell><TableCell>Roles</TableCell><TableCell>Status</TableCell><TableCell>Last sign-in</TableCell><TableCell /></TableRow></TableHead>
            <TableBody>
              {(users.data || []).map((u) => {
                const locked = u.lockedUntil && new Date(u.lockedUntil).getTime() > Date.now();
                return (
                  <TableRow key={u.id} hover>
                    <TableCell>{u.username}</TableCell><TableCell>{u.fullName}</TableCell>
                    <TableCell>{(u.roles || '').replace(/_/g, ' ').replace(/,/g, ', ')}</TableCell>
                    <TableCell sx={{ whiteSpace: 'nowrap' }}>
                      <StatusChip value={locked ? 'blocked' : u.isActive ? 'active' : 'inventory'} label={locked ? 'locked' : u.isActive ? 'active' : 'disabled'} />
                      {!!u.mfaEnabled && <> <StatusChip value="ok" label="2FA" /></>}
                    </TableCell>
                    <TableCell>{fmtDateTime(u.lastLoginAt)}</TableCell>
                    <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                      <Button size="small" onClick={() => setEditing(u)}>Roles</Button>
                      {locked && <Button size="small" onClick={() => void update(u, { unlock: true }, 'Account unlocked')}>Unlock</Button>}
                      {!!u.mfaEnabled && u.id !== user?.id && <Button size="small" color="warning" onClick={() => resetMfa(u)}>Reset 2FA</Button>}
                      {u.id !== user?.id && <Button size="small" color={u.isActive ? 'error' : 'primary'}
                        onClick={() => void update(u, { isActive: !u.isActive }, u.isActive ? 'User disabled and signed out' : 'User enabled')}>{u.isActive ? 'Disable' : 'Enable'}</Button>}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </TableContainer>
      </CardContent>
      <UserDialog editing={editing} roles={roles.data || []} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void users.reload(); }} />
      <ReasonDialog req={reasonReq} onClose={() => setReasonReq(null)} />
    </Card>
  );
}

function UserDialog({ editing, roles, onClose, onSaved }: { editing: UserRow | 'new' | null; roles: Role[]; onClose: () => void; onSaved: () => void }) {
  const notify = useNotify();
  const [f, setF] = useState({ username: '', fullName: '', password: '' });
  const [selected, setSelected] = useState<string[]>([]);
  const [err, setErr] = useState<string | null>(null);
  React.useEffect(() => {
    setErr(null);
    setF({ username: '', fullName: '', password: '' });
    setSelected(editing && editing !== 'new' && editing.roles ? editing.roles.split(',') : []);
  }, [editing]);
  if (!editing) return null;
  const isNew = editing === 'new';
  const save = async () => {
    try {
      if (isNew) await api('/users', { method: 'POST', body: { ...f, roles: selected } });
      else await api(`/users/${editing.id}`, { method: 'PUT', body: { roles: selected } });
      notify(isNew ? 'User created' : 'Roles updated'); onSaved();
    } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>{isNew ? 'Add user' : `Roles for ${editing.username}`}</DialogTitle>
      <DialogContent>
        {err && <Alert severity="error" sx={{ mb: 2 }}>{err}</Alert>}
        {isNew && <>
          <TextField fullWidth label="Username" value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} sx={{ mt: 1, mb: 2 }} />
          <TextField fullWidth label="Full name" value={f.fullName} onChange={(e) => setF({ ...f, fullName: e.target.value })} sx={{ mb: 2 }} />
          <TextField fullWidth type="password" label="Initial password (at least 10 characters)" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} sx={{ mb: 2 }} />
        </>}
        <FormGroup>
          {roles.map((r) => (
            <FormControlLabel key={r.code} label={<><Typography variant="body2">{r.name}</Typography>
              <Typography variant="caption" color="text.secondary">{(r.permissions || 'no staff permissions').replace(/,/g, ', ')}</Typography></>}
              control={<Checkbox checked={selected.includes(r.code)} onChange={(e) => setSelected(e.target.checked ? [...selected, r.code] : selected.filter((x) => x !== r.code))} />}
              sx={{ alignItems: 'flex-start', mb: 1, '& .MuiCheckbox-root': { pt: 0.5 } }} />
          ))}
        </FormGroup>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="contained" onClick={save} disabled={!selected.length || (isNew && (!f.username || !f.fullName || f.password.length < 10))}>Save</Button>
      </DialogActions>
    </Dialog>
  );
}
