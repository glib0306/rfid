// Integration tests against a running server with freshly seeded data (see integration.ts).
// Each test maps to an SRS acceptance criterion or functional requirement where one exists.
import { test, assert, eventually, sleep } from './lib/t.js';
import { api, request, login, device, uuid, card } from './lib/http.js';

const pad = (n: number) => String(n).padStart(2, '0');
const localDate = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const started = Date.now();
let admin = '';
let parentKids: { id: number; firstName: string }[] = [];

test('setup: admin login, gates open all day (tests must not depend on the clock)', async () => {
  admin = await login('admin', 'Admin@12345');
  const gates = (await api.get('/access/gates', admin)).json as { id: number }[];
  for (const g of gates) assert.equal((await api.put(`/access/gates/${g.id}`, { openTime: null, closeTime: null, antiPassback: 'soft' }, admin)).status, 200);
});

test('health endpoint reports the database', async () => {
  const r = await api.get('/health');
  assert.equal(r.status, 200);
  assert.equal(r.json.db, 'ok');
});

// ---- Authentication and RBAC (SRS 8.1, 8.2) ----
test('wrong password is refused; 5 failures lock the account (FR-SEC)', async () => {
  for (let i = 0; i < 5; i++) assert.equal((await api.post('/auth/login', { username: 'auditor', password: 'wrong' })).status, 401);
  assert.equal((await api.post('/auth/login', { username: 'auditor', password: 'Auditor@12345' })).status, 423);
});
test('no token: 401; wrong role: 403 (AC-010)', async () => {
  assert.equal((await api.get('/students')).status, 401);
  const teacher = await login('teacher', 'Teacher@12345');
  assert.equal((await api.get('/rfid/cards', teacher)).status, 403);
  const sec = await login('security', 'Security@12345');
  assert.equal((await api.get('/users', sec)).status, 403);
  assert.equal((await api.get('/audit', sec)).status, 403);
});
test('logout ends the session', async () => {
  const t = await login('director', 'Director@12345');
  assert.equal((await api.post('/auth/logout', {}, t)).status, 200);
  assert.equal((await api.get('/auth/me', t)).status, 401);
});

// ---- Device security (SRS 8.3) ----
test('device requests: bad signature 401, stale timestamp 401, replay 409', async () => {
  const code = 'G-NORTH-L1-CTRL';
  assert.equal((await device(code, 'POST', '/devices/heartbeat', { firmware: 't' }, { sig: 'ab'.repeat(32) })).status, 401);
  assert.equal((await device(code, 'POST', '/devices/heartbeat', { firmware: 't' }, { ts: Date.now() - 5 * 60_000 })).status, 401);
  const ts = Date.now();
  assert.equal((await device(code, 'POST', '/devices/heartbeat', { firmware: 't' }, { ts })).status, 200);
  assert.equal((await device(code, 'POST', '/devices/heartbeat', { firmware: 't' }, { ts })).status, 409);
});
test('a counter cannot ask for access decisions', async () => {
  const r = await device('G-NORTH-L1-CNT', 'POST', '/access/authorize', { eventId: uuid(), credentialId: card(1), direction: 'in' });
  assert.equal(r.status, 403);
});

// ---- Access decisions and passage confirmation (AC-001..AC-006) ----
test('valid card is granted; entry confirmed by the counter updates presence and attendance', async () => {
  const r = await device('G-NORTH-L1-CTRL', 'POST', '/access/authorize', { eventId: uuid(), credentialId: card(1), direction: 'in' });
  assert.equal(r.status, 200);
  assert.equal(r.json.result, 'granted', JSON.stringify(r.json));
  const p = await device('G-NORTH-L1-CNT', 'POST', '/crowd/sensor-events', { events: [{ eventId: uuid(), direction: 'in', count: 1, occurredAt: new Date(Date.now() + 800).toISOString() }] });
  assert.equal(p.status, 200);
  const att = await eventually(async () => {
    const rows = (await api.get('/students/1/attendance', admin)).json as { date: string; status: string }[];
    return rows.find((x) => x.date === localDate());
  });
  assert.ok(['present', 'late'].includes(att!.status), att!.status);
  const mv = (await api.get('/students/1/movements', admin)).json as { passageConfirmed: number }[];
  assert.equal(Number(mv[0].passageConfirmed), 1);
});
test('a grant without a counted passage does not mark attendance', async () => {
  const r = await device('G-NORTH-L2-CTRL', 'POST', '/access/authorize', { eventId: uuid(), credentialId: card(2), direction: 'in' });
  assert.equal(r.json.result, 'granted');
  await sleep(3000);
  const rows = (await api.get('/students/2/attendance', admin)).json as { date: string }[];
  assert.ok(!rows.find((x) => x.date === localDate()), 'attendance must wait for the passage');
});
test('blocked, lost, unknown and unissued cards are refused (AC-002/003)', async () => {
  const ask = async (cred: string) => (await device('G-EAST-L1-CTRL', 'POST', '/access/authorize', { eventId: uuid(), credentialId: cred, direction: 'in' })).json;
  assert.equal((await ask(card(4))).reason, 'card_blocked');
  assert.equal((await ask(card(8))).reason, 'card_lost');
  assert.equal((await ask('SC-NOT-A-CARD')).reason, 'unknown_card');
  assert.equal((await ask(card(305))).reason, 'card_not_issued'); // spare inventory card
});
test('lost card use raises a critical security alert', async () => {
  const alerts = (await api.get('/security/alerts?limit=50', admin)).json as { severity: string; createdAt: string; message: string }[];
  assert.ok(alerts.some((a) => a.severity === 'critical' && new Date(a.createdAt).getTime() >= started - 2000), 'no critical alert');
});
test('a passage with no granted card raises a tailgating alert (AC-005)', async () => {
  await device('G-SOUTH-L2-CNT', 'POST', '/crowd/sensor-events', { events: [{ eventId: uuid(), direction: 'in', count: 1, occurredAt: new Date().toISOString() }] });
  await eventually(async () => ((await api.get('/security/alerts?type=passage.unmatched&limit=10', admin)).json as unknown[]).length > 0, 30_000, 1000);
});

// ---- Offline operation and sync (AC-007, FR-DEV) ----
test('buffered offline events upload once; repeats are ignored as duplicates', async () => {
  const events = [1, 2].map((i) => ({ eventId: uuid(), credentialId: card(20 + i), direction: 'in', occurredAt: new Date(Date.now() - 60_000).toISOString(), result: 'granted', reason: 'ok_offline_cache' }));
  const a = await device('G-SOUTH-L1-CTRL', 'POST', '/access/events', { events });
  assert.equal(a.json.inserted, 2);
  const b = await device('G-SOUTH-L1-CTRL', 'POST', '/access/events', { events });
  assert.equal(b.json.inserted, 0);
  assert.equal(b.json.duplicates, 2);
});
test('an offline grant for a lost card is flagged after sync', async () => {
  const ev = { eventId: uuid(), credentialId: card(12), direction: 'in', occurredAt: new Date().toISOString(), result: 'granted', reason: 'ok_offline_cache' };
  await device('G-SOUTH-L1-CTRL', 'POST', '/access/events', { events: [ev] });
  await eventually(async () => ((await api.get('/security/alerts?type=access.offline_policy_mismatch', admin)).json as unknown[]).length > 0);
});
test('counter duplicates are ignored', async () => {
  const ev = { eventId: uuid(), direction: 'out', count: 1, occurredAt: new Date().toISOString() };
  await device('G-EAST-L2-CNT', 'POST', '/crowd/sensor-events', { events: [ev] });
  const r = await device('G-EAST-L2-CNT', 'POST', '/crowd/sensor-events', { events: [ev] });
  assert.equal(r.json.duplicates, 1);
});

// ---- Parent portal and privacy (SCM-013, SRS 8.5) ----
test('parent sees only their own children', async () => {
  const parent = await login('parent', 'Parent@12345');
  parentKids = (await api.get('/parent/children', parent)).json;
  assert.equal(parentKids.length, 2);
  assert.equal((await api.get('/parent/children/1/attendance', parent)).status, 404);
  assert.equal((await api.get('/students', parent)).status, 403);
  assert.equal((await api.get(`/parent/children/${parentKids[0].id}/attendance`, parent)).status, 200);
});
test('guardian permissions are enforced per child', async () => {
  const parent = await login('parent', 'Parent@12345');
  const blocked = await api.get(`/parent/children/${parentKids[1].id}/movements`, parent);
  assert.equal(blocked.status, 403);
});

// ---- Rooms, labs and buses (SCM-009..012) ----
test('classroom reader grants entry; lab refuses students without authorization', async () => {
  const kid = card(parentKids[0].id);
  const r = await device('RM-9A', 'POST', '/facilities/taps', { events: [{ eventId: uuid(), credentialId: kid, occurredAt: new Date().toISOString() }] });
  assert.equal(r.json.results[0].result, 'granted');
  const ten = new Date(); ten.setHours(10, 0, 0, 0);
  const lab = await device('RM-LAB-CHEM', 'POST', '/facilities/taps', { events: [{ eventId: uuid(), credentialId: card(1), occurredAt: ten.toISOString() }] });
  assert.equal(lab.json.results[0].reason, 'lab_not_authorized');
});
test('a tap during a lesson writes classroom attendance (weekdays only)', async () => {
  const d = new Date();
  if (d.getDay() === 0 || d.getDay() === 6) return;
  d.setHours(8, 33, 0, 0);
  const kid = parentKids[1].id;
  await device('RM-9A', 'POST', '/facilities/taps', { events: [{ eventId: uuid(), credentialId: card(kid), occurredAt: d.toISOString() }] });
  const teacher = await login('teacher', 'Teacher@12345');
  const s = (await api.get('/classroom/sessions', teacher)).json.sessions as { id: number; startTime: string }[];
  const first = s.find((x) => x.startTime === '08:30');
  assert.ok(first, 'no 08:30 lesson for the demo teacher');
  const roster = (await api.get(`/classroom/sessions/${first!.id}/roster`, teacher)).json.rows as { studentId: number; status: string; source: string }[];
  const row = roster.find((x) => x.studentId === kid)!;
  assert.equal(row.status, 'present');
  assert.equal(row.source, 'rfid');
  // A teacher's mark overrides the tap.
  assert.equal((await api.post(`/classroom/sessions/${first!.id}/mark`, { studentId: kid, status: 'excused' }, teacher)).status, 200);
  const again = (await api.get(`/classroom/sessions/${first!.id}/roster`, teacher)).json.rows as { studentId: number; status: string }[];
  assert.equal(again.find((x) => x.studentId === kid)!.status, 'excused');
});
test('bus boarding notifies the parent; the next tap is alighting', async () => {
  const kid = card(parentKids[0].id);
  const b = await device('BUS-01-RD', 'POST', '/transport/taps', { events: [{ eventId: uuid(), credentialId: kid, occurredAt: new Date().toISOString() }] });
  assert.equal(b.json.results[0].event_type, 'board');
  const parent = await login('parent', 'Parent@12345');
  await eventually(async () => ((await api.get('/parent/notifications', parent)).json as { category: string }[]).some((n) => n.category === 'transport'));
  const a = await device('BUS-01-RD', 'POST', '/transport/taps', { events: [{ eventId: uuid(), credentialId: kid, occurredAt: new Date(Date.now() + 1000).toISOString() }] });
  assert.equal(a.json.results[0].event_type, 'alight');
});

// ---- Academic calendar ----
test('timetable refuses double-booking a class', async () => {
  const tt = (await api.get('/academic/timetable?weekday=1', admin)).json as { classId: number; subjectId: number }[];
  const s = tt[0];
  const r = await api.post('/academic/timetable', { classId: s.classId, subjectId: s.subjectId, weekday: 1, startTime: '08:40', endTime: '09:00' }, admin);
  assert.equal(r.status, 409);
});
test('holidays: no absences are recorded on a holiday', async () => {
  assert.equal((await api.post('/academic/holidays', { date: '2030-01-02', name: 'Test holiday' }, admin)).status, 201);
  const r = await api.post('/attendance/close-day', { date: '2030-01-02' }, admin);
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'not_school_day');
});

// ---- Reports and data (SRS 3.18, 10.2) ----
test('reports render as PDF, Excel and CSV', async () => {
  const pdf = await request('GET', '/reports/attendance-daily?format=pdf', { token: admin });
  assert.equal(pdf.body.slice(0, 5).toString(), '%PDF-');
  const xlsx = await request('GET', '/reports/cards?format=xlsx', { token: admin });
  assert.equal(xlsx.body.slice(0, 2).toString(), 'PK');
  const csv = await request('GET', '/reports/devices?format=csv', { token: admin });
  assert.equal(csv.body.slice(0, 3).toString('hex'), 'efbbbf');
  const json = await api.get('/reports/students', admin);
  assert.equal(json.json.rows.length, 300);
});
test('student CSV import: dry run finds errors, clean file imports all rows', async () => {
  const bad = 'admission_no,first_name,last_name,class\nT-1,Ann,Test,Grade 99Z\n';
  const r1 = await request('POST', '/system/import/students?dryRun=1', { token: admin, raw: bad, type: 'text/csv' });
  assert.equal(r1.status, 422);
  const good = 'admission_no,first_name,last_name,date_of_birth,class,guardian_name\nT-100,Ann,Test,2015-01-02,Grade 2A,Bob Test\nT-101,Ben,Test,,Grade 2B,\n';
  const r2 = await request('POST', '/system/import/students?dryRun=1', { token: admin, raw: good, type: 'text/csv' });
  assert.equal(r2.status, 200);
  assert.equal((await request('GET', '/reports/students?format=json', { token: admin })).json.rows.length, 300, 'dry run must not save');
  const r3 = await request('POST', '/system/import/students', { token: admin, raw: good, type: 'text/csv' });
  assert.equal(r3.status, 201);
  assert.equal(r3.json.imported, 2);
  const exp = await request('GET', '/system/export/students', { token: admin });
  assert.ok(exp.body.toString().includes('T-101'));
});

// ---- Device registration ----
test('registered device works with its one-time secret; rotation retires the old one', async () => {
  const code = `T-RD-${Date.now().toString(36).toUpperCase()}`;
  const rooms = (await api.get('/academic/rooms', admin)).json as { id: number; code: string }[];
  const reg = await api.post('/system/devices', { code, type: 'room_reader', roomId: rooms.find((r) => r.code === 'HALL')!.id }, admin);
  assert.equal(reg.status, 201);
  const tap = () => ({ events: [{ eventId: uuid(), credentialId: card(1), occurredAt: new Date().toISOString() }] });
  assert.equal((await device(code, 'POST', '/facilities/taps', tap(), { secret: reg.json.secret })).status, 200);
  const rot = await api.post(`/system/devices/${reg.json.id}/rotate-secret`, {}, admin);
  assert.equal((await device(code, 'POST', '/facilities/taps', tap(), { secret: reg.json.secret })).status, 401);
  assert.equal((await device(code, 'POST', '/facilities/taps', tap(), { secret: rot.json.secret })).status, 200);
});

// ---- MFA (SRS 8.1) ----
test('MFA: enabling requires a valid code, then login needs the code', async () => {
  const { totp } = await import('../server/src/lib/totp.js');
  const t = await login('secmgr', 'SecMgr@12345');
  const setup = await api.post('/auth/mfa/setup', {}, t);
  assert.equal((await api.post('/auth/mfa/enable', { code: '000000' }, t)).status, 400);
  assert.equal((await api.post('/auth/mfa/enable', { code: totp(setup.json.secret) }, t)).status, 200);
  const noCode = await api.post('/auth/login', { username: 'secmgr', password: 'SecMgr@12345' });
  assert.equal(noCode.json.error, 'mfa_required');
  assert.equal((await api.post('/auth/login', { username: 'secmgr', password: 'SecMgr@12345', code: '999999' })).status, 401);
  await login('secmgr', 'SecMgr@12345', () => totp(setup.json.secret));
});

test('MFA: a user manager can reset it for a lost phone (with a reason), which signs the user out', async () => {
  const { totp } = await import('../server/src/lib/totp.js');
  const name = `mfareset${Date.now() % 100000}`;
  const pw = 'Reset-Test@12345';
  const created = await api.post('/users', { username: name, fullName: 'MFA reset test', password: pw, roles: ['teacher'] }, admin);
  assert.equal(created.status, 201, JSON.stringify(created.json));
  // The user turns MFA on (so this test knows the secret) and signs in with a code.
  const t1 = await login(name, pw);
  const s = await api.post('/auth/mfa/setup', {}, t1);
  assert.equal((await api.post('/auth/mfa/enable', { code: totp(s.json.secret) }, t1)).status, 200);
  const session = await login(name, pw, () => totp(s.json.secret));
  const u = (await api.get('/users', admin)).json.find((x: { username: string }) => x.username === name);
  assert.equal(u.mfaEnabled, 1);
  // Needs users.manage (a teacher cannot, not even for themselves); needs a reason; not on yourself.
  assert.equal((await api.put(`/users/${u.id}`, { resetMfa: true, reason: 'lost phone' }, session)).status, 403);
  assert.equal((await api.put(`/users/${u.id}`, { resetMfa: true }, admin)).status, 400);
  const me = (await api.get('/auth/me', admin)).json.user.id;
  assert.equal((await api.put(`/users/${me}`, { resetMfa: true, reason: 'test self' }, admin)).status, 400);
  // Reset: the existing session stops working, and the password alone signs in again.
  assert.equal((await api.put(`/users/${u.id}`, { resetMfa: true, reason: 'lost phone, confirmed in person' }, admin)).status, 200);
  assert.equal((await api.get('/auth/me', session)).status, 401);
  await login(name, pw);
  assert.equal((await api.get('/users', admin)).json.find((x: { username: string }) => x.username === name).mfaEnabled, 0);
  // The reset and its reason are in the audit log.
  const log = await api.get('/audit?action=user.update&limit=5', admin);
  assert.ok(JSON.stringify(log.json).includes('lost phone, confirmed in person'));
});

// ---- Emergency (SRS 3.15) ----
test('emergency: declare, roster, headcount, close', async () => {
  const d = await api.post('/emergency/declare', { type: 'drill', description: 'integration test' }, admin);
  assert.equal(d.status, 201);
  assert.equal((await api.post('/emergency/declare', { type: 'drill' }, admin)).status, 409);
  const roster = await api.get(`/emergency/${d.json.id}/roster`, admin);
  assert.ok(roster.json.rows.length > 0);
  assert.equal((await api.post(`/emergency/${d.json.id}/headcount`, { studentId: 1, status: 'accounted', assemblyPoint: 'A' }, admin)).status, 200);
  assert.equal((await api.post(`/emergency/${d.json.id}/close`, {}, admin)).status, 200);
});

// ---- AI lifecycle (SCM-017, AC-014) ----
test('AI: a model cannot be deployed before approval; deploy and roll back', async () => {
  const eng = await api.get('/ai/engine', admin);
  if (!eng.json.available) { console.log('        (skipped: Python engine not available)'); return; }
  const tr = await api.post('/ai/models/train', { algorithm: 'linear_regression' }, admin);
  assert.equal(tr.status, 201, JSON.stringify(tr.json));
  assert.equal((await api.post(`/ai/models/${tr.json.id}/deploy`, {}, admin)).status, 400);
  assert.equal((await api.post(`/ai/models/${tr.json.id}/approve`, {}, admin)).status, 200);
  assert.equal((await api.post(`/ai/models/${tr.json.id}/deploy`, {}, admin)).status, 200);
  assert.match((await api.get('/ai/predict/traffic', admin)).json.model, /traffic-ml/);
  assert.equal((await api.post('/ai/models/rollback', {}, admin)).status, 200);
  assert.match((await api.get('/ai/predict/traffic', admin)).json.model, /seasonal/);
});

// ---- Backup and restore (SRS 9.6) ----
test('backup: encrypted backup verifies and restores', async () => {
  const list = await api.get('/system/backups', admin);
  if (!list.json.encrypted) { console.log('        (skipped: BACKUP_KEY not set)'); return; }
  const b = await api.post('/system/backups', {}, admin);
  assert.equal(b.status, 201, JSON.stringify(b.json));
  const v = await api.post(`/system/backups/${b.json.id}/verify`, {}, admin);
  assert.ok(v.json.tables > 40, JSON.stringify(v.json));
  const before = (await api.get('/reports/students', admin)).json.rows.length;
  assert.equal((await api.post(`/system/backups/${b.json.id}/restore`, { confirm: 'restore', reason: 'test' }, admin)).status, 400);
  const r = await api.post(`/system/backups/${b.json.id}/restore`, { confirm: 'RESTORE', reason: 'integration test restore' }, admin);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const t = await login('admin', 'Admin@12345');
  assert.equal((await api.get('/reports/students', t)).json.rows.length, before);
});

// ---- Audit (SRS 8.6) ----
test('sensitive actions are in the audit log', async () => {
  const t = await login('admin', 'Admin@12345');
  const rows = (await api.get('/audit?limit=500', t)).json;
  const list = (Array.isArray(rows) ? rows : rows.rows) as { action: string }[];
  for (const a of ['report.generate', 'data.import_students', 'device.register', 'auth.mfa_enabled', 'emergency.declare']) {
    assert.ok(list.some((x) => x.action === a), `missing audit action ${a}`);
  }
});
