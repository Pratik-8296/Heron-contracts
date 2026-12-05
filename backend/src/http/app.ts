import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import swaggerUi from 'swagger-ui-express';
import { config } from '../config.js';
import { pingDb } from '../db/pool.js';
import { HttpError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { redis } from '../lib/redis.js';
import { pingStorage } from '../lib/storage.js';
import { metrics, metricsMiddleware, renderMetrics } from './metrics.js';
import { openApiSpec } from './openapi.js';
import { publicApi } from './publicApi.js';
import { accountRouter } from './routes/account.js';
import { adminRouter } from './routes/admin.js';
import { contractsRouter } from './routes/contracts.js';
import { counterpartiesRouter } from './routes/counterparties.js';
import { reportsRouter } from './routes/reports.js';
import { rulesRouter } from './routes/rules.js';

let shuttingDown = false;
export function markShuttingDown() {
  shuttingDown = true;
}

export function createApp() {
  const app = express();
  app.set('trust proxy', true);
  app.disable('x-powered-by');
  app.use(metricsMiddleware);
  app.use((_req, res, next) => {
    // Shows which API container answered: handy when checking the load balancer.
    res.setHeader('X-Served-By', config.INSTANCE_ID);
    next();
  });
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    next();
  });

  // Liveness: the process is up and serving. No dependencies checked, so a
  // database blip doesn't make the load balancer kill healthy containers.
  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' });
  });
  // Readiness: can this instance serve traffic right now?
  app.get('/readyz', async (_req, res) => {
    const checks: Record<string, string> = {};
    const run = async (name: string, fn: () => Promise<unknown>) => {
      try {
        await Promise.race([fn(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 2000))]);
        checks[name] = 'ok';
      } catch (err) {
        checks[name] = (err as Error).message || 'failed';
      }
    };
    await Promise.all([run('database', pingDb), run('redis', () => redis.ping()), run('storage', pingStorage)]);
    const ready = !shuttingDown && Object.values(checks).every((v) => v === 'ok');
    res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : shuttingDown ? 'shutting_down' : 'not_ready', checks });
  });
  app.get('/metrics', async (_req, res) => {
    res.type('text/plain; version=0.0.4').send(await renderMetrics());
  });

  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false, limit: '100kb' }));

  app.use('/api/v1', publicApi);
  app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec, { customSiteTitle: 'Heron Contracts API' }));

  app.use('/api', accountRouter);
  app.use('/api/contracts', contractsRouter);
  app.use('/api/counterparties', counterpartiesRouter);
  app.use('/api/rules', rulesRouter);
  app.use('/api/reports', reportsRouter);
  app.use('/api/admin', adminRouter);

  app.use('/api', (_req, _res) => {
    throw new HttpError(404, 'not_found', 'Endpoint not found.');
  });

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    let status = 500;
    let body: { code: string; message: string; details?: unknown };
    if (err instanceof HttpError) {
      status = err.status;
      body = { code: err.code, message: err.message, details: err.details };
    } else if (err instanceof multer.MulterError) {
      status = 400;
      body = { code: 'bad_upload', message: err.code === 'LIMIT_FILE_SIZE' ? 'The file is larger than 10 MB.' : err.message };
    } else if ((err as any)?.type === 'entity.parse.failed') {
      status = 400;
      body = { code: 'bad_json', message: 'The request body is not valid JSON.' };
    } else if ((err as any)?.code === 'ER_DUP_ENTRY') {
      status = 409;
      body = { code: 'conflict', message: 'That already exists.' };
    } else {
      logger.error({ err, path: req.path, method: req.method }, 'unhandled error');
      body = { code: 'internal', message: 'Something went wrong on our side.' };
    }
    if (status >= 500) metrics.errors++;
    res.status(status).json({ error: body });
  });

  return app;
}
