// Reports (SCM-016, SRS 3.18): one catalogue, three output formats.
import { Router } from 'express';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import { ah, HttpError, localDate } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { renderPdf } from '../lib/pdf.js';
import { toCsv } from '../lib/csv.js';
import { REPORTS, catalogue, type ReportData } from '../services/reports.js';

export const reportsRouter = Router();

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

reportsRouter.get('/', (req, res) => {
  const have = new Set(req.user!.permissions);
  res.json(catalogue((p) => have.has(p)));
});

function defaults() {
  const today = localDate();
  const d = new Date();
  d.setDate(d.getDate() - 6);
  return { today, weekAgo: localDate(d) };
}

function display(v: unknown): string | number {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return `${localDate(v)} ${v.toTimeString().slice(0, 5)}`;
  if (typeof v === 'number') return v;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) && v.length < 15) return Number(v);
  return String(v);
}

async function toXlsx(r: ReportData) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'SmartCampus RFID';
  const ws = wb.addWorksheet(r.title.slice(0, 31));
  ws.addRow([r.title]).font = { bold: true, size: 14 };
  ws.addRow([r.subtitle]);
  ws.addRow([]);
  const head = ws.addRow(r.columns.map((c) => c.header));
  head.font = { bold: true };
  head.eachCell((cell) => { cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF6' } }; });
  for (const row of r.rows) ws.addRow(r.columns.map((c) => display(row[c.key])));
  r.columns.forEach((c, i) => { ws.getColumn(i + 1).width = Math.max(10, Math.round((c.width ?? 1) * 16)); });
  ws.views = [{ state: 'frozen', ySplit: 4 }];
  if (r.footnote) { ws.addRow([]); ws.addRow([r.footnote]).font = { italic: true }; }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

reportsRouter.get('/:id', ah(async (req, res) => {
  const def = REPORTS[req.params.id];
  if (!def) throw new HttpError(404, 'No such report', 'not_found');
  if (!req.user!.permissions.includes(def.permission)) throw new HttpError(403, `Missing permission: ${def.permission}`, 'forbidden');
  const { today, weekAgo } = defaults();
  const q = z.object({
    format: z.enum(['json', 'pdf', 'xlsx', 'csv']).default('json'),
    from: day.default(weekAgo), to: day.default(today), date: day.default(today),
    month: z.string().regex(/^\d{4}-\d{2}$/).default(today.slice(0, 7)),
    classId: z.coerce.number().int().positive().optional(), studentId: z.coerce.number().int().positive().optional(),
  }).parse(req.query);
  if (q.from > q.to) throw new HttpError(400, '"from" must be on or before "to"', 'bad_range');
  const days = (new Date(q.to).getTime() - new Date(q.from).getTime()) / 86_400_000;
  if (days > 366) throw new HttpError(400, 'Date range is limited to one year', 'bad_range');

  const data = await def.build(q);
  await audit(req, 'report.generate', 'report', req.params.id, { format: q.format, rows: data.rows.length, from: q.from, to: q.to, date: q.date, month: q.month, classId: q.classId, studentId: q.studentId });
  const generated = `Generated ${new Date().toLocaleString()} by ${req.user!.fullName}`;
  const base = `${req.params.id}-${q.format === 'json' ? '' : new Date().toISOString().slice(0, 10)}`;

  if (q.format === 'json') {
    res.json({ ...data, rows: data.rows.map((r) => Object.fromEntries(data.columns.map((c) => [c.key, display(r[c.key])]))) });
    return;
  }
  if (q.format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${base}.csv"`);
    res.send(toCsv(data.columns, data.rows.map((r) => Object.fromEntries(data.columns.map((c) => [c.key, display(r[c.key])])))));
    return;
  }
  if (q.format === 'xlsx') {
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${base}.xlsx"`);
    res.send(await toXlsx({ ...data, subtitle: `${data.subtitle} · ${generated}` }));
    return;
  }
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${base}.pdf"`);
  res.send(renderPdf({
    title: data.title, subtitle: `${data.subtitle} · ${generated}`, columns: data.columns,
    rows: data.rows.map((r) => Object.fromEntries(data.columns.map((c) => [c.key, display(r[c.key])]))), footnote: data.footnote,
  }));
}));
