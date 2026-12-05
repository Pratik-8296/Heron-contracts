import { exec, one, pool, query, tx } from '../../db/pool.js';
import { systemActor } from '../../lib/actor.js';
import { audit, diff } from '../../lib/audit.js';
import { emitContractChanged } from '../../lib/realtime.js';
import { getObjectBuffer } from '../../lib/storage.js';
import { derive } from '../contracts/service.js';
import { getOrg } from '../orgs.js';
import type { ContractRow } from '../types.js';
import { extractTerms } from './extract.js';
import { extractPdfText, PdfReadError } from './pdfText.js';

export function normaliseCompanyName(name: string): string {
  return name
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/\b(pty|ltd|limited|inc|llc|llp|plc|gmbh|corp|corporation|co|company|the)\b\.?/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

async function setStatus(contractId: number, orgId: number, status: 'processing' | 'failed', error?: string) {
  await exec(pool, 'UPDATE contracts SET processing_status = ?, processing_error = ? WHERE id = ?', [status, error?.slice(0, 1000) ?? null, contractId]);
  const row = await one<{ version: number; status: string }>(pool, 'SELECT version, status FROM contracts WHERE id = ?', [contractId]);
  if (row) emitContractChanged(orgId, { contractId, version: row.version, status: row.status, by: 'Contract reading', kind: 'processing' });
}

export async function markExtractionFailed(contractId: number, message: string): Promise<void> {
  const c = await one<{ org_id: number }>(pool, 'SELECT org_id FROM contracts WHERE id = ?', [contractId]);
  if (c) await setStatus(contractId, c.org_id, 'failed', message);
}

/**
 * Reads a contract document and fills in the contract's values. Values are
 * applied only while the contract can still be edited (Draft / Negotiation).
 * A revised version overwrites values it found, since the new document is the
 * source of truth, and leaves the rest as the owner set them.
 */
export async function runExtraction(contractId: number, documentId: number): Promise<void> {
  const doc = await one<{ id: number; org_id: number; storage_key: string; version_no: number }>(
    pool,
    'SELECT id, org_id, storage_key, version_no FROM contract_documents WHERE id = ? AND contract_id = ?',
    [documentId, contractId],
  );
  if (!doc) return;
  await setStatus(contractId, doc.org_id, 'processing');

  let text: string;
  let pageCount: number;
  try {
    const pdf = await extractPdfText(new Uint8Array(await getObjectBuffer(doc.storage_key)));
    text = pdf.text;
    pageCount = pdf.pageCount;
  } catch (err) {
    if (err instanceof PdfReadError) {
      await setStatus(contractId, doc.org_id, 'failed', err.message);
      return;
    }
    throw err;
  }
  const extraction = extractTerms(text, pageCount);
  const f = extraction.fields;

  const counterparties = await query<{ id: number; name: string }>(pool, 'SELECT id, name FROM counterparties WHERE org_id = ?', [doc.org_id]);
  const wanted = f.counterparty.value ? normaliseCompanyName(f.counterparty.value) : null;
  const match = wanted ? counterparties.find((c) => normaliseCompanyName(c.name) === wanted) : undefined;

  const actor = systemActor(doc.org_id, 'Contract reading');
  let version = 0;
  let status = '';
  await tx(async (conn) => {
    await exec(conn, 'UPDATE contract_documents SET text_content = ?, page_count = ? WHERE id = ?', [text.slice(0, 4_000_000), pageCount, doc.id]);
    const row = await one<ContractRow>(conn, 'SELECT * FROM contracts WHERE id = ? FOR UPDATE', [contractId]);
    if (!row) return;
    // A newer document may have been uploaded while this one was being read.
    const latest = await one<{ id: number }>(conn, 'SELECT id FROM contract_documents WHERE contract_id = ? ORDER BY version_no DESC LIMIT 1', [contractId]);
    if (latest && latest.id !== doc.id) return;

    const next: Record<string, unknown> = { extraction: JSON.stringify(extraction), processing_status: 'done', processing_error: null };
    if (['draft', 'negotiation'].includes(row.status)) {
      const take = <K extends keyof ContractRow>(key: K, value: unknown) => {
        if (value !== null && value !== undefined) next[key] = value;
      };
      take('title', f.title.value);
      take('category', f.category.value);
      take('value', f.value.value);
      take('start_date', f.start_date.value);
      take('end_date', f.end_date.value);
      take('notice_months', f.notice_months.value);
      take('auto_renew', f.auto_renew.value === null ? null : f.auto_renew.value ? 1 : 0);
      take('renewal_term_months', f.renewal_term_months.value);
      if (match && (!row.counterparty_id || doc.version_no > 1)) next.counterparty_id = match.id;
      const merged = { ...row, ...next } as ContractRow;
      if (merged.start_date && merged.end_date && merged.end_date < merged.start_date) {
        delete next.end_date; // implausible; leave for the owner
      }
      Object.assign(next, derive({ ...row, ...next } as ContractRow, await getOrg(conn, row.org_id)));
    }
    const keys = Object.keys(next);
    await exec(conn, `UPDATE contracts SET ${keys.map((k) => `\`${k}\` = ?`).join(', ')}, version = version + 1 WHERE id = ?`, [...keys.map((k) => next[k]), contractId]);
    const changes = diff(row as unknown as Record<string, unknown>, next, [
      'title', 'category', 'value', 'start_date', 'end_date', 'term_months', 'notice_months', 'auto_renew', 'renewal_term_months', 'counterparty_id', 'notice_deadline',
    ]);
    await audit(conn, actor, 'contract', contractId, 'contract.read', { document_version: doc.version_no, ...changes });
    version = row.version + 1;
    status = row.status;
  });
  if (version) emitContractChanged(doc.org_id, { contractId, version, status, by: 'Contract reading', kind: 'processing' });
}
