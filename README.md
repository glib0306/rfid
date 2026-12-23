# SmartCampus RFID

Software for the SmartCampus RFID system described in SCR-SRS-001: student movement, attendance, security and crowd control for one campus. It runs on the school's local network with no internet connection.

| Part | Folder | Technology |
|---|---|---|
| API and background jobs | `server/` | Node.js 12, Express, TypeScript, MySQL/MariaDB |
| Web dashboard and parent portal | `web/` | React 18, MUI 5, Vite |
| AI engine | `ai/` | Python 3.7+, scikit-learn (optional) |
| Hardware simulator | `simulator/` | Node.js; stands in for gate controllers, counters, room and bus readers |
| Tests | `tests/` | Unit, integration and load tests with no test framework |

All Node dependencies are in one `node_modules` at the root (npm 6 has no workspaces). The root `package.json` holds every dependency and script.

The **user guide** for staff, administrators and parents is [`userguide.pdf`](userguide.pdf) (62 pages). Its source is in `docs/userguide/`.

## 1. Requirements

- Node.js 12.22 and npm 6. The code avoids newer Node features.
- MariaDB 10.4+ or MySQL 8. XAMPP's MariaDB works for development.
- Python 3.7+ for the AI engine (optional). Run `pip install -r ai/requirements.txt` to use scikit-learn models. Without it, the engine falls back to plain-Python models.
- Hardware baseline: 3 gates, 6 lanes, 12 readers, 6 controllers and 6 people counters. The simulator also covers 6 room readers and 4 bus readers.

## 2. Quick start

```bash
npm install                                # one node_modules for everything
cp .env.example .env                       # then set JWT_SECRET, BACKUP_KEY and paths
npm run db:seed -- --reset                 # create the database, migrate, load demo data (1,500 students)
npm run start:server                       # API, WebSocket and built web app on http://localhost:4321
npm run sim                                # simulated gates, rooms and buses (second terminal)
npm run dev:web                            # optional: dashboard with hot reload on http://localhost:5180
```

`npm run build` builds the server, simulator and web app. After `build:web`, the server serves the dashboard itself, so production needs only one process.

Seed options: `--students 5000` and `--history-days 28`. The history days generate past traffic, so reports and AI training have data on day one.

### Demo logins (change them before any real use)

| User | Password | Role |
|---|---|---|
| admin | Admin@12345 | Super administrator |
| director | Director@12345 | School director |
| secmgr | SecMgr@12345 | Security manager |
| security | Security@12345 | Security officer |
| teacher | Teacher@12345 | Class teacher (teaches Grade 9A) |
| itadmin | ItAdmin@12345 | IT administrator |
| librarian | Librarian@12345 | Librarian |
| transport | Transport@12345 | Transport manager |
| auditor | Auditor@12345 | Auditor |
| parent | Parent@12345 | Parent of two Grade 9A students |

## 3. Scripts

| Script | What it does |
|---|---|
| `npm run build` | Build server, simulator and web app |
| `npm run typecheck` | Type-check every part |
| `npm run db:migrate` | Apply new files in `server/db/migrations` |
| `npm run db:seed -- --reset` | Drop and rebuild the database with demo data |
| `npm run start:server` | Start the API (needs a build) |
| `npm run dev:server` / `npm run dev:web` | Build and start the API / Vite dev server |
| `npm run sim -- [--rush] [--rate 60] [--scenario] [--duration 120]` | Hardware simulator. Keys: `r` rush, `o` network down/up, `k` counter failure, `t` tailgater, `+`/`-` rate, `q` quit |
| `npm test` | Unit tests, then integration tests on a separate test database |
| `npm run test:load -- --events 100 --users 100 --seconds 60` | Load test against the SRS 9.1 targets |
| `npm run docs:guide` | Rebuild `userguide.pdf` from `docs/userguide/` (needs Edge or Chrome, and Python with pypdf and PyMuPDF; set `BROWSER` / `PYTHON` if they are not the defaults) |

## 4. How it works

### Access is not passage

A card decision (an **access event**) only says a student *may* pass. The bidirectional counter records a **passage event** when someone physically walks through. Presence and attendance change only when the two match: same gate, lane and direction, with the passage up to 10 s after the grant (or up to 2 s before it).

- A grant with no passage does not count. The student turned back.
- A passage with no grant raises a `passage.unmatched` alert, which usually means tailgating.

Matching happens as events arrive. A reconciler runs every 2 s to catch races, then closes old passages.

### Decisions

`server/src/services/decision.ts` is a pure function covered by unit tests.

- **Cards:** blocked, lost, revoked, unissued, expired and unknown cards are refused. A lost card raises a critical alert.
- **Exits:** never refused because of schedule, gate state or student status. Hard anti-passback blocks a second entry, never an exit.
- **Emergency egress:** handled by the gate hardware, not by software.

### Offline operation

Controllers keep a cached credential policy (`GET /api/v1/access/policy`). When the server can't be reached they decide locally and buffer events on disk. Every event has a unique `eventId`, so uploads are idempotent: repeats count as duplicates. If an offline grant turns out to be for a card that had since been blocked, `access.offline_policy_mismatch` is raised.

### Device security

Each device signs requests with HMAC-SHA256 over `timestamp.METHOD.path.body`, sent in the `x-device-id`, `x-timestamp` and `x-signature` headers.

- Timestamps more than 60 s off are refused.
- A signature works once; a reused signature is treated as a replay.
- Devices registered in **System → Device registry** get a random secret that is shown once. Secrets can be rotated, and devices disabled.
- Seeded and simulated devices derive their secrets from `DEV_DEVICE_SECRET`. Rotate them before real use.

### Users and data protection

- **Roles:** 13 roles with fixed permissions (`server/src/services/rbac.ts`), synced to the database at start-up.
- **Sign-in:** sessions are JWTs, ended by logout or a password change. Five failed logins lock the account for 15 minutes.
- **Two-factor sign-in:** TOTP, set up in Settings by scanning a QR code (drawn in the browser; the key never leaves the page) or typing the key. Administrators and security managers are prompted to turn it on. A user manager can reset it for someone who lost their phone (Settings → Users → Reset 2FA, with a reason); that signs the user out everywhere.
- **Parents:** see only their own children, and only what each guardian link allows (attendance, gate times, bus).
- **Audit:** movement history views, exports, reports, overrides, imports and configuration changes are logged.

### Modules (SRS section 3)

| Module | Where |
|---|---|
| Students, guardians, history | Students page, `routes/students.ts` |
| RFID cards | RFID Cards page, `routes/rfid.ts` |
| Gates, access, overrides | Devices & Gates and Security pages, `routes/access.ts` |
| Passage counting, occupancy, congestion | Crowd & Gates page, `routes/crowd.ts`, `services/crowd.ts` |
| Campus attendance (holiday-aware) | Attendance page, `routes/attendance.ts` |
| Classroom and subject attendance | Classroom page, `routes/classroom.ts` |
| Academic year, terms, holidays, subjects, rooms, timetable | Timetable & Rooms page, `routes/academic.ts` |
| Library and laboratories | Library & Labs page, `routes/facilities.ts` |
| Transport (buses, drivers, routes, boarding) | Transport page, `routes/transport.ts` |
| Parent portal, notifications, announcements | My Children and Announcements pages, `routes/parent.ts` |
| Security alerts, incidents, emergency headcount | Security and Emergency pages, `routes/security.ts` |
| Reports (17, as PDF, Excel and CSV) | Reports page, `routes/reports.ts`, `services/reports.ts` |
| AI forecasting, congestion prediction, anomalies | AI Forecasting page, `routes/ai.ts`, `ai/engine.py` |
| Backups, import/export, devices, guardian accounts | System page, `routes/system.ts` |
| Audit log, settings, users | Audit Log and Settings pages, `routes/admin.ts` |

Live updates reach the dashboard over the WebSocket at `/ws/v1?token=…`. Each user only gets events their permissions allow.

## 5. Device API (for the hardware gateway)

All endpoints are under `/api/v1` and signed as described in section 4.

| Device | Call | Body |
|---|---|---|
| Controller | `POST /access/authorize` | `{ eventId, credentialId, direction: "in"/"out", occurredAt? }` returns `{ result, reason, student }` |
| Controller | `GET /access/policy` | Cached credentials and gate rules for offline decisions |
| Controller | `POST /access/events` | `{ events: [{ eventId, credentialId, direction, occurredAt, result, reason }] }` (offline buffer) |
| Counter | `POST /crowd/sensor-events` | `{ events: [{ eventId, direction, count, occurredAt }] }` |
| Room reader | `POST /facilities/taps` | `{ events: [{ eventId, credentialId, occurredAt }] }` (in/out toggles per student) |
| Bus reader | `POST /transport/taps` | Same as room readers (board/alight toggles per day) |
| Any | `POST /devices/heartbeat` | `{ firmware?, bufferedEvents? }` (a device counts as offline after 30 s without contact) |

`simulator/src/index.ts` is a working reference client.

## 6. Operations

- **Backups.** Set `BACKUP_KEY` and `BACKUP_DIR`; without a key, backups are refused.
  - A backup is `mysqldump`, then gzip, then AES-256-GCM.
  - Runs every `backup_interval_minutes` (default 15) and keeps `backup_keep` (default 96).
  - Verify and restore from **System → Backups**. A restore requires typing `RESTORE` and a reason.
  - Copy the backup folder to another disk regularly.
- **Retention.** `retention_days_events` (0 = keep for ever, otherwise at least 30) purges old raw events, but not attendance.
- **HTTPS.** Set `TLS_CERT` and `TLS_KEY` (PEM files). Without them the server speaks HTTP, which is only acceptable on an isolated LAN or behind a TLS proxy.
- **Notifications.** Parent notifications are stored in the portal. If `NOTIFY_WEBHOOK_URL` is set, they are also POSTed as JSON to that SMS/email gateway.
- **AI.** Set `AI_PYTHON` to a Python that has scikit-learn.
  - Models go train → review evaluation → approve → deploy, and can be rolled back. A model without evaluation results cannot be approved.
  - Forecasts are advisory only and never change gate decisions.
  - When no model is deployed, or the engine fails, the built-in seasonal average is used.
- **Database tuning (needed to reach the SRS performance targets).** XAMPP's defaults are far too small. On the development machine, `innodb_buffer_pool_size=1G` and `innodb_flush_log_at_trx_commit=2` are set in `C:\xampp\mysql\bin\my.ini`; the original is saved as `my.ini.bak-smartcampus`. For a production server, use:

  ```ini
  [mysqld]
  innodb_buffer_pool_size = 2G          # default 16M; hold the working set in memory
  innodb_flush_log_at_trx_commit = 2    # flush the log once per second, not per commit
  innodb_log_file_size = 256M
  max_connections = 200
  ```

  With `innodb_flush_log_at_trx_commit = 2`, an operating-system crash can lose up to one second of committed events. Devices keep their own buffers and re-send, and duplicates are ignored, so this is acceptable for event tables. Use a dedicated database server, not a shared workstation.
- **Web bundle.** Each page is a separate file, loaded the first time it is opened. Libraries are split into `vendor`, `mui` and `charts`; the charts library loads only on pages with charts. Sign-in loads about 505 KB (158 KB gzipped). Files under `/assets/` have hashed names and are cached for a year; `index.html` is never cached, so users get a new release on their next page load. If a page file is missing after an update, the page offers a Reload button.
- **Diagnostics.** `SQL_STATS=1` prints the statements with the most total time every 15 s.

## 7. Tests

```bash
npm test               # 31 unit tests + 30 integration tests
npm run test:load      # SRS 9.1 targets: 100 events/s, 100 users, p95 < 500 ms
```

- **Unit tests** cover:
  - access decisions
  - RFC 6238 TOTP test vectors
  - CSV parsing and CSV-injection protection
  - PDF structure
  - IDs and congestion levels
- **Test server port:** the integration and load tests start their own server on port 4322. If another program holds 4322, they pick a free port instead. Set `TEST_PORT` to force a port; the tests stop if that port is taken.
- **Integration tests** seed a separate database (`smartcampus_rfid_test`; they refuse to run against `DB_NAME`) and cover:
  - authentication and lockout, RBAC, device signatures and replay
  - grant plus passage giving attendance; grant without passage giving none
  - denied cards and alerts, tailgating, offline upload and duplicates
  - parent privacy
  - room, lab and bus readers, classroom attendance with teacher override
  - timetable clashes, holidays
  - reports in all three formats, CSV import, device registration and secret rotation
  - MFA, emergency headcount
  - AI approve/deploy/rollback, encrypted backup with verify and restore
  - audit entries
- **Load test:** see the results below.

### Load test results so far

Measured on the development laptop (Intel i5-10210U, 32 GB) with XAMPP MariaDB 10.4. During every run, other workloads on the laptop held the CPU at 100%.

| MariaDB settings | Load | Result |
|---|---|---|
| XAMPP defaults (16 MB pool, flush every commit) | 100 events/s, 100 users | 40 events/s, access p95 23 s, API p95 5 s |
| Tuned (1 GB pool, `flush_log_at_trx_commit=2`) | 100 events/s, 100 users | Best run: 97 events/s, access p95 1.0 s, **API p95 304 ms** |
| Tuned, one read and one write per decision | 100 events/s, 100 users | Two runs, same code: 85/s with access p95 3.9 s; 49/s with access p95 18.5 s |
| Tuned, one read and one write per decision | 20 events/s, 20 users | access p50 195 ms, p95 618 ms; API p95 1.1 s |
| Same, after a reboot, 60 s | 100 events/s, 100 users | **PASS: 100 events/s, access p95 174 ms, API p95 268 ms** |
| Same, a few minutes later, while other workloads ran (an AI training job, a test runner, an npm install and a local LLM server) | 100 events/s, 100 users | 91 events/s, access p95 8.8 s, API p95 10.7 s |

No request failed in any run. On this laptop, results swing several-fold between identical runs and follow the background load. The passing run shows the software can meet SRS 9.1 on this hardware when the CPU isn't taken by other programs. Database statements that normally take under a millisecond took 150–400 ms, including ones that weren't waiting for a connection. These numbers therefore can't confirm or rule out SRS 9.1. Re-run `npm run test:load -- --events 100 --users 100 --seconds 60` on the target server with the tuning above before acceptance.

Changes made while profiling:
- the controller gets its answer as soon as the decision is stored; alerts and passage matching run straight after
- card, student and presence read in one query
- device and gate rows cached
- device contact times and sync counters batched
- a pre-insert duplicate lookup removed
- a set-based reconciler
- notifications only stored for guardians who can receive them

## 8. Not covered by software alone

- **Real DESFire EV2/EV3 key management** and the reader-to-controller secure channel. These depend on the chosen reader vendor; the API works with the credential ID the controller reports.
- **Physical gate wiring:** turnstile control, fire-alarm release and UPS behaviour (HRS sections on power and safety). The software never blocks an exit, and emergency release is a hardware function.
- **Real SMS or email delivery:** needs a gateway behind `NOTIFY_WEBHOOK_URL`.
- **Acceptance work:** pilot, staff training, the 72-hour soak test and acceptance testing on the target hardware (SRS 14.4).
