#!/usr/bin/env node
/* ─────────────────────────────────────────────────────────────────────
   Versioned SQL migrations.

   Applies migrations/YYYY-MM-DD_NN_name.sql files in name order, each in
   its own transaction, and records them in the schema_migrations table
   so every file runs exactly once per database.

     npm run migrate                       apply everything pending
     npm run migrate -- --status           list applied / pending, change nothing
     npm run migrate -- --dry-run          show what would be applied
     npm run migrate -- --to 2026-12-20_01 apply up to and including that one

   Connection settings come from the same POSTGRESQL_* variables (.env)
   the server uses. Files in migrations/legacy/ are history only and are
   never run by this script.
   ───────────────────────────────────────────────────────────────────── */
const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const { Client } = require('pg');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'migrations');
const FILE_RX        = /^\d{4}-\d{2}-\d{2}_\d{2}_[a-z0-9_]+\.sql$/;
const LOCK_KEY       = 4826151; // pg_advisory_lock key: one migrator at a time

function listMigrationFiles(dir = MIGRATIONS_DIR) {
  return fs.readdirSync(dir)
    .filter(f => FILE_RX.test(f))
    .sort()
    .map(file => {
      const sql = fs.readFileSync(path.join(dir, file), 'utf8');
      return {
        name: file.replace(/\.sql$/, ''),
        file,
        sql,
        checksum: crypto.createHash('sha256').update(sql).digest('hex')
      };
    });
}

async function ensureTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name       varchar(200) PRIMARY KEY,
      checksum   char(64)     NOT NULL,
      applied_at timestamptz  NOT NULL DEFAULT now()
    )`);
}

async function appliedMigrations(client) {
  const exists = await client.query(`SELECT to_regclass('public.schema_migrations') AS t`);
  if (!exists.rows[0].t) return new Map();
  const { rows } = await client.query(`SELECT name, checksum FROM schema_migrations`);
  return new Map(rows.map(r => [r.name, r.checksum.trim()]));
}

/** Pending migration names; safe to call from a running server (read-only). */
async function pendingMigrations(client, dir = MIGRATIONS_DIR) {
  const applied = await appliedMigrations(client);
  return listMigrationFiles(dir).filter(m => !applied.has(m.name)).map(m => m.name);
}

/**
 * Apply pending migrations. `client` must be connected; it is not closed.
 * Returns the names applied (or that would be, with dryRun).
 */
async function migrate(client, { to = null, dryRun = false, dir = MIGRATIONS_DIR, log = console.log } = {}) {
  const files = listMigrationFiles(dir);
  if (to && !files.some(m => m.name.startsWith(to))) {
    throw new Error(`--to ${to}: no migration with that name`);
  }

  await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
  try {
    await ensureTable(client);
    const applied = await appliedMigrations(client);

    for (const m of files) {
      if (applied.has(m.name) && applied.get(m.name) !== m.checksum) {
        log(`! ${m.name} was edited after it was applied; the change will NOT be re-run. Add a new migration instead.`);
      }
    }

    const pending = [];
    for (const m of files) {
      if (!applied.has(m.name)) pending.push(m);
      if (to && m.name.startsWith(to)) break;
    }

    if (!pending.length) {
      log('Database is up to date.');
      return [];
    }

    for (const m of pending) {
      if (dryRun) {
        log(`would apply ${m.name}`);
        continue;
      }
      log(`applying ${m.name} ...`);
      try {
        await client.query('BEGIN');
        await client.query(m.sql);
        await client.query(
          'INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)',
          [m.name, m.checksum]
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        err.message = `${m.name} failed and was rolled back: ${err.message}`;
        throw err;
      }
      log(`applied  ${m.name}`);
    }
    return pending.map(m => m.name);
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => {});
  }
}

async function status(client, { dir = MIGRATIONS_DIR, log = console.log } = {}) {
  const applied = await appliedMigrations(client);
  for (const m of listMigrationFiles(dir)) {
    const state = !applied.has(m.name)              ? 'pending '
                : applied.get(m.name) !== m.checksum ? 'EDITED  '
                :                                      'applied ';
    log(`${state} ${m.name}`);
  }
}

function clientFromEnv() {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  return new Client({
    host:     process.env.POSTGRESQL_HOST,
    user:     process.env.POSTGRESQL_USER,
    database: process.env.POSTGRESQL_DATABASE,
    password: process.env.POSTGRESQL_PASSWORD,
    port:     parseInt(process.env.POSTGRESQL_PORT, 10) || 5432
  });
}

async function main(argv) {
  const args   = argv.slice(2);
  const toIdx  = args.indexOf('--to');
  const to     = toIdx >= 0 ? args[toIdx + 1] : null;
  if (toIdx >= 0 && !to) throw new Error('--to needs a migration name, e.g. --to 2026-12-20_01');

  const client = clientFromEnv();
  await client.connect();
  try {
    console.log(`Database: ${client.database} on ${client.host}`);
    if (args.includes('--status')) return await status(client);
    await migrate(client, { to, dryRun: args.includes('--dry-run') });
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main(process.argv).catch(err => {
    console.error(err.message);
    process.exit(1);
  });
}

module.exports = { migrate, pendingMigrations, listMigrationFiles, status, clientFromEnv };
