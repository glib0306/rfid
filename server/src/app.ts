import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { errorHandler } from './lib/http.js';
import { requireAuth } from './lib/auth.js';
import { pool } from './lib/db.js';
import { authRouter } from './routes/auth.js';
import { studentsRouter } from './routes/students.js';
import { rfidRouter } from './routes/rfid.js';
import { accessRouter } from './routes/access.js';
import { crowdRouter, deviceRouter } from './routes/crowd.js';
import { attendanceRouter } from './routes/attendance.js';
import { securityRouter, emergencyRouter } from './routes/security.js';
import { dashboardRouter, auditRouter, settingsRouter, usersRouter } from './routes/admin.js';
import { academicRouter } from './routes/academic.js';
import { classroomRouter } from './routes/classroom.js';
import { facilitiesRouter } from './routes/facilities.js';
import { transportRouter } from './routes/transport.js';
import { parentRouter, announcementsRouter } from './routes/parent.js';
import { reportsRouter } from './routes/reports.js';
import { systemRouter } from './routes/system.js';
import { aiRouter } from './routes/ai.js';

export function createApp() {
  const app = express();
  app.set('trust proxy', 'loopback');
  app.disable('x-powered-by');
  app.use(helmet({ contentSecurityPolicy: false }));
  // Keep the raw body so device request signatures can be checked.
  app.use(express.json({ limit: '2mb', verify: (req, _res, buf) => { (req as express.Request).rawBody = buf; } }));

  const api = express.Router();
  api.get('/health', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ok', db: 'ok', time: new Date().toISOString() });
    } catch {
      res.status(503).json({ status: 'degraded', db: 'unreachable' });
    }
  });
  api.use('/auth/login', rateLimit({ windowMs: 60_000, max: 20, standardHeaders: true, legacyHeaders: false }));
  api.use('/auth', authRouter);

  // Device-authenticated endpoints check signatures inside the routers.
  api.use('/access', accessRouter);
  api.use('/crowd', crowdRouter);
  api.use('/devices', deviceRouter);
  // Room and bus readers post taps here (device-signed); the other routes in these routers need a user.
  api.use('/facilities', facilitiesRouter);
  api.use('/transport', transportRouter);

  // Everything below needs a logged-in user.
  api.use('/students', requireAuth, studentsRouter);
  api.use('/rfid', requireAuth, rfidRouter);
  api.use('/attendance', requireAuth, attendanceRouter);
  api.use('/security', requireAuth, securityRouter);
  api.use('/emergency', requireAuth, emergencyRouter);
  api.use('/dashboard', requireAuth, dashboardRouter);
  api.use('/audit', requireAuth, auditRouter);
  api.use('/settings', requireAuth, settingsRouter);
  api.use('/users', requireAuth, usersRouter);
  api.use('/academic', requireAuth, academicRouter);
  api.use('/ai', requireAuth, aiRouter);
  api.use('/classroom', requireAuth, classroomRouter);
  api.use('/parent', requireAuth, parentRouter);
  api.use('/announcements', requireAuth, announcementsRouter);
  api.use('/reports', requireAuth, reportsRouter);
  api.use('/system', requireAuth, systemRouter);
  api.use((_req, res) => { res.status(404).json({ error: 'not_found', message: 'No such endpoint' }); });

  app.use('/api/v1', api);

  // In production the built web app is served from the same local server.
  const webDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');
  if (fs.existsSync(webDist)) {
    // Built files have a content hash in their names, so browsers may keep them for a year. A missing
    // one is a 404 (not the app page), so an outdated tab shows "reload" instead of failing oddly.
    app.use('/assets', express.static(path.join(webDist, 'assets'), { immutable: true, maxAge: '365d' }));
    app.use('/assets', (_req, res) => { res.status(404).type('text/plain').send('Not found'); });
    app.use(express.static(webDist, { index: false }));
    // The app page itself is always revalidated, so an update reaches users on their next load.
    app.get(/^\/(?!api|ws).*/, (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(webDist, 'index.html'));
    });
  }
  app.use(errorHandler);
  return app;
}
