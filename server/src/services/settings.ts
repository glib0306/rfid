import { query, exec } from '../lib/db.js';

export const DEFAULT_SETTINGS: Record<string, { value: string; description: string }> = {
  school_start_time: { value: '08:00', description: 'Start of the school day (HH:MM)' },
  late_after_time: { value: '08:15', description: 'Arrivals after this time are marked late (HH:MM)' },
  dismissal_time: { value: '15:00', description: 'Exits before this time count as early departures (HH:MM)' },
  school_days: { value: '1,2,3,4,5', description: 'School days, 0=Sunday .. 6=Saturday' },
  congestion_warn_pct: { value: '70', description: 'Gate utilization % that raises a crowd warning' },
  congestion_crit_pct: { value: '90', description: 'Gate utilization % that raises a critical crowd alert' },
  crowd_window_minutes: { value: '5', description: 'Window used to compute gate flow rates (minutes)' },
  campus_capacity: { value: '6000', description: 'Maximum safe occupancy of the main campus zone' },
  classroom_late_minutes: { value: '10', description: 'Minutes after a lesson starts before a classroom tap counts as late' },
  parent_notifications: { value: 'on', description: 'Send guardians arrival, departure and bus notifications (on/off)' },
  backup_interval_minutes: { value: '15', description: 'Minutes between automatic encrypted backups (0 = off). RPO target is 15.' },
  backup_keep: { value: '96', description: 'Number of automatic backups to keep' },
  retention_days_events: { value: '0', description: 'Delete raw gate/room/bus events older than this many days (0 = keep forever)' },
};

let cache: Record<string, string> | null = null;
let cacheAt = 0;

export async function getSettings(): Promise<Record<string, string>> {
  if (cache && Date.now() - cacheAt < 10_000) return cache;
  const rows = await query<{ setting_key: string; setting_value: string }>('SELECT setting_key, setting_value FROM settings');
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) out[k] = v.value;
  for (const r of rows) out[r.setting_key] = r.setting_value;
  cache = out;
  cacheAt = Date.now();
  return out;
}

export async function setSetting(key: string, value: string) {
  await exec(
    'INSERT INTO settings (setting_key, setting_value, description) VALUES (?,?,?) ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)',
    [key, value, DEFAULT_SETTINGS[key]?.description ?? null],
  );
  cache = null;
}

export function timeToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + (m || 0);
}

export function minutesOfDay(d: Date): number {
  return d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
}
