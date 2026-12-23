// Guardian notifications (FR-PAR-006/007, SCM-012). Stored locally and shown in the parent
// portal; optionally forwarded to an external SMS/email gateway (SRS 10.4: optional).

import http from 'node:http';
import https from 'node:https';
import { query, exec } from '../lib/db.js';
import { sendToUser } from '../lib/ws.js';
import { getSettings } from './settings.js';

const WEBHOOK = process.env.NOTIFY_WEBHOOK_URL || '';

type Recipient = { guardian_id: number; user_id: number | null; phone: string | null; email: string | null };
// Recipients per student and category are looked up on every gate movement, so they are cached
// for a minute; changes to guardian accounts or permissions clear the cache (clearRecipients).
const recipients = new Map<string, { at: number; rows: Recipient[] }>();
export function clearRecipients() { recipients.clear(); }

/**
 * Stores a notification for each guardian who can receive it: one with a portal account, or with
 * a phone/email when an SMS/email gateway is configured. Nothing is stored for guardians who could
 * never see it, which keeps gate traffic from filling the table.
 */
export async function notifyGuardians(studentId: number, category: string, title: string, body: string) {
  const s = await getSettings();
  if (s.parent_notifications !== 'on') return 0;
  const key = `${studentId}:${category}`;
  let hit = recipients.get(key);
  if (!hit || Date.now() - hit.at > 60_000) {
    const rows = await query<Recipient>(
      `SELECT g.id AS guardian_id, g.user_id, g.phone, g.email FROM student_guardians sg JOIN guardians g ON g.id = sg.guardian_id
        WHERE sg.student_id = ? AND sg.receive_notifications = 1
          AND (? <> 'transport' OR sg.can_view_transport = 1)
          AND (? <> 'attendance' OR sg.can_view_attendance = 1)
          AND (g.user_id IS NOT NULL OR (? AND (g.phone IS NOT NULL OR g.email IS NOT NULL)))`, [studentId, category, category, WEBHOOK ? 1 : 0]);
    hit = { at: Date.now(), rows };
    recipients.set(key, hit);
    if (recipients.size > 20_000) recipients.clear();
  }
  const guardians = hit.rows;
  for (const g of guardians) {
    const r = await exec(
      `INSERT INTO notifications (user_id, guardian_id, student_id, channel, category, title, body, delivery_status)
       VALUES (?,?,?,'portal',?,?,?,'stored')`, [g.user_id, g.guardian_id, studentId, category, title, body]);
    if (g.user_id) sendToUser(g.user_id, 'notification', { id: r.insertId, studentId, category, title, body });
    if (WEBHOOK && (g.phone || g.email)) void forward(r.insertId, { to: { phone: g.phone, email: g.email }, title, body, category });
  }
  return guardians.length;
}

/** POSTs to the configured gateway; failures are recorded, never retried in a loop. */
function forward(notificationId: number, payload: unknown) {
  return new Promise<void>((resolve) => {
    const body = JSON.stringify(payload);
    const u = new URL(WEBHOOK);
    const req = (u.protocol === 'https:' ? https : http).request(u, {
      method: 'POST', timeout: 5000, headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
    }, (res) => {
      res.resume();
      void exec('UPDATE notifications SET delivery_status = ? WHERE id = ?', [res.statusCode && res.statusCode < 300 ? 'sent' : 'failed', notificationId]);
      resolve();
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => { void exec(`UPDATE notifications SET delivery_status = 'failed' WHERE id = ?`, [notificationId]); resolve(); });
    req.end(body);
  });
}
