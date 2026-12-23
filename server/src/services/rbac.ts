// Role-based access control definitions (SRS 2.3, 8.2). syncRbac() runs at seed time and at
// server start, so new permissions reach existing databases. It only ever adds: each built-in
// role always has at least its default permissions, and extra grants made by hand are kept.
// To take a default permission away, create a custom role instead of editing a built-in one.

import { exec, one } from '../lib/db.js';

export const PERMISSIONS: Record<string, string> = {
  'dashboard.read': 'View dashboards', 'students.read': 'View students', 'students.write': 'Create and edit students',
  'cards.read': 'View RFID cards', 'cards.write': 'Issue, block and revoke cards', 'movement.read': 'View student movement history',
  'attendance.read': 'View attendance', 'attendance.write': 'Correct attendance', 'crowd.read': 'View crowd and forecasts',
  'security.read': 'View alerts and incidents', 'security.write': 'Acknowledge alerts, manage incidents',
  'devices.read': 'View gates and devices', 'devices.write': 'Configure gates and register devices', 'gate.control': 'Manual gate overrides',
  'emergency.manage': 'Declare emergencies and record headcounts', 'audit.read': 'View audit log',
  'settings.write': 'Change system settings', 'users.manage': 'Manage users and roles', 'reports.export': 'Export reports',
  'academic.read': 'View timetables, subjects and rooms', 'academic.write': 'Manage timetables, subjects, rooms and holidays',
  'class_attendance.write': 'Take classroom attendance', 'facilities.read': 'View library and lab activity',
  'facilities.write': 'Manage lab authorizations and library loans', 'transport.read': 'View transport',
  'transport.write': 'Manage buses, routes and assignments', 'announcements.write': 'Publish announcements',
  'backup.manage': 'Run and restore backups', 'data.import': 'Import and export data', 'ai.manage': 'Train, approve and deploy AI models',
  'parent.portal': 'Use the parent portal',
};
const ALL_STAFF = Object.keys(PERMISSIONS).filter((p) => p !== 'parent.portal');

export const ROLES: Record<string, { name: string; perms: string[] }> = {
  super_admin: { name: 'Super Administrator', perms: ALL_STAFF },
  system_admin: { name: 'System Administrator', perms: ALL_STAFF.filter((p) => p !== 'gate.control') },
  school_director: { name: 'School Director', perms: ['dashboard.read', 'students.read', 'cards.read', 'movement.read', 'attendance.read', 'crowd.read', 'security.read', 'devices.read', 'emergency.manage', 'audit.read', 'reports.export', 'academic.read', 'facilities.read', 'transport.read', 'announcements.write'] },
  security_manager: { name: 'Security Manager', perms: ['dashboard.read', 'students.read', 'cards.read', 'cards.write', 'movement.read', 'crowd.read', 'security.read', 'security.write', 'devices.read', 'devices.write', 'gate.control', 'emergency.manage', 'reports.export', 'facilities.read', 'ai.manage'] },
  security_officer: { name: 'Security Officer', perms: ['dashboard.read', 'students.read', 'movement.read', 'crowd.read', 'security.read', 'security.write', 'devices.read', 'gate.control', 'emergency.manage', 'facilities.read'] },
  teacher: { name: 'Teacher', perms: ['dashboard.read', 'students.read', 'attendance.read', 'academic.read', 'class_attendance.write'] },
  class_teacher: { name: 'Class Teacher', perms: ['dashboard.read', 'students.read', 'attendance.read', 'attendance.write', 'academic.read', 'class_attendance.write'] },
  attendance_officer: { name: 'Attendance Officer', perms: ['dashboard.read', 'students.read', 'attendance.read', 'attendance.write', 'reports.export', 'academic.read', 'class_attendance.write'] },
  transport_manager: { name: 'Transport Manager', perms: ['dashboard.read', 'students.read', 'transport.read', 'transport.write', 'reports.export'] },
  librarian: { name: 'Librarian', perms: ['dashboard.read', 'students.read', 'facilities.read', 'facilities.write', 'reports.export'] },
  auditor: { name: 'Auditor', perms: ['dashboard.read', 'audit.read', 'security.read', 'attendance.read', 'devices.read', 'reports.export'] },
  it_admin: { name: 'IT Administrator', perms: ['dashboard.read', 'crowd.read', 'devices.read', 'devices.write', 'settings.write', 'users.manage', 'audit.read', 'backup.manage', 'data.import', 'ai.manage'] },
  parent: { name: 'Parent or Guardian', perms: ['parent.portal'] },
};

/** Roles whose users must use MFA when they have it set up, and are reminded until they do. */
export const PRIVILEGED_ROLES = ['super_admin', 'system_admin', 'security_manager', 'it_admin'];

export async function syncRbac() {
  for (const [code, d] of Object.entries(PERMISSIONS)) {
    await exec('INSERT INTO permissions (code, description) VALUES (?,?) ON DUPLICATE KEY UPDATE description = VALUES(description)', [code, d]);
  }
  for (const [code, r] of Object.entries(ROLES)) {
    const existing = await one<{ id: number }>('SELECT id FROM roles WHERE code = ?', [code]);
    const roleId = existing ? existing.id : (await exec('INSERT INTO roles (code, name) VALUES (?,?)', [code, r.name])).insertId;
    for (const p of r.perms) {
      await exec('INSERT IGNORE INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE code = ?', [roleId, p]);
    }
  }
}
