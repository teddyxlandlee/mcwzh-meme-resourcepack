import type { EntryValidationDto, ValidationStatus, ValidationSummary } from '../../../shared/domain';
import type { Database } from '../../db/database';
import { getSetting, setSetting } from '../../lib/settings';
import { nowIso } from '../../lib/time';
import type { GlossaryService } from '../glossary/service';
import type { AppConfig } from '../../config';
import { parseJsonColumn } from '../../lib/json';
import { buildReviewContext } from '../review/context';
import {
  validationForEntry,
  type DecisionDeps,
  type DiffEntryFullRow,
} from '../review/decisions';
import { computeValidationContextHash } from './engine';

export const VALIDATION_CONTEXT_SETTING_PREFIX = 'validationCtx:';

export function validationContextSettingKey(runId: string): string {
  return `${VALIDATION_CONTEXT_SETTING_PREFIX}${runId}`;
}

/**
 * 惰性校验刷新：
 * - 术语哈希 / 阈值 / 安全词哈希变化 → 整轮重算；
 * - 有裁决但没有校验行（历史数据/手工导入）→ 补算。
 */
export function ensureRunValidations(
  db: Database,
  config: AppConfig,
  glossary: GlossaryService,
  runId: string,
  force = false,
): void {
  const deps: DecisionDeps = { db, config, glossary };
  const context = buildReviewContext(db, config, glossary);
  const contextHash = computeValidationContextHash({
    glossaryHash: context.glossaryHash,
    thresholds: context.thresholds,
    safeWordsHash: context.safeWordsHash,
  });
  const stored = getSetting(db, validationContextSettingKey(runId));
  const needsFull = force || stored !== contextHash;

  const decisions = db.all<{ key: string }>(
    `SELECT d.key FROM review_decisions d
     JOIN diff_entries e ON e.run_id = d.run_id AND e.key = d.key
     WHERE d.run_id = ?
     ORDER BY e.category, d.key`,
    [runId],
  );

  if (!needsFull) {
    const missing = db.all<{ key: string }>(
      `SELECT d.key FROM review_decisions d
       JOIN diff_entries e ON e.run_id = d.run_id AND e.key = d.key
       LEFT JOIN entry_validations v ON v.run_id = d.run_id AND v.key = d.key
       WHERE d.run_id = ? AND v.key IS NULL
       ORDER BY e.category, d.key`,
      [runId],
    );
    if (missing.length === 0) return;
    db.transaction(() => {
      for (const row of missing) recomputeEntryValidation(deps, runId, row.key, context);
    });
    return;
  }

  db.transaction(() => {
    for (const row of decisions) recomputeEntryValidation(deps, runId, row.key, context);
    setSetting(db, validationContextSettingKey(runId), contextHash);
  });
}

export function recomputeEntryValidation(
  deps: DecisionDeps,
  runId: string,
  key: string,
  context?: ReturnType<typeof buildReviewContext>,
): EntryValidationDto | null {
  const decision = deps.db.get<{
    verdict: 'keep' | 'modify' | 'skip';
    final_value: string | null;
    sfw_value: string | null;
    sfc_value: string | null;
  }>('SELECT verdict, final_value, sfw_value, sfc_value FROM review_decisions WHERE run_id = ? AND key = ?', [
    runId,
    key,
  ]);
  if (!decision) {
    deps.db.run('DELETE FROM entry_validations WHERE run_id = ? AND key = ?', [runId, key]);
    return null;
  }
  const entry = deps.db.get<DiffEntryFullRow>(
    'SELECT * FROM diff_entries WHERE run_id = ? AND key = ?',
    [runId, key],
  );
  if (!entry) return null;

  const review = context ?? buildReviewContext(deps.db, deps.config, deps.glossary);
  const { validation } = validationForEntry(
    deps,
    entry,
    decision.verdict,
    decision.final_value,
    { sfw: decision.sfw_value, sfc: decision.sfc_value },
    review,
  );
  deps.db.run(
    `INSERT INTO entry_validations (run_id, key, value, status, issues_json, inputs_hash, checked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(run_id, key) DO UPDATE SET
       value = excluded.value,
       status = excluded.status,
       issues_json = excluded.issues_json,
       inputs_hash = excluded.inputs_hash,
       checked_at = excluded.checked_at`,
    [
      runId,
      key,
      decision.final_value,
      validation.status,
      JSON.stringify(validation.issues),
      validation.inputsHash,
      validation.checkedAt,
    ],
  );
  return validation;
}

export interface StoredValidation {
  value: string | null;
  status: ValidationStatus;
  issues: EntryValidationDto['issues'];
  inputsHash: string;
  checkedAt: string;
}

export function readValidation(
  db: Database,
  runId: string,
  key: string,
): StoredValidation | null {
  const row = db.get<{
    value: string | null;
    status: ValidationStatus;
    issues_json: string;
    inputs_hash: string;
    checked_at: string;
  }>('SELECT * FROM entry_validations WHERE run_id = ? AND key = ?', [runId, key]);
  if (!row) return null;
  return {
    value: row.value,
    status: row.status,
    issues: parseJsonColumn<EntryValidationDto['issues']>(row.issues_json, []),
    inputsHash: row.inputs_hash,
    checkedAt: row.checked_at,
  };
}

export function validationSummary(db: Database, runId: string): ValidationSummary {
  const rows = db.all<{ state: string; total: number }>(
    `SELECT state, COUNT(*) AS total FROM (
       SELECT CASE
         WHEN d.key IS NULL THEN 'pending'
         WHEN v.status IS NULL THEN 'pending'
         ELSE v.status
       END AS state
       FROM diff_entries e
       LEFT JOIN review_decisions d ON d.run_id = e.run_id AND d.key = e.key
       LEFT JOIN entry_validations v ON v.run_id = e.run_id AND v.key = e.key
       WHERE e.run_id = ? AND e.queued = 1
     ) GROUP BY state`,
    [runId],
  );
  const summary: ValidationSummary = { error: 0, warn: 0, ok: 0, skipped: 0, pending: 0 };
  for (const row of rows) {
    if (row.state in summary) {
      summary[row.state as keyof ValidationSummary] = row.total;
    }
  }
  return summary;
}

export interface ValidationListQuery {
  status?: ValidationStatus | 'pending';
  q?: string;
  page: number;
  pageSize: number;
}

export interface ValidationListRow {
  key: string;
  category: string;
  en: string | null;
  zh: string | null;
  value: string | null;
  status: ValidationStatus | 'pending';
  issues: EntryValidationDto['issues'];
  checkedAt: string | null;
}

export function listValidations(
  db: Database,
  runId: string,
  query: ValidationListQuery,
): { total: number; page: number; pageSize: number; summary: ValidationSummary; items: ValidationListRow[] } {
  const where: string[] = ['e.run_id = ?', 'e.queued = 1'];
  const params: Array<string | number> = [runId];
  if (query.status !== undefined) {
    if (query.status === 'pending') {
      where.push('(d.key IS NULL OR v.status IS NULL)');
    } else {
      where.push('v.status = ?');
      params.push(query.status);
    }
  }
  if (query.q !== undefined && query.q.length > 0) {
    const needle = `%${query.q.toLowerCase()}%`;
    where.push(`(lower(e.key) LIKE ? ESCAPE '\\' OR lower(COALESCE(e.en_value,'')) LIKE ? ESCAPE '\\'
      OR lower(COALESCE(e.zh_value,'')) LIKE ? ESCAPE '\\')`);
    params.push(needle, needle, needle);
  }
  const whereSql = where.join(' AND ');
  const total =
    db.get<{ total: number }>(
      `SELECT COUNT(*) AS total FROM diff_entries e
       LEFT JOIN review_decisions d ON d.run_id = e.run_id AND d.key = e.key
       LEFT JOIN entry_validations v ON v.run_id = e.run_id AND v.key = e.key
       WHERE ${whereSql}`,
      params,
    )?.total ?? 0;

  const rows = db.all<{
    key: string;
    category: string;
    en_value: string | null;
    zh_value: string | null;
    final_value: string | null;
    status: ValidationStatus | null;
    issues_json: string | null;
    checked_at: string | null;
  }>(
    `SELECT e.key, e.category, e.en_value, e.zh_value, d.final_value,
            v.status, v.issues_json, v.checked_at
     FROM diff_entries e
     LEFT JOIN review_decisions d ON d.run_id = e.run_id AND d.key = e.key
     LEFT JOIN entry_validations v ON v.run_id = e.run_id AND v.key = e.key
     WHERE ${whereSql}
     ORDER BY CASE
                WHEN v.status = 'error' THEN 0
                WHEN v.status = 'warn' THEN 1
                WHEN d.key IS NULL OR v.status IS NULL THEN 2
                WHEN v.status = 'ok' THEN 3
                ELSE 4
              END,
              e.key
     LIMIT ? OFFSET ?`,
    [...params, query.pageSize, (query.page - 1) * query.pageSize],
  );

  return {
    total,
    page: query.page,
    pageSize: query.pageSize,
    summary: validationSummary(db, runId),
    items: rows.map((row) => ({
      key: row.key,
      category: row.category,
      en: row.en_value,
      zh: row.zh_value,
      value: row.final_value,
      status: row.status ?? 'pending',
      issues: parseJsonColumn<EntryValidationDto['issues']>(row.issues_json, []),
      checkedAt: row.checked_at,
    })),
  };
}

export function markRunValidated(db: Database, runId: string): void {
  db.run('UPDATE runs SET status = ?, updated_at = ? WHERE id = ?', ['validated', nowIso(), runId]);
}
