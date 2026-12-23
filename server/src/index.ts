import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import { createApp } from './app.js';
import { config } from './config.js';
import { attachWebSocket } from './lib/ws.js';
import { reconcilePassages, flushCheckpoints } from './services/events.js';
import { crowdTick, deviceHealthTick, snapshotOccupancy, ensureBaselineModel } from './services/crowd.js';
import { storeActiveForecast, detectAnomalies } from './services/ai.js';
import { backupTick, retentionTick } from './services/backup.js';
import { syncRbac } from './services/rbac.js';
import { flushDeviceLastSeen } from './lib/auth.js';
import { localDate } from './lib/http.js';

// HTTPS when a certificate is configured (SRS 8.4); plain HTTP otherwise, for a closed LAN or a TLS proxy.
const app = createApp();
const tls = process.env.TLS_CERT && process.env.TLS_KEY;
const server = tls
  ? https.createServer({ cert: fs.readFileSync(process.env.TLS_CERT!), key: fs.readFileSync(process.env.TLS_KEY!) }, app)
  : http.createServer(app);
attachWebSocket(server);

/** Runs a background job on an interval without overlapping runs. */
function every(ms: number, name: string, fn: () => Promise<unknown>) {
  let running = false;
  const t = setInterval(async () => {
    if (running) return;
    running = true;
    try { await fn(); } catch (e) { console.error(`[job ${name}]`, (e as Error).message ?? e); } finally { running = false; }
  }, ms);
  return t;
}

/** Runs once per calendar day (checked every minute), at or after the given local hour. */
function daily(name: string, hour: number, fn: (date: string) => Promise<unknown>) {
  let done = '';
  every(60_000, name, async () => {
    const today = localDate();
    if (done === today || new Date().getHours() < hour) return;
    done = today;
    await fn(today);
  });
}

server.listen(config.port, async () => {
  console.log(`SmartCampus RFID API on ${tls ? 'https' : 'http'}://localhost:${config.port}/api/v1  (WebSocket /ws/v1)`);
  try {
    await syncRbac();
    await ensureBaselineModel();
  } catch (e) {
    console.error('Database not ready:', (e as Error).message);
  }
  every(2_000, 'reconcile', reconcilePassages);
  every(5_000, 'devices', async () => { await flushCheckpoints(); await deviceHealthTick(); });
  every(5_000, 'crowd', crowdTick);
  every(60_000, 'snapshot', snapshotOccupancy);
  every(60_000, 'backup', backupTick);
  daily('forecast', 0, storeActiveForecast);
  daily('retention', 2, retentionTick);
  // Anomaly scan needs Python; failures are logged, never fatal.
  every(60 * 60_000, 'anomalies', detectAnomalies);
});

function shutdown() {
  console.log('Shutting down');
  // Write buffered device contact times and sync counters before exiting.
  void Promise.all([flushCheckpoints(), flushDeviceLastSeen()]).catch(() => undefined);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3_000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
