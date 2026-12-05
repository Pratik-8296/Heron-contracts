import type { Server as HttpServer } from 'node:http';
import { createAdapter } from '@socket.io/redis-adapter';
import { Server, type Socket } from 'socket.io';
import { one, pool } from '../db/pool.js';
import { canView } from '../domain/contracts/repo.js';
import { tokenFromCookieHeader, userActor, userFromToken, type SessionUser } from '../http/auth.js';
import { logger } from '../lib/logger.js';
import { contractRoom, orgRoom, userRoom } from '../lib/realtime.js';
import { newRedis, redis } from '../lib/redis.js';

/**
 * Live updates. Sockets use the websocket transport only, so they work behind
 * a round-robin load balancer without sticky sessions; the Redis adapter fans
 * events out across API instances.
 *
 * Presence ("who else is viewing this contract") lives in a Redis hash per
 * contract: socket id → viewer + last heartbeat. Entries from crashed instances
 * age out because readers ignore heartbeats older than PRESENCE_TTL_MS.
 */
const PRESENCE_TTL_MS = 75_000;
const presenceKey = (contractId: number) => `presence:contract:${contractId}`;

interface Viewer {
  userId: number;
  name: string;
  role: string;
  at: number;
}

export function attachSocketServer(server: HttpServer): Server {
  const io = new Server(server, {
    path: '/socket.io',
    transports: ['websocket'],
    serveClient: false,
    adapter: createAdapter(newRedis(), newRedis()),
  });

  io.use(async (socket, next) => {
    try {
      const user = await userFromToken(tokenFromCookieHeader(socket.handshake.headers.cookie));
      if (!user) return next(new Error('unauthorized'));
      socket.data.user = user;
      socket.data.watching = new Set<number>();
      next();
    } catch (err) {
      next(err as Error);
    }
  });

  io.on('connection', (socket: Socket) => {
    const user = socket.data.user as SessionUser;
    socket.join([orgRoom(user.org_id), userRoom(user.id)]);

    socket.on('contract:watch', async (contractId: unknown) => {
      const id = Number(contractId);
      if (!Number.isSafeInteger(id) || id <= 0) return;
      try {
        const c = await one<{ id: number; org_id: number; owner_id: number }>(pool, 'SELECT id, org_id, owner_id FROM contracts WHERE id = ?', [id]);
        if (!c || !(await canView(pool, userActor(user), c))) return;
        socket.join(contractRoom(id));
        (socket.data.watching as Set<number>).add(id);
        await touch(id, socket.id, user);
        await broadcastPresence(io, id);
      } catch (err) {
        logger.warn({ err }, 'contract:watch failed');
      }
    });

    socket.on('contract:unwatch', async (contractId: unknown) => {
      const id = Number(contractId);
      if (!(socket.data.watching as Set<number>).has(id)) return;
      (socket.data.watching as Set<number>).delete(id);
      socket.leave(contractRoom(id));
      await redis.hdel(presenceKey(id), socket.id);
      await broadcastPresence(io, id);
    });

    // Clients ping every 30s while a contract page is open.
    socket.on('presence:ping', async () => {
      for (const id of socket.data.watching as Set<number>) await touch(id, socket.id, user);
    });

    socket.on('disconnect', async () => {
      for (const id of socket.data.watching as Set<number>) {
        await redis.hdel(presenceKey(id), socket.id).catch(() => undefined);
        await broadcastPresence(io, id).catch(() => undefined);
      }
    });
  });

  return io;
}

async function touch(contractId: number, socketId: string, user: SessionUser) {
  const v: Viewer = { userId: user.id, name: user.name, role: user.role, at: Date.now() };
  await redis.multi().hset(presenceKey(contractId), socketId, JSON.stringify(v)).pexpire(presenceKey(contractId), PRESENCE_TTL_MS * 2).exec();
}

async function broadcastPresence(io: Server, contractId: number) {
  const all = await redis.hgetall(presenceKey(contractId));
  const now = Date.now();
  const byUser = new Map<number, Omit<Viewer, 'at'>>();
  const stale: string[] = [];
  for (const [sid, raw] of Object.entries(all)) {
    const v = JSON.parse(raw) as Viewer;
    if (now - v.at > PRESENCE_TTL_MS) stale.push(sid);
    else byUser.set(v.userId, { userId: v.userId, name: v.name, role: v.role });
  }
  if (stale.length) await redis.hdel(presenceKey(contractId), ...stale);
  io.to(contractRoom(contractId)).emit('presence', { contractId, viewers: [...byUser.values()] });
}
