import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { AppConfig } from '../../config';
import type { Database } from '../../db/database';
import { sha1Hex } from '../../lib/hash';
import { fileExists, safeJoin } from '../../lib/paths';
import { nowIso } from '../../lib/time';
import type { ArtifactKind, VersionArtifactRow } from './types';

export const ARTIFACT_KINDS: ArtifactKind[] = ['version_meta', 'en_us', 'zh_cn', 'asset_index'];

export const ARTIFACT_FILES: Record<ArtifactKind, string> = {
  version_meta: 'version.json',
  en_us: 'en_us.json',
  zh_cn: 'zh_cn.json',
  asset_index: 'asset_index.json',
};

export function versionCacheDir(config: AppConfig, versionId: string): string {
  return join(config.cacheDir, 'versions', versionId);
}

export function artifactPath(config: AppConfig, versionId: string, kind: ArtifactKind): string {
  return join(versionCacheDir(config, versionId), ARTIFACT_FILES[kind]);
}

export function artifactRelPath(versionId: string, kind: ArtifactKind): string {
  return `cache/versions/${versionId}/${ARTIFACT_FILES[kind]}`;
}

export function recordArtifact(
  db: Database,
  versionId: string,
  kind: ArtifactKind,
  relPath: string,
  sha1: string,
  size: number,
  sourceUrl: string,
): void {
  const fetchedAt = nowIso();
  db.run(
    `INSERT INTO version_artifacts (version_id, kind, rel_path, sha1, size, source_url, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(version_id, kind) DO UPDATE SET
       rel_path = excluded.rel_path,
       sha1 = excluded.sha1,
       size = excluded.size,
       source_url = excluded.source_url,
       fetched_at = excluded.fetched_at`,
    [versionId, kind, relPath, sha1, size, sourceUrl, fetchedAt],
  );
}

export function readArtifactRecord(
  db: Database,
  versionId: string,
  kind: ArtifactKind,
): VersionArtifactRow | undefined {
  return db.get<VersionArtifactRow>(
    'SELECT * FROM version_artifacts WHERE version_id = ? AND kind = ?',
    [versionId, kind],
  );
}

export interface LoadedArtifact {
  record: VersionArtifactRow;
  bytes: Buffer;
  text: string;
}

/** 读取并校验 sha1/大小；任何不一致都视为缓存无效。 */
export function readArtifact(
  db: Database,
  config: AppConfig,
  versionId: string,
  kind: ArtifactKind,
): LoadedArtifact | null {
  const record = readArtifactRecord(db, versionId, kind);
  if (!record) return null;
  let absPath: string;
  try {
    absPath = safeJoin(config.dataDir, record.rel_path);
  } catch {
    return null;
  }
  if (!fileExists(absPath)) return null;
  const bytes = readFileSync(absPath);
  if (bytes.byteLength !== record.size) return null;
  if (sha1Hex(bytes) !== record.sha1) return null;
  return { record, bytes, text: bytes.toString('utf8') };
}

export function hasValidArtifacts(db: Database, config: AppConfig, versionId: string): boolean {
  return ARTIFACT_KINDS.every(
    (kind) => readArtifact(db, config, versionId, kind) !== null,
  );
}

export function removeVersionCache(db: Database, config: AppConfig, versionId: string): void {
  rmSync(versionCacheDir(config, versionId), { recursive: true, force: true });
  db.run('DELETE FROM version_artifacts WHERE version_id = ?', [versionId]);
}
