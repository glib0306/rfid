// School calendar: a school day is one of the configured weekdays that is not a holiday
// (SCM-008, FR-ATT-011). Used by attendance, close-day and reports.
import { query } from '../lib/db.js';
import { localDate } from '../lib/http.js';
import { getSettings } from './settings.js';

export async function holidaysBetween(from: string, to: string) {
  const rows = await query<{ d: string; name: string }>(
    `SELECT DATE_FORMAT(holiday_date, '%Y-%m-%d') AS d, name FROM holidays WHERE holiday_date BETWEEN ? AND ?`, [from, to]);
  return new Map(rows.map((r) => [r.d, r.name]));
}

/** School days from `from` to `to` inclusive. */
export async function schoolDaysBetween(from: string, to: string): Promise<string[]> {
  const s = await getSettings();
  const weekdays = s.school_days.split(',').map(Number);
  const holidays = await holidaysBetween(from, to);
  const out: string[] = [];
  for (let d = new Date(`${from}T12:00:00`); localDate(d) <= to; d.setDate(d.getDate() + 1)) {
    const ds = localDate(d);
    if (weekdays.includes(d.getDay()) && !holidays.has(ds)) out.push(ds);
  }
  return out;
}

export async function dayInfo(date: string) {
  const s = await getSettings();
  const weekday = s.school_days.split(',').map(Number).includes(new Date(`${date}T12:00:00`).getDay());
  const holiday = (await holidaysBetween(date, date)).get(date) ?? null;
  return { isSchoolDay: weekday && !holiday, holiday };
}
