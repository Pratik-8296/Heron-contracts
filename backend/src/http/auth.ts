import type { NextFunction, Request, Response } from 'express';
import { parse as parseCookie } from 'cookie';
import { config } from '../config.js';
import { one, pool } from '../db/pool.js';
import type { Actor } from '../lib/actor.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { forbidden, unauthorized } from '../lib/errors.js';
import { redis } from '../lib/redis.js';
import type { Role } from '../domain/types.js';

export const SESSION_COOKIE = 'heron_sid';
// Only a hash of the cookie value is stored, so a Redis dump does not hand out live sessions.
const sessionKey = (token: string) => `sess:${sha256(token)}`;

export interface SessionUser {
  id: number;
  org_id: number;
  email: string;
  name: string;
  role: Role;
  timezone: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      actor?: Actor;
      user?: SessionUser;
      sessionToken?: string;
    }
  }
}

export async function createSession(userId: number): Promise<string> {
  const token = randomToken(32);
  await redis.set(sessionKey(token), JSON.stringify({ userId, createdAt: Date.now() }), 'EX', config.SESSION_TTL_HOURS * 3600);
  return token;
}

export async function destroySession(token: string): Promise<void> {
  await redis.del(sessionKey(token));
}

export function setSessionCookie(res: Response, token: string): void {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.COOKIE_SECURE,
    path: '/',
    maxAge: config.SESSION_TTL_HOURS * 3600 * 1000,
  });
}

/** Resolves a session token (cookie) to an active user. Also used by the socket server. */
export async function userFromToken(token: string | undefined): Promise<SessionUser | null> {
  if (!token) return null;
  const raw = await redis.get(sessionKey(token));
  if (!raw) return null;
  const { userId } = JSON.parse(raw) as { userId: number };
  const user = await one<SessionUser>(pool, 'SELECT id, org_id, email, name, role, timezone FROM users WHERE id = ? AND active = 1', [userId]);
  return user ?? null;
}

export function tokenFromCookieHeader(header: string | undefined): string | undefined {
  if (!header) return undefined;
  return parseCookie(header)[SESSION_COOKIE];
}

export function userActor(u: SessionUser): Actor {
  return { type: 'user', id: u.id, orgId: u.org_id, role: u.role, name: u.name, email: u.email };
}

/**
 * Cookie-authenticated routes. State-changing requests must also carry the
 * X-Requested-With header, which a cross-site form cannot set (CSRF defence on
 * top of SameSite=Lax).
 */
export async function requireUser(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const token = tokenFromCookieHeader(req.headers.cookie);
  const user = await userFromToken(token);
  if (!user) throw unauthorized();
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.get('x-requested-with') !== 'heron') {
    throw forbidden('Missing X-Requested-With header.');
  }
  req.user = user;
  req.sessionToken = token;
  req.actor = userActor(user);
  next();
}

export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user || !roles.includes(req.user.role)) throw forbidden();
    next();
  };
}

export function actorOf(req: Request): Actor {
  if (!req.actor) throw unauthorized();
  return req.actor;
}

export function userOf(req: Request): SessionUser {
  if (!req.user) throw unauthorized();
  return req.user;
}
