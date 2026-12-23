import mysql, { type PoolConnection, type RowDataPacket, type ResultSetHeader } from 'mysql2/promise';
import { config } from '../config.js';

export const pool = mysql.createPool({
  ...config.db,
  connectionLimit: 20,
  dateStrings: false,
  timezone: 'local',
  namedPlaceholders: false,
  decimalNumbers: true,
});

export type Db = typeof pool | PoolConnection;

// Optional SQL timing for performance work: SQL_STATS=1 prints the statements with the most
// total time every 15 seconds. Off by default; costs nothing when off.
const stats = process.env.SQL_STATS === '1' ? new Map<string, { n: number; ms: number }>() : null;
if (stats) {
  setInterval(() => {
    const top = [...stats].sort((a, b) => b[1].ms - a[1].ms).slice(0, 12);
    console.log(`[sql] top statements by total time (last 15 s):`);
    for (const [k, v] of top) console.log(`  ${String(Math.round(v.ms)).padStart(7)} ms ${String(v.n).padStart(6)}x ${(v.ms / v.n).toFixed(1).padStart(6)} avg  ${k}`);
    stats.clear();
  }, 15_000).unref();
}
async function timed<R>(sql: string, run: () => Promise<R>): Promise<R> {
  if (!stats) return run();
  const t = process.hrtime.bigint();
  try { return await run(); } finally {
    const key = sql.replace(/\s+/g, ' ').trim().slice(0, 90);
    const e = stats.get(key) ?? { n: 0, ms: 0 };
    e.n++; e.ms += Number(process.hrtime.bigint() - t) / 1e6;
    stats.set(key, e);
  }
}

export async function query<T = RowDataPacket>(sql: string, params: unknown[] = [], db: Db = pool): Promise<T[]> {
  const [rows] = await timed(sql, () => db.query<RowDataPacket[]>(sql, params));
  return rows as unknown as T[];
}

export async function one<T = RowDataPacket>(sql: string, params: unknown[] = [], db: Db = pool): Promise<T | undefined> {
  const rows = await query<T>(sql, params, db);
  return rows[0];
}

export async function exec(sql: string, params: unknown[] = [], db: Db = pool): Promise<ResultSetHeader> {
  const [res] = await timed(sql, () => db.query<ResultSetHeader>(sql, params));
  return res;
}

export async function tx<T>(fn: (conn: PoolConnection) => Promise<T>): Promise<T> {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await timed('COMMIT', () => conn.commit());
    return out;
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

export function isDuplicateKey(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: string }).code === 'ER_DUP_ENTRY';
}
