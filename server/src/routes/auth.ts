import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { ah, HttpError } from '../lib/http.js';
import { one, exec } from '../lib/db.js';
import { signToken, requireAuth, loadUser } from '../lib/auth.js';
import { audit } from '../lib/audit.js';
import { generateSecret, verifyTotp, otpauthUrl } from '../lib/totp.js';
import { PRIVILEGED_ROLES } from '../services/rbac.js';

const MAX_FAILED = 5;
const LOCK_MINUTES = 15;

export const authRouter = Router();

authRouter.post('/login', ah(async (req, res) => {
  const body = z.object({ username: z.string().min(1).max(80), password: z.string().min(1).max(200), code: z.string().max(10).optional() }).parse(req.body);
  const u = await one<{ id: number; password_hash: string; is_active: number; failed_logins: number; locked_until: Date | null; token_version: number; mfa_enabled: number; mfa_secret: string | null }>(
    'SELECT id, password_hash, is_active, failed_logins, locked_until, token_version, mfa_enabled, mfa_secret FROM users WHERE username = ?', [body.username]);
  if (u?.locked_until && u.locked_until.getTime() > Date.now()) {
    await audit(req, 'auth.login_blocked', 'user', u.id);
    throw new HttpError(423, `Account locked after repeated failed logins. Try again after ${u.locked_until.toLocaleTimeString()}.`, 'locked');
  }
  const passwordOk = !!u && !!u.is_active && (await bcrypt.compare(body.password, u.password_hash));
  // Second factor (SRS 8.1). The client asks for the code only after the password was right.
  if (passwordOk && u!.mfa_enabled && u!.mfa_secret && !body.code) {
    throw new HttpError(401, 'Enter the 6-digit code from your authenticator app', 'mfa_required');
  }
  const mfaOk = !passwordOk || !u!.mfa_enabled || !u!.mfa_secret || verifyTotp(u!.mfa_secret, body.code ?? '');
  const ok = passwordOk && mfaOk;
  if (!ok || !u) {
    if (u) {
      const failed = u.failed_logins + 1;
      await exec('UPDATE users SET failed_logins = ?, locked_until = IF(? >= ?, NOW(3) + INTERVAL ? MINUTE, NULL) WHERE id = ?',
        [failed, failed, MAX_FAILED, LOCK_MINUTES, u.id]);
    }
    await audit(req, passwordOk ? 'auth.mfa_failed' : 'auth.login_failed', 'user', u?.id ?? null, { username: body.username });
    if (passwordOk) throw new HttpError(401, 'Wrong authenticator code', 'mfa_invalid');
    throw new HttpError(401, 'Wrong username or password', 'bad_credentials');
  }
  await exec('UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = NOW(3) WHERE id = ?', [u.id]);
  const user = await loadUser(u.id);
  req.user = user ?? undefined;
  await audit(req, 'auth.login', 'user', u.id);
  const { tokenVersion: _v, ...publicUser } = user!;
  res.json({ token: signToken(u.id, u.token_version), user: publicUser });
}));

authRouter.get('/me', requireAuth, ah(async (req, res) => {
  const m = await one<{ mfa_enabled: number }>('SELECT mfa_enabled FROM users WHERE id = ?', [req.user!.id]);
  res.json({ user: req.user, mfaEnabled: !!m?.mfa_enabled, mfaRecommended: req.user!.roles.some((r) => PRIVILEGED_ROLES.includes(r)) });
}));

// ---------------- MFA (TOTP, RFC 6238) ----------------
/** Starts setup: stores a new secret that is not used until /mfa/enable confirms a code from it. */
authRouter.post('/mfa/setup', requireAuth, ah(async (req, res) => {
  const m = await one<{ mfa_enabled: number }>('SELECT mfa_enabled FROM users WHERE id = ?', [req.user!.id]);
  if (m?.mfa_enabled) throw new HttpError(409, 'MFA is already on. Turn it off first to set up a new device.', 'mfa_enabled');
  const secret = generateSecret();
  await exec('UPDATE users SET mfa_secret = ? WHERE id = ?', [secret, req.user!.id]);
  res.json({ secret, otpauthUrl: otpauthUrl(secret, req.user!.username) });
}));

authRouter.post('/mfa/enable', requireAuth, ah(async (req, res) => {
  const { code } = z.object({ code: z.string().regex(/^\d{6}$/) }).parse(req.body);
  const m = await one<{ mfa_secret: string | null }>('SELECT mfa_secret FROM users WHERE id = ?', [req.user!.id]);
  if (!m?.mfa_secret) throw new HttpError(400, 'Start MFA setup first', 'mfa_no_setup');
  if (!verifyTotp(m.mfa_secret, code)) throw new HttpError(400, 'That code is not right. Check the clock on your phone and try again.', 'mfa_invalid');
  await exec('UPDATE users SET mfa_enabled = 1, token_version = token_version + 1 WHERE id = ?', [req.user!.id]);
  await audit(req, 'auth.mfa_enabled', 'user', req.user!.id);
  res.json({ ok: true, message: 'MFA is on. Please log in again.' });
}));

authRouter.post('/mfa/disable', requireAuth, ah(async (req, res) => {
  const b = z.object({ password: z.string(), code: z.string().regex(/^\d{6}$/) }).parse(req.body);
  const u = await one<{ password_hash: string; mfa_secret: string | null; mfa_enabled: number }>('SELECT password_hash, mfa_secret, mfa_enabled FROM users WHERE id = ?', [req.user!.id]);
  if (!u?.mfa_enabled || !u.mfa_secret) throw new HttpError(400, 'MFA is not on', 'mfa_off');
  if (!(await bcrypt.compare(b.password, u.password_hash)) || !verifyTotp(u.mfa_secret, b.code)) throw new HttpError(400, 'Password or code is wrong', 'bad_credentials');
  await exec('UPDATE users SET mfa_enabled = 0, mfa_secret = NULL WHERE id = ?', [req.user!.id]);
  await audit(req, 'auth.mfa_disabled', 'user', req.user!.id);
  res.json({ ok: true });
}));

/** Issues a fresh token for a still-valid session. */
authRouter.post('/refresh', requireAuth, ah(async (req, res) => {
  const u = await one<{ token_version: number }>('SELECT token_version FROM users WHERE id = ?', [req.user!.id]);
  res.json({ token: signToken(req.user!.id, u!.token_version) });
}));

/** Ends all of this user's sessions by bumping the token version. */
authRouter.post('/logout', requireAuth, ah(async (req, res) => {
  await exec('UPDATE users SET token_version = token_version + 1 WHERE id = ?', [req.user!.id]);
  await audit(req, 'auth.logout', 'user', req.user!.id);
  res.json({ ok: true });
}));

authRouter.post('/change-password', requireAuth, ah(async (req, res) => {
  const body = z.object({ currentPassword: z.string(), newPassword: z.string().min(10).max(200) }).parse(req.body);
  const u = await one<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = ?', [req.user!.id]);
  if (!u || !(await bcrypt.compare(body.currentPassword, u.password_hash))) throw new HttpError(400, 'Current password is wrong', 'bad_credentials');
  await exec('UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?', [await bcrypt.hash(body.newPassword, 12), req.user!.id]);
  await audit(req, 'auth.password_changed', 'user', req.user!.id);
  res.json({ ok: true, message: 'Password changed. Please log in again.' });
}));
