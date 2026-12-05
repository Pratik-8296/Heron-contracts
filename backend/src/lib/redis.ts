import { Redis } from 'ioredis';
import { config } from '../config.js';

/** General-purpose connection (sessions, rate limits, presence). */
export const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 3, lazyConnect: false });

/** BullMQ needs connections that never give up on a request. */
export function bullConnection(): Redis {
  return new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
}

export function newRedis(): Redis {
  return new Redis(config.REDIS_URL, { maxRetriesPerRequest: 3 });
}
