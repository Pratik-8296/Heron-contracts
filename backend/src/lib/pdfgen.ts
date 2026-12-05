/**
 * Writes simple text-based PDFs (Helvetica, A4, wrapped lines, multiple pages).
 * Used by the seed and by tests to produce contracts in different layouts.
 */

const PAGE_W = 595;
const PAGE_H = 842;
const MARGIN = 64;
const LINE_H = 15;
const FONT_SIZE = 11;
const CHARS_PER_LINE = 88;

function escapePdf(s: string): string {
  return s
    .replace(/[^\x20-\x7E]/g, (ch) => ({ '’': "'", '‘': "'", '“': '"', '”': '"', '–': '-', '—': '-' })[ch] ?? '?')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function wrap(line: string): string[] {
  if (line.length <= CHARS_PER_LINE) return [line];
  const out: string[] = [];
  let cur = '';
  for (const word of line.split(' ')) {
    if ((cur + ' ' + word).trim().length > CHARS_PER_LINE) {
      out.push(cur);
      cur = word;
    } else cur = (cur + ' ' + word).trim();
  }
  if (cur) out.push(cur);
  return out;
}

export interface PdfLine {
  text: string;
  bold?: boolean;
  size?: number;
}

export function makePdf(input: (string | PdfLine)[]): Buffer {
  const lines = input.flatMap((l) => {
    const obj = typeof l === 'string' ? { text: l } : l;
    return obj.text === '' ? [{ text: '' }] : wrap(obj.text).map((t) => ({ ...obj, text: t }));
  });
  const perPage = Math.floor((PAGE_H - MARGIN * 2) / LINE_H);
  const pages: PdfLine[][] = [];
  for (let i = 0; i < lines.length; i += perPage) pages.push(lines.slice(i, i + perPage));
  if (!pages.length) pages.push([]);

  // Object numbering: 1 catalog, 2 pages, 3 font, 4 bold font, then (page, content) pairs.
  const objects: string[] = [];
  const pageIds = pages.map((_, i) => 5 + i * 2);
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objects[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
  pages.forEach((pageLines, i) => {
    const pageId = pageIds[i]!;
    const contentId = pageId + 1;
    let y = PAGE_H - MARGIN;
    const ops = pageLines.map((l) => {
      const op = l.text ? `BT /${l.bold ? 'F2' : 'F1'} ${l.size ?? FONT_SIZE} Tf ${MARGIN} ${y} Td (${escapePdf(l.text)}) Tj ET` : '';
      y -= l.size && l.size > FONT_SIZE ? l.size + 8 : LINE_H;
      return op;
    });
    const stream = ops.filter(Boolean).join('\n');
    objects[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Contents ${contentId} 0 R /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> >>`;
    objects[contentId] = `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`;
  });

  let pdf = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = Buffer.byteLength(pdf, 'latin1');
    pdf += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) pdf += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}
