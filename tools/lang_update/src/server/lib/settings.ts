import type { Database } from '../db/database';
import { nowIso } from './time';

export const DEFAULT_ACTOR = 'local';

export function getActorName(db: Database): string {
  return (
    db.get<{ value: string }>("SELECT value FROM settings WHERE key = 'actorName'")?.value ??
    DEFAULT_ACTOR
  );
}

export function setActorName(db: Database, actorName: string): void {
  db.run(
    `INSERT INTO settings (key, value, updated_at) VALUES ('actorName', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [actorName, nowIso()],
  );
}
