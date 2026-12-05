import mysql, { type Pool, type PoolConnection, type ResultSetHeader } from 'mysql2/promise';
import { config } from '../config.js';

export const pool: Pool = mysql.createPool({
  host: config.DATABASE_HOST,
  port: config.DATABASE_PORT,
  user: config.DATABASE_USER,
  password: config.DATABASE_PASSWORD,
  database: config.DATABASE_NAME,
  connectionLimit: config.DATABASE_POOL_SIZE,
  // Calendar dates must stay strings; DATETIMEs are stored and read as UTC.
  dateStrings: ['DATE'],
  timezone: 'Z',
  decimalNumbers: true,
  multipleStatements: false,
  namedPlaceholders: false,
  supportBigNumbers: true,
});

/** Anything that can run a query: the pool or a connection inside a transaction. */
export type Db = Pool | PoolConnection;

export async function query<T = any>(db: Db, sql: string, params: unknown[] = []): Promise<T[]> {
  const [rows] = await db.query(sql, params);
  return rows as T[];
}

export async function one<T = any>(db: Db, sql: string, params: unknown[] = []): Promise<T | undefined> {
  const rows = await query<T>(db, sql, params);
  return rows[0];
}

export async function exec(db: Db, sql: string, params: unknown[] = []): Promise<ResultSetHeader> {
  const [res] = await db.query(sql, params);
  return res as ResultSetHeader;
}

export async function tx<T>(fn: (conn: PoolConnection) => Promise<T>): Promise<T> {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback().catch(() => undefined);
    throw err;
  } finally {
    conn.release();
  }
}

export async function pingDb(): Promise<void> {
  await pool.query('SELECT 1');
}
