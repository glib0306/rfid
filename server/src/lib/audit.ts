import type { Request } from 'express';
import { exec, type Db } from './db.js';

export async function audit(
  req: Request | null,
  action: string,
  entity: string | null,
  entityId: string | number | null,
  details?: unknown,
  db?: Db,
  deviceId?: number,
) {
  await exec(
    'INSERT INTO audit_logs (user_id, device_id, action, entity, entity_id, details, ip_address) VALUES (?,?,?,?,?,?,?)',
    [
      req?.user?.id ?? null,
      deviceId ?? req?.device?.id ?? null,
      action,
      entity,
      entityId === null ? null : String(entityId),
      details === undefined ? null : JSON.stringify(details),
      req?.ip ?? null,
    ],
    db,
  );
}
