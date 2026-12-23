// Seeds a demo campus: roles, demo users, gates/devices matching the HRS baseline,
// synthetic students and cards, and (optionally) a few weeks of synthetic traffic history.
//
//   npm run db:seed -- --reset            drop, migrate and seed (default 1,500 students)
//   npm run db:seed -- --reset --students 5000 --history-days 28
//
// All names and events are synthetic demo data.

import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { runMigrations } from './migrate.js';
import { uuidv4 } from './lib/uuid.js';
import { config } from './config.js';
import { DEFAULT_SETTINGS } from './services/settings.js';

function arg(name: string, def: number): number {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : def;
}
const RESET = process.argv.includes('--reset');
const STUDENTS = arg('students', 1500);
const HISTORY_DAYS = arg('history-days', 28);

// Deterministic random numbers so each seed gives the same demo campus.
let seedState = 20261215;
const rand = () => ((seedState = (seedState * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const pick = <T,>(a: readonly T[]) => a[Math.floor(rand() * a.length)];
const gauss = () => { let s = 0; for (let i = 0; i < 6; i++) s += rand(); return s - 3; };

/** Simulated device secrets are derived from one dev secret so the simulator can sign requests. */
export function deviceSecret(code: string) {
  return crypto.createHmac('sha256', config.devDeviceSecret).update(code).digest('hex');
}

const DEMO_USERS: [string, string, string, string][] = [
  ['admin', 'Admin@12345', 'System Administrator (demo)', 'super_admin'],
  ['director', 'Director@12345', 'School Director (demo)', 'school_director'],
  ['security', 'Security@12345', 'Security Officer (demo)', 'security_officer'],
  ['teacher', 'Teacher@12345', 'Class Teacher (demo)', 'class_teacher'],
  ['auditor', 'Auditor@12345', 'Auditor (demo)', 'auditor'],
  ['secmgr', 'SecMgr@12345', 'Security Manager (demo)', 'security_manager'],
  ['itadmin', 'ItAdmin@12345', 'IT Administrator (demo)', 'it_admin'],
  ['librarian', 'Librarian@12345', 'Librarian (demo)', 'librarian'],
  ['transport', 'Transport@12345', 'Transport Manager (demo)', 'transport_manager'],
  ['parent', 'Parent@12345', 'Parent (demo)', 'parent'],
];

const FIRST = ['Abel', 'Amina', 'Ben', 'Chloe', 'Daniel', 'Dawit', 'Eden', 'Elias', 'Fatima', 'Grace', 'Hana', 'Isaac', 'Joel', 'Kaleb', 'Lena', 'Liya', 'Marta', 'Meron', 'Nahom', 'Noah', 'Olivia', 'Ruth', 'Samuel', 'Sara', 'Selam', 'Tomas', 'Yonas', 'Zara', 'Mika', 'Aron', 'Bethel', 'Eyob', 'Helen', 'Ivy', 'Jonah', 'Kidist', 'Leah', 'Mahlet', 'Nathan', 'Rahel'];
const LAST = ['Abebe', 'Bekele', 'Chen', 'Desta', 'Girma', 'Haile', 'Ibrahim', 'Johnson', 'Kebede', 'Lemma', 'Mekonnen', 'Negash', 'Osei', 'Petros', 'Rossi', 'Smith', 'Tadesse', 'Tesfaye', 'Wolde', 'Yilma', 'Zewde', 'Alemu', 'Getachew', 'Mulugeta', 'Asfaw'];

const GATES = [
  { code: 'G-NORTH', name: 'North Main Gate', share: 0.5 },
  { code: 'G-EAST', name: 'East Gate', share: 0.3 },
  { code: 'G-SOUTH', name: 'South Gate', share: 0.2 },
];

async function main() {
  await runMigrations({ reset: RESET });
  const { pool, exec, one, query } = await import('./lib/db.js');
  const existing = await one<{ n: number }>('SELECT COUNT(*) AS n FROM users');
  if (Number(existing?.n) > 0) {
    console.log('Database already has users. Run with --reset to rebuild the demo data.');
    await pool.end();
    return;
  }

  console.log('Roles and users ...');
  const { syncRbac } = await import('./services/rbac.js');
  await syncRbac();
  for (const [u, pw, name, role] of DEMO_USERS) {
    const r = await exec('INSERT INTO users (username, password_hash, full_name) VALUES (?,?,?)', [u, await bcrypt.hash(pw, 10), name]);
    await exec('INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE code = ?', [r.insertId, role]);
  }
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) await exec('INSERT INTO settings VALUES (?,?,?)', [k, v.value, v.description]);

  console.log('Campus layout and devices ...');
  const b = await exec(`INSERT INTO buildings (code, name) VALUES ('MAIN', 'Main Campus')`);
  const z = await exec(`INSERT INTO zones (code, name, building_id, capacity) VALUES ('CAMPUS', 'Main Campus', ?, ?)`, [b.insertId, Math.round(STUDENTS * 1.2)]);
  for (const g of GATES) {
    const gr = await exec(
      `INSERT INTO gates (code, name, zone_id, open_time, close_time, anti_passback, lane_capacity_per_min) VALUES (?,?,?,'06:30','18:30','soft',20)`,
      [g.code, g.name, z.insertId]);
    for (const lane of [1, 2]) {
      const base = `${g.code}-L${lane}`;
      for (const [suffix, type, dir] of [['CTRL', 'controller', 'both'], ['CNT', 'counter', 'both'], ['RD-IN', 'reader', 'in'], ['RD-OUT', 'reader', 'out']] as const) {
        const code = `${base}-${suffix}`;
        await exec('INSERT INTO devices (device_code, device_type, gate_id, lane, direction, secret, firmware) VALUES (?,?,?,?,?,?,?)',
          [code, type, gr.insertId, lane, dir, deviceSecret(code), 'sim-1.0']);
      }
    }
  }

  console.log('Academic year and classes ...');
  const year = new Date().getMonth() >= 7 ? new Date().getFullYear() : new Date().getFullYear() - 1;
  const ay = await exec('INSERT INTO academic_years (name, start_date, end_date, is_current) VALUES (?,?,?,1)', [`${year}/${year + 1}`, `${year}-09-01`, `${year + 1}-07-15`]);
  const teacher = await one<{ id: number }>(`SELECT id FROM users WHERE username = 'teacher'`);
  const classIds: number[] = [];
  for (let grade = 1; grade <= 12; grade++) {
    for (const section of ['A', 'B', 'C']) {
      const r = await exec('INSERT INTO classes (academic_year_id, grade, section, name, class_teacher_id) VALUES (?,?,?,?,?)',
        [ay.insertId, String(grade), section, `Grade ${grade}${section}`, grade === 9 && section === 'A' ? teacher!.id : null]);
      classIds.push(r.insertId);
    }
  }

  console.log(`${STUDENTS} students and ${Math.round(STUDENTS * 1.1)} cards ...`);
  const expiry = `${year + 1}-08-31`;
  const studentRows: unknown[][] = [];
  for (let i = 1; i <= STUDENTS; i++) {
    const age = 6 + Math.floor((i - 1) / (STUDENTS / 12));
    studentRows.push([`ADM-${year}-${String(i).padStart(5, '0')}`, pick(FIRST), pick(LAST),
      `${new Date().getFullYear() - age}-${String(1 + Math.floor(rand() * 12)).padStart(2, '0')}-${String(1 + Math.floor(rand() * 28)).padStart(2, '0')}`,
      rand() < 0.5 ? 'female' : 'male']);
  }
  await bulk(exec, 'INSERT INTO students (admission_no, first_name, last_name, date_of_birth, gender) VALUES ?', studentRows);
  const students = await query<{ id: number }>('SELECT id FROM students ORDER BY id');
  await bulk(exec, 'INSERT INTO student_enrollments (student_id, class_id, start_date) VALUES ?',
    students.map((s, i) => [s.id, classIds[Math.min(classIds.length - 1, Math.floor((i / students.length) * classIds.length))], `${year}-09-01`]));
  await bulk(exec, 'INSERT INTO student_history (student_id, change_type, details) VALUES ?', students.map((s) => [s.id, 'registered', '{"source":"seed"}']));

  // Cards: one per student plus 10% spare inventory. A few are blocked or lost for demos.
  const cardRows: unknown[][] = [];
  const total = Math.round(STUDENTS * 1.1);
  for (let i = 1; i <= total; i++) cardRows.push([`SC-${crypto.createHash('sha1').update(`card${i}`).digest('hex').slice(0, 12).toUpperCase()}`, 'DESFire EV3', i <= STUDENTS ? 'active' : 'inventory', expiry]);
  await bulk(exec, 'INSERT INTO rfid_cards (credential_id, card_type, status, expires_at) VALUES ?', cardRows);
  const cards = await query<{ id: number }>('SELECT id FROM rfid_cards ORDER BY id');
  await bulk(exec, 'INSERT INTO card_assignments (card_id, student_id) VALUES ?', students.map((s, i) => [cards[i].id, s.id]));
  await bulk(exec, 'INSERT INTO card_status_history (card_id, old_status, new_status, reason) VALUES ?', cards.map((c, i) => [c.id, null, i < STUDENTS ? 'active' : 'inventory', 'seed']));
  for (const [idx, status] of [[3, 'blocked'], [7, 'lost'], [11, 'lost']] as const) {
    await exec('UPDATE rfid_cards SET status = ? WHERE id = ?', [status, cards[idx].id]);
    await exec('INSERT INTO card_status_history (card_id, old_status, new_status, reason) VALUES (?,?,?,?)', [cards[idx].id, 'active', status, 'demo seed']);
  }

  await seedCampusServices(exec, query, one, ay.insertId, year, b.insertId, classIds, students.map((s) => s.id));
  if (HISTORY_DAYS > 0) await seedHistory(exec, query, students.map((s) => s.id), HISTORY_DAYS);
  console.log('\nDone. Demo logins (change these before any real use):');
  for (const [u, pw, , role] of DEMO_USERS) console.log(`  ${u.padEnd(9)} ${pw.padEnd(16)} ${role}`);
  await pool.end();
}

type Exec = (sql: string, params?: unknown[]) => Promise<{ insertId: number; affectedRows: number }>;
type Query = <T>(sql: string, params?: unknown[]) => Promise<T[]>;
type One = <T>(sql: string, params?: unknown[]) => Promise<T | undefined>;

const SUBJECTS: [string, string][] = [['MATH', 'Mathematics'], ['ENG', 'English'], ['SCI', 'Science'], ['HIST', 'History'], ['GEO', 'Geography'], ['PE', 'Physical Education'], ['ICT', 'ICT'], ['ART', 'Art']];
const PERIODS: [string, string][] = [['08:30', '09:15'], ['09:20', '10:05'], ['10:20', '11:05'], ['11:10', '11:55'], ['12:40', '13:25'], ['13:30', '14:15']];
const STOPS = ['Market Square', 'River Bridge', 'Hospital', 'Stadium', 'Old Town', 'Hill Road', 'Park Avenue', 'Station'];

/**
 * Academic timetable, rooms with readers, labs, library, buses with readers, guardians with a demo
 * parent account, and announcements (SCM-008..013).
 */
async function seedCampusServices(exec: Exec, query: Query, one: One, yearId: number, year: number, buildingId: number, classIds: number[], studentIds: number[]) {
  console.log('Subjects, rooms, timetable and readers ...');
  for (const [code, name] of SUBJECTS) await exec('INSERT INTO subjects (code, name) VALUES (?,?)', [code, name]);
  const subj = new Map((await query<{ id: number; code: string }>('SELECT id, code FROM subjects')).map((x) => [x.code, x.id]));
  await exec('INSERT INTO terms (academic_year_id, name, start_date, end_date) VALUES (?,?,?,?),(?,?,?,?),(?,?,?,?)',
    [yearId, 'Term 1', `${year}-09-01`, `${year}-12-18`, yearId, 'Term 2', `${year + 1}-01-05`, `${year + 1}-03-27`, yearId, 'Term 3', `${year + 1}-04-13`, `${year + 1}-07-15`]);
  for (const [d, n] of [[`${year}-12-25`, 'Christmas Day'], [`${year}-12-26`, 'Boxing Day'], [`${year + 1}-01-01`, 'New Year\'s Day'], [`${year + 1}-05-01`, 'Labour Day']]) {
    await exec('INSERT INTO holidays (holiday_date, name) VALUES (?,?)', [d, n]);
  }
  const room = async (code: string, name: string, type: string, capacity: number, open: string | null = null, close: string | null = null) =>
    (await exec('INSERT INTO rooms (code, name, building_id, room_type, capacity, open_time, close_time) VALUES (?,?,?,?,?,?,?)',
      [code, name, buildingId, type, capacity, open, close])).insertId;
  const homeRooms: number[] = [];
  for (let i = 0; i < classIds.length; i++) {
    const id = await room(`R-${100 + i + 1}`, `Room ${100 + i + 1}`, 'classroom', 45);
    homeRooms.push(id);
    await exec('UPDATE classes SET home_room_id = ? WHERE id = ?', [id, classIds[i]]);
  }
  const labChem = await room('LAB-CHEM', 'Chemistry Lab', 'lab', 30, '08:00', '16:00');
  const labIct = await room('LAB-ICT', 'ICT Lab', 'lab', 30, '08:00', '16:00');
  const library = await room('LIB', 'Library', 'library', 120, '07:30', '17:00');
  await room('HALL', 'Assembly Hall', 'hall', 800);

  // Demo teacher teaches every period of Grade 9A; science and ICT happen in the labs.
  const teacher = await one<{ id: number }>(`SELECT id FROM users WHERE username = 'teacher'`);
  const g9a = classIds[8 * 3];
  const order = ['MATH', 'ENG', 'SCI', 'HIST', 'GEO', 'PE', 'ICT', 'ART'];
  const rows: unknown[][] = [];
  classIds.forEach((cid, ci) => {
    for (let wd = 1; wd <= 5; wd++) {
      PERIODS.forEach(([st, en], pi) => {
        const code = order[(ci + wd * 2 + pi) % order.length];
        const mine = cid === g9a;
        const roomId = mine && code === 'SCI' ? labChem : mine && code === 'ICT' ? labIct : homeRooms[ci];
        rows.push([yearId, cid, subj.get(code), mine ? teacher!.id : null, roomId, wd, st, en]);
      });
    }
  });
  await bulk(exec, 'INSERT INTO timetables (academic_year_id, class_id, subject_id, teacher_id, room_id, weekday, start_time, end_time) VALUES ?', rows);

  // Room readers: Grade 9A-9C home rooms, both labs and the library.
  for (const [code, roomId] of [['RM-9A', homeRooms[24]], ['RM-9B', homeRooms[25]], ['RM-9C', homeRooms[26]], ['RM-LAB-CHEM', labChem], ['RM-LAB-ICT', labIct], ['RM-LIB', library]] as const) {
    await exec(`INSERT INTO devices (device_code, device_type, room_id, direction, secret, firmware) VALUES (?, 'room_reader', ?, 'both', ?, 'sim-1.0')`, [code, roomId, deviceSecret(code)]);
  }
  const admin = await one<{ id: number }>(`SELECT id FROM users WHERE username = 'admin'`);
  for (const lab of [labChem, labIct]) {
    await exec('INSERT INTO lab_authorizations (room_id, class_id, valid_from, note, granted_by) VALUES (?,?,?,?,?)', [lab, g9a, `${year}-09-01`, 'Grade 9A timetabled lab lessons', admin!.id]);
    await exec('INSERT INTO lab_authorizations (room_id, user_id, valid_from, note, granted_by) VALUES (?,?,?,?,?)', [lab, teacher!.id, `${year}-09-01`, 'Teacher', admin!.id]);
  }
  const books = ['The Hobbit', 'A Brief History of Time', 'Things Fall Apart', 'Charlotte\'s Web', 'The Little Prince', 'Wonder', 'Holes', 'Matilda'];
  for (let i = 0; i < 40; i++) {
    const sid = studentIds[Math.floor(rand() * studentIds.length)];
    const daysAgo = Math.floor(rand() * 30);
    const ret = rand() < 0.5;
    await exec(`INSERT INTO library_loans (student_id, item_code, title, borrowed_at, due_date, returned_at, created_by)
                VALUES (?, ?, ?, NOW() - INTERVAL ? DAY, CURDATE() - INTERVAL ? DAY + INTERVAL 14 DAY, ${ret ? 'NOW() - INTERVAL 1 DAY' : 'NULL'}, ?)`,
      [sid, `BK-${1000 + i}`, pick(books), daysAgo, daysAgo, admin!.id]);
  }

  console.log('Transport ...');
  const busIds: number[] = [];
  for (let i = 1; i <= 4; i++) {
    const d = await exec('INSERT INTO drivers (full_name, phone, license_no) VALUES (?,?,?)', [`${pick(FIRST)} ${pick(LAST)}`, `+251 900 00 0${i}0`, `DL-${4000 + i}`]);
    const r = await exec('INSERT INTO bus_routes (code, name, stops) VALUES (?,?,?)', [`RT-${i}`, `Route ${i}`, STOPS.slice(i - 1, i + 3).join(', ')]);
    const bus = await exec('INSERT INTO buses (code, plate_no, capacity, driver_id, route_id) VALUES (?,?,?,?,?)', [`BUS-0${i}`, `AA-3-${10000 + i * 137}`, 40, d.insertId, r.insertId]);
    busIds.push(bus.insertId);
    const code = `BUS-0${i}-RD`;
    await exec(`INSERT INTO devices (device_code, device_type, bus_id, direction, secret, firmware) VALUES (?, 'bus_reader', ?, 'both', ?, 'sim-1.0')`, [code, bus.insertId, deviceSecret(code)]);
  }
  // Grade 9A's first student rides bus 1 so the demo parent sees transport data.
  const g9aStudents = await query<{ student_id: number }>('SELECT student_id FROM student_enrollments WHERE class_id = ? AND is_current = 1 ORDER BY student_id LIMIT 2', [g9a]);
  const riders = new Set<number>(studentIds.filter((_, i) => i % 10 === 0).slice(0, 150));
  riders.add(g9aStudents[0].student_id);
  let n = 0;
  await bulk(exec, 'INSERT INTO student_transport (student_id, bus_id, stop_name) VALUES ?',
    [...riders].map((sid) => { const bi = n++ % busIds.length; return [sid, busIds[bi], STOPS[(bi + (n % 4)) % STOPS.length]]; }));

  console.log('Guardians and parent portal ...');
  const people = await query<{ id: number; last_name: string }>('SELECT id, last_name FROM students ORDER BY id');
  await bulk(exec, 'INSERT INTO guardians (full_name, phone, email) VALUES ?', people.map((p, i) => [
    `${pick(FIRST)} ${p.last_name}`, `+251 91${String(1000000 + i).slice(1)}`, `guardian${i + 1}@example.com`]));
  const gids = await query<{ id: number }>('SELECT id FROM guardians ORDER BY id');
  await bulk(exec, 'INSERT INTO student_guardians (student_id, guardian_id, relationship, is_emergency_contact) VALUES ?',
    people.map((p, i) => [p.id, gids[i].id, rand() < 0.5 ? 'mother' : 'father', 1]));
  // The demo parent account is the guardian of two Grade 9A students (siblings).
  const parentUser = await one<{ id: number }>(`SELECT id FROM users WHERE username = 'parent'`);
  const [c1, c2] = g9aStudents.map((x) => x.student_id);
  const g = await one<{ guardian_id: number }>('SELECT guardian_id FROM student_guardians WHERE student_id = ?', [c1]);
  await exec(`UPDATE guardians SET user_id = ?, full_name = 'Parent (demo)', email = 'parent@example.com' WHERE id = ?`, [parentUser!.id, g!.guardian_id]);
  if (c2) {
    await exec('DELETE FROM student_guardians WHERE student_id = ?', [c2]);
    await exec(`INSERT INTO student_guardians (student_id, guardian_id, relationship, is_emergency_contact, can_view_movements) VALUES (?,?,'mother',1,0)`, [c2, g!.guardian_id]);
  }

  await exec(`INSERT INTO announcements (title, body, audience, created_by) VALUES (?,?,?,?),(?,?,?,?)`, [
    'Welcome to the parent portal', 'You can now see arrival and departure times, attendance and bus boarding for your children. Contact the school office if any information looks wrong.', 'parents', admin!.id,
    'Gate drill on Friday', 'An emergency evacuation drill will take place on Friday at 10:30. Gates will close for 15 minutes.', 'all', admin!.id,
  ]);
}

async function bulk(exec: Exec, sql: string, rows: unknown[][], size = 1000) {
  for (let i = 0; i < rows.length; i += size) await exec(sql, [rows.slice(i, i + size)]);
}

/**
 * Synthetic history for past school days: arrivals around 07:45 (some late), departures
 * around 15:15, about 4% absent. Each movement is written as a matched access + passage
 * pair, plus the attendance row, so reports and the forecast have data on day one.
 */
async function seedHistory(exec: Exec, query: Query, studentIds: number[], days: number) {
  const devices = await query<{ id: number; gate_id: number; lane: number; device_type: string }>(
    `SELECT id, gate_id, lane, device_type FROM devices WHERE device_type IN ('controller','counter')`);
  const gates = await query<{ id: number; code: string }>('SELECT id, code FROM gates ORDER BY id');
  const cards = await query<{ student_id: number; card_id: number; credential_id: string }>(
    `SELECT a.student_id, a.card_id, c.credential_id FROM card_assignments a JOIN rfid_cards c ON c.id = a.card_id WHERE a.is_active = 1`);
  const cardOf = new Map(cards.map((c) => [c.student_id, c]));
  const gateFor = (sid: number) => {
    const r = (sid * 2654435761 % 1000) / 1000; // each student has a usual gate
    let acc = 0;
    for (let i = 0; i < GATES.length; i++) { acc += GATES[i].share; if (r < acc) return gates[i].id; }
    return gates[gates.length - 1].id;
  };

  const today = new Date(); today.setHours(0, 0, 0, 0);
  let made = 0;
  for (let d = days; d >= 1; d--) {
    const day = new Date(today); day.setDate(day.getDate() - d);
    if (day.getDay() === 0 || day.getDay() === 6) continue;
    const dateStr = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
    const access: unknown[][] = [];
    const passage: unknown[][] = [];
    const att: unknown[][] = [];
    for (const sid of studentIds) {
      const card = cardOf.get(sid);
      if (!card) continue;
      if (rand() < 0.04) { att.push([sid, dateStr, 'absent', null, null, 0, 'system']); continue; }
      const gateId = gateFor(sid);
      const lane = rand() < 0.5 ? 1 : 2;
      const ctrl = devices.find((x) => x.gate_id === gateId && x.lane === lane && x.device_type === 'controller')!;
      const cnt = devices.find((x) => x.gate_id === gateId && x.lane === lane && x.device_type === 'counter')!;
      const inMin = 7 * 60 + 45 + gauss() * 12 + (rand() < 0.06 ? 25 + rand() * 40 : 0);
      const early = rand() < 0.03;
      const outMin = early ? 11 * 60 + rand() * 180 : 15 * 60 + 15 + Math.abs(gauss()) * 20;
      const tIn = new Date(day.getTime() + inMin * 60_000);
      const tOut = new Date(day.getTime() + outMin * 60_000);
      for (const [dir, t] of [['in', tIn], ['out', tOut]] as const) {
        const ev = uuidv4();
        access.push([`hist-a-${ev}`, ctrl.id, gateId, lane, dir, card.credential_id, card.card_id, sid, 'granted', 'ok', t]);
        passage.push([`hist-p-${ev}`, cnt.id, gateId, lane, dir, 1, 1, 1, new Date(t.getTime() + 900)]);
      }
      att.push([sid, dateStr, inMin > 8 * 60 + 15 ? 'late' : 'present', tIn, tOut, early ? 1 : 0, 'rfid']);
    }
    await bulk(exec, `INSERT INTO access_events (event_id, device_id, gate_id, lane, direction, credential_id, card_id, student_id, result, reason, occurred_at) VALUES ?`, access);
    await bulk(exec, `INSERT INTO passage_events (event_id, device_id, gate_id, lane, direction, person_count, matched_count, reconciled, occurred_at) VALUES ?`, passage);
    await bulk(exec, `INSERT INTO attendance (student_id, att_date, status, first_in, last_out, early_departure, source) VALUES ?`, att);
    // Link each historical access event to its passage event.
    await exec(`UPDATE access_events a JOIN passage_events p ON p.event_id = CONCAT('hist-p-', SUBSTRING(a.event_id, 8))
                SET a.passage_event_id = p.id, p.access_event_id = a.id
                WHERE a.event_id LIKE 'hist-a-%' AND a.passage_event_id IS NULL AND a.occurred_at >= ? AND a.occurred_at < ? + INTERVAL 1 DAY`, [dateStr, dateStr]);
    made++;
    process.stdout.write(`\rHistory: ${made} school day(s) generated`);
  }
  console.log();
}

main().catch((e) => { console.error(e); process.exit(1); });
