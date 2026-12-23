import React, { useEffect, useState } from 'react';
import { Autocomplete, Paper, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, TextField } from '@mui/material';
import { api } from '../lib/api';
import { EmptyRow } from './common';
import type { StudentRow } from '../pages/Students';

export interface Column<T> { key: string; label: string; align?: 'left' | 'right' | 'center'; render?: (row: T) => React.ReactNode; width?: number | string }

/** Plain table for lists that need no paging; renders `row[key]` unless a render function is given. */
export function DataTable<T>({ columns, rows, empty, rowKey, maxHeight, onRowClick, selected }: {
  columns: Column<T>[]; rows: T[] | null | undefined; empty?: string; rowKey?: (r: T, i: number) => React.Key; maxHeight?: number;
  onRowClick?: (r: T) => void; selected?: (r: T) => boolean;
}) {
  return (
    <TableContainer component={Paper} variant="outlined" sx={{ maxHeight }}>
      <Table size="small" stickyHeader={!!maxHeight}>
        <TableHead><TableRow>{columns.map((c) => <TableCell key={c.key} align={c.align} sx={{ width: c.width }}>{c.label}</TableCell>)}</TableRow></TableHead>
        <TableBody>
          {(rows || []).map((r, i) => (
            <TableRow key={rowKey ? rowKey(r, i) : i} hover onClick={onRowClick ? () => onRowClick(r) : undefined}
              selected={selected ? selected(r) : false} sx={{ cursor: onRowClick ? 'pointer' : undefined }}>
              {columns.map((c) => (
                <TableCell key={c.key} align={c.align}>
                  {c.render ? c.render(r) : String((r as unknown as Record<string, unknown>)[c.key] ?? '—')}
                </TableCell>
              ))}
            </TableRow>
          ))}
          {rows && !rows.length && <EmptyRow cols={columns.length} text={empty} />}
        </TableBody>
      </Table>
    </TableContainer>
  );
}

/** Search-as-you-type student picker (admission number or name). */
export function StudentPicker({ value, onChange, label = 'Student', size = 'small' }: {
  value: StudentRow | null; onChange: (s: StudentRow | null) => void; label?: string; size?: 'small' | 'medium';
}) {
  const [input, setInput] = useState('');
  const [options, setOptions] = useState<StudentRow[]>([]);
  useEffect(() => {
    if (input.trim().length < 2) { setOptions([]); return; }
    const t = window.setTimeout(() => {
      api<{ rows: StudentRow[] }>('/students', { query: { q: input.trim(), pageSize: 20 } }).then((r) => setOptions(r.rows)).catch(() => setOptions([]));
    }, 250);
    return () => window.clearTimeout(t);
  }, [input]);
  return (
    <Autocomplete size={size} options={value && !options.find((o) => o.id === value.id) ? [value, ...options] : options} value={value}
      filterOptions={(x) => x} onChange={(_e, v) => onChange(v)} onInputChange={(_e, v) => setInput(v)}
      getOptionLabel={(s) => `${s.firstName} ${s.lastName} (${s.admissionNo})${s.className ? ` · ${s.className}` : ''}`}
      isOptionEqualToValue={(a, b) => a.id === b.id} noOptionsText={input.trim().length < 2 ? 'Type 2+ characters' : 'No match'}
      renderInput={(p) => <TextField {...p} label={label} />} />
  );
}
