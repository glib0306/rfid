import { Router } from 'express';
import crypto from 'node:crypto';
import type { PoolConnection } from 'mysql2/promise';
import type { Request } from 'express';
import { z } from 'zod';
import { ah, HttpError } from '../lib/http.js';
import { query, one, exec, tx, isDuplicateKey } from '../lib/db.js';
import { requirePerm } from '../lib/auth.js';
import { audit } from '../lib/audit.js';

export const rfidRouter = Router();

const SELECT_CARD = `
  SELECT c.id, c.credential_id AS credentialId, c.card_type AS cardType, c.status,
         DATE_FORMAT(c.expires_at, '%Y-%m-%d') AS expiresAt, c.created_at AS createdAt,
         s.id AS studentId, s.admission_no AS admissionNo, CONCAT(s.first_name, ' ', s.last_name) AS studentName,
         a.assigned_at AS assignedAt
    FROM rfid_cards c
    LEFT JOIN card_assignments a ON a.card_id = c.id AND a.is_active = 1
    LEFT JOIN students s ON s.id = a.student_id`;

rfidRouter.get('/cards', requirePerm('cards.read'), ah(async (req, res) => {
  const q = z.object({
    q: z.string().optional(), status: z.enum(['inventory', 'active', 'blocked', 'lost', 'revoked']).optional(),
    page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(25),
  }).parse(req.query);
  const where: string[] = [];
  const params: unknown[] = [];
  if (q.q) { where.push('(c.credential_id LIKE ? OR s.admission_no LIKE ? OR CONCAT(s.first_name, " ", s.last_name) LIKE ?)'); params.push(`%${q.q}%`, `%${q.q}%`, `%${q.q}%`); }
  if (q.status) { where.push('c.status = ?'); params.push(q.status); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = await one<{ n: number }>(`SELECT COUNT(*) AS n FROM (${SELECT_CARD} ${w}) t`, params);
  const rows = await query(`${SELECT_CARD} ${w} ORDER BY c.id DESC LIMIT ? OFFSET ?`, [...params, q.pageSize, (q.page - 1) * q.pageSize]);
  const counts = await query<{ status: string; n: number }>('SELECT status, COUNT(*) AS n FROM rfid_cards GROUP BY status');
  res.json({ total: Number(total?.n ?? 0), rows, counts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])) });
}));

/** Registers a card into inventory (FR-RFID-001). credentialId comes from card encoding. */
rfidRouter.post('/cards', requirePerm('cards.write'), ah(async (req, res) => {
  const b = z.object({
    credentialId: z.string().trim().min(4).max(64),
    uid: z.string().trim().max(64).optional(),
    cardType: z.string().max(40).default('DESFire EV3'),
    expiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  }).parse(req.body);
  try {
    const r = await exec('INSERT INTO rfid_cards (credential_id, uid_hash, card_type, expires_at) VALUES (?,?,?,?)', [
      b.credentialId, b.uid ? crypto.createHash('sha256').update(b.uid.toUpperCase()).digest('hex') : null, b.cardType, b.expiresAt ?? null]);
    await exec('INSERT INTO card_status_history (card_id, old_status, new_status, reason, changed_by) VALUES (?,?,?,?,?)',
      [r.insertId, null, 'inventory', 'registered', req.user!.id]);
    await audit(req, 'card.register', 'card', r.insertId, { credentialId: b.credentialId });
    res.status(201).json(await one(`${SELECT_CARD} WHERE c.id = ?`, [r.insertId]));
  } catch (e) {
    if (isDuplicateKey(e)) throw new HttpError(409, 'A card with that credential ID already exists', 'duplicate');
    throw e;
  }
}));

async function setStatus(conn: PoolConnection, req: Request, cardId: number, newStatus: string, reason: string) {
  const c = await one<{ status: string }>('SELECT status FROM rfid_cards WHERE id = ? FOR UPDATE', [cardId], conn);
  if (!c) throw new HttpError(404, 'Card not found', 'not_found');
  await exec('UPDATE rfid_cards SET status = ? WHERE id = ?', [newStatus, cardId], conn);
  await exec('INSERT INTO card_status_history (card_id, old_status, new_status, reason, changed_by) VALUES (?,?,?,?,?)',
    [cardId, c.status, newStatus, reason, req.user!.id], conn);
  return c.status;
}

async function assignInTx(conn: PoolConnection, req: Request, cardId: number, studentId: number) {
  const card = await one<{ status: string; expires_at: Date | null }>('SELECT status, expires_at FROM rfid_cards WHERE id = ? FOR UPDATE', [cardId], conn);
  if (!card) throw new HttpError(404, 'Card not found', 'not_found');
  if (card.status !== 'inventory') throw new HttpError(409, `Only cards in inventory can be assigned (this card is ${card.status})`, 'bad_state');
  if (card.expires_at && card.expires_at.getTime() < Date.now()) throw new HttpError(409, 'Card has expired', 'expired');
  const s = await one<{ status: string }>('SELECT status FROM students WHERE id = ?', [studentId], conn);
  if (!s) throw new HttpError(404, 'Student not found', 'not_found');
  if (s.status !== 'active') throw new HttpError(409, `Student is ${s.status}`, 'bad_state');
  try {
    await exec('INSERT INTO card_assignments (card_id, student_id, assigned_by) VALUES (?,?,?)', [cardId, studentId, req.user!.id], conn);
  } catch (e) {
    // FR-RFID-010: unique keys on (card_id, is_active) and (student_id, is_active).
    if (isDuplicateKey(e)) throw new HttpError(409, 'Student already has an active card. Revoke or replace it first.', 'duplicate_assignment');
    throw e;
  }
  await setStatus(conn, req, cardId, 'active', `assigned to student ${studentId}`);
}

rfidRouter.post('/cards/assign', requirePerm('cards.write'), ah(async (req, res) => {
  const b = z.object({ cardId: z.number().int(), studentId: z.number().int() }).parse(req.body);
  await tx(async (conn) => {
    await assignInTx(conn, req, b.cardId, b.studentId);
    await audit(req, 'card.assign', 'card', b.cardId, { studentId: b.studentId }, conn);
  });
  res.json(await one(`${SELECT_CARD} WHERE c.id = ?`, [b.cardId]));
}));

/** Ends the assignment and revokes the card permanently (FR-RFID-006). */
rfidRouter.post('/cards/revoke', requirePerm('cards.write'), ah(async (req, res) => {
  const b = z.object({ cardId: z.number().int(), reason: z.string().trim().min(3).max(255) }).parse(req.body);
  await tx(async (conn) => {
    await setStatus(conn, req, b.cardId, 'revoked', b.reason);
    await exec('UPDATE card_assignments SET is_active = NULL, ended_at = NOW(3), end_reason = ? WHERE card_id = ? AND is_active = 1', [b.reason.slice(0, 80), b.cardId], conn);
    await audit(req, 'card.revoke', 'card', b.cardId, { reason: b.reason }, conn);
  });
  res.json(await one(`${SELECT_CARD} WHERE c.id = ?`, [b.cardId]));
}));

/** Blocks a card or reports it lost (FR-RFID-006/007). The assignment is kept so later use is traced to the student. */
rfidRouter.post('/cards/block', requirePerm('cards.write'), ah(async (req, res) => {
  const b = z.object({ cardId: z.number().int(), status: z.enum(['blocked', 'lost']).default('blocked'), reason: z.string().trim().min(3).max(255) }).parse(req.body);
  await tx(async (conn) => {
    await setStatus(conn, req, b.cardId, b.status, b.reason);
    await audit(req, b.status === 'lost' ? 'card.report_lost' : 'card.block', 'card', b.cardId, { reason: b.reason }, conn);
  });
  res.json(await one(`${SELECT_CARD} WHERE c.id = ?`, [b.cardId]));
}));

rfidRouter.post('/cards/unblock', requirePerm('cards.write'), ah(async (req, res) => {
  const b = z.object({ cardId: z.number().int(), reason: z.string().trim().min(3).max(255) }).parse(req.body);
  await tx(async (conn) => {
    const a = await one('SELECT id FROM card_assignments WHERE card_id = ? AND is_active = 1', [b.cardId], conn);
    const old = await setStatus(conn, req, b.cardId, a ? 'active' : 'inventory', b.reason);
    if (old !== 'blocked') throw new HttpError(409, `Only blocked cards can be unblocked (this card is ${old}). Lost cards must be replaced.`, 'bad_state');
    await audit(req, 'card.unblock', 'card', b.cardId, { reason: b.reason }, conn);
  });
  res.json(await one(`${SELECT_CARD} WHERE c.id = ?`, [b.cardId]));
}));

/** Lost or damaged card: retire the old card and assign a new one in one step (FR-RFID-008). */
rfidRouter.post('/cards/replace', requirePerm('cards.write'), ah(async (req, res) => {
  const b = z.object({ studentId: z.number().int(), newCardId: z.number().int(), reason: z.string().trim().min(3).max(255), oldStatus: z.enum(['lost', 'revoked']).default('lost') }).parse(req.body);
  await tx(async (conn) => {
    const old = await one<{ card_id: number }>('SELECT card_id FROM card_assignments WHERE student_id = ? AND is_active = 1', [b.studentId], conn);
    if (old) {
      await setStatus(conn, req, old.card_id, b.oldStatus, `replaced: ${b.reason}`);
      await exec('UPDATE card_assignments SET is_active = NULL, ended_at = NOW(3), end_reason = ? WHERE card_id = ? AND is_active = 1', [`replaced: ${b.reason}`.slice(0, 80), old.card_id], conn);
    }
    await assignInTx(conn, req, b.newCardId, b.studentId);
    await audit(req, 'card.replace', 'student', b.studentId, { oldCardId: old?.card_id ?? null, newCardId: b.newCardId, reason: b.reason }, conn);
  });
  res.json(await one(`${SELECT_CARD} WHERE c.id = ?`, [b.newCardId]));
}));

/** Assignment, status and authentication history (FR-RFID-009/012). */
rfidRouter.get('/cards/:id/history', requirePerm('cards.read'), ah(async (req, res) => {
  const id = Number(req.params.id);
  const card = await one(`${SELECT_CARD} WHERE c.id = ?`, [id]);
  if (!card) throw new HttpError(404, 'Card not found', 'not_found');
  const assignments = await query(
    `SELECT a.assigned_at AS assignedAt, a.ended_at AS endedAt, a.end_reason AS endReason, s.admission_no AS admissionNo,
            CONCAT(s.first_name, ' ', s.last_name) AS studentName, u.username AS assignedBy
       FROM card_assignments a JOIN students s ON s.id = a.student_id LEFT JOIN users u ON u.id = a.assigned_by
      WHERE a.card_id = ? ORDER BY a.assigned_at DESC`, [id]);
  const statuses = await query(
    `SELECT h.old_status AS oldStatus, h.new_status AS newStatus, h.reason, h.changed_at AS changedAt, u.username AS changedBy
       FROM card_status_history h LEFT JOIN users u ON u.id = h.changed_by WHERE h.card_id = ? ORDER BY h.changed_at DESC`, [id]);
  const authentications = await query(
    `SELECT a.occurred_at AS occurredAt, g.name AS gate, a.direction, a.result, a.reason
       FROM access_events a JOIN gates g ON g.id = a.gate_id WHERE a.card_id = ? ORDER BY a.occurred_at DESC LIMIT 100`, [id]);
  res.json({ card, assignments, statuses, authentications });
}));
