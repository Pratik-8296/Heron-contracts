/**
 * Text extraction from text-based PDFs with pdf.js (runs fully in-process).
 * Rebuilds reading-order lines from positioned text items so that the
 * label/value heuristics in extract.ts see "Start date: 2026-09-01" as one line
 * even when a word processor emitted it as several fragments.
 */

interface TextItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
  hasEOL?: boolean;
}

export interface PdfText {
  text: string;
  pageCount: number;
}

export class PdfReadError extends Error {}

const MAX_PAGES = 200;

export async function extractPdfText(data: Uint8Array): Promise<PdfText> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  let doc;
  try {
    doc = await pdfjs.getDocument({
      data,
      isEvalSupported: false,
      useSystemFonts: false,
      disableFontFace: true,
      verbosity: 0,
    }).promise;
  } catch (err) {
    throw new PdfReadError(`Could not open the PDF: ${(err as Error).message}`);
  }

  try {
    const pages: string[] = [];
    const count = Math.min(doc.numPages, MAX_PAGES);
    for (let p = 1; p <= count; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      pages.push(itemsToLines((content.items as unknown[]).filter((i): i is TextItem => typeof i === 'object' && i !== null && 'str' in i)));
      page.cleanup();
    }
    const text = pages.join('\n\f\n');
    if (text.replace(/\s/g, '').length < 20) {
      throw new PdfReadError('No readable text found. Scanned documents and photos are not supported.');
    }
    return { text, pageCount: doc.numPages };
  } finally {
    await doc.destroy();
  }
}

/** Groups text items into lines by baseline, then orders them left to right. */
export function itemsToLines(items: TextItem[]): string {
  const rows: { y: number; size: number; parts: { x: number; end: number; str: string }[] }[] = [];
  for (const it of items) {
    if (!it.str) continue;
    const x = it.transform[4]!;
    const y = it.transform[5]!;
    const size = Math.abs(it.transform[3]!) || it.height || 10;
    let row = rows.find((r) => Math.abs(r.y - y) <= Math.max(2, r.size * 0.4));
    if (!row) {
      row = { y, size, parts: [] };
      rows.push(row);
    }
    row.parts.push({ x, end: x + (it.width || 0), str: it.str });
  }
  rows.sort((a, b) => b.y - a.y);
  return rows
    .map((row) => {
      row.parts.sort((a, b) => a.x - b.x);
      let line = '';
      let lastEnd: number | null = null;
      for (const part of row.parts) {
        if (lastEnd !== null) {
          const gap = part.x - lastEnd;
          // A wide gap is usually a table column: keep two spaces so labels stay separate.
          if (gap > row.size * 2) line += '  ';
          else if (gap > row.size * 0.15 && !line.endsWith(' ') && !part.str.startsWith(' ')) line += ' ';
        }
        line += part.str;
        lastEnd = part.end;
      }
      return line.trimEnd();
    })
    .join('\n');
}
