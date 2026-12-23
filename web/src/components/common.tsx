import React, { createContext, useCallback, useContext, useState } from 'react';
import {
  Alert, Box, Button, Card, CardContent, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle,
  Snackbar, Stack, TextField, Typography, MenuItem,
} from '@mui/material';

// ---------- Notifications ----------
type Notify = (message: string, severity?: 'success' | 'error' | 'info' | 'warning') => void;
const NotifyCtx = createContext<Notify>(() => undefined);
export const useNotify = () => useContext(NotifyCtx);

export function NotifyProvider({ children }: { children: React.ReactNode }) {
  const [msg, setMsg] = useState<{ text: string; severity: 'success' | 'error' | 'info' | 'warning'; key: number } | null>(null);
  const notify = useCallback<Notify>((text, severity = 'success') => setMsg({ text, severity, key: Date.now() }), []);
  return (
    <NotifyCtx.Provider value={notify}>
      {children}
      <Snackbar key={msg?.key} open={!!msg} autoHideDuration={5000} onClose={() => setMsg(null)} anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}>
        {msg ? <Alert severity={msg.severity} variant="filled" onClose={() => setMsg(null)}>{msg.text}</Alert> : undefined}
      </Snackbar>
    </NotifyCtx.Provider>
  );
}

// ---------- Layout pieces ----------
export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: string; actions?: React.ReactNode }) {
  return (
    <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" alignItems={{ sm: 'center' }} spacing={2} sx={{ mb: 3 }}>
      <Box>
        <Typography variant="h5" fontWeight={600}>{title}</Typography>
        {subtitle && <Typography variant="body2" color="text.secondary">{subtitle}</Typography>}
      </Box>
      {actions && <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>{actions}</Stack>}
    </Stack>
  );
}

export function StatCard({ label, value, hint, color }: { label: string; value: React.ReactNode; hint?: React.ReactNode; color?: string }) {
  return (
    <Card variant="outlined" sx={{ height: '100%' }}>
      <CardContent>
        <Typography variant="body2" color="text.secondary">{label}</Typography>
        <Typography variant="h4" fontWeight={600} sx={{ color, my: 0.5 }}>{value}</Typography>
        {hint && <Typography variant="caption" color="text.secondary">{hint}</Typography>}
      </CardContent>
    </Card>
  );
}

export function ErrorBox({ error }: { error: string | null }) {
  return error ? <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert> : null;
}

/** Shown in a card while its data loads, so a slow request does not look like an empty card. */
export function LoadingNote({ text = 'Loading…' }: { text?: string }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, py: 4, color: 'text.secondary' }}>
      <CircularProgress size={20} /><Typography variant="body2">{text}</Typography>
    </Box>
  );
}

const STATUS_COLORS: Record<string, 'default' | 'success' | 'warning' | 'error' | 'info' | 'primary'> = {
  active: 'success', online: 'success', granted: 'success', present: 'success', normal: 'success', accounted: 'success', high: 'success', ok: 'success',
  late: 'warning', busy: 'warning', warning: 'warning', medium: 'warning', suspended: 'warning', blocked: 'warning', soft: 'warning', investigating: 'warning',
  absent: 'error', not_arrived: 'default', denied: 'error', offline: 'error', congested: 'error', critical: 'error', lost: 'error', missing: 'error', low: 'error', hard: 'error', open: 'error',
  excused: 'info', inventory: 'info', info: 'info', in: 'primary', out: 'default',
};
export function StatusChip({ value, label }: { value: string | null | undefined; label?: string }) {
  if (!value) return <Chip size="small" label="—" variant="outlined" />;
  return <Chip size="small" color={STATUS_COLORS[value] || 'default'} label={label || value.replace(/_/g, ' ')} variant={STATUS_COLORS[value] ? 'filled' : 'outlined'} />;
}

// ---------- Reason dialog: every change to records needs a reason (audit trail) ----------
export interface ReasonRequest {
  title: string;
  message?: string;
  confirmLabel?: string;
  danger?: boolean;
  options?: { label: string; value: string }[];
  optionLabel?: string;
  onConfirm: (reason: string, option?: string) => Promise<void>;
}

export function ReasonDialog({ req, onClose }: { req: ReasonRequest | null; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const [option, setOption] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const notify = useNotify();
  React.useEffect(() => { setReason(''); setErr(null); setOption(req?.options?.[0]?.value || ''); }, [req]);
  if (!req) return null;
  const submit = async () => {
    setBusy(true); setErr(null);
    try { await req.onConfirm(reason.trim(), option || undefined); notify('Saved'); onClose(); }
    catch (e) { setErr((e as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <Dialog open onClose={busy ? undefined : onClose} fullWidth maxWidth="sm">
      <DialogTitle>{req.title}</DialogTitle>
      <DialogContent>
        {req.message && <Typography variant="body2" sx={{ mb: 2 }}>{req.message}</Typography>}
        {err && <Alert severity="error" sx={{ mb: 2 }}>{err}</Alert>}
        {req.options && (
          <TextField select fullWidth label={req.optionLabel || 'Option'} value={option} onChange={(e) => setOption(e.target.value)} sx={{ mb: 2, mt: 1 }}>
            {req.options.map((o) => <MenuItem key={o.value} value={o.value}>{o.label}</MenuItem>)}
          </TextField>
        )}
        <TextField autoFocus fullWidth multiline minRows={2} label="Reason (recorded in the audit log)" value={reason}
          onChange={(e) => setReason(e.target.value)} sx={{ mt: req.options ? 0 : 1 }} />
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>Cancel</Button>
        <Button variant="contained" color={req.danger ? 'error' : 'primary'} onClick={submit} disabled={busy || reason.trim().length < 5}>
          {req.confirmLabel || 'Confirm'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

export function EmptyRow({ cols, text = 'Nothing to show' }: { cols: number; text?: string }) {
  return <tr><td colSpan={cols} style={{ padding: 24, textAlign: 'center', color: '#888' }}>{text}</td></tr>;
}
