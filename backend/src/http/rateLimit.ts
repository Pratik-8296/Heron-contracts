import { redis } from '../lib/redis.js';

export interface RateResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetSeconds: number;
}

/**
 * Fixed-window counter in Redis, shared by every API instance. One window per
 * minute; the first request in a window sets its expiry.
 */
export async function hitRateLimit(bucket: string, limit: number, windowSeconds = 60): Promise<RateResult> {
  const window = Math.floor(Date.now() / 1000 / windowSeconds);
  const key = `rl:${bucket}:${window}`;
  const [[, count], [, ttl]] = (await redis.multi().incr(key).ttl(key).exec()) as [[null, number], [null, number]];
  if (ttl < 0) await redis.expire(key, windowSeconds);
  const resetSeconds = ttl > 0 ? ttl : windowSeconds;
  return { allowed: count <= limit, limit, remaining: Math.max(0, limit - count), resetSeconds };
}
