import { createServer } from 'node:http';
import { config } from './config.js';
import { pool } from './db/pool.js';
import { createApp, markShuttingDown } from './http/app.js';
import { logger } from './lib/logger.js';
import { closeQueues } from './lib/queue.js';
import { redis } from './lib/redis.js';
import { attachSocketServer } from './realtime/socket.js';

const app = createApp();
const server = createServer(app);
const io = attachSocketServer(server);

server.keepAliveTimeout = 65_000; // longer than nginx's upstream keepalive
server.listen(config.PORT, () => logger.info({ port: config.PORT }, 'api listening'));

async function shutdown(signal: string) {
  logger.info({ signal }, 'shutting down');
  // Fail readiness first so the load balancer stops sending new requests.
  markShuttingDown();
  await new Promise((r) => setTimeout(r, config.NODE_ENV === 'production' ? 5000 : 500));
  io.close();
  server.close(async () => {
    await Promise.allSettled([pool.end(), closeQueues(), redis.quit()]);
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 15_000).unref();
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
