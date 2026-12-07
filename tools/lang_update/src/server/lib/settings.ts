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

/** settings 表的通用读写：LLM 配置、校验阈值、安全词路径等都用它。 */
export function getSetting(db: Database, key: string): string | null {
  return db.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', [key])?.value ?? null;
}

export function getSettingNumber(db: Database, key: string, fallback: number): number {
  const raw = getSetting(db, key);
  if (raw === null || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

export function getSettingBool(db: Database, key: string, fallback: boolean): boolean {
  const raw = getSetting(db, key);
  if (raw === null || raw.trim() === '') return fallback;
  return raw === '1' || raw.toLowerCase() === 'true';
}

export function setSetting(db: Database, key: string, value: string): void {
  db.run(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [key, value, nowIso()],
  );
}

export function setSettingMany(db: Database, entries: Record<string, string>): void {
  db.transaction(() => {
    for (const [key, value] of Object.entries(entries)) setSetting(db, key, value);
  });
}
