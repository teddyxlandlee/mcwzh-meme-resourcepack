import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import type { Layer } from '../../../shared/domain';
import type { AppConfig } from '../../config';
import type { Database } from '../../db/database';
import { sha256Tagged } from '../../lib/hash';
import { fileExists } from '../../lib/paths';
import { getSetting } from '../../lib/settings';

export interface SafeWordReplacement {
  from: string;
  to: { sfw: string | null; sfc: string | null };
}

export interface SafeWordsBundle {
  path: string;
  exists: boolean;
  schemaVersion: number | null;
  updatedAt: string | null;
  replacements: SafeWordReplacement[];
  /** 规范化内容的 sha256；文件缺失/非法时退化为原始文本（或空串）的哈希。 */
  hash: string;
  error: string | null;
}

const replacementSchema = z.object({
  from: z.string().min(1),
  to: z.object({
    sfw: z.string().nullable().default(null),
    sfc: z.string().nullable().default(null),
  }),
});

export const safeWordsFileSchema = z.object({
  schemaVersion: z.literal(1),
  updatedAt: z.string(),
  replacements: z.array(replacementSchema).default([]),
});

export function resolveSafeWordsPath(config: AppConfig, db: Database): string {
  const configured = getSetting(db, 'safeWordsFile');
  const raw = configured !== null && configured.trim() !== '' ? configured.trim() : 'safe-words.json';
  return isAbsolute(raw) ? raw : join(config.pkgRoot, raw);
}

/** 安全词只用于 sfw / sfc 覆盖层；主文件不替换。 */
export function applySafeWords(
  value: string,
  layer: Layer,
  replacements: SafeWordReplacement[],
): { value: string; applied: number } {
  if (layer === 'main') return { value, applied: 0 };
  let result = value;
  let applied = 0;
  for (const replacement of replacements) {
    const target = layer === 'sfw' ? replacement.to.sfw : replacement.to.sfc;
    if (target === null || target === undefined || target.length === 0) continue;
    if (!result.includes(replacement.from)) continue;
    result = result.split(replacement.from).join(target);
    applied += 1;
  }
  return { value: result, applied };
}

/** 规范化哈希：只包含真正生效的字段与顺序，便于 safeWordsHash 稳定。 */
export function computeSafeWordsHash(replacements: SafeWordReplacement[]): string {
  return sha256Tagged(
    JSON.stringify(
      replacements.map((replacement) => ({
        from: replacement.from,
        sfw: replacement.to.sfw,
        sfc: replacement.to.sfc,
      })),
    ),
  );
}

export function loadSafeWords(config: AppConfig, db: Database): SafeWordsBundle {
  const path = resolveSafeWordsPath(config, db);
  if (!fileExists(path)) {
    return {
      path,
      exists: false,
      schemaVersion: null,
      updatedAt: null,
      replacements: [],
      hash: computeSafeWordsHash([]),
      error: null,
    };
  }
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    return {
      path,
      exists: true,
      schemaVersion: null,
      updatedAt: null,
      replacements: [],
      hash: sha256Tagged(`unreadable:${error instanceof Error ? error.message : String(error)}`),
      error: error instanceof Error ? error.message : String(error),
    };
  }
  try {
    const parsed = safeWordsFileSchema.parse(JSON.parse(raw) as unknown);
    return {
      path,
      exists: true,
      schemaVersion: parsed.schemaVersion,
      updatedAt: parsed.updatedAt,
      replacements: parsed.replacements,
      hash: computeSafeWordsHash(parsed.replacements),
      error: null,
    };
  } catch (error) {
    return {
      path,
      exists: true,
      schemaVersion: null,
      updatedAt: null,
      replacements: [],
      hash: sha256Tagged(`invalid:${raw}`),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
