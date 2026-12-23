// SmartCampus RFID hardware simulator.
//
// Plays the part of the local hardware gateway for the HRS baseline: 3 gates x 2 lanes,
// each lane with one controller (2 readers) and one bidirectional people counter, plus the
// classroom, lab and library readers and the four bus readers the seed creates.
// Controllers ask the server for decisions, fall back to a cached policy when the server
// can't be reached, buffer events on disk and upload them after reconnecting.
//
//   npm run sim                 normal mixed traffic (~30 people/min)
//   npm run sim -- --rush       morning rush (~220 people/min, most through the North gate)
//   npm run sim -- --rate 60    custom rate
//
// Keys while running:  r = rush on/off   o = network down/up   k = counter G-SOUTH-L2 failure on/off
//                      t = one tailgater  q = quit

import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const API = process.env.SIM_API ?? `http://localhost:${process.env.API_PORT ?? 4321}`;
const DEV_SECRET = process.env.DEV_DEVICE_SECRET ?? 'dev-device-secret';
const BUFFER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.buffer');
fs.mkdirSync(BUFFER_DIR, { recursive: true });

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(`--${n}`);
const num = (n: string, d: number) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? Number(argv[i + 1]) : d; };

let rush = flag('rush');
let baseRate = num('rate', 30);
let networkDown = false;
const failedCounters = new Set<string>();

const GATES = [
  { code: 'G-NORTH', share: 0.5 },
  { code: 'G-EAST', share: 0.3 },
  { code: 'G-SOUTH', share: 0.2 },
];

// Same derivation as the seed script. Real devices get random per-device secrets.
const secretOf = (code: string) => crypto.createHmac('sha256', DEV_SECRET).update(code).digest('hex');
// Demo cards the seed marks blocked/lost (card numbers 4, 8, 12).
const badCredentials = [4, 8, 12].map((i) => `SC-${crypto.createHash('sha1').update(`card${i}`).digest('hex').slice(0, 12).toUpperCase()}`);

class OfflineError extends Error {}

async function deviceCall<T>(code: string, method: 'GET' | 'POST', p: string, body?: unknown): Promise<T> {
  if (networkDown || failedCounters.has(code)) throw new OfflineError('network down');
  const fullPath = `/api/v1${p}`;
  const raw = body === undefined ? '' : JSON.stringify(body);
  const ts = String(Date.now());
  const sig = crypto.createHmac('sha256', secretOf(code)).update(`${ts}.${method}.${fullPath}.${raw}`).digest('hex');
  let res: { status: number; text: string };
  try {
    res = await httpRequest(API + fullPath, method, raw,
      { 'content-type': 'application/json', 'x-device-id': code, 'x-timestamp': ts, 'x-signature': sig });
  } catch {
    throw new OfflineError('server unreachable');
  }
  if (res.status < 200 || res.status >= 300) throw new Error(`${code} ${method} ${p} -> ${res.status} ${res.text}`);
  return JSON.parse(res.text) as T;
}

/** Plain http request with a 3 s timeout. Node 12 has no global fetch or AbortSignal.timeout. */
function httpRequest(url: string, method: string, body: string, headers: Record<string, string>): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, {
      method,
      headers: body ? { ...headers, 'content-length': String(Buffer.byteLength(body)) } : headers,
      timeout: 3000,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/** RFC 4122 version 4 UUID. crypto.randomUUID() needs Node 14.17+. */
function uuidv4(): string {
  const b = crypto.randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// ---------------- Local buffers (HRS-ACCESS-005) ----------------
type Buffered = Record<string, unknown>;
function bufferFile(code: string) { return path.join(BUFFER_DIR, `${code}.json`); }
function readBuffer(code: string): Buffered[] {
  try { return JSON.parse(fs.readFileSync(bufferFile(code), 'utf8')); } catch { return []; }
}
function pushBuffer(code: string, ev: Buffered) {
  const b = readBuffer(code); b.push(ev);
  fs.writeFileSync(bufferFile(code), JSON.stringify(b));
}
type Endpoint = '/access/events' | '/crowd/sensor-events' | '/facilities/taps' | '/transport/taps';
const flushing = new Set<string>();
/**
 * Uploads a device's buffer. Only one upload per device runs at a time, and only the events
 * that were uploaded are removed, so events buffered during the upload are kept.
 */
async function flushBuffer(code: string, endpoint: Endpoint) {
  if (flushing.has(code)) return;
  flushing.add(code);
  try {
    const snapshot = readBuffer(code);
    if (!snapshot.length) return;
    const sent = new Set<string>();
    for (let i = 0; i < snapshot.length; i += 500) {
      const batch = snapshot.slice(i, i + 500);
      const r = await deviceCall<{ inserted?: number; duplicates?: number; results?: { duplicate?: boolean }[] }>(code, 'POST', endpoint, { events: batch });
      for (const e of batch) sent.add(String(e.eventId));
      const inserted = r.inserted ?? r.results?.filter((x) => !x.duplicate).length ?? 0;
      const dups = r.duplicates ?? r.results?.filter((x) => x.duplicate).length ?? 0;
      log(`sync  ${code}: uploaded ${inserted} buffered event(s), ${dups} duplicate(s) ignored`);
    }
    fs.writeFileSync(bufferFile(code), JSON.stringify(readBuffer(code).filter((e) => !sent.has(String(e.eventId)))));
  } finally {
    flushing.delete(code);
  }
}

// ---------------- Lanes ----------------
interface Lane { gate: string; lane: number; ctrl: string; counter: string; readers: string[] }
const lanes: Lane[] = GATES.flatMap((g) => [1, 2].map((l) => ({
  gate: g.code, lane: l, ctrl: `${g.code}-L${l}-CTRL`, counter: `${g.code}-L${l}-CNT`, readers: [`${g.code}-L${l}-RD-IN`, `${g.code}-L${l}-RD-OUT`],
})));

let policy = new Set<string>();
let allCredentials: string[] = [];
const inside = new Set<string>();

async function refreshPolicy() {
  try {
    const p = await deviceCall<{ credentials: { id: string }[] }>(lanes[0].ctrl, 'GET', '/access/policy');
    policy = new Set(p.credentials.map((c) => c.id));
    allCredentials = p.credentials.map((c) => c.id);
  } catch (e) {
    if (!(e instanceof OfflineError)) throw e;
  }
}

const stats = { granted: 0, denied: 0, offlineDecisions: 0, passages: 0, tailgates: 0 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function log(s: string) { process.stdout.write(`${new Date().toLocaleTimeString()}  ${s}\n`); }

async function sendPassage(l: Lane, direction: 'in' | 'out', at: Date) {
  if (failedCounters.has(l.counter)) return; // a failed counter misses the passage entirely
  const ev = { eventId: uuidv4(), direction, count: 1, occurredAt: at.toISOString() };
  stats.passages++;
  try {
    await deviceCall(l.counter, 'POST', '/crowd/sensor-events', { events: [ev] });
  } catch (e) {
    if (e instanceof OfflineError) pushBuffer(l.counter, ev); else log(String(e));
  }
}

async function tap(l: Lane, credentialId: string, direction: 'in' | 'out') {
  const eventId = uuidv4();
  const at = new Date();
  let result: 'granted' | 'denied';
  let reason: string;
  try {
    const r = await deviceCall<{ result: 'granted' | 'denied'; reason: string }>(l.ctrl, 'POST', '/access/authorize',
      { eventId, credentialId, direction, occurredAt: at.toISOString() });
    result = r.result; reason = r.reason;
  } catch (e) {
    if (!(e instanceof OfflineError)) { log(String(e)); return; }
    // Offline policy: allow credentials in the last cached policy, refuse everything else.
    result = policy.has(credentialId) ? 'granted' : 'denied';
    reason = result === 'granted' ? 'ok_offline_cache' : 'not_in_offline_cache';
    stats.offlineDecisions++;
    pushBuffer(l.ctrl, { eventId, credentialId, direction, occurredAt: at.toISOString(), result, reason });
  }
  if (result === 'denied') { stats.denied++; return; }
  stats.granted++;
  if (Math.random() < 0.03) return; // granted but the student turned back
  if (direction === 'in') inside.add(credentialId); else inside.delete(credentialId);
  await sleep(300 + Math.random() * 1200);
  await sendPassage(l, direction, new Date());
}

function poisson(lambda: number) {
  let k = 0; let p = Math.exp(-lambda); let s = p; const u = Math.random();
  while (u > s && k < 500) { k++; p *= lambda / k; s += p; }
  return k;
}

function chooseLane(gate: string) { const ls = lanes.filter((l) => l.gate === gate); return ls[Math.floor(Math.random() * ls.length)]; }

async function trafficTick() {
  if (!allCredentials.length) return;
  const rate = rush ? 220 : baseRate;
  for (const g of GATES) {
    const n = poisson((rate * (rush && g.code === 'G-NORTH' ? 0.65 : rush ? 0.175 : g.share)) / 60);
    for (let i = 0; i < n; i++) {
      const l = chooseLane(g.code);
      const roll = Math.random();
      if (roll < 0.015) { void tap(l, `SC-UNKNOWN-${crypto.randomBytes(3).toString('hex').toUpperCase()}`, 'in'); continue; }
      if (roll < 0.02) { void tap(l, badCredentials[Math.floor(Math.random() * badCredentials.length)], 'in'); continue; }
      if (roll < 0.03) { stats.tailgates++; void sendPassage(l, 'in', new Date()); continue; }
      // Rush is mostly arrivals; otherwise balance by who is currently inside.
      const wantIn = rush ? Math.random() < 0.95 : Math.random() < (inside.size < allCredentials.length * 0.6 ? 0.7 : 0.3);
      let cred: string | undefined;
      if (wantIn) { for (let t = 0; t < 10 && (!cred || inside.has(cred)); t++) cred = allCredentials[Math.floor(Math.random() * allCredentials.length)]; }
      else { const arr = [...inside]; cred = arr[Math.floor(Math.random() * arr.length)]; }
      if (!cred) continue;
      void tap(l, cred, wantIn && !inside.has(cred) ? 'in' : 'out');
    }
  }
}

// ---------------- Room and bus readers ----------------
const ROOM_READERS = ['RM-9A', 'RM-9B', 'RM-9C', 'RM-LAB-CHEM', 'RM-LAB-ICT', 'RM-LIB'];
const BUS_READERS = ['BUS-01-RD', 'BUS-02-RD', 'BUS-03-RD', 'BUS-04-RD'];
const roomStats = { room: 0, roomDenied: 0, bus: 0 };

async function readerTap(code: string, endpoint: '/facilities/taps' | '/transport/taps', credentialId: string) {
  const ev = { eventId: uuidv4(), credentialId, occurredAt: new Date().toISOString() };
  try {
    const r = await deviceCall<{ results: { result: string; reason: string }[] }>(code, 'POST', endpoint, { events: [ev] });
    if (endpoint === '/transport/taps') roomStats.bus++; else { roomStats.room++; if (r.results[0]?.result === 'denied') roomStats.roomDenied++; }
  } catch (e) {
    // Room and bus readers keep taps locally while offline and upload them later.
    if (e instanceof OfflineError) pushBuffer(code, ev as unknown as Buffered); else log(String(e));
  }
}

function readerTick() {
  if (!allCredentials.length) return;
  const people = inside.size ? [...inside] : allCredentials;
  for (let i = 0; i < poisson(6 / 60); i++) {
    void readerTap(ROOM_READERS[Math.floor(Math.random() * ROOM_READERS.length)], '/facilities/taps', people[Math.floor(Math.random() * people.length)]);
  }
  for (let i = 0; i < poisson(2 / 60); i++) {
    void readerTap(BUS_READERS[Math.floor(Math.random() * BUS_READERS.length)], '/transport/taps', allCredentials[Math.floor(Math.random() * allCredentials.length)]);
  }
}

async function heartbeats() {
  for (const code of [...ROOM_READERS, ...BUS_READERS]) {
    try { await deviceCall(code, 'POST', '/devices/heartbeat', { firmware: 'sim-1.0', bufferedEvents: readBuffer(code).length }); }
    catch (e) { if (!(e instanceof OfflineError)) log(String(e)); }
  }
  for (const l of lanes) {
    for (const code of [l.ctrl, l.counter, ...l.readers]) {
      try { await deviceCall(code, 'POST', '/devices/heartbeat', { firmware: 'sim-1.0', bufferedEvents: readBuffer(code).length }); }
      catch (e) { if (!(e instanceof OfflineError)) log(String(e)); }
    }
  }
}

async function syncAll() {
  for (const l of lanes) {
    try {
      await flushBuffer(l.ctrl, '/access/events');
      await flushBuffer(l.counter, '/crowd/sensor-events');
    } catch (e) { if (!(e instanceof OfflineError)) log(String(e)); }
  }
  for (const [codes, endpoint] of [[ROOM_READERS, '/facilities/taps'], [BUS_READERS, '/transport/taps']] as const) {
    for (const code of codes) {
      try { await flushBuffer(code, endpoint); } catch (e) { if (!(e instanceof OfflineError)) log(String(e)); }
    }
  }
}

function status() {
  log(`${rush ? 'RUSH ' : ''}${networkDown ? 'NETWORK DOWN ' : ''}granted=${stats.granted} denied=${stats.denied} passages=${stats.passages} ` +
    `tailgates=${stats.tailgates} offline-decisions=${stats.offlineDecisions} inside=${inside.size} room-taps=${roomStats.room} (denied ${roomStats.roomDenied}) bus-taps=${roomStats.bus}` +
    (failedCounters.size ? ` failed-counters=${[...failedCounters].join(',')}` : ''));
}

async function main() {
  log(`Simulator -> ${API}`);
  await refreshPolicy();
  if (!allCredentials.length) {
    log('Could not load the credential policy. Is the server running and seeded?');
    process.exit(1);
  }
  log(`${lanes.length} lanes, ${allCredentials.length} active credentials. Keys: r=rush o=network k=counter failure t=tailgate q=quit`);
  await heartbeats();
  await syncAll();

  setInterval(() => void trafficTick(), 1000);
  setInterval(readerTick, 1000);
  setInterval(() => void heartbeats(), 10_000);
  setInterval(() => void refreshPolicy(), 60_000);
  setInterval(() => { if (!networkDown) void syncAll(); }, 15_000);
  setInterval(status, 10_000);

  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('data', (d) => {
      const k = d.toString();
      if (k === 'q' || k === '\u0003') process.exit(0);
      if (k === 'r') { rush = !rush; log(`Rush ${rush ? 'ON' : 'OFF'}`); }
      if (k === 'o') {
        networkDown = !networkDown;
        log(networkDown ? 'Network DOWN: controllers decide from cached policy and buffer events' : 'Network UP: uploading buffered events');
        if (!networkDown) void syncAll();
      }
      if (k === 'k') {
        const c = 'G-SOUTH-L2-CNT';
        if (failedCounters.has(c)) failedCounters.delete(c); else failedCounters.add(c);
        log(`Counter ${c} ${failedCounters.has(c) ? 'FAILED (no heartbeats, misses passages)' : 'restored'}`);
      }
      if (k === 't') { stats.tailgates++; void sendPassage(lanes[0], 'in', new Date()); log('Tailgater through G-NORTH lane 1'); }
      if (k === '+') { baseRate += 10; log(`Rate ${baseRate}/min`); }
      if (k === '-') { baseRate = Math.max(0, baseRate - 10); log(`Rate ${baseRate}/min`); }
    });
  }
  // Scripted scenario for unattended runs: --scenario runs offline + counter failure steps.
  if (flag('scenario')) {
    setTimeout(() => { networkDown = true; log('[scenario] network down'); }, 20_000);
    setTimeout(() => { networkDown = false; log('[scenario] network up'); void syncAll(); }, 45_000);
  }
  const dur = num('duration', 0);
  if (dur > 0) setTimeout(async () => { await syncAll(); status(); process.exit(0); }, dur * 1000);
}

main().catch((e) => { console.error(e); process.exit(1); });
