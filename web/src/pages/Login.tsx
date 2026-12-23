import React, { useState } from 'react';
import { Alert, Box, Button, Card, CardContent, TextField, Typography } from '@mui/material';
import { useAuth } from '../lib/auth';
import { ApiError } from '../lib/api';

export function LoginPage() {
  const { login } = useAuth();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [needCode, setNeedCode] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try { await login(username.trim(), password, needCode ? code : undefined); }
    catch (err) {
      if (err instanceof ApiError && err.code === 'mfa_required') { setNeedCode(true); setError(null); }
      else setError((err as Error).message);
    } finally { setBusy(false); }
  };

  return (
    <Box sx={{ minHeight: '100vh', display: 'grid', placeItems: 'center', bgcolor: 'grey.100', p: 2 }}>
      <Card sx={{ width: '100%', maxWidth: 400 }} variant="outlined">
        <CardContent sx={{ p: 4 }}>
          <Typography variant="h5" fontWeight={700} color="primary">SmartCampus RFID</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 3 }}>Sign in with your school account</Typography>
          {error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}
          <form onSubmit={submit}>
            <TextField fullWidth label="Username" value={username} onChange={(e) => setUsername(e.target.value)} autoFocus autoComplete="username" sx={{ mb: 2 }} />
            <TextField fullWidth label="Password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" sx={{ mb: needCode ? 2 : 3 }} />
            {needCode && <TextField fullWidth autoFocus label="6-digit code from your authenticator app" value={code} inputProps={{ inputMode: 'numeric', maxLength: 6 }}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} autoComplete="one-time-code" sx={{ mb: 3 }} />}
            <Button fullWidth size="large" type="submit" variant="contained" disabled={busy || !username || !password || (needCode && code.length !== 6)}>{busy ? 'Signing in…' : 'Sign in'}</Button>
          </form>
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 3 }}>
            Runs on the school's local network. Every sign-in is recorded in the audit log.
          </Typography>
        </CardContent>
      </Card>
    </Box>
  );
}
