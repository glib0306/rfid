// Pure access-decision logic (FR-ACC-003..005, FR-ACC-010). No database access here,
// so the rules can be unit tested and mirrored by controllers for offline decisions.

export type Direction = 'in' | 'out';
export type AntiPassback = 'off' | 'soft' | 'hard';

export interface DecisionInput {
  now: Date;
  direction: Direction;
  card: { status: string; expiresAt: Date | null } | null;
  student: { status: string } | null; // null when the card has no active assignment
  gate: { enabled: boolean; openTime: string | null; closeTime: string | null; antiPassback: AntiPassback };
  /** Last confirmed passage state today, or null if none today. */
  presence: Direction | null;
}

export type DenyReason =
  | 'unknown_card' | 'card_not_issued' | 'card_blocked' | 'card_lost' | 'card_revoked' | 'card_expired'
  | 'no_assignment' | 'student_inactive' | 'gate_disabled' | 'outside_schedule' | 'anti_passback';

export type GrantReason = 'ok' | 'ok_anti_passback_warning';

export type Decision =
  | { result: 'granted'; reason: GrantReason }
  | { result: 'denied'; reason: DenyReason };

/** Reasons that point to possible misuse and should raise a security alert. */
export const SECURITY_REASONS: ReadonlySet<string> = new Set([
  'unknown_card', 'card_blocked', 'card_lost', 'card_revoked', 'anti_passback',
]);

function minutesOf(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + (m || 0);
}

export function withinSchedule(now: Date, openTime: string | null, closeTime: string | null): boolean {
  if (!openTime || !closeTime) return true;
  const t = now.getHours() * 60 + now.getMinutes();
  const o = minutesOf(openTime);
  const c = minutesOf(closeTime);
  return o <= c ? t >= o && t < c : t >= o || t < c; // supports windows that cross midnight
}

export function decide(i: DecisionInput): Decision {
  const deny = (reason: DenyReason): Decision => ({ result: 'denied', reason });

  if (!i.card) return deny('unknown_card');
  switch (i.card.status) {
    case 'inventory': return deny('card_not_issued');
    case 'blocked': return deny('card_blocked');
    case 'lost': return deny('card_lost');
    case 'revoked': return deny('card_revoked');
  }
  if (i.card.expiresAt && i.card.expiresAt.getTime() < i.now.getTime()) return deny('card_expired');
  if (!i.student) return deny('no_assignment');

  // Card checks above apply in both directions (staff can let a student out with a
  // recorded manual override). Schedule, gate and student-status rules only apply to
  // entry, so the software never refuses an exit for those reasons. Emergency egress
  // is handled by the gate hardware, not by this function (SRS 3.15, HRS-GATE-008).
  if (i.direction === 'in') {
    if (i.student.status !== 'active') return deny('student_inactive');
    if (!i.gate.enabled) return deny('gate_disabled');
    if (!withinSchedule(i.now, i.gate.openTime, i.gate.closeTime)) return deny('outside_schedule');
  }

  const violatesPassback = i.presence !== null && i.presence === i.direction;
  if (violatesPassback && i.gate.antiPassback !== 'off') {
    // Hard anti-passback only blocks entry. A repeated exit is let through with a warning.
    if (i.gate.antiPassback === 'hard' && i.direction === 'in') return deny('anti_passback');
    return { result: 'granted', reason: 'ok_anti_passback_warning' };
  }
  return { result: 'granted', reason: 'ok' };
}
