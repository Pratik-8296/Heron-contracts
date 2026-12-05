import type { NextFunction, Request, Response } from 'express';
import { config } from '../config.js';
import { pool } from '../db/pool.js';
import { QUEUES, queue } from '../lib/queue.js';

/** A small Prometheus text endpoint; per instance, so scrape each container. */
export const metrics = {
  requests: new Map<string, number>(),
  durationsMs: [] as number[],
  errors: 0,
  startedAt: Date.now(),
};

export function metricsMiddleware(req: Request, res: Response, next: NextFunction) {
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const route = req.path.startsWith('/api/v1') ? 'public_api' : req.path.startsWith('/api') ? 'app_api' : 'other';
    const key = `${route}|${req.method}|${Math.floor(res.statusCode / 100)}xx`;
    metrics.requests.set(key, (metrics.requests.get(key) ?? 0) + 1);
    metrics.durationsMs.push(Number(process.hrtime.bigint() - start) / 1e6);
    if (metrics.durationsMs.length > 2000) metrics.durationsMs.splice(0, 1000);
  });
  next();
}

export async function renderMetrics(): Promise<string> {
  const lines: string[] = [];
  const labels = `instance="${config.INSTANCE_ID}"`;
  lines.push('# TYPE heron_http_requests_total counter');
  for (const [key, n] of metrics.requests) {
    const [route, method, status] = key.split('|');
    lines.push(`heron_http_requests_total{${labels},route="${route}",method="${method}",status="${status}"} ${n}`);
  }
  const sorted = [...metrics.durationsMs].sort((a, b) => a - b);
  const pct = (p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]! : 0);
  lines.push('# TYPE heron_http_request_duration_ms summary');
  for (const p of [0.5, 0.9, 0.99]) lines.push(`heron_http_request_duration_ms{${labels},quantile="${p}"} ${pct(p).toFixed(1)}`);
  lines.push(`heron_http_errors_total{${labels}} ${metrics.errors}`);
  lines.push(`heron_process_uptime_seconds{${labels}} ${Math.round((Date.now() - metrics.startedAt) / 1000)}`);
  lines.push(`heron_process_resident_memory_bytes{${labels}} ${process.memoryUsage().rss}`);
  const p = pool.pool as unknown as { _allConnections?: { length: number }; _freeConnections?: { length: number } };
  lines.push(`heron_db_pool_connections{${labels},state="all"} ${p._allConnections?.length ?? 0}`);
  lines.push(`heron_db_pool_connections{${labels},state="free"} ${p._freeConnections?.length ?? 0}`);
  lines.push('# TYPE heron_queue_jobs gauge');
  for (const name of Object.values(QUEUES)) {
    try {
      const counts = await queue(name).getJobCounts('waiting', 'active', 'delayed', 'failed');
      for (const [state, n] of Object.entries(counts)) lines.push(`heron_queue_jobs{queue="${name}",state="${state}"} ${n}`);
    } catch {
      /* redis unavailable: skip */
    }
  }
  return `${lines.join('\n')}\n`;
}
