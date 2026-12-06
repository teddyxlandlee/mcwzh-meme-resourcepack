import { z } from 'zod';
import type { GlossaryEntryDto, GlossaryMetaDto, GlossaryStatus, Severity } from '../../../shared/domain';
import { sha256Tagged } from '../../lib/hash';

/** `glossary.json`：可提交、人类可读的术语表快照。 */
export interface GlossarySnapshotEntry {
  id: string;
  en: string;
  aliases: string[];
  zhCn: string | null;
  zhMeme: string;
  sfw: string | null;
  sfc: string | null;
  notes: string | null;
  severity: Severity;
  status: GlossaryStatus;
  matchMode: string;
  revision: number;
  createdAt: string;
  createdBy: string | null;
  updatedAt: string;
  updatedBy: string | null;
  approvedAt: string | null;
  approvedBy: string | null;
}

export interface GlossarySnapshot {
  schemaVersion: 1;
  revision: number;
  approvedHash: string;
  updatedAt: string;
  entries: GlossarySnapshotEntry[];
}

const snapshotEntrySchema = z.object({
  id: z.string().min(1),
  en: z.string().min(1),
  aliases: z.array(z.string().min(1)).default([]),
  zhCn: z.string().nullable().default(null),
  zhMeme: z.string().min(1),
  sfw: z.string().nullable().default(null),
  sfc: z.string().nullable().default(null),
  notes: z.string().nullable().default(null),
  severity: z.enum(['error', 'warn', 'info']).default('warn'),
  status: z.enum(['draft', 'approved', 'deprecated']).default('draft'),
  matchMode: z.string().min(1).default('exact'),
  revision: z.number().int().positive().default(1),
  createdAt: z.string(),
  createdBy: z.string().nullable().default(null),
  updatedAt: z.string(),
  updatedBy: z.string().nullable().default(null),
  approvedAt: z.string().nullable().default(null),
  approvedBy: z.string().nullable().default(null),
});

export const glossarySnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  revision: z.number().int().min(0).default(0),
  approvedHash: z.string().default(''),
  updatedAt: z.string(),
  entries: z.array(snapshotEntrySchema).default([]),
});

export function emptyApprovedHash(): string {
  return sha256Tagged('[]');
}

/**
 * approved_hash 的规范形式：只包含 approved 条目（含别名），字段固定、按 id 排序。
 * 它是术语命中缓存的失效键，也是未来生成缓存的一部分。
 */
export function computeApprovedHash(entries: GlossarySnapshotEntry[]): string {
  const canonical = entries
    .filter((entry) => entry.status === 'approved')
    .map((entry) => ({
      id: entry.id,
      en: entry.en,
      aliases: [...entry.aliases].sort(),
      zhCn: entry.zhCn,
      zhMeme: entry.zhMeme,
      sfw: entry.sfw,
      sfc: entry.sfc,
      severity: entry.severity,
      matchMode: entry.matchMode,
      revision: entry.revision,
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return sha256Tagged(JSON.stringify(canonical));
}

export function entryToSnapshotEntry(entry: GlossaryEntryDto): GlossarySnapshotEntry {
  return {
    id: entry.id,
    en: entry.en,
    aliases: [...entry.aliases],
    zhCn: entry.zhCn,
    zhMeme: entry.zhMeme,
    sfw: entry.sfw,
    sfc: entry.sfc,
    notes: entry.notes,
    severity: entry.severity,
    status: entry.status,
    matchMode: entry.matchMode,
    revision: entry.revision,
    createdAt: entry.createdAt,
    createdBy: entry.createdBy,
    updatedAt: entry.updatedAt,
    updatedBy: entry.updatedBy,
    approvedAt: entry.approvedAt,
    approvedBy: entry.approvedBy,
  };
}

export function buildSnapshot(meta: GlossaryMetaDto, entries: GlossaryEntryDto[]): GlossarySnapshot {
  return {
    schemaVersion: 1,
    revision: meta.revision,
    approvedHash: meta.approvedHash,
    updatedAt: meta.updatedAt,
    entries: entries.map(entryToSnapshotEntry),
  };
}

export function serializeSnapshot(snapshot: GlossarySnapshot): string {
  return `${JSON.stringify(snapshot, null, 2)}\n`;
}

export function parseSnapshot(raw: string): GlossarySnapshot {
  const parsed = JSON.parse(raw) as unknown;
  return glossarySnapshotSchema.parse(parsed) as GlossarySnapshot;
}
