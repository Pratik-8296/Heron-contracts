import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { config } from '../config.js';
import { exec, pool, query } from '../db/pool.js';
import { enqueue } from '../lib/queue.js';
import type { WebhookEvent } from './types.js';

export async function dispatchWebhookEvent(orgId: number, event: WebhookEvent, data: unknown): Promise<void> {
  const hooks = await query<{ id: number; events: string | string[] }>(
    pool,
    'SELECT id, events FROM webhooks WHERE org_id = ? AND enabled = 1 AND deleted_at IS NULL',
    [orgId],
  );
  const subscribed = hooks.filter((h) => {
    const events = typeof h.events === 'string' ? JSON.parse(h.events) : h.events;
    return events.includes(event);
  });
  if (!subscribed.length) return;
  const eventId = randomUUID();
  const payload = { id: eventId, type: event, created_at: new Date().toISOString(), organisation_id: orgId, data };
  for (const hook of subscribed) {
    const res = await exec(
      pool,
      'INSERT INTO webhook_deliveries (org_id, webhook_id, event_id, event, payload) VALUES (?, ?, ?, ?, ?)',
      [orgId, hook.id, eventId, event, JSON.stringify(payload)],
    );
    await enqueueDelivery(res.insertId);
  }
}

export async function enqueueDelivery(deliveryId: number): Promise<void> {
  await enqueue('webhook', 'deliver', { deliveryId }, { attempts: 6, backoff: { type: 'exponential', delay: 10_000 } });
}

function isPrivateAddress(ip: string): boolean {
  if (ip.includes(':')) {
    const v = ip.toLowerCase();
    if (v.startsWith('::ffff:')) return isPrivateAddress(v.slice(7));
    return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
  }
  const [a, b] = ip.split('.').map(Number) as [number, number];
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/**
 * Rejects URLs that would let a tenant reach internal services (SSRF), unless
 * WEBHOOK_ALLOW_PRIVATE_TARGETS is set (it is in the local Compose setup, so
 * testers can point webhooks at containers or their own machine).
 */
export async function assertSafeWebhookUrl(raw: string): Promise<void> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Enter a valid URL');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Webhook URLs must use http or https');
  if (config.WEBHOOK_ALLOW_PRIVATE_TARGETS) return;
  if (url.protocol !== 'https:') throw new Error('Webhook URLs must use https');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
  if (addresses.some(isPrivateAddress)) throw new Error('Webhook URLs must point to a public address');
}
