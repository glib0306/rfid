// Applies db/migrations/*.sql in order, once each. Creates the database if missing.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { config } from './config.js';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../db/migrations');

export async function runMigrations(opts: { reset?: boolean } = {}) {
  const { database, ...conn } = config.db;
  const admin = await mysql.createConnection({ ...conn, multipleStatements: true });
  if (opts.reset) {
    console.log(`Dropping database ${database} ...`);
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
  }
  await admin.query(`CREATE DATABASE IF NOT EXISTS \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await admin.end();

  const db = await mysql.createConnection({ ...config.db, multipleStatements: true });
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name VARCHAR(255) PRIMARY KEY, applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
  const [rows] = await db.query('SELECT name FROM schema_migrations');
  const done = new Set((rows as { name: string }[]).map((r) => r.name));
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) {
    if (done.has(f)) continue;
    process.stdout.write(`Applying ${f} ... `);
    // MySQL DDL is not transactional; a failed migration must be fixed by hand.
    await db.query(fs.readFileSync(path.join(dir, f), 'utf8'));
    await db.query('INSERT INTO schema_migrations (name) VALUES (?)', [f]);
    console.log('done');
  }
  console.log(`Database ${database} is up to date (${files.length} migration file(s)).`);
  await db.end();
}

if (process.argv[1]?.split(path.sep).join('/').endsWith('src/migrate.ts')) {
  runMigrations({ reset: process.argv.includes('--reset') }).catch((e) => { console.error(e); process.exit(1); });
}
