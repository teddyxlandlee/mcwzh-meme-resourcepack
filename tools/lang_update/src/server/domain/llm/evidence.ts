import type { LlmEvidenceRef } from './provider';
import type { AppConfig } from '../../config';
import type { Database } from '../../db/database';
import { loadPublishedLayers } from '../published/layers';
import { readArtifact } from '../versions/artifacts';

const STOP_WORDS = new Set([
  'the',
  'a',
  'an',
  'of',
  'and',
  'or',
  'to',
  'in',
  'on',
  'for',
  'with',
  'is',
  'are',
  'be',
  'this',
  'that',
  'your',
  'you',
  'it',
  'its',
]);

const COMMON_SEGMENTS = new Set([
  'minecraft',
  'block',
  'item',
  'entity',
  'gui',
  'advancements',
  'advancement',
  'effect',
  'enchantment',
  'potion',
  'container',
  'death',
  'deathScreen',
  'chat',
  'commands',
  'subtitles',
  'stat',
  'menu',
  'options',
  'multiplayer',
  'controls',
  'key',
  'createWorld',
  'selectWorld',
  'biome',
  'dimension',
]);

export interface EvidenceCandidate {
  key: string;
  value: string;
  en: string | null;
  segments: string[];
  lastSegment: string;
  prefix: string;
  secondary: string;
}

export interface EvidenceIndex {
  candidates: EvidenceCandidate[];
  segmentFrequency: Map<string, number>;
}

function splitKey(key: string): string[] {
  return key.split('.').filter((part) => part.length > 0);
}

function lastSegment(key: string): string {
  const parts = splitKey(key);
  return parts[parts.length - 1] ?? key;
}

function tokens(text: string | null): string[] {
  if (!text) return [];
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((part) => part.length > 1 && !STOP_WORDS.has(part));
}

function suffixTokens(segment: string): string[] {
  return segment.split('_').filter((part) => part.length > 1);
}

function parseArtifact(text: string | null): Record<string, string> {
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') result[key] = value;
    }
    return result;
  } catch {
    return {};
  }
}

/** 为一次生成建立确定性旁证索引：主文件 key、英文词、key 分段、末段后缀。 */
export function buildEvidenceIndex(db: Database, config: AppConfig, runId: string): EvidenceIndex {
  const layers = loadPublishedLayers(config.repoRoot);
  const run = db.get<{ version_id: string }>('SELECT version_id FROM runs WHERE id = ?', [runId]);
  const enMap = run ? parseArtifact(readArtifact(db, config, run.version_id, 'en_us')?.text ?? null) : {};

  const candidates: EvidenceCandidate[] = [];
  const segmentFrequency = new Map<string, number>();
  for (const [key, value] of Object.entries(layers.main.entries)) {
    const segments = splitKey(key);
    for (const segment of segments) {
      if (COMMON_SEGMENTS.has(segment)) continue;
      segmentFrequency.set(segment, (segmentFrequency.get(segment) ?? 0) + 1);
    }
    candidates.push({
      key,
      value,
      en: enMap[key] ?? null,
      segments,
      lastSegment: lastSegment(key),
      prefix: segments[0] ?? '',
      secondary: segments[1] ?? '',
    });
  }
  return { candidates, segmentFrequency };
}

function score(
  entry: { key: string; en: string | null },
  candidate: EvidenceCandidate,
  segmentFrequency: Map<string, number>,
): number {
  if (candidate.key === entry.key) return -1;
  const entrySegments = splitKey(entry.key);
  let total = 0;

  for (const segment of entrySegments) {
    if (COMMON_SEGMENTS.has(segment)) continue;
    if (!candidate.segments.includes(segment)) continue;
    const frequency = segmentFrequency.get(segment) ?? 1;
    total += 3 / Math.max(1, frequency);
  }

  const entryTokens = new Set(tokens(entry.en));
  const candidateTokens = new Set(tokens(candidate.en));
  for (const token of entryTokens) {
    if (candidateTokens.has(token)) total += 1.5;
  }

  const entryLast = lastSegment(entry.key);
  const entrySuffixes = suffixTokens(entryLast);
  const candidateSuffixes = suffixTokens(candidate.lastSegment);
  for (const suffix of entrySuffixes) {
    if (candidateSuffixes.includes(suffix)) {
      total += 2;
      break;
    }
  }

  const entryPrefix = entrySegments[0] ?? '';
  const entrySecondary = entrySegments[1] ?? '';
  if (candidate.prefix === entryPrefix) total += 0.5;
  if (candidate.secondary === entrySecondary) total += 0.5;
  if (candidate.lastSegment === entryLast) total += 1;
  return total;
}

/** 每条差异取分数最高的 3 条旁证；值截断到 120 字符。 */
export function evidenceFor(
  index: EvidenceIndex,
  entry: { key: string; en: string | null },
  limit = 3,
): LlmEvidenceRef[] {
  const scored = index.candidates
    .map((candidate) => ({ candidate, value: score(entry, candidate, index.segmentFrequency) }))
    .filter((row) => row.value > 0)
    .sort((a, b) => (b.value === a.value ? (a.candidate.key < b.candidate.key ? -1 : 1) : b.value - a.value))
    .slice(0, limit);
  return scored.map((row) => ({
    key: row.candidate.key,
    value: row.candidate.value.slice(0, 120),
  }));
}
