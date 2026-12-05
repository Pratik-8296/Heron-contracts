import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec, pool, query } from './pool.js';
import { logger } from '../lib/logger.js';

const dir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

/** Splits a migration file into statements. Migrations never contain ';' inside strings. */
function statements(sql: string): string[] {
  return sql
    .split(/;\s*$/m)
    .map((s) => s.replace(/^\s*--.*$/gm, '').trim())
    .filter(Boolean);
}

/**
 * Applies pending migrations. Safe to run from several containers at once:
 * a MySQL named lock makes the others wait and then find nothing to do.
 */
export async function migrate(): Promise<string[]> {
  const conn = await pool.getConnection();
  const applied: string[] = [];
  try {
    await conn.query("SELECT GET_LOCK('heron_migrations', 120)");
    await exec(
      conn,
      `CREATE TABLE IF NOT EXISTS schema_migrations (
        name VARCHAR(200) PRIMARY KEY,
        applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
      )`,
    );
    const done = new Set((await query<{ name: string }>(conn, 'SELECT name FROM schema_migrations')).map((r) => r.name));
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    for (const file of files) {
      if (done.has(file)) continue;
      logger.info({ file }, 'applying migration');
      for (const stmt of statements(readFileSync(join(dir, file), 'utf8'))) {
        await conn.query(stmt);
      }
      await exec(conn, 'INSERT INTO schema_migrations (name) VALUES (?)', [file]);
      applied.push(file);
    }
  } finally {
    await conn.query("SELECT RELEASE_LOCK('heron_migrations')").catch(() => undefined);
    conn.release();
  }
  return applied;
}
