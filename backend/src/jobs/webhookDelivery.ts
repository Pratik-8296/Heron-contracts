import { createHmac } from 'node:crypto';
import { exec, one, pool } from '../db/pool.js';
import { assertSafeWebhookUrl } from '../domain/webhooks.js';

export function signPayload(secret: string, body: string, timestamp: number): string {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

/** Delivers once. Throws on failure so the queue retries with backoff. */
export async function deliverWebhook(deliveryId: number, isLastAttempt: boolean): Promise<void> {
  const d = await one<any>(
    pool,
    `SELECT d.id, d.event, d.event_id, d.payload, d.status, w.url, w.secret, w.enabled, w.deleted_at
     FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id WHERE d.id = ?`,
    [deliveryId],
  );
  if (!d || d.status === 'succeeded') return;
  if (!d.enabled || d.deleted_at) {
    await exec(pool, "UPDATE webhook_deliveries SET status = 'failed', last_error = 'Webhook disabled or deleted' WHERE id = ?", [deliveryId]);
    return;
  }
  const body = typeof d.payload === 'string' ? d.payload : JSON.stringify(d.payload);
  const ts = Math.floor(Date.now() / 1000);
  let status: number | null = null;
  let error: string | null = null;
  try {
    // Re-checked at send time too, in case DNS now points somewhere internal.
    await assertSafeWebhookUrl(d.url);
    const res = await fetch(d.url, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Heron-Webhooks/1.0',
        'X-Heron-Event': d.event,
        'X-Heron-Delivery': String(d.id),
        'X-Heron-Event-Id': d.event_id,
        'X-Heron-Signature': `t=${ts},v1=${signPayload(d.secret, body, ts)}`,
      },
      body,
    });
    status = res.status;
    await res.body?.cancel().catch(() => undefined);
    if (res.status < 200 || res.status >= 300) error = `HTTP ${res.status}`;
  } catch (err) {
    error = (err as Error).message.slice(0, 900);
  }
  const final = error ? (isLastAttempt ? 'failed' : 'pending') : 'succeeded';
  await exec(
    pool,
    'UPDATE webhook_deliveries SET status = ?, attempts = attempts + 1, response_status = ?, last_error = ?, last_attempt_at = CURRENT_TIMESTAMP(3) WHERE id = ?',
    [final, status, error, deliveryId],
  );
  if (error) throw new Error(`Webhook delivery ${deliveryId} failed: ${error}`);
}
