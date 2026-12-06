import type { Database } from '../db/database';
import { nowIso } from './time';

/** 长期审计：写入、批准、归档、设置变更。 */
export function writeAudit(
  db: Database,
  actor: string | null,
  action: string,
  entityType: string,
  entityId: string | null,
  detail: Record<string, unknown> | null,
): void {
  db.run(
    `INSERT INTO audit_log (at, actor, action, entity_type, entity_id, detail_json)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [nowIso(), actor, action, entityType, entityId, detail ? JSON.stringify(detail) : null],
  );
}
