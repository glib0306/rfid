// Unit tests for the pure parts of the server: access decisions, TOTP, CSV, PDF, IDs, congestion levels.
import { test, run, assert } from './lib/t.js';
import { decide, withinSchedule, type DecisionInput } from '../server/src/services/decision.js';
import { totp, verifyTotp, base32Encode, base32Decode } from '../server/src/lib/totp.js';
import { parseCsv, parseCsvObjects, toCsv } from '../server/src/lib/csv.js';
import { renderPdf } from '../server/src/lib/pdf.js';
import { uuidv4 } from '../server/src/lib/uuid.js';
import { classify } from '../server/src/services/crowd.js';

const at = (hhmm: string) => new Date(`2026-03-10T${hhmm}:00`);
const base = (over: Partial<DecisionInput> = {}): DecisionInput => ({
  now: at('08:00'), direction: 'in', card: { status: 'active', expiresAt: null }, student: { status: 'active' },
  gate: { enabled: true, openTime: '06:30', closeTime: '18:30', antiPassback: 'soft' }, presence: null, ...over,
});

// ---- Access decisions (FR-ACC-002..010, AC-001..004) ----
test('active card, active student, open gate: granted', () => assert.deepEqual(decide(base()), { result: 'granted', reason: 'ok' }));
test('unknown card is denied', () => assert.equal(decide(base({ card: null })).reason, 'unknown_card'));
for (const [status, reason] of [['blocked', 'card_blocked'], ['lost', 'card_lost'], ['revoked', 'card_revoked'], ['inventory', 'card_not_issued']]) {
  test(`${status} card is denied with ${reason}`, () => assert.deepEqual(decide(base({ card: { status, expiresAt: null } })), { result: 'denied', reason }));
}
test('expired card is denied', () => assert.equal(decide(base({ card: { status: 'active', expiresAt: new Date('2026-01-01') } })).reason, 'card_expired'));
test('card without a student is denied', () => assert.equal(decide(base({ student: null })).reason, 'no_assignment'));
test('suspended student cannot enter', () => assert.equal(decide(base({ student: { status: 'suspended' } })).reason, 'student_inactive'));
test('suspended student CAN leave (exits never refused for status)', () => assert.equal(decide(base({ direction: 'out', student: { status: 'suspended' } })).result, 'granted'));
test('entry outside schedule is denied', () => assert.equal(decide(base({ now: at('19:00') })).reason, 'outside_schedule'));
test('exit outside schedule is allowed', () => assert.equal(decide(base({ now: at('19:00'), direction: 'out' })).result, 'granted'));
test('disabled gate refuses entry but not exit', () => {
  const gate = { enabled: false, openTime: null, closeTime: null, antiPassback: 'soft' as const };
  assert.equal(decide(base({ gate })).reason, 'gate_disabled');
  assert.equal(decide(base({ gate, direction: 'out' })).result, 'granted');
});
test('soft anti-passback grants with warning', () => assert.deepEqual(decide(base({ presence: 'in' })), { result: 'granted', reason: 'ok_anti_passback_warning' }));
test('hard anti-passback blocks a second entry', () => assert.equal(decide(base({ presence: 'in', gate: { enabled: true, openTime: null, closeTime: null, antiPassback: 'hard' } })).reason, 'anti_passback'));
test('hard anti-passback never blocks an exit', () => assert.equal(decide(base({ direction: 'out', presence: 'out', gate: { enabled: true, openTime: null, closeTime: null, antiPassback: 'hard' } })).result, 'granted'));
test('anti-passback off ignores presence', () => assert.equal(decide(base({ presence: 'in', gate: { enabled: true, openTime: null, closeTime: null, antiPassback: 'off' } })).reason, 'ok'));
test('lost card is refused even on exit (alert path)', () => assert.equal(decide(base({ direction: 'out', card: { status: 'lost', expiresAt: null } })).reason, 'card_lost'));
test('schedule: no limits means always open; window edges inclusive', () => {
  assert.ok(withinSchedule(at('03:00'), null, null));
  assert.ok(withinSchedule(at('06:30'), '06:30', '18:30'));
  assert.ok(!withinSchedule(at('06:29'), '06:30', '18:30'));
});

// ---- TOTP (RFC 6238 test vectors, SHA-1, truncated to 6 digits) ----
const RFC_SECRET = base32Encode(Buffer.from('12345678901234567890'));
test('base32 round trip', () => assert.equal(base32Decode(RFC_SECRET).toString(), '12345678901234567890'));
for (const [t, code] of [[59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [2000000000, '279037']] as const) {
  test(`TOTP at ${t}s = ${code}`, () => assert.equal(totp(RFC_SECRET, t * 1000), code));
}
test('verifyTotp accepts +-1 step, rejects 2 steps and junk', () => {
  const now = 1_700_000_000_000;
  assert.ok(verifyTotp(RFC_SECRET, totp(RFC_SECRET, now - 30_000), now));
  assert.ok(verifyTotp(RFC_SECRET, totp(RFC_SECRET, now + 30_000), now));
  assert.ok(!verifyTotp(RFC_SECRET, totp(RFC_SECRET, now - 90_000), now));
  assert.ok(!verifyTotp(RFC_SECRET, 'abcdef', now));
});

// ---- CSV ----
test('CSV parses quotes, escaped quotes, commas and CRLF', () => {
  assert.deepEqual(parseCsv('a,b\r\n"x, y","he said ""hi"""\r\n'), [['a', 'b'], ['x, y', 'he said "hi"']]);
});
test('CSV objects use normalised headers and skip blank lines', () => {
  assert.deepEqual(parseCsvObjects('﻿Admission No,First Name\nA1,Sam\n\n'), [{ admission_no: 'A1', first_name: 'Sam' }]);
});
test('CSV export neutralises formulas (CSV injection) and adds a BOM', () => {
  const out = toCsv([{ key: 'v', header: 'v' }], [{ v: '=HYPERLINK("x")' }, { v: '+1' }, { v: 'ok' }]);
  assert.ok(out.startsWith('﻿'));
  assert.ok(out.includes(`"'=HYPERLINK(""x"")"`));
  assert.ok(out.includes(`'+1`));
});

// ---- PDF ----
test('PDF is well-formed and paginates', () => {
  const rows = Array.from({ length: 120 }, (_, i) => ({ n: i + 1, name: `Student ${i + 1}` }));
  const pdf = renderPdf({ title: 'Test', columns: [{ key: 'n', header: '#', align: 'right' }, { key: 'name', header: 'Name', width: 3 }], rows });
  const s = pdf.toString('latin1');
  assert.ok(s.startsWith('%PDF-1.4'));
  assert.ok(s.trimEnd().endsWith('%%EOF'));
  const pages = Number(/\/Type \/Pages[^>]*\/Count (\d+)/.exec(s)?.[1]);
  assert.ok(pages >= 3, `expected 3+ pages, got ${pages}`);
  const xref = Number(/startxref\s+(\d+)/.exec(s)?.[1]);
  assert.equal(s.slice(xref, xref + 4), 'xref');
});

// ---- IDs and congestion ----
test('uuidv4 has version 4 and variant bits, and is unique', () => {
  const ids = new Set(Array.from({ length: 1000 }, () => uuidv4()));
  assert.equal(ids.size, 1000);
  for (const id of [...ids].slice(0, 20)) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});
test('congestion levels follow the configured thresholds', () => {
  assert.equal(classify(50, 70, 90), 'normal');
  assert.equal(classify(70, 70, 90), 'busy');
  assert.equal(classify(95, 70, 90), 'congested');
});

run('Unit tests').then((failed) => process.exit(failed ? 1 : 0));
