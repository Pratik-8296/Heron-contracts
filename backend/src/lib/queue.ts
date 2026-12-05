import { Queue, type JobsOptions } from 'bullmq';
import { bullConnection } from './redis.js';

export const QUEUES = {
  extraction: 'extraction',
  email: 'email',
  webhook: 'webhook',
  export: 'export',
  maintenance: 'maintenance',
} as const;

export type QueueName = (typeof QUEUES)[keyof typeof QUEUES];

const connection = bullConnection();
const queues = new Map<QueueName, Queue>();

export function queue(name: QueueName): Queue {
  let q = queues.get(name);
  if (!q) {
    q = new Queue(name, {
      connection,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 5_000 },
        removeOnComplete: { age: 24 * 3600, count: 1000 },
        removeOnFail: { age: 7 * 24 * 3600 },
      },
    });
    queues.set(name, q);
  }
  return q;
}

export async function enqueue(name: QueueName, jobName: string, data: unknown, opts?: JobsOptions): Promise<void> {
  await queue(name).add(jobName, data, opts);
}

export async function closeQueues(): Promise<void> {
  await Promise.all([...queues.values()].map((q) => q.close()));
  connection.disconnect();
}
