// Load test (SRS 9.1, 14.4): device events plus concurrent dashboard users against a test server.
// Starts the API on the test database (seed it first with `npm run test:integration`).
//   --events N   device events per second in total: half card decisions, half counter passages (default 100)
//   --users N    simulated staff users, each loading a dashboard API every ~5 s (default 100)
//   --seconds N  test length (default 30)
// Pass criteria from SRS 9.1: access authorization p95 < 500 ms, normal API p95 < 500 ms, no errors.
//   npm run test:load -- --events 100 --users 100 --seconds 60
import { spawn } from 'node:child_process';
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { choosePort, waitForServer } from './lib/server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const argv = process.argv.slice(2);
const num = (n: string, d: number) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? Number(argv[i + 1]) : d; };
const RATE = Math.max(1, Math.round(num('events', 100) / 2)); // decisions/s; each has a passage
const USERS = num('users', 100);
const SECONDS = num('seconds', 30);
const TARGET_MS = num('target-ms', 500);
let PORT = 0; // chosen in main()
const TEST_DB = process.env.TEST_DB_NAME || 'smartcampus_rfid_test';
const DEV = process.env.DEV_DEVICE_SECRET ?? 'dev-device-secret';
const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
const LANES = ['G-NORTH-L1', 'G-NORTH-L2', 'G-EAST-L1', 'G-EAST-L2', 'G-SOUTH-L1', 'G-SOUTH-L2'];

const secret = (code: string) => crypto.createHmac('sha256', DEV).update(code).digest('hex');
const card = (i: number) => `SC-${crypto.createHash('sha1').update(`card${i}`).digest('hex').slice(0, 12).toUpperCase()}`;
const uuid = () => crypto.randomBytes(16).toString('hex');

function signed(code: string, p: string, body: unknown): Promise<number> {
  const raw = JSON.stringify(body);
  const ts = String(Date.now());
  const sig = crypto.createHmac('sha256', secret(code)).update(`${ts}.POST./api/v1${p}.${raw}`).digest('hex');
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path: `/api/v1${p}`, method: 'POST', agent,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw), 'x-device-id': code, 'x-timestamp': ts, 'x-signature': sig } },
    (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); });
    r.on('error', reject);
    r.end(raw);
  });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pct = (a: number[], p: number) => a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))];

function login(): Promise<string> {
  const body = JSON.stringify({ username: 'director', password: 'Director@12345' });
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path: '/api/v1/auth/login', method: 'POST', agent,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
      let s = ''; res.on('data', (d) => { s += d; }); res.on('end', () => { try { resolve(JSON.parse(s).token); } catch (e) { reject(e); } });
    });
    r.on('error', reject); r.end(body);
  });
}
const USER_PATHS = ['/dashboard/summary', '/crowd/occupancy', '/crowd/gates', '/security/alerts?limit=20', '/attendance/daily', '/students?pageSize=25'];
/** Staff users, each loading a dashboard API at random every ~5 s for the test duration. */
async function startUsers(ms: number) {
  const token = await login();
  const lat: number[] = [];
  let errors = 0;
  const end = Date.now() + ms;
  const one = (p: string) => new Promise<void>((resolve) => {
    const s = process.hrtime.bigint();
    http.get({ host: '127.0.0.1', port: PORT, path: `/api/v1${p}`, agent, headers: { authorization: `Bearer ${token}` } }, (res) => {
      res.resume();
      res.on('end', () => { lat.push(Number(process.hrtime.bigint() - s) / 1e6); if (res.statusCode !== 200) errors++; resolve(); });
    }).on('error', () => { errors++; resolve(); });
  });
  await Promise.all(Array.from({ length: USERS }, async () => {
    await sleep(Math.random() * 5000);
    while (Date.now() < end) {
      await one(USER_PATHS[Math.floor(Math.random() * USER_PATHS.length)]);
      await sleep(4000 + Math.random() * 2000);
    }
  }));
  return { lat, errors };
}

async function main() {
  PORT = await choosePort();
  const show = !!process.env.LOAD_SHOW_SERVER;
  const server = spawn(process.execPath, ['-r', 'dotenv/config', 'server/dist/index.js'], {
    cwd: ROOT, env: { ...process.env, DB_NAME: TEST_DB, API_PORT: String(PORT), BACKUP_DIR: path.join(process.env.BACKUP_DIR || 'backups', 'test') },
    stdio: show ? 'inherit' : ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  if (!show) {
    // Keep only the tail, so a long run cannot grow this without bound.
    const keep = (d: Buffer) => { log = (log + d).slice(-4000); };
    server.stdout!.on('data', keep);
    server.stderr!.on('data', keep);
  }
  try {
    await waitForServer(server, PORT, () => log);
    console.log(`Load: ${RATE * 2} device events/s (${RATE} decisions + ${RATE} passages) and ${USERS} dashboard users for ${SECONDS}s against ${TEST_DB} (port ${PORT})`);
    const users = USERS ? await startUsers(SECONDS * 1000) : Promise.resolve({ lat: [] as number[], errors: 0 });
    const lat: number[] = [];
    let errors = 0;
    let sent = 0;
    const inflight: Promise<void>[] = [];
    const t0 = Date.now();
    for (let tick = 0; tick < SECONDS * 10; tick++) {
      const due = t0 + tick * 100;
      if (Date.now() < due) await sleep(due - Date.now());
      for (let k = 0; k < RATE / 10; k++) {
        const lane = LANES[sent % LANES.length];
        const cred = card(1 + Math.floor(Math.random() * 290));
        const dir = Math.random() < 0.5 ? 'in' : 'out';
        sent++;
        inflight.push((async () => {
          const s = process.hrtime.bigint();
          try {
            const st = await signed(`${lane}-CTRL`, '/access/authorize', { eventId: uuid(), credentialId: cred, direction: dir });
            lat.push(Number(process.hrtime.bigint() - s) / 1e6);
            if (st !== 200) errors++;
            const st2 = await signed(`${lane}-CNT`, '/crowd/sensor-events', { events: [{ eventId: uuid(), direction: dir, count: 1, occurredAt: new Date().toISOString() }] });
            if (st2 !== 200) errors++;
          } catch { errors++; }
        })());
      }
    }
    await Promise.all(inflight);
    const secs = (Date.now() - t0) / 1000;
    const u = await users;
    lat.sort((a, b) => a - b);
    u.lat.sort((a, b) => a - b);
    const p95 = pct(lat, 95);
    const up95 = u.lat.length ? pct(u.lat, 95) : 0;
    console.log(`Sent ${sent * 2} device events in ${secs.toFixed(1)}s = ${((sent * 2) / secs).toFixed(0)} events/s, ${errors} errors`);
    console.log(`Access decision ms: p50 ${pct(lat, 50).toFixed(1)}  p95 ${p95.toFixed(1)}  p99 ${pct(lat, 99).toFixed(1)}  max ${lat[lat.length - 1].toFixed(1)}`);
    if (USERS) console.log(`Dashboard API ms (${u.lat.length} requests, ${u.errors} errors): p50 ${pct(u.lat, 50).toFixed(1)}  p95 ${up95.toFixed(1)}  max ${u.lat[u.lat.length - 1]?.toFixed(1)}`);
    const ok = errors === 0 && u.errors === 0 && p95 <= TARGET_MS && up95 <= TARGET_MS && (sent * 2) / secs >= RATE * 2 * 0.95;
    console.log(ok ? `PASS: p95 within ${TARGET_MS} ms, rate sustained, no errors` : `FAIL: needs p95 <= ${TARGET_MS} ms for decisions and API, the full event rate, and no errors`);
    return ok;
  } finally {
    server.kill();
  }
}

main().then((ok) => process.exit(ok ? 0 : 1)).catch((e) => { console.error(e); process.exit(1); });
