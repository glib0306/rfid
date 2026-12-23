// Minimal PDF writer for tabular reports (SRS 3.18, 12). No dependencies: emits PDF 1.4 with
// the built-in Helvetica fonts, A4 landscape, a title block, a repeating header row and page
// numbers. Text outside Latin-1 is replaced with '?', which is enough for school reports.

export interface PdfColumn { key: string; header: string; width?: number; align?: 'left' | 'right' }
export interface PdfReport {
  title: string;
  subtitle?: string;
  columns: PdfColumn[];
  rows: Record<string, unknown>[];
  footnote?: string;
}

const PAGE_W = 842; // A4 landscape, points
const PAGE_H = 595;
const MARGIN = 36;
const ROW_H = 15;
const FONT = 8.5;

// Approximate Helvetica glyph widths (per 1000 em) for truncation.
function textWidth(s: string, size: number): number {
  let w = 0;
  for (const ch of s) {
    if ('il.,:;|!\'`'.includes(ch)) w += 278;
    else if ('fjrtI()[]'.includes(ch)) w += 333;
    else if (ch === ' ') w += 278;
    else if ('mwMW'.includes(ch)) w += 833;
    else if (ch >= 'A' && ch <= 'Z') w += 667;
    else w += 556;
  }
  return (w / 1000) * size;
}

function clean(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s: string;
  if (v instanceof Date) s = v.toISOString().replace('T', ' ').slice(0, 19);
  else s = String(v);
  return s.replace(/[\r\n\t]+/g, ' ').replace(/[^\x20-\x7e\xa0-\xff]/g, '?');
}

function esc(s: string) { return s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)'); }

function fit(s: string, width: number, size: number): string {
  if (textWidth(s, size) <= width) return s;
  let out = s;
  while (out.length > 1 && textWidth(`${out}...`, size) > width) out = out.slice(0, -1);
  return `${out}...`;
}

export function renderPdf(r: PdfReport): Buffer {
  const usable = PAGE_W - 2 * MARGIN;
  const totalWeight = r.columns.reduce((a, c) => a + (c.width ?? 1), 0);
  const widths = r.columns.map((c) => ((c.width ?? 1) / totalWeight) * usable);
  const generated = `Generated ${new Date().toLocaleString()} by SmartCampus RFID`;

  const pages: string[] = [];
  const firstTop = PAGE_H - MARGIN - (r.subtitle ? 44 : 30);
  const rowsPerFirst = Math.floor((firstTop - MARGIN - 30) / ROW_H) - 1;
  const rowsPerPage = Math.floor((PAGE_H - 2 * MARGIN - 30) / ROW_H) - 1;
  const chunks: Record<string, unknown>[][] = [];
  let i = 0;
  chunks.push(r.rows.slice(0, rowsPerFirst)); i = rowsPerFirst;
  while (i < r.rows.length) { chunks.push(r.rows.slice(i, i + rowsPerPage)); i += rowsPerPage; }

  chunks.forEach((chunk, pi) => {
    const ops: string[] = [];
    const text = (x: number, y: number, s: string, size = FONT, bold = false) =>
      ops.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td (${esc(s)}) Tj ET`);
    let y = PAGE_H - MARGIN;
    if (pi === 0) {
      text(MARGIN, y - 14, clean(r.title), 15, true);
      if (r.subtitle) text(MARGIN, y - 30, clean(r.subtitle), 9);
      y = firstTop;
    } else {
      text(MARGIN, y - 10, `${clean(r.title)} (continued)`, 9, true);
      y = PAGE_H - MARGIN - 20;
    }
    // Header row with a grey band.
    ops.push(`0.9 0.92 0.95 rg ${MARGIN} ${(y - ROW_H + 4).toFixed(2)} ${usable.toFixed(2)} ${ROW_H} re f 0 0 0 rg`);
    let x = MARGIN;
    r.columns.forEach((c, ci) => { text(x + 3, y - 7, fit(clean(c.header), widths[ci] - 6, FONT), FONT, true); x += widths[ci]; });
    y -= ROW_H;
    chunk.forEach((row, ri) => {
      if (ri % 2 === 1) ops.push(`0.97 0.97 0.97 rg ${MARGIN} ${(y - ROW_H + 4).toFixed(2)} ${usable.toFixed(2)} ${ROW_H} re f 0 0 0 rg`);
      let cx = MARGIN;
      r.columns.forEach((c, ci) => {
        const s = fit(clean(row[c.key]), widths[ci] - 6, FONT);
        const tx = c.align === 'right' ? cx + widths[ci] - 3 - textWidth(s, FONT) : cx + 3;
        text(tx, y - 7, s);
        cx += widths[ci];
      });
      y -= ROW_H;
    });
    if (pi === chunks.length - 1) {
      if (r.rows.length === 0) { text(MARGIN + 3, y - 7, 'No records for the selected period.'); y -= ROW_H; }
      text(MARGIN, y - 10, `${r.rows.length} row(s).${r.footnote ? ` ${clean(r.footnote)}` : ''}`, 8);
    }
    text(MARGIN, MARGIN - 18, generated, 7);
    text(PAGE_W - MARGIN - 60, MARGIN - 18, `Page ${pi + 1} of ${chunks.length}`, 7);
    pages.push(ops.join('\n'));
  });

  // Assemble objects: 1 catalog, 2 pages, 3 F1, 4 F2, then (page, content) pairs.
  const objects: string[] = [];
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  const kids = pages.map((_p, n) => `${5 + n * 2} 0 R`).join(' ');
  objects[2] = `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`;
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objects[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
  pages.forEach((content, n) => {
    const pageId = 5 + n * 2;
    objects[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageId + 1} 0 R >>`;
    objects[pageId + 1] = `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`;
  });

  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = Buffer.byteLength(out, 'latin1');
    out += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) out += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
