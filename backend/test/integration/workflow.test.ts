/**
 * End-to-end tests of the HTTP API against real MySQL, Redis and S3 (MinIO).
 * Run inside Docker Compose:  docker compose run --rm tests
 * Uses its own database (heron_test) and Redis DB, so demo data is untouched.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seed, DEMO_PASSWORD, ORGS } from '../../src/cli/seed.js';
import { exec, one, pool } from '../../src/db/pool.js';
import { migrate } from '../../src/db/migrate.js';
import { runDailyCheckForOrg } from '../../src/domain/dailyCheck.js';
import { giveNotice } from '../../src/domain/contracts/service.js';
import { runExtraction } from '../../src/domain/extraction/job.js';
import { createApp } from '../../src/http/app.js';
import { addDays, addMonths } from '../../src/lib/dates.js';
import { closeQueues } from '../../src/lib/queue.js';
import { redis } from '../../src/lib/redis.js';

const app = createApp();
const samples = join(__dirname, '..', '..', '..', 'samples');
const kestrel = ORGS[0]!;
const marlow = ORGS[1]!;

async function login(email: string) {
  const agent = request.agent(app);
  await agent.post('/api/auth/login').send({ email, password: DEMO_PASSWORD }).expect(200);
  return {
    get: (url: string) => agent.get(url),
    post: (url: string, body?: object) => agent.post(url).set('X-Requested-With', 'heron').send(body ?? {}),
    patch: (url: string, body: object) => agent.patch(url).set('X-Requested-With', 'heron').send(body),
    upload: (url: string, file: string) => agent.post(url).set('X-Requested-With', 'heron').attach('file', readFileSync(join(samples, file)), file),
  };
}

async function readNow(contractId: number) {
  const doc = await one<{ id: number }>(pool, 'SELECT id FROM contract_documents WHERE contract_id = ? ORDER BY version_no DESC LIMIT 1', [contractId]);
  await runExtraction(contractId, doc!.id);
}

let owner: Awaited<ReturnType<typeof login>>;
let owner2: Awaited<ReturnType<typeof login>>;
let legal: Awaited<ReturnType<typeof login>>;
let admin: Awaited<ReturnType<typeof login>>;
let otherOrgAdmin: Awaited<ReturnType<typeof login>>;
let orgId: number;

beforeAll(async () => {
  if (!process.env.DATABASE_NAME?.endsWith('_test')) throw new Error('Integration tests must run against a *_test database');
  await migrate();
  await redis.flushdb();
  await seed({ reset: true });
  orgId = (await one<{ id: number }>(pool, 'SELECT id FROM organisations WHERE name = ?', [kestrel.name]))!.id;
  owner = await login(`owner@${kestrel.domain}`);
  owner2 = await login(`owner2@${kestrel.domain}`);
  legal = await login(`legal@${kestrel.domain}`);
  admin = await login(`admin@${kestrel.domain}`);
  otherOrgAdmin = await login(`admin@${marlow.domain}`);
});

afterAll(async () => {
  await closeQueues();
  await pool.end();
  redis.disconnect();
});

describe('sign-in', () => {
  it('rejects a wrong password and protects the API', async () => {
    await request(app).post('/api/auth/login').send({ email: `owner@${kestrel.domain}`, password: 'nope' }).expect(401);
    await request(app).get('/api/contracts').expect(401);
  });

  it('requires the CSRF header on state-changing requests', async () => {
    const agent = request.agent(app);
    await agent.post('/api/auth/login').send({ email: `owner@${kestrel.domain}`, password: DEMO_PASSWORD }).expect(200);
    await agent.post('/api/counterparties').send({ name: 'X' }).expect(403);
  });
});

describe('contract lifecycle', () => {
  let id: number;

  it('uploads a PDF and reads its terms', async () => {
    const res = await owner.upload('/api/contracts', 'sample-1.pdf').expect(201);
    id = res.body.id;
    await readNow(id);
    const { body } = await owner.get(`/api/contracts/${id}`).expect(200);
    expect(body.contract).toMatchObject({
      status: 'draft',
      title: 'Payroll software',
      value: 36000,
      start_date: '2026-07-01',
      end_date: '2027-06-30',
      notice_deadline: '2027-04-30',
      processing_status: 'done',
      counterparty: { name: 'Lyrebird Payroll Ltd' },
    });
    expect(body.contract.extraction.fields.title.confidence).toBeGreaterThan(0.9);
  });

  it('rejects non-PDF uploads', async () => {
    const agent = request.agent(app);
    await agent.post('/api/auth/login').send({ email: `owner@${kestrel.domain}`, password: DEMO_PASSWORD });
    await agent.post('/api/contracts').set('X-Requested-With', 'heron').attach('file', Buffer.from('hello'), 'notes.txt').expect(400);
  });

  it('hides contracts from other owners and other organisations', async () => {
    await owner2.get(`/api/contracts/${id}`).expect(404);
    await otherOrgAdmin.get(`/api/contracts/${id}`).expect(404);
    await legal.get(`/api/contracts/${id}`).expect(404); // not waiting for them yet
  });

  it('refuses to overwrite someone else\'s changes', async () => {
    const { body } = await owner.get(`/api/contracts/${id}`);
    const v = body.contract.version;
    await owner.patch(`/api/contracts/${id}`, { version: v, value: 37000 }).expect(200);
    const stale = await admin.patch(`/api/contracts/${id}`, { version: v, title: 'Changed by admin' }).expect(409);
    expect(stale.body.error.code).toBe('stale_version');
  });

  it('computes the end date from a term', async () => {
    const { body } = await owner.get(`/api/contracts/${id}`);
    await owner.patch(`/api/contracts/${id}`, { version: body.contract.version, term_months: 24 }).expect(200);
    const after = await owner.get(`/api/contracts/${id}`);
    expect(after.body.contract.end_date).toBe('2028-06-30');
    expect(after.body.contract.term_months).toBe(24);
    await owner.patch(`/api/contracts/${id}`, { version: after.body.contract.version, end_date: '2027-06-30' }).expect(200);
  });

  it('applies the first matching rule on submission', async () => {
    const res = await owner.post(`/api/contracts/${id}/submit`).expect(200);
    expect(res.body.status).toBe('in_review');
    const { body } = await owner.get(`/api/contracts/${id}`);
    // Software that renews automatically → "Auto-renewing software or long terms".
    expect(body.contract.decided_rule.name).toBe('Auto-renewing software or long terms');
    expect(body.reviews[0]).toMatchObject({ required_approvals: 1, priority: 'high', status: 'open' });
  });

  it('only lets an assigned reviewer decide', async () => {
    await owner.post(`/api/contracts/${id}/decision`, { decision: 'approve' }).expect(403);
    const list = await legal.get('/api/contracts?waiting_for_me=true').expect(200);
    expect(list.body.items.map((c: any) => c.id)).toContain(id);
    await legal.post(`/api/contracts/${id}/decision`, { decision: 'approve' }).expect(200);
    const { body } = await legal.get(`/api/contracts/${id}`).expect(200); // still visible: they decided it
    expect(body.contract.status).toBe('ready_to_sign');
  });

  it('records the signing through a read-write API key only', async () => {
    await request(app).post(`/api/v1/contracts/${id}/signing`).set('Authorization', `Bearer ${kestrel.readApiKey}`).send({ signed_date: '2026-06-20' }).expect(403);
    const res = await request(app).post(`/api/v1/contracts/${id}/signing`).set('Authorization', `Bearer ${kestrel.apiKey}`).send({ signed_date: '2026-06-20' }).expect(200);
    expect(res.body.data).toMatchObject({ status: 'active', signed_date: '2026-06-20' });
    const history = await admin.get(`/api/contracts/${id}/history`);
    expect(history.body.events.find((e: any) => e.action === 'contract.signed').actor_label).toBe('API key "Demo procurement system"');
  });

  it('allows notice only up to the deadline, in the organisation\'s timezone', async () => {
    const actor = { type: 'user' as const, id: 0, orgId, role: 'admin' as const, name: 'Test', email: 't@t' };
    // Deadline 2027-04-30. 14:30 UTC on 30 April is already 1 May in Sydney.
    await expect(giveNotice(actor, id, new Date('2027-04-30T14:30:00Z'))).rejects.toMatchObject({ status: 422 });
  });

  it('renews automatically in the daily check and is idempotent', async () => {
    const stats = await runDailyCheckForOrg(orgId, '2027-05-01', 'test');
    expect(stats.renewed).toBeGreaterThanOrEqual(1);
    const { body } = await admin.get(`/api/contracts/${id}`);
    expect(body.contract).toMatchObject({ status: 'active', end_date: '2028-06-30', notice_deadline: '2028-04-30' });
    expect(body.renewals[0]).toMatchObject({ kind: 'automatic', effective_date: '2027-05-01', previous_end_date: '2027-06-30' });
    await runDailyCheckForOrg(orgId, '2027-05-01', 'test');
    const again = await admin.get(`/api/contracts/${id}`);
    expect(again.body.contract.end_date).toBe('2028-06-30');
  });

  it('ends a contract after notice once the end date passes', async () => {
    const actor = { type: 'user' as const, id: 0, orgId, role: 'admin' as const, name: 'Test', email: 't@t' };
    await giveNotice(actor, id, new Date('2028-04-29T23:00:00Z')); // 30 April in Sydney
    await runDailyCheckForOrg(orgId, '2028-06-30', 'test');
    expect((await admin.get(`/api/contracts/${id}`)).body.contract.status).toBe('notice_given');
    await runDailyCheckForOrg(orgId, '2028-07-01', 'test');
    expect((await admin.get(`/api/contracts/${id}`)).body.contract.status).toBe('ended');
  });
});

describe('rules and negotiation', () => {
  it('rejects automatically for a blocked counterparty', async () => {
    const { body } = await owner.upload('/api/contracts', 'sample-3.pdf').expect(201);
    await readNow(body.id);
    const banksia = await one<{ id: number }>(pool, "SELECT id FROM counterparties WHERE org_id = ? AND name LIKE 'Banksia%'", [orgId]);
    const c = await owner.get(`/api/contracts/${body.id}`);
    await owner.patch(`/api/contracts/${body.id}`, { version: c.body.contract.version, counterparty_id: banksia!.id }).expect(200);
    const res = await owner.post(`/api/contracts/${body.id}/submit`).expect(200);
    expect(res.body.status).toBe('rejected');
    await owner.post(`/api/contracts/${body.id}/submit`).expect(422);
  });

  it('refuses to open a review that too few people can approve', async () => {
    // Kestrel has two Admins; a rule asking three of them can never be satisfied.
    const rule = await admin
      .post('/api/rules', {
        name: 'Three admins (impossible)',
        conditions: [{ field: 'value', op: 'eq', value: 7_777_777 }],
        outcome_type: 'require_approval',
        required_approvals: 3,
        approver_group: 'admins',
        priority: 'urgent',
      })
      .expect(201);
    await exec(pool, 'UPDATE approval_rules SET position = 0 WHERE id = ?', [rule.body.id]);
    try {
      const { body } = await owner.upload('/api/contracts', 'sample-1.pdf').expect(201);
      await readNow(body.id);
      const c = await owner.get(`/api/contracts/${body.id}`);
      await owner.patch(`/api/contracts/${body.id}`, { version: c.body.contract.version, value: 7_777_777 }).expect(200);
      const res = await owner.post(`/api/contracts/${body.id}/submit`).expect(422);
      expect(res.body.error.message).toContain('Three admins (impossible)');
      const after = await owner.get(`/api/contracts/${body.id}`);
      expect(after.body.contract.status).toBe('draft');
    } finally {
      await exec(pool, 'UPDATE approval_rules SET enabled = 0 WHERE id = ?', [rule.body.id]);
    }
  });

  it('requires a revised version after negotiation', async () => {
    const { body } = await owner.upload('/api/contracts', 'sample-2.pdf').expect(201);
    await readNow(body.id);
    await owner.post(`/api/contracts/${body.id}/submit`).expect(200);
    const detail = await owner.get(`/api/contracts/${body.id}`);
    const approver = detail.body.reviews[0].tasks[0].user_id;
    const who = approver === (await one<{ id: number }>(pool, 'SELECT id FROM users WHERE email = ?', [`legal@${kestrel.domain}`]))!.id ? legal : await login(`legal2@${kestrel.domain}`);
    await who.post(`/api/contracts/${body.id}/decision`, { decision: 'negotiate' }).expect(400); // comment required
    await who.post(`/api/contracts/${body.id}/decision`, { decision: 'negotiate', comment: 'Lower the fees' }).expect(200);
    await owner.post(`/api/contracts/${body.id}/submit`).expect(422);
    await owner.upload(`/api/contracts/${body.id}/documents`, 'sample-2.pdf').expect(201);
    await readNow(body.id);
    const res = await owner.post(`/api/contracts/${body.id}/submit`).expect(200);
    expect(res.body.status).toBe('in_review');
    const after = await owner.get(`/api/contracts/${body.id}`);
    expect(after.body.reviews).toHaveLength(2);
    expect(after.body.documents).toHaveLength(2);
  });
});

describe('counterparty signatory IDs', () => {
  it('never shows the ID to owners, and to Admins only while signing', async () => {
    const list = await owner.get('/api/counterparties').expect(200);
    const greenhill = list.body.counterparties.find((c: any) => c.name === 'Greenhill Advisory Partners');
    expect(greenhill.has_signatory_id).toBe(true);
    expect(JSON.stringify(list.body)).not.toContain('PB9930021');
    await owner.post(`/api/counterparties/${greenhill.id}/signatory-id/reveal`, { contract_id: 1 }).expect(403);

    const rts = await one<{ id: number }>(pool, "SELECT id FROM contracts WHERE org_id = ? AND status = 'ready_to_sign' AND counterparty_id = ? LIMIT 1", [orgId, greenhill.id]);
    const res = await admin.post(`/api/counterparties/${greenhill.id}/signatory-id/reveal`, { contract_id: rts!.id }).expect(200);
    expect(res.body.signatory_id).toBe('PB9930021');
    const audit = await one<{ n: number }>(pool, "SELECT COUNT(*) AS n FROM audit_log WHERE entity_type = 'counterparty' AND entity_id = ? AND action = 'signatory_id.viewed'", [greenhill.id]);
    expect(Number(audit!.n)).toBe(1);
  });
});

describe('public API', () => {
  it('pages with cursors and filters by state', async () => {
    const seen = new Set<number>();
    let cursor: string | null = null;
    do {
      const res: request.Response = await request(app)
        .get(`/api/v1/contracts?limit=7${cursor ? `&cursor=${cursor}` : ''}`)
        .set('Authorization', `Bearer ${kestrel.readApiKey}`)
        .expect(200);
      for (const c of res.body.data) seen.add(c.id);
      cursor = res.body.next_cursor;
    } while (cursor);
    const total = await one<{ n: number }>(pool, 'SELECT COUNT(*) AS n FROM contracts WHERE org_id = ?', [orgId]);
    expect(seen.size).toBe(Number(total!.n));

    const active = await request(app).get('/api/v1/contracts?state=active&limit=200').set('Authorization', `Bearer ${kestrel.apiKey}`).expect(200);
    expect(active.body.data.every((c: any) => c.status === 'active')).toBe(true);
  });

  it('answers 429 past the key\'s rate limit', async () => {
    const created = await admin.post('/api/admin/api-keys', { name: 'tiny', access: 'read', rate_limit_per_minute: 2 }).expect(201);
    const key = created.body.key;
    // Five requests across at most two one-minute windows: one window must see a third request.
    const statuses: number[] = [];
    let limited: request.Response | undefined;
    for (let i = 0; i < 5; i++) {
      const res = await request(app).get('/api/v1/contracts?limit=1').set('Authorization', `Bearer ${key}`);
      statuses.push(res.status);
      if (res.status === 429) limited = res;
    }
    expect(statuses.slice(0, 2)).toEqual([200, 200]);
    expect(limited?.headers['retry-after']).toBeDefined();
  });

  it('rejects revoked keys and other organisations\' contracts', async () => {
    const created = await admin.post('/api/admin/api-keys', { name: 'temp', access: 'read' }).expect(201);
    await admin.post(`/api/admin/api-keys/${created.body.id}/revoke`).expect(200);
    await request(app).get('/api/v1/contracts').set('Authorization', `Bearer ${created.body.key}`).expect(401);
    const theirs = await one<{ id: number }>(pool, 'SELECT id FROM contracts WHERE org_id <> ? LIMIT 1', [orgId]);
    await request(app).get(`/api/v1/contracts/${theirs!.id}`).set('Authorization', `Bearer ${kestrel.apiKey}`).expect(404);
  });
});

describe('reports', () => {
  it('groups upcoming notice deadlines by month', async () => {
    // Earlier tests move Kestrel's clock to 2028, so check the untouched organisation.
    const res = await otherOrgAdmin.get('/api/reports/notice-deadlines').expect(200);
    expect(res.body.months).toHaveLength(12);
    const total = res.body.months.reduce((s: number, m: any) => s + m.count, 0);
    const expected = await one<{ n: number }>(
      pool,
      `SELECT COUNT(*) AS n FROM contracts c JOIN organisations o ON o.id = c.org_id
       WHERE o.name = ? AND c.status = 'active' AND c.notice_deadline BETWEEN ? AND ?`,
      [marlow.name, res.body.from, res.body.to],
    );
    expect(total).toBeGreaterThan(0);
    expect(total).toBe(Number(expected!.n));
    await owner.get('/api/reports/notice-deadlines').expect(403);
  });

  it('computes values by category and approval time', async () => {
    const cat = await admin.get('/api/reports/value-by-category').expect(200);
    expect(cat.body.categories.length).toBeGreaterThan(2);
    const time = await admin.get(`/api/reports/approval-time?from=${addDays(addMonths(new Date().toISOString().slice(0, 10), -60), 0)}`).expect(200);
    expect(time.body.count).toBeGreaterThan(0);
    expect(time.body.average_days).toBeGreaterThan(0);
  });
});
