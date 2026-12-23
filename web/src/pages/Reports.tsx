import React, { useState } from 'react';
import { Alert, Box, Button, Grid, List, ListItemButton, ListItemText, ListSubheader, MenuItem, Paper, Stack, TextField, Typography } from '@mui/material';
import DownloadIcon from '@mui/icons-material/Download';
import { api, download } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { ErrorBox, PageHeader, useNotify } from '../components/common';
import { DataTable } from '../components/DataTable';
import { StudentPicker } from '../components/DataTable';
import { today } from '../lib/format';
import type { StudentRow } from './Students';

interface Entry { id: string; title: string; category: string; params: ('range' | 'date' | 'month' | 'class' | 'student')[] }
interface Report { title: string; subtitle: string; columns: { key: string; header: string; align?: 'left' | 'right' }[]; rows: Record<string, string | number>[]; footnote?: string }

function weekAgo() { const d = new Date(); d.setDate(d.getDate() - 6); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }

/** Report catalogue (SRS 3.18): preview on screen, download as PDF, Excel or CSV. */
export function ReportsPage() {
  const { can } = useAuth();
  const notify = useNotify();
  const cat = useApi<Entry[]>('/reports');
  const classes = useApi<{ id: number; name: string }[]>(can('students.read') ? '/academic/classes' : null);
  const [sel, setSel] = useState<Entry | null>(null);
  const [p, setP] = useState({ from: weekAgo(), to: today(), date: today(), month: today().slice(0, 7), classId: '' });
  const [student, setStudent] = useState<StudentRow | null>(null);
  const [preview, setPreview] = useState<Report | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const query = () => {
    if (!sel) return {};
    const q: Record<string, string | number | undefined> = {};
    if (sel.params.includes('range')) { q.from = p.from; q.to = p.to; }
    if (sel.params.includes('date')) q.date = p.date;
    if (sel.params.includes('month')) q.month = p.month;
    if (sel.params.includes('class') && p.classId) q.classId = p.classId;
    if (sel.params.includes('student') && student) q.studentId = student.id;
    return q;
  };
  const run = async () => {
    if (!sel) return;
    setBusy(true); setErr(null);
    try { setPreview(await api<Report>(`/reports/${sel.id}`, { query: { ...query(), format: 'json' } })); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  const get = async (format: 'pdf' | 'xlsx' | 'csv') => {
    if (!sel) return;
    try { await download(`/reports/${sel.id}`, { ...query(), format }, `${sel.id}-${today()}.${format}`); } catch (e) { notify((e as Error).message, 'error'); }
  };
  const groups = [...new Set((cat.data || []).map((r) => r.category))];

  return (
    <>
      <PageHeader title="Reports" subtitle="Every report is generated from live data and recorded in the audit log." />
      <ErrorBox error={cat.error} />
      <Grid container spacing={2}>
        <Grid item xs={12} md={3}>
          <Paper variant="outlined">
            <List dense>
              {groups.map((g) => (
                <React.Fragment key={g}>
                  <ListSubheader>{g}</ListSubheader>
                  {(cat.data || []).filter((r) => r.category === g).map((r) => (
                    <ListItemButton key={r.id} selected={sel?.id === r.id} onClick={() => { setSel(r); setPreview(null); setErr(null); }}>
                      <ListItemText primary={r.title} />
                    </ListItemButton>
                  ))}
                </React.Fragment>
              ))}
            </List>
          </Paper>
        </Grid>
        <Grid item xs={12} md={9}>
          {!sel && <Alert severity="info">Choose a report on the left.</Alert>}
          {sel && (
            <>
              <Paper variant="outlined" sx={{ p: 2, mb: 2 }}>
                <Typography variant="subtitle1" fontWeight={600} sx={{ mb: 1.5 }}>{sel.title}</Typography>
                <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5} flexWrap="wrap" useFlexGap alignItems={{ sm: 'center' }}>
                  {sel.params.includes('range') && <>
                    <TextField size="small" type="date" label="From" value={p.from} onChange={(e) => setP({ ...p, from: e.target.value })} InputLabelProps={{ shrink: true }} />
                    <TextField size="small" type="date" label="To" value={p.to} onChange={(e) => setP({ ...p, to: e.target.value })} InputLabelProps={{ shrink: true }} />
                  </>}
                  {sel.params.includes('date') && <TextField size="small" type="date" label="Date" value={p.date} onChange={(e) => setP({ ...p, date: e.target.value })} InputLabelProps={{ shrink: true }} />}
                  {sel.params.includes('month') && <TextField size="small" type="month" label="Month" value={p.month} onChange={(e) => setP({ ...p, month: e.target.value })} InputLabelProps={{ shrink: true }} />}
                  {sel.params.includes('class') && <TextField select size="small" label="Class" value={p.classId} onChange={(e) => setP({ ...p, classId: e.target.value })} sx={{ minWidth: 160 }}>
                    <MenuItem value="">All classes</MenuItem>{(classes.data || []).map((c) => <MenuItem key={c.id} value={c.id}>{c.name}</MenuItem>)}
                  </TextField>}
                  {sel.params.includes('student') && <Box sx={{ minWidth: 300 }}><StudentPicker value={student} onChange={setStudent} label="Student (optional)" /></Box>}
                </Stack>
                <Stack direction="row" spacing={1} sx={{ mt: 2 }} flexWrap="wrap" useFlexGap>
                  <Button variant="contained" onClick={run} disabled={busy}>{busy ? 'Generating…' : 'Preview'}</Button>
                  <Button startIcon={<DownloadIcon />} variant="outlined" onClick={() => void get('pdf')}>PDF</Button>
                  <Button startIcon={<DownloadIcon />} variant="outlined" onClick={() => void get('xlsx')}>Excel</Button>
                  <Button startIcon={<DownloadIcon />} variant="outlined" onClick={() => void get('csv')}>CSV</Button>
                </Stack>
              </Paper>
              <ErrorBox error={err} />
              {preview && (
                <>
                  <Typography variant="subtitle1" fontWeight={600}>{preview.title}</Typography>
                  <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>{preview.subtitle} · {preview.rows.length} row(s){preview.rows.length > 300 ? ', first 300 shown' : ''}</Typography>
                  <DataTable rows={preview.rows.slice(0, 300)} maxHeight={560}
                    columns={preview.columns.map((c) => ({ key: c.key, label: c.header, align: c.align }))} />
                  {preview.footnote && <Typography variant="caption" color="text.secondary">{preview.footnote}</Typography>}
                </>
              )}
            </>
          )}
        </Grid>
      </Grid>
    </>
  );
}
