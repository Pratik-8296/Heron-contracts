import { one, type Db } from '../db/pool.js';
import { notFound } from '../lib/errors.js';
import type { OrgRow } from './types.js';

export async function getOrg(db: Db, orgId: number): Promise<OrgRow> {
  const org = await one<OrgRow>(db, 'SELECT id, name, timezone, default_notice_months, version FROM organisations WHERE id = ?', [orgId]);
  if (!org) throw notFound('Organisation');
  return org;
}
