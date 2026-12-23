import React, { useState } from 'react';
import { Button, Grid, IconButton, MenuItem, Paper, Stack, TextField, Typography } from '@mui/material';
import DeleteIcon from '@mui/icons-material/Delete';
import { api } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { ErrorBox, PageHeader, StatusChip, useNotify } from '../components/common';
import { DataTable } from '../components/DataTable';
import { fmtDateTime } from '../lib/format';

interface Announcement { id: number; title: string; body: string; audience: string; createdAt: string; expiresAt: string | null; author: string }

export function AnnouncementsPage() {
  const { can } = useAuth();
  const notify = useNotify();
  const list = useApi<Announcement[]>('/announcements');
  const [f, setF] = useState({ title: '', body: '', audience: 'all', expiresAt: '' });
  const post = async () => {
    try { await api('/announcements', { method: 'POST', body: { ...f, expiresAt: f.expiresAt || undefined } }); notify('Published'); setF({ title: '', body: '', audience: 'all', expiresAt: '' }); void list.reload(); }
    catch (e) { notify((e as Error).message, 'error'); }
  };
  const remove = async (id: number) => {
    if (!window.confirm('Delete this announcement?')) return;
    try { await api(`/announcements/${id}`, { method: 'DELETE' }); void list.reload(); } catch (e) { notify((e as Error).message, 'error'); }
  };
  return (
    <>
      <PageHeader title="Announcements" subtitle="Announcements for parents appear in the parent portal." />
      <ErrorBox error={list.error} />
      <Grid container spacing={2}>
        <Grid item xs={12} lg={can('announcements.write') ? 8 : 12}>
          <DataTable rows={list.data} rowKey={(a) => a.id} columns={[
            { key: 'title', label: 'Announcement', render: (a) => <><b>{a.title}</b><Typography variant="body2" color="text.secondary">{a.body}</Typography></> },
            { key: 'audience', label: 'For', render: (a) => <StatusChip value="info" label={a.audience} /> },
            { key: 'createdAt', label: 'Published', render: (a) => <>{fmtDateTime(a.createdAt)}<Typography variant="caption" display="block" color="text.secondary">{a.author}{a.expiresAt ? ` · until ${a.expiresAt}` : ''}</Typography></> },
            ...(can('announcements.write') ? [{ key: 'x', label: '', render: (a: Announcement) => <IconButton size="small" onClick={() => void remove(a.id)}><DeleteIcon fontSize="small" /></IconButton> }] : []),
          ]} />
        </Grid>
        {can('announcements.write') && <Grid item xs={12} lg={4}>
          <Paper variant="outlined" sx={{ p: 2 }}>
            <Typography fontWeight={600} sx={{ mb: 1 }}>New announcement</Typography>
            <Stack spacing={1.5}>
              <TextField size="small" label="Title" value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} />
              <TextField multiline minRows={4} label="Message" value={f.body} onChange={(e) => setF({ ...f, body: e.target.value })} />
              <TextField select size="small" label="Audience" value={f.audience} onChange={(e) => setF({ ...f, audience: e.target.value })}>
                <MenuItem value="all">Everyone</MenuItem><MenuItem value="parents">Parents</MenuItem><MenuItem value="staff">Staff</MenuItem>
              </TextField>
              <TextField size="small" type="date" label="Show until (optional)" value={f.expiresAt} onChange={(e) => setF({ ...f, expiresAt: e.target.value })} InputLabelProps={{ shrink: true }} />
              <Button variant="contained" onClick={post} disabled={f.title.length < 3 || f.body.length < 3}>Publish</Button>
            </Stack>
          </Paper>
        </Grid>}
      </Grid>
    </>
  );
}
