// Report catalogue (SRS 3.18, 12). Every report returns columns + rows, rendered as
// PDF (lib/pdf.ts), Excel (exceljs) or CSV (lib/csv.ts) by the reports route.

import { query } from '../lib/db.js';
import { localDate } from '../lib/http.js';
import { forecastForDate } from './crowd.js';

export interface ReportParams { from: string; to: string; date: string; month: string; classId?: number; studentId?: number }
export interface ReportColumn { key: string; header: string; width?: number; align?: 'left' | 'right' }
export interface ReportData { title: string; subtitle: string; columns: ReportColumn[]; rows: Record<string, unknown>[]; footnote?: string }
interface ReportDef { title: string; category: string; params: ('range' | 'date' | 'month' | 'class' | 'student')[]; permission: string; build: (p: ReportParams) => Promise<ReportData> }

const range = (p: ReportParams) => `${p.from} to ${p.to}`;
const c = (key: string, header: string, width = 1, align?: 'left' | 'right'): ReportColumn => ({ key, header, width, align });
const dt = (v: unknown) => (v instanceof Date ? `${localDate(v)} ${v.toTimeString().slice(0, 5)}` : v);
const tm = (v: unknown) => (v instanceof Date ? v.toTimeString().slice(0, 5) : '');

export const REPORTS: Record<string, ReportDef> = {
  students: {
    title: 'Student registration', category: 'Students', params: ['class'], permission: 'students.read',
    build: async (p) => ({
      title: 'Student registration report', subtitle: p.classId ? 'One class' : 'All students',
      columns: [c('admission_no', 'Admission no.'), c('name', 'Name', 2), c('class_name', 'Class'), c('status', 'Status'), c('gender', 'Gender'),
        c('date_of_birth', 'Born'), c('card', 'Card'), c('guardians', 'Guardians', 0.7, 'right'), c('created', 'Registered')],
      rows: (await query<Record<string, unknown>>(
        `SELECT s.admission_no, CONCAT(s.first_name, ' ', s.last_name) AS name, cl.name AS class_name, s.status, s.gender,
                DATE_FORMAT(s.date_of_birth, '%Y-%m-%d') AS date_of_birth, rc.credential_id AS card,
                (SELECT COUNT(*) FROM student_guardians sg WHERE sg.student_id = s.id) AS guardians, DATE_FORMAT(s.created_at, '%Y-%m-%d') AS created
           FROM students s LEFT JOIN student_enrollments e ON e.student_id = s.id AND e.is_current = 1 LEFT JOIN classes cl ON cl.id = e.class_id
           LEFT JOIN card_assignments a ON a.student_id = s.id AND a.is_active = 1 LEFT JOIN rfid_cards rc ON rc.id = a.card_id
          ${p.classId ? 'WHERE cl.id = ?' : ''} ORDER BY cl.name, s.last_name`, p.classId ? [p.classId] : [])),
    }),
  },
  cards: {
    title: 'RFID cards', category: 'RFID', params: [], permission: 'cards.read',
    build: async () => ({
      title: 'RFID card report', subtitle: 'All registered cards and their current holder',
      columns: [c('credential_id', 'Credential ID', 1.3), c('card_type', 'Type'), c('status', 'Status'), c('expires', 'Expires'), c('holder', 'Holder', 2), c('admission_no', 'Admission no.'), c('last_used', 'Last used', 1.2)],
      rows: (await query<Record<string, unknown>>(
        `SELECT rc.credential_id, rc.card_type, rc.status, DATE_FORMAT(rc.expires_at, '%Y-%m-%d') AS expires,
                CONCAT(s.first_name, ' ', s.last_name) AS holder, s.admission_no,
                (SELECT MAX(occurred_at) FROM access_events ae WHERE ae.card_id = rc.id) AS last_used
           FROM rfid_cards rc LEFT JOIN card_assignments a ON a.card_id = rc.id AND a.is_active = 1 LEFT JOIN students s ON s.id = a.student_id
          ORDER BY rc.status, rc.id`)).map((r) => ({ ...r, last_used: dt(r.last_used) })),
    }),
  },
  'attendance-daily': {
    title: 'Daily attendance', category: 'Attendance', params: ['date', 'class'], permission: 'attendance.read',
    build: async (p) => {
      const rows = await query<Record<string, unknown>>(
        `SELECT s.admission_no, CONCAT(s.first_name, ' ', s.last_name) AS name, cl.name AS class_name, COALESCE(a.status, 'absent') AS status,
                a.first_in, a.last_out, IF(a.early_departure, 'yes', '') AS early, COALESCE(a.source, '') AS source
           FROM students s LEFT JOIN student_enrollments e ON e.student_id = s.id AND e.is_current = 1 LEFT JOIN classes cl ON cl.id = e.class_id
           LEFT JOIN attendance a ON a.student_id = s.id AND a.att_date = ?
          WHERE s.status = 'active' ${p.classId ? 'AND cl.id = ?' : ''} ORDER BY cl.name, s.last_name`, p.classId ? [p.date, p.classId] : [p.date]);
      const n = (st: string) => rows.filter((r) => r.status === st).length;
      return {
        title: `Daily attendance ${p.date}`, subtitle: `Present ${n('present')} · Late ${n('late')} · Excused ${n('excused')} · Absent ${n('absent')} · Total ${rows.length}`,
        columns: [c('admission_no', 'Admission no.'), c('name', 'Name', 2), c('class_name', 'Class'), c('status', 'Status'), c('first_in', 'First in'), c('last_out', 'Last out'), c('early', 'Early', 0.6), c('source', 'Source', 0.7)],
        rows: rows.map((r) => ({ ...r, first_in: tm(r.first_in), last_out: tm(r.last_out) })),
      };
    },
  },
  'attendance-monthly': {
    title: 'Monthly attendance', category: 'Attendance', params: ['month', 'class'], permission: 'attendance.read',
    build: async (p) => ({
      title: `Monthly attendance ${p.month}`, subtitle: 'Days counted are days with any attendance record for the student',
      columns: [c('admission_no', 'Admission no.'), c('name', 'Name', 2), c('class_name', 'Class'), c('present', 'Present', 0.7, 'right'), c('late', 'Late', 0.6, 'right'),
        c('excused', 'Excused', 0.7, 'right'), c('absent', 'Absent', 0.7, 'right'), c('pct', 'Attendance %', 0.9, 'right')],
      rows: (await query<Record<string, unknown>>(
        `SELECT s.admission_no, CONCAT(s.first_name, ' ', s.last_name) AS name, cl.name AS class_name,
                SUM(a.status = 'present') AS present, SUM(a.status = 'late') AS late, SUM(a.status = 'excused') AS excused, SUM(a.status = 'absent') AS absent,
                ROUND(100 * SUM(a.status IN ('present','late')) / NULLIF(COUNT(a.id), 0), 1) AS pct
           FROM students s LEFT JOIN student_enrollments e ON e.student_id = s.id AND e.is_current = 1 LEFT JOIN classes cl ON cl.id = e.class_id
           LEFT JOIN attendance a ON a.student_id = s.id AND DATE_FORMAT(a.att_date, '%Y-%m') = ?
          WHERE s.status = 'active' ${p.classId ? 'AND cl.id = ?' : ''} GROUP BY s.id ORDER BY cl.name, s.last_name`, p.classId ? [p.month, p.classId] : [p.month])),
    }),
  },
  late: {
    title: 'Late arrivals', category: 'Attendance', params: ['range', 'class'], permission: 'attendance.read',
    build: async (p) => ({
      title: 'Late arrival report', subtitle: range(p),
      columns: [c('att_date', 'Date'), c('admission_no', 'Admission no.'), c('name', 'Name', 2), c('class_name', 'Class'), c('first_in', 'Arrived')],
      rows: (await query<Record<string, unknown>>(
        `SELECT DATE_FORMAT(a.att_date, '%Y-%m-%d') AS att_date, s.admission_no, CONCAT(s.first_name, ' ', s.last_name) AS name, cl.name AS class_name, a.first_in
           FROM attendance a JOIN students s ON s.id = a.student_id LEFT JOIN student_enrollments e ON e.student_id = s.id AND e.is_current = 1 LEFT JOIN classes cl ON cl.id = e.class_id
          WHERE a.status = 'late' AND a.att_date BETWEEN ? AND ? ${p.classId ? 'AND cl.id = ?' : ''} ORDER BY a.att_date, cl.name`, p.classId ? [p.from, p.to, p.classId] : [p.from, p.to]))
        .map((r) => ({ ...r, first_in: tm(r.first_in) })),
    }),
  },
  absences: {
    title: 'Absences', category: 'Attendance', params: ['range', 'class'], permission: 'attendance.read',
    build: async (p) => ({
      title: 'Absence report', subtitle: `${range(p)} · recorded absences (run "Close day" to record them)`,
      columns: [c('att_date', 'Date'), c('admission_no', 'Admission no.'), c('name', 'Name', 2), c('class_name', 'Class'), c('status', 'Status'), c('notes', 'Notes', 2)],
      rows: await query<Record<string, unknown>>(
        `SELECT DATE_FORMAT(a.att_date, '%Y-%m-%d') AS att_date, s.admission_no, CONCAT(s.first_name, ' ', s.last_name) AS name, cl.name AS class_name, a.status, a.notes
           FROM attendance a JOIN students s ON s.id = a.student_id LEFT JOIN student_enrollments e ON e.student_id = s.id AND e.is_current = 1 LEFT JOIN classes cl ON cl.id = e.class_id
          WHERE a.status IN ('absent','excused') AND a.att_date BETWEEN ? AND ? ${p.classId ? 'AND cl.id = ?' : ''} ORDER BY a.att_date, cl.name`, p.classId ? [p.from, p.to, p.classId] : [p.from, p.to]),
    }),
  },
  'classroom-attendance': {
    title: 'Classroom attendance', category: 'Attendance', params: ['range', 'class'], permission: 'attendance.read',
    build: async (p) => ({
      title: 'Classroom (subject) attendance', subtitle: range(p),
      columns: [c('att_date', 'Date'), c('class_name', 'Class'), c('subject', 'Subject', 1.3), c('start', 'Lesson', 0.7), c('present', 'Present', 0.7, 'right'), c('late', 'Late', 0.6, 'right'), c('absent', 'Absent', 0.7, 'right'), c('excused', 'Excused', 0.7, 'right')],
      rows: await query<Record<string, unknown>>(
        `SELECT DATE_FORMAT(ca.att_date, '%Y-%m-%d') AS att_date, cl.name AS class_name, sub.name AS subject, TIME_FORMAT(tt.start_time, '%H:%i') AS start,
                SUM(ca.status = 'present') AS present, SUM(ca.status = 'late') AS late, SUM(ca.status = 'absent') AS absent, SUM(ca.status = 'excused') AS excused
           FROM class_attendance ca JOIN timetables tt ON tt.id = ca.timetable_id JOIN classes cl ON cl.id = tt.class_id JOIN subjects sub ON sub.id = tt.subject_id
          WHERE ca.att_date BETWEEN ? AND ? ${p.classId ? 'AND cl.id = ?' : ''} GROUP BY ca.att_date, tt.id ORDER BY ca.att_date, cl.name, tt.start_time`, p.classId ? [p.from, p.to, p.classId] : [p.from, p.to]),
    }),
  },
  access: {
    title: 'Access events', category: 'Security', params: ['range', 'student'], permission: 'movement.read',
    build: async (p) => ({
      title: p.studentId ? 'Student movement report' : 'Access event report', subtitle: `${range(p)} · at most 5,000 rows`,
      columns: [c('occurred_at', 'Time', 1.2), c('gate', 'Gate', 1.2), c('lane', 'Lane', 0.5), c('direction', 'Dir.', 0.5), c('result', 'Result', 0.7), c('reason', 'Reason', 1.2), c('who', 'Student / card', 2), c('confirmed', 'Passage', 0.8), c('mode', 'Mode', 0.7)],
      rows: (await query<Record<string, unknown>>(
        `SELECT a.occurred_at, g.name AS gate, a.lane, a.direction, a.result, a.reason,
                COALESCE(CONCAT(s.first_name, ' ', s.last_name, ' (', s.admission_no, ')'), a.credential_id) AS who,
                IF(a.result = 'granted', IF(a.passage_event_id IS NULL, 'not seen', 'confirmed'), '') AS confirmed,
                IF(a.is_override, 'override', IF(a.decided_offline, 'offline', 'online')) AS mode
           FROM access_events a JOIN gates g ON g.id = a.gate_id LEFT JOIN students s ON s.id = a.student_id
          WHERE a.occurred_at >= ? AND a.occurred_at < ? + INTERVAL 1 DAY ${p.studentId ? 'AND a.student_id = ?' : ''}
          ORDER BY a.occurred_at LIMIT 5000`, p.studentId ? [p.from, p.to, p.studentId] : [p.from, p.to])).map((r) => ({ ...r, occurred_at: dt(r.occurred_at) })),
    }),
  },
  'gate-traffic': {
    title: 'Gate traffic', category: 'Crowd', params: ['range'], permission: 'crowd.read',
    build: async (p) => ({
      title: 'Gate traffic report', subtitle: `${range(p)} · counted passages (bidirectional counters)`,
      columns: [c('day', 'Date'), c('gate', 'Gate', 1.5), c('entries', 'Entries', 0.8, 'right'), c('exits', 'Exits', 0.8, 'right'), c('peak_15', 'Peak 15 min', 0.9, 'right'), c('peak_at', 'Peak at', 0.8), c('denied', 'Denied', 0.7, 'right'), c('unmatched', 'Unmatched', 0.8, 'right')],
      rows: await query<Record<string, unknown>>(
        `SELECT t.day, g.name AS gate, t.entries, t.exits, pk.n AS peak_15, pk.slot AS peak_at,
                (SELECT COUNT(*) FROM access_events a WHERE a.gate_id = g.id AND a.result = 'denied' AND DATE(a.occurred_at) = t.day) AS denied, t.unmatched
           FROM (SELECT DATE_FORMAT(occurred_at, '%Y-%m-%d') AS day, gate_id, SUM(IF(direction = 'in', person_count, 0)) AS entries,
                        SUM(IF(direction = 'out', person_count, 0)) AS exits, SUM(person_count - matched_count) AS unmatched
                   FROM passage_events WHERE occurred_at >= ? AND occurred_at < ? + INTERVAL 1 DAY GROUP BY day, gate_id) t
           JOIN gates g ON g.id = t.gate_id
           LEFT JOIN (SELECT x.day, x.gate_id, x.slot, x.n FROM (
                SELECT DATE_FORMAT(occurred_at, '%Y-%m-%d') AS day, gate_id,
                       CONCAT(LPAD(HOUR(occurred_at), 2, '0'), ':', LPAD(FLOOR(MINUTE(occurred_at) / 15) * 15, 2, '0')) AS slot, SUM(person_count) AS n
                  FROM passage_events WHERE occurred_at >= ? AND occurred_at < ? + INTERVAL 1 DAY GROUP BY day, gate_id, slot) x
                JOIN (SELECT day, gate_id, MAX(n) AS mx FROM (
                  SELECT DATE_FORMAT(occurred_at, '%Y-%m-%d') AS day, gate_id, HOUR(occurred_at) AS h, FLOOR(MINUTE(occurred_at) / 15) AS q, SUM(person_count) AS n
                    FROM passage_events WHERE occurred_at >= ? AND occurred_at < ? + INTERVAL 1 DAY GROUP BY day, gate_id, h, q) y GROUP BY day, gate_id) m
                  ON m.day = x.day AND m.gate_id = x.gate_id AND m.mx = x.n
                GROUP BY x.day, x.gate_id) pk ON pk.day = t.day AND pk.gate_id = t.gate_id
          ORDER BY t.day, g.code`, [p.from, p.to, p.from, p.to, p.from, p.to]),
    }),
  },
  occupancy: {
    title: 'Campus occupancy', category: 'Crowd', params: ['range'], permission: 'crowd.read',
    build: async (p) => ({
      title: 'Campus occupancy report', subtitle: `${range(p)} · hourly peak of 1-minute snapshots`,
      columns: [c('hour', 'Hour', 1.2), c('zone', 'Zone', 1.2), c('counter_peak', 'Peak (counters)', 1, 'right'), c('rfid_peak', 'Peak (RFID students)', 1, 'right'), c('low_conf', 'Low-confidence snapshots', 1, 'right')],
      rows: await query<Record<string, unknown>>(
        `SELECT DATE_FORMAT(o.taken_at, '%Y-%m-%d %H:00') AS hour, z.name AS zone, MAX(o.counter_occupancy) AS counter_peak, MAX(o.rfid_occupancy) AS rfid_peak,
                SUM(o.confidence = 'low') AS low_conf
           FROM occupancy_snapshots o JOIN zones z ON z.id = o.zone_id
          WHERE o.taken_at >= ? AND o.taken_at < ? + INTERVAL 1 DAY GROUP BY hour, z.id ORDER BY hour`, [p.from, p.to]),
    }),
  },
  congestion: {
    title: 'Congestion', category: 'Crowd', params: ['range'], permission: 'crowd.read',
    build: async (p) => ({
      title: 'Congestion report', subtitle: range(p),
      columns: [c('created_at', 'Time', 1.2), c('severity', 'Level', 0.7), c('gate', 'Gate', 1.2), c('message', 'Details', 4)],
      rows: (await query<Record<string, unknown>>(
        `SELECT a.created_at, a.severity, g.name AS gate, a.message FROM alerts a LEFT JOIN gates g ON g.id = a.gate_id
          WHERE a.alert_type LIKE 'crowd.%' AND a.created_at >= ? AND a.created_at < ? + INTERVAL 1 DAY ORDER BY a.created_at`, [p.from, p.to])).map((r) => ({ ...r, created_at: dt(r.created_at) })),
    }),
  },
  security: {
    title: 'Security incidents and alerts', category: 'Security', params: ['range'], permission: 'security.read',
    build: async (p) => ({
      title: 'Security report', subtitle: `${range(p)} · warning and critical alerts, plus incidents`,
      columns: [c('time', 'Time', 1.2), c('kind', 'Kind', 0.7), c('severity', 'Severity', 0.7), c('type', 'Type', 1.3), c('message', 'Details', 3.5), c('status', 'Status', 1)],
      rows: (await query<Record<string, unknown>>(
        `SELECT * FROM (
           SELECT a.created_at AS time, 'alert' AS kind, a.severity, a.alert_type AS type, a.message,
                  IF(a.acknowledged_at IS NULL, 'open', CONCAT('ack ', u.username)) AS status
             FROM alerts a LEFT JOIN users u ON u.id = a.acknowledged_by
            WHERE a.severity IN ('warning','critical') AND a.alert_type NOT LIKE 'crowd.%' AND a.created_at >= ? AND a.created_at < ? + INTERVAL 1 DAY
           UNION ALL
           SELECT i.created_at, 'incident', i.severity, 'incident', CONCAT(i.title, IF(i.description IS NULL, '', CONCAT(' - ', i.description))), i.status
             FROM incidents i WHERE i.created_at >= ? AND i.created_at < ? + INTERVAL 1 DAY
         ) x ORDER BY time LIMIT 5000`, [p.from, p.to, p.from, p.to])).map((r) => ({ ...r, time: dt(r.time) })),
    }),
  },
  devices: {
    title: 'Device health', category: 'Security', params: ['range'], permission: 'devices.read',
    build: async (p) => ({
      title: 'Device health report', subtitle: `${range(p)} · offline alerts in the period`,
      columns: [c('device_code', 'Device', 1.4), c('device_type', 'Type', 0.8), c('place', 'Location', 1.4), c('status', 'Now', 0.6), c('last_seen', 'Last seen', 1.1), c('offline_alerts', 'Offline alerts', 0.8, 'right'), c('events', 'Events synced', 0.8, 'right'), c('dups', 'Duplicates', 0.7, 'right'), c('firmware', 'Firmware', 0.7)],
      rows: (await query<Record<string, unknown>>(
        `SELECT d.device_code, d.device_type, COALESCE(g.name, r.name, b.code, '') AS place, d.status, d.last_seen_at AS last_seen,
                (SELECT COUNT(*) FROM alerts a WHERE a.device_id = d.id AND a.alert_type = 'device.offline' AND a.created_at >= ? AND a.created_at < ? + INTERVAL 1 DAY) AS offline_alerts,
                k.events_received AS events, k.duplicates_ignored AS dups, d.firmware
           FROM devices d LEFT JOIN gates g ON g.id = d.gate_id LEFT JOIN rooms r ON r.id = d.room_id LEFT JOIN buses b ON b.id = d.bus_id
           LEFT JOIN device_sync_checkpoints k ON k.device_id = d.id ORDER BY d.device_type, d.device_code`, [p.from, p.to])).map((r) => ({ ...r, last_seen: dt(r.last_seen) })),
    }),
  },
  transport: {
    title: 'Transportation', category: 'Services', params: ['range'], permission: 'transport.read',
    build: async (p) => ({
      title: 'Transportation report', subtitle: range(p),
      columns: [c('day', 'Date'), c('bus', 'Bus'), c('trip', 'Trip', 0.8), c('boarded', 'Boarded', 0.8, 'right'), c('alighted', 'Got off', 0.8, 'right'), c('still_on', 'Not seen getting off', 1.2, 'right'), c('flags', 'Flagged taps', 0.8, 'right')],
      rows: await query<Record<string, unknown>>(
        `SELECT DATE_FORMAT(e.occurred_at, '%Y-%m-%d') AS day, b.code AS bus, e.trip,
                SUM(e.event_type = 'board' AND e.result = 'granted') AS boarded, SUM(e.event_type = 'alight' AND e.result = 'granted') AS alighted,
                SUM(e.event_type = 'board' AND e.result = 'granted') - SUM(e.event_type = 'alight' AND e.result = 'granted') AS still_on,
                SUM(e.reason <> 'ok') AS flags
           FROM bus_events e JOIN buses b ON b.id = e.bus_id
          WHERE e.occurred_at >= ? AND e.occurred_at < ? + INTERVAL 1 DAY GROUP BY day, b.id, e.trip ORDER BY day, b.code, e.trip`, [p.from, p.to]),
    }),
  },
  library: {
    title: 'Library usage', category: 'Services', params: ['range'], permission: 'facilities.read',
    build: async (p) => ({
      title: 'Library usage report', subtitle: range(p),
      columns: [c('day', 'Date'), c('room', 'Room', 1.3), c('visits', 'Visits', 0.8, 'right'), c('students', 'Students', 0.8, 'right'), c('denied', 'Denied', 0.7, 'right'), c('loans', 'Loans', 0.7, 'right'), c('returns', 'Returns', 0.7, 'right')],
      rows: await query<Record<string, unknown>>(
        `SELECT DATE_FORMAT(e.occurred_at, '%Y-%m-%d') AS day, r.name AS room, SUM(e.result = 'granted' AND e.direction = 'in') AS visits,
                COUNT(DISTINCT IF(e.result = 'granted', e.student_id, NULL)) AS students, SUM(e.result = 'denied') AS denied,
                (SELECT COUNT(*) FROM library_loans l WHERE DATE(l.borrowed_at) = DATE(e.occurred_at)) AS loans,
                (SELECT COUNT(*) FROM library_loans l WHERE DATE(l.returned_at) = DATE(e.occurred_at)) AS returns
           FROM room_events e JOIN rooms r ON r.id = e.room_id
          WHERE r.room_type = 'library' AND e.occurred_at >= ? AND e.occurred_at < ? + INTERVAL 1 DAY GROUP BY day, r.id ORDER BY day`, [p.from, p.to]),
    }),
  },
  emergency: {
    title: 'Emergencies and drills', category: 'Security', params: ['range'], permission: 'emergency.manage',
    build: async (p) => ({
      title: 'Emergency report', subtitle: `${range(p)} · RFID shows last gate movement only; headcounts are staff confirmations`,
      columns: [c('declared_at', 'Declared', 1.1), c('closed_at', 'Closed', 1.1), c('type', 'Type', 0.7), c('description', 'Description', 2), c('on_campus', 'Last seen on campus', 1, 'right'), c('accounted', 'Accounted', 0.8, 'right'), c('missing', 'Missing', 0.7, 'right'), c('by', 'Declared by', 0.9)],
      rows: (await query<Record<string, unknown>>(
        `SELECT e.declared_at, e.closed_at, e.emergency_type AS type, e.description,
                (SELECT COUNT(*) FROM access_events a WHERE a.result = 'granted' AND a.direction = 'in' AND a.passage_event_id IS NOT NULL
                   AND DATE(a.occurred_at) = DATE(e.declared_at) AND a.occurred_at <= e.declared_at) AS on_campus,
                (SELECT COUNT(*) FROM emergency_headcounts h WHERE h.emergency_id = e.id AND h.status = 'accounted') AS accounted,
                (SELECT COUNT(*) FROM emergency_headcounts h WHERE h.emergency_id = e.id AND h.status = 'missing') AS missing, u.username AS \`by\`
           FROM emergency_events e JOIN users u ON u.id = e.declared_by WHERE e.declared_at >= ? AND e.declared_at < ? + INTERVAL 1 DAY ORDER BY e.declared_at`, [p.from, p.to]))
        .map((r) => ({ ...r, declared_at: dt(r.declared_at), closed_at: dt(r.closed_at) })),
      footnote: '"Last seen on campus" counts confirmed entries before the declaration that day, not unique students.',
    }),
  },
  'ai-forecast': {
    title: 'AI forecast vs actual', category: 'Crowd', params: ['date'], permission: 'crowd.read',
    build: async (p) => {
      const pts = await forecastForDate(p.date);
      return {
        title: `Arrival forecast ${p.date}`, subtitle: 'Entries per 15 minutes. Forecasts are decision support only.',
        columns: [c('slot', 'Time'), c('predicted', 'Forecast', 1, 'right'), c('low', 'Low', 1, 'right'), c('high', 'High', 1, 'right'), c('actual', 'Actual', 1, 'right'), c('error', 'Error', 1, 'right')],
        rows: pts.filter((x) => x.samples > 0 || (x.actual ?? 0) > 0).map((x) => ({ ...x, error: x.actual === null ? '' : x.actual - x.predicted })),
      };
    },
  },
};

export function catalogue(can: (perm: string) => boolean) {
  return Object.entries(REPORTS).filter(([, r]) => can(r.permission))
    .map(([id, r]) => ({ id, title: r.title, category: r.category, params: r.params }));
}
