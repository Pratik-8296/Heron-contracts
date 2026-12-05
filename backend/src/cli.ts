/**
 * Operational commands, run inside the backend image:
 *   docker compose run --rm cli <command> [options]
 *
 *   migrate                         apply database migrations
 *   seed [--reset]                  demo organisations, users, rules, contracts
 *   load-large [--count N] [--org ID]
 *   daily-check --date YYYY-MM-DD [--org ID]
 *   create-api-key --org ID --name NAME [--access read|read_write]
 */
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { exec, one, pool } from './db/pool.js';
import { migrate } from './db/migrate.js';
import { runDailyCheckAll, runDailyCheckForOrg } from './domain/dailyCheck.js';
import { loadLarge } from './cli/loadLarge.js';
import { DEMO_PASSWORD, ORGS, seed } from './cli/seed.js';
import { randomToken, sha256 } from './lib/crypto.js';
import { isValidIsoDate } from './lib/dates.js';
import { closeQueues } from './lib/queue.js';
import { redis } from './lib/redis.js';
import { ensureBucket } from './lib/storage.js';

const [command, ...rest] = process.argv.slice(2);
const { values } = parseArgs({
  args: rest,
  options: {
    reset: { type: 'boolean', default: false },
    count: { type: 'string' },
    org: { type: 'string' },
    date: { type: 'string' },
    name: { type: 'string' },
    access: { type: 'string', default: 'read_write' },
  },
  allowPositionals: true,
});

async function main() {
  switch (command) {
    case 'setup': {
      // Run once at stack start: wait for dependencies, migrate, create the bucket.
      await retry('database', () => pool.query('SELECT 1'));
      const applied = await migrate();
      console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date.');
      await retry('object storage', ensureBucket);
      console.log('Setup complete.');
      break;
    }
    case 'migrate': {
      const applied = await migrate();
      console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date.');
      break;
    }
    case 'seed': {
      await migrate();
      await seed({ reset: values.reset! });
      console.log('\nDemo logins (password for everyone: %s)', DEMO_PASSWORD);
      for (const o of ORGS) {
        console.log(`\n  ${o.name}`);
        for (const u of o.users) console.log(`    ${u.role.padEnd(8)} ${u.key}@${o.domain}  (${u.name})`);
        console.log(`    API key (read-write): ${o.apiKey}`);
        console.log(`    API key (read-only):  ${o.readApiKey}`);
      }
      break;
    }
    case 'load-large': {
      const count = Number(values.count ?? 200_000);
      if (!Number.isInteger(count) || count <= 0) throw new Error('--count must be a positive integer');
      await loadLarge({ count, orgId: values.org ? Number(values.org) : undefined });
      break;
    }
    case 'daily-check': {
      if (values.date && !isValidIsoDate(values.date)) throw new Error('--date must be YYYY-MM-DD');
      const results = values.org
        ? [await runDailyCheckForOrg(Number(values.org), values.date!, 'manual:cli')]
        : await runDailyCheckAll('manual:cli', values.date);
      console.table(results);
      break;
    }
    case 'create-api-key': {
      const orgId = Number(values.org);
      const org = await one<{ id: number }>(pool, 'SELECT id FROM organisations WHERE id = ?', [orgId]);
      if (!org) throw new Error('--org must be an organisation id');
      const admin = await one<{ id: number }>(pool, "SELECT id FROM users WHERE org_id = ? AND role = 'admin' ORDER BY id LIMIT 1", [orgId]);
      if (!admin) throw new Error('The organisation has no Admin');
      const access = values.access === 'read' ? 'read' : 'read_write';
      const prefix = `hk_${randomBytes(4).toString('hex')}`;
      const key = `${prefix}_${randomToken(24)}`;
      await exec(pool, 'INSERT INTO api_keys (org_id, name, key_prefix, key_hash, access, rate_limit_per_minute, created_by) VALUES (?, ?, ?, ?, ?, 120, ?)', [orgId, values.name ?? 'CLI key', prefix, sha256(key), access, admin.id]);
      console.log(key);
      break;
    }
    default:
      console.log('Commands: migrate | seed [--reset] | load-large [--count N] [--org ID] | daily-check [--date YYYY-MM-DD] [--org ID] | create-api-key --org ID [--name N] [--access read|read_write]');
      process.exitCode = command ? 1 : 0;
  }
}

async function retry(what: string, fn: () => Promise<unknown>, attempts = 60): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      await fn();
      return;
    } catch (err) {
      if (i >= attempts) throw err;
      if (i % 5 === 1) console.log(`Waiting for ${what}... (${(err as Error).message})`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await Promise.allSettled([closeQueues(), pool.end(), redis.quit()]);
    // The realtime emitter holds its own Redis connection; don't wait on it.
    setTimeout(() => process.exit(process.exitCode ?? 0), 200).unref();
  });
