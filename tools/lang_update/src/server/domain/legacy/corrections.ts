import type {
  EntryValidationDto,
  Layer,
  LegacyCorrectionDto,
  TermHit,
  ValidationIssue,
  ValidationStatus,
} from '../../../shared/domain';
import type { AppConfig } from '../../config';
import type { Database } from '../../db/database';
import { writeAudit } from '../../lib/audit';
import { sha256Tagged } from '../../lib/hash';
import { AppError } from '../../lib/http';
import { newId } from '../../lib/ids';
import { parseJsonColumn } from '../../lib/json';
import { getSetting, setSetting } from '../../lib/settings';
import { nowIso } from '../../lib/time';
import { loadPublishedLayers } from '../published/layers';
import { evaluateTerms } from '../glossary/term-check';
import type { MatcherRegistry } from '../glossary/matcher';
import type { GlossaryService } from '../glossary/service';
import { readArtifact } from '../versions/artifacts';
import { buildReviewContext } from '../review/context';
import { lintEntry } from '../validation/engine';
import { computeValidationContextHash } from '../validation/engine';
import { validationContextSettingKey } from '../validation/recompute';

interface CorrectionRow {
  id: string;
  run_id: string;
  layer: Layer;
  key: string;
  before_value: string | null;
  after_value: string;
  note: string | null;
  actor: string;
  status: 'draft' | 'applied' | 'discarded';
  validation_status: ValidationStatus | null;
  validation_json: string;
  checked_at: string | null;
  created_at: string;
  updated_at: string;
  applied_at: string | null;
}

export interface CorrectionDeps {
  db: Database;
  config: AppConfig;
  glossary: GlossaryService;
  registry: MatcherRegistry;
}

export function toCorrectionDto(row: CorrectionRow): LegacyCorrectionDto {
  return {
    id: row.id,
    runId: row.run_id,
    layer: row.layer,
    key: row.key,
    beforeValue: row.before_value,
    afterValue: row.after_value,
    note: row.note,
    actor: row.actor,
    status: row.status,
    validation: {
      status: row.validation_status,
      issues: parseJsonColumn<ValidationIssue[]>(row.validation_json, []),
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    appliedAt: row.applied_at,
  };
}

export function listCorrections(
  db: Database,
  runId: string,
  status?: 'draft' | 'applied' | 'discarded',
): LegacyCorrectionDto[] {
  const where = ['run_id = ?'];
  const params: Array<string> = [runId];
  if (status) {
    where.push('status = ?');
    params.push(status);
  }
  return db
    .all<CorrectionRow>(
      `SELECT * FROM legacy_corrections WHERE ${where.join(' AND ')}
       ORDER BY layer, key, created_at`,
      params,
    )
    .map(toCorrectionDto);
}

export function getCorrection(deps: CorrectionDeps, runId: string, id: string): LegacyCorrectionDto {
  const row = deps.db.get<CorrectionRow>(
    'SELECT * FROM legacy_corrections WHERE id = ? AND run_id = ?',
    [id, runId],
  );
  if (!row) throw new AppError(404, 'CORRECTION_NOT_FOUND', `翻旧账修正不存在：${id}`);
  return toCorrectionDto(row);
}

function layerValue(
  deps: CorrectionDeps,
  runId: string,
  layer: Layer,
  key: string,
): string | null {
  const layers = loadPublishedLayers(deps.config.repoRoot);
  return layers[layer].entries[key] ?? null;
}

interface EntryReference {
  en: string | null;
  zh: string | null;
  baselineZh: string | null;
  hits: TermHit[];
}

/** 翻旧账可能改历史键：优先用本轮差异行，其次用该版本官方语言文件。 */
function entryReference(deps: CorrectionDeps, runId: string, key: string): EntryReference {
  const diff = deps.db.get<{
    en_value: string | null;
    zh_value: string | null;
    baseline_zh_value: string | null;
    term_hits_json: string;
  }>(
    'SELECT en_value, zh_value, baseline_zh_value, term_hits_json FROM diff_entries WHERE run_id = ? AND key = ?',
    [runId, key],
  );
  if (diff) {
    return {
      en: diff.en_value,
      zh: diff.zh_value,
      baselineZh: diff.baseline_zh_value,
      hits: parseJsonColumn<TermHit[]>(diff.term_hits_json, []),
    };
  }
  const run = deps.db.get<{ version_id: string }>('SELECT version_id FROM runs WHERE id = ?', [runId]);
  if (!run) return { en: null, zh: null, baselineZh: null, hits: [] };
  const enText = readArtifact(deps.db, deps.config, run.version_id, 'en_us')?.text ?? null;
  const zhText = readArtifact(deps.db, deps.config, run.version_id, 'zh_cn')?.text ?? null;
  const en = enText ? (JSON.parse(enText) as Record<string, string>)[key] ?? null : null;
  const zh = zhText ? (JSON.parse(zhText) as Record<string, string>)[key] ?? null : null;
  const terms = deps.glossary.phrases(false);
  const hits = en ? evaluateTerms(en, { main: null, sfw: null, sfc: null }, terms, deps.registry).hits : [];
  return { en, zh, baselineZh: null, hits };
}

export function validateCorrectionValue(
  deps: CorrectionDeps,
  runId: string,
  layer: Layer,
  key: string,
  value: string,
): { status: ValidationStatus; issues: ValidationIssue[]; inputsHash: string } {
  const review = buildReviewContext(deps.db, deps.config, deps.glossary);
  const reference = entryReference(deps, runId, key);
  const termContext = review.termsFor(reference.hits);
  const values = {
    main: layer === 'main' ? value : null,
    sfw: layer === 'sfw' ? value : null,
    sfc: layer === 'sfc' ? value : null,
  };
  const validation: EntryValidationDto = lintEntry({
    entry: { key, en: reference.en, zh: reference.zh, baselineZh: reference.baselineZh },
    values,
    terms: termContext.validationTerms,
    thresholds: review.thresholds,
    glossaryHash: review.glossaryHash,
    safeWordsHash: review.safeWordsHash,
  });
  return {
    status: validation.status,
    issues: validation.issues,
    inputsHash: validation.inputsHash,
  };
}

export interface CreateCorrectionParams {
  runId: string;
  layer: Layer;
  key: string;
  afterValue: string;
  note: string | null;
  actor: string;
}

export function upsertCorrection(
  deps: CorrectionDeps,
  params: CreateCorrectionParams,
): LegacyCorrectionDto {
  const { db } = deps;
  const run = db.get<{ id: string }>('SELECT id FROM runs WHERE id = ?', [params.runId]);
  if (!run) throw new AppError(404, 'RUN_NOT_FOUND', `run 不存在：${params.runId}`);
  if (params.afterValue.length === 0) {
    throw new AppError(400, 'VALIDATION_ERROR', '翻旧账修正不能改成空串（且不能新增空值键）');
  }

  const layers = loadPublishedLayers(deps.config.repoRoot);
  const current = layers[params.layer].entries[params.key];
  if (current === undefined) {
    throw new AppError(409, 'NOT_FOUND', '翻旧账修正只能修改已存在的键，不能新增键', {
      layer: params.layer,
      key: params.key,
    });
  }

  const now = nowIso();
  const validation = validateCorrectionValue(
    deps,
    params.runId,
    params.layer,
    params.key,
    params.afterValue,
  );
  const existing = db.get<CorrectionRow>(
    'SELECT * FROM legacy_corrections WHERE run_id = ? AND layer = ? AND key = ?',
    [params.runId, params.layer, params.key],
  );
  let id = existing?.id ?? newId();
  if (existing && existing.status === 'applied') {
    throw new AppError(409, 'CORRECTION_CONFLICT', '该键已经写回生效，如需再改请重新预演写回', {
      id: existing.id,
    });
  }

  db.transaction(() => {
    if (existing) {
      db.run(
        `UPDATE legacy_corrections SET
           before_value = ?, after_value = ?, note = ?, actor = ?, status = 'draft',
           validation_status = ?, validation_json = ?, checked_at = ?, updated_at = ?, applied_at = NULL
         WHERE id = ?`,
        [
          current,
          params.afterValue,
          params.note,
          params.actor,
          validation.status,
          JSON.stringify(validation.issues),
          now,
          now,
          existing.id,
        ],
      );
    } else {
      db.run(
        `INSERT INTO legacy_corrections (
           id, run_id, layer, key, before_value, after_value, note, actor, status,
           validation_status, validation_json, checked_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)`,
        [
          id,
          params.runId,
          params.layer,
          params.key,
          current,
          params.afterValue,
          params.note,
          params.actor,
          validation.status,
          JSON.stringify(validation.issues),
          now,
          now,
          now,
        ],
      );
    }
  });

  writeAudit(db, params.actor, 'legacy.corrected', 'legacy_correction', `${params.runId}:${params.layer}:${params.key}`, {
    runId: params.runId,
    layer: params.layer,
    key: params.key,
    beforeValue: current,
    afterValue: params.afterValue,
    note: params.note,
    validationStatus: validation.status,
  });

  return getCorrection(deps, params.runId, id);
}

export function updateCorrection(
  deps: CorrectionDeps,
  params: {
    runId: string;
    id: string;
    afterValue?: string;
    note?: string | null;
    actor: string;
  },
): LegacyCorrectionDto {
  const row = deps.db.get<CorrectionRow>(
    'SELECT * FROM legacy_corrections WHERE id = ? AND run_id = ?',
    [params.id, params.runId],
  );
  if (!row) throw new AppError(404, 'CORRECTION_NOT_FOUND', `翻旧账修正不存在：${params.id}`);
  if (row.status !== 'draft') {
    throw new AppError(409, 'CORRECTION_CONFLICT', '只有草稿修正可以编辑', { status: row.status });
  }
  const afterValue = params.afterValue ?? row.after_value;
  if (afterValue.length === 0) {
    throw new AppError(400, 'VALIDATION_ERROR', '翻旧账修正不能改成空串');
  }
  const current = layerValue(deps, params.runId, row.layer, row.key);
  const now = nowIso();
  const validation = validateCorrectionValue(deps, params.runId, row.layer, row.key, afterValue);
  deps.db.run(
    `UPDATE legacy_corrections SET
       before_value = ?, after_value = ?, note = ?, actor = ?,
       validation_status = ?, validation_json = ?, checked_at = ?, updated_at = ?
     WHERE id = ?`,
    [
      current,
      afterValue,
      params.note === undefined ? row.note : params.note,
      params.actor,
      validation.status,
      JSON.stringify(validation.issues),
      now,
      now,
      params.id,
    ],
  );
  writeAudit(deps.db, params.actor, 'legacy.corrected', 'legacy_correction', params.id, {
    runId: params.runId,
    layer: row.layer,
    key: row.key,
    beforeValue: current,
    afterValue,
  });
  return getCorrection(deps, params.runId, params.id);
}

export function discardCorrection(
  deps: CorrectionDeps,
  params: { runId: string; id: string; actor: string },
): { id: string; discarded: boolean } {
  const row = deps.db.get<CorrectionRow>(
    'SELECT * FROM legacy_corrections WHERE id = ? AND run_id = ?',
    [params.id, params.runId],
  );
  if (!row) throw new AppError(404, 'CORRECTION_NOT_FOUND', `翻旧账修正不存在：${params.id}`);
  if (row.status !== 'draft') {
    throw new AppError(409, 'CORRECTION_CONFLICT', '只有草稿修正可以丢弃', { status: row.status });
  }
  const now = nowIso();
  deps.db.run(
    `UPDATE legacy_corrections SET status = 'discarded', updated_at = ?, checked_at = NULL WHERE id = ?`,
    [now, params.id],
  );
  writeAudit(deps.db, params.actor, 'legacy.discarded', 'legacy_correction', params.id, {
    runId: params.runId,
    layer: row.layer,
    key: row.key,
    afterValue: row.after_value,
  });
  return { id: params.id, discarded: true };
}

/** 术语/阈值/安全词变化后刷新草稿修正的即时校验。 */
export function ensureCorrectionsValidated(deps: CorrectionDeps, runId: string, force = false): void {
  const review = buildReviewContext(deps.db, deps.config, deps.glossary);
  const contextHash = computeValidationContextHash({
    glossaryHash: review.glossaryHash,
    thresholds: review.thresholds,
    safeWordsHash: review.safeWordsHash,
  });
  const key = `correctionValidationCtx:${runId}`;
  const stored = getSetting(deps.db, key);
  const rows = deps.db.all<CorrectionRow>(
    "SELECT * FROM legacy_corrections WHERE run_id = ? AND status = 'draft'",
    [runId],
  );
  if (!force && stored === contextHash && rows.every((row) => row.checked_at !== null)) return;
  deps.db.transaction(() => {
    for (const row of rows) {
      const validation = validateCorrectionValue(deps, runId, row.layer, row.key, row.after_value);
      deps.db.run(
        `UPDATE legacy_corrections SET validation_status = ?, validation_json = ?, checked_at = ?, updated_at = ?
         WHERE id = ?`,
        [validation.status, JSON.stringify(validation.issues), nowIso(), nowIso(), row.id],
      );
    }
    setSetting(deps.db, key, contextHash);
  });
}

export function markCorrectionsApplied(db: Database, runId: string): void {
  const now = nowIso();
  db.run(
    `UPDATE legacy_corrections SET status = 'applied', applied_at = ?, updated_at = ?
     WHERE run_id = ? AND status = 'draft'`,
    [now, now, runId],
  );
}

export function markCorrectionsDraft(db: Database, runId: string): void {
  const now = nowIso();
  db.run(
    `UPDATE legacy_corrections SET status = 'draft', applied_at = NULL, updated_at = ?
     WHERE run_id = ? AND status = 'applied'`,
    [now, runId],
  );
}

export function correctionsDigest(corrections: LegacyCorrectionDto[]): string {
  return sha256Tagged(
    JSON.stringify(
      corrections
        .filter((correction) => correction.status === 'draft')
        .map((correction) => ({
          id: correction.id,
          layer: correction.layer,
          key: correction.key,
          beforeValue: correction.beforeValue,
          afterValue: correction.afterValue,
        }))
        .sort((a, b) => (a.layer + a.key).localeCompare(b.layer + b.key)),
    ),
  );
}

export { validationContextSettingKey };
