// Encrypted local backups (SRS 9.6, HRS-SERVER-001..005).
// mysqldump -> gzip -> AES-256-GCM -> BACKUP_DIR. File layout:
//   "SCRB1" | salt(16) | iv(12) | ciphertext ... | authTag(16)
// The key is derived from BACKUP_KEY with scrypt. Without BACKUP_KEY, backups are refused,
// so student data is never written to disk unencrypted.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pipeline, Transform, Writable } from 'node:stream';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { query, one, exec } from '../lib/db.js';
import { getSettings } from './settings.js';
import { raiseAlert } from './alerts.js';

const pipe = promisify(pipeline);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const BACKUP_DIR = process.env.BACKUP_DIR || path.join(ROOT, 'backups');
const MAGIC = Buffer.from('SCRB1');

function binDir() {
  if (process.env.MYSQL_BIN_DIR) return process.env.MYSQL_BIN_DIR;
  return fs.existsSync('C:\\xampp\\mysql\\bin\\mysqldump.exe') ? 'C:\\xampp\\mysql\\bin' : '';
}
const tool = (name: string) => (binDir() ? path.join(binDir(), process.platform === 'win32' ? `${name}.exe` : name) : name);

function keyFrom(salt: Buffer) {
  const secret = process.env.BACKUP_KEY;
  if (!secret || secret.length < 16) throw new Error('BACKUP_KEY is not set (at least 16 characters). Backups are refused so data is never stored unencrypted.');
  return crypto.scryptSync(secret, salt, 32);
}

const dbArgs = () => [`--host=${config.db.host}`, `--port=${config.db.port}`, `--user=${config.db.user}`];
const dbEnv = () => ({ ...process.env, MYSQL_PWD: config.db.password });

export async function runBackup(userId: number | null, note = 'manual') {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const file = path.join(BACKUP_DIR, `${config.db.database}-${stamp}.sql.gz.enc`);
  const res = await exec(`INSERT INTO backup_history (started_at, status, file_path, initiated_by, notes) VALUES (NOW(3), 'running', ?, ?, ?)`, [file, userId, note]);
  const id = res.insertId;
  try {
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', keyFrom(salt), iv);
    const out = fs.createWriteStream(file);
    out.write(Buffer.concat([MAGIC, salt, iv]));
    const dump = spawn(tool('mysqldump'), [...dbArgs(), '--single-transaction', '--routines', '--triggers', '--hex-blob', '--default-character-set=utf8mb4', config.db.database],
      { env: dbEnv(), windowsHide: true });
    let stderr = '';
    dump.stderr.on('data', (d) => { stderr += d; });
    const exited = new Promise<number>((resolve, reject) => { dump.on('error', reject); dump.on('close', (code) => resolve(code ?? 1)); });
    await pipe(dump.stdout, zlib.createGzip({ level: 6 }), cipher, out, );
    const code = await exited;
    if (code !== 0) throw new Error(`mysqldump exited with ${code}: ${stderr.slice(-300)}`);
    fs.appendFileSync(file, cipher.getAuthTag());
    const size = fs.statSync(file).size;
    await exec(`UPDATE backup_history SET status = 'success', finished_at = NOW(3), size_bytes = ? WHERE id = ?`, [size, id]);
    return { id, file, sizeBytes: size };
  } catch (e) {
    await exec(`UPDATE backup_history SET status = 'failed', finished_at = NOW(3), notes = ? WHERE id = ?`, [`${note}: ${(e as Error).message}`.slice(0, 255), id]);
    try { fs.unlinkSync(file); } catch { /* nothing written */ }
    throw e;
  }
}

/** Streams the decrypted, decompressed SQL of a backup into `sink`. Throws if the file was altered. */
async function decryptTo(file: string, sink: NodeJS.WritableStream) {
  const st = fs.statSync(file);
  const fd = fs.openSync(file, 'r');
  const head = Buffer.alloc(MAGIC.length + 28);
  fs.readSync(fd, head, 0, head.length, 0);
  const tag = Buffer.alloc(16);
  fs.readSync(fd, tag, 0, 16, st.size - 16);
  fs.closeSync(fd);
  if (!head.slice(0, MAGIC.length).equals(MAGIC)) throw new Error('Not a SmartCampus backup file');
  const salt = head.slice(MAGIC.length, MAGIC.length + 16);
  const iv = head.slice(MAGIC.length + 16, MAGIC.length + 28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyFrom(salt), iv);
  decipher.setAuthTag(tag);
  await pipe(fs.createReadStream(file, { start: head.length, end: st.size - 17 }), decipher, zlib.createGunzip(), sink as Writable);
}

/** Restore test without touching the database: decrypts and decompresses the whole file (HRS-SERVER-005). */
export async function verifyBackup(id: number) {
  const b = await one<{ file_path: string }>(`SELECT file_path FROM backup_history WHERE id = ? AND status = 'success'`, [id]);
  if (!b || !fs.existsSync(b.file_path)) throw new Error('Backup file not found');
  let bytes = 0;
  let tables = 0;
  const counter = new Writable({ write(chunk: Buffer, _e, cb) { bytes += chunk.length; tables += (chunk.toString('latin1').match(/CREATE TABLE/g) || []).length; cb(); } });
  await decryptTo(b.file_path, counter);
  return { ok: true, sqlBytes: bytes, tables };
}

/** Replaces the live database with a backup. The caller must have confirmed this explicitly. */
export async function restoreBackup(id: number, userId: number) {
  const b = await one<{ file_path: string; started_at: Date }>(`SELECT file_path, started_at FROM backup_history WHERE id = ? AND status = 'success'`, [id]);
  if (!b || !fs.existsSync(b.file_path)) throw new Error('Backup file not found');
  await verifyBackup(id); // never start a restore from a damaged file
  const mysql = spawn(tool('mysql'), [...dbArgs(), '--default-character-set=utf8mb4', config.db.database], { env: dbEnv(), windowsHide: true });
  let stderr = '';
  mysql.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise<number>((resolve, reject) => { mysql.on('error', reject); mysql.on('close', (code) => resolve(code ?? 1)); });
  await decryptTo(b.file_path, mysql.stdin);
  const code = await exited;
  if (code !== 0) throw new Error(`mysql exited with ${code}: ${stderr.slice(-300)}`);
  // backup_history was replaced by the restored copy; record the restore and the file again.
  await exec(`INSERT INTO backup_history (started_at, finished_at, status, file_path, initiated_by, notes) VALUES (NOW(3), NOW(3), 'success', ?, ?, ?)`,
    [b.file_path, userId, `restored database from backup taken ${b.started_at.toISOString()}`]);
  return { restoredFrom: b.started_at };
}

export async function listBackups() {
  const rows = await query<{ id: number; file_path: string | null }>(
    `SELECT b.id, b.started_at AS startedAt, b.finished_at AS finishedAt, b.status, b.file_path, b.size_bytes AS sizeBytes, b.notes, u.username AS initiatedBy
       FROM backup_history b LEFT JOIN users u ON u.id = b.initiated_by ORDER BY b.id DESC LIMIT 200`);
  return rows.map((r) => ({ ...r, fileName: r.file_path ? path.basename(r.file_path) : null, fileExists: !!r.file_path && fs.existsSync(r.file_path), file_path: undefined }));
}

let lastAuto = 0;
/** Called every minute: takes a scheduled backup when due and prunes old automatic ones. */
export async function backupTick() {
  const s = await getSettings();
  const every = Number(s.backup_interval_minutes) || 0;
  if (!every || !process.env.BACKUP_KEY) return;
  if (!lastAuto) {
    const last = await one<{ t: Date | null }>(`SELECT MAX(started_at) AS t FROM backup_history WHERE status = 'success' AND notes = 'scheduled'`);
    lastAuto = last?.t ? last.t.getTime() : 1;
  }
  if (Date.now() - lastAuto < every * 60_000) return;
  lastAuto = Date.now();
  try {
    await runBackup(null, 'scheduled');
  } catch (e) {
    await raiseAlert({ type: 'backup.failed', severity: 'critical', message: `Scheduled backup failed: ${(e as Error).message}`.slice(0, 255) },
      { dedupeKey: 'backup.failed', cooldownMs: 3_600_000 });
    return;
  }
  const keep = Math.max(1, Number(s.backup_keep) || 96);
  const old = await query<{ id: number; file_path: string }>(
    `SELECT id, file_path FROM backup_history WHERE status = 'success' AND notes = 'scheduled' ORDER BY id DESC LIMIT 100000 OFFSET ?`, [keep]);
  for (const o of old) {
    try { fs.unlinkSync(o.file_path); } catch { /* already gone */ }
    await exec(`UPDATE backup_history SET notes = 'scheduled (pruned)' WHERE id = ?`, [o.id]);
  }
}

/** Deletes raw events older than the retention period, if one is configured (SRS 7, 8.5). */
export async function retentionTick() {
  const s = await getSettings();
  const days = Number(s.retention_days_events) || 0;
  if (days < 30) return; // 0 = keep forever; never purge less than 30 days
  let total = 0;
  for (const table of ['access_events', 'passage_events', 'room_events', 'bus_events', 'occupancy_snapshots']) {
    const col = table === 'occupancy_snapshots' ? 'taken_at' : 'occurred_at';
    const r = await exec(`DELETE FROM ${table} WHERE ${col} < NOW() - INTERVAL ? DAY LIMIT 5000`, [days]);
    total += r.affectedRows;
  }
  return total;
}
