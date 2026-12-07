import type {
  BulkAcceptResponse,
  BulkAcceptSkipped,
  CandidateDto,
  DecisionVerdict,
} from '../../../shared/domain';
import type { Database } from '../../db/database';
import type { QueueQuery } from '../../../shared/api';
import { writeAudit } from '../../lib/audit';
import { AppError } from '../../lib/http';
import { newId } from '../../lib/ids';
import { parseJsonColumn } from '../../lib/json';
import { nowIso } from '../../lib/time';
import type { DecisionDeps, DiffEntryFullRow } from './decisions';
import {
  resolveKeepValue,
  toCandidateDto,
  validationForEntry,
} from './decisions';
import { buildQueueTextFilter } from './filters';

interface CandidateRow {
  run_id: string;
  key: string;
  verdict: CandidateDto['verdict'];
  value: string | null;
  evidence_json: string;
  evidence_refs_json: string;
  confidence: number | null;
  risks_json: string;
  batch_id: string | null;
  model: string;
  prompt_version: string;
  cached: number;
  created_at: string;
}

interface JoinedRow extends DiffEntryFullRow {
  decision_verdict: DecisionVerdict | null;
  decision_revision: number | null;
  decision_batch_id: string | null;
  candidate_verdict: string | null;
  validation_status: string | null;
}

export interface BulkAcceptParams {
  runId: string;
  filter: Omit<QueueQuery, 'page' | 'pageSize'>;
  maxCount: number;
  note: string | null;
  actor: string;
}

function buildFilterWhere(query: BulkAcceptParams['filter']): {
  where: string;
  params: Array<string | number>;
} {
  const where: string[] = ['e.run_id = ?', 'e.queued = 1'];
  const params: Array<string | number> = [];
  if (query.category && query.category.length > 0) {
    where.push(`e.category IN (${query.category.map(() => '?').join(', ')})`);
    params.push(...query.category);
  }
  if (query.q !== undefined && query.q.length > 0) {
    const textFilter = buildQueueTextFilter(query.q, query.qField);
    if (textFilter) {
      where.push(textFilter.sql);
      params.push(...textFilter.params);
    }
  }
  return { where: where.join(' AND '), params };
}

/**
 * 批量接受 KEEP：服务端逐条重算护栏，不依赖前端筛选结果。
 * 纯人工模式（整轮没有候选）允许把未裁决行直接按“跟官方”接受。
 */
export function bulkAcceptKeep(deps: DecisionDeps, params: BulkAcceptParams): BulkAcceptResponse {
  const { db } = deps;
  const run = db.get<{ id: string; status: string }>('SELECT id, status FROM runs WHERE id = ?', [
    params.runId,
  ]);
  if (!run) throw new AppError(404, 'RUN_NOT_FOUND', `run 不存在：${params.runId}`);

  const candidateCount =
    db.get<{ total: number }>('SELECT COUNT(*) AS total FROM candidates WHERE run_id = ?', [
      params.runId,
    ])?.total ?? 0;
  const pureManual = candidateCount === 0;

  const { where, params: whereParams } = buildFilterWhere(params.filter);
  const rows = db.all<JoinedRow>(
    `SELECT e.*, d.verdict AS decision_verdict, d.revision AS decision_revision,
            d.batch_id AS decision_batch_id, c.verdict AS candidate_verdict,
            v.status AS validation_status
     FROM diff_entries e
     LEFT JOIN review_decisions d ON d.run_id = e.run_id AND d.key = e.key
     LEFT JOIN candidates c ON c.run_id = e.run_id AND c.key = e.key
     LEFT JOIN entry_validations v ON v.run_id = e.run_id AND v.key = e.key
     WHERE ${where}
     ORDER BY CASE e.category
                WHEN 'new' THEN 0 WHEN 'en_only' THEN 1 WHEN 'changed_zh' THEN 2
                WHEN 'changed_en' THEN 3 ELSE 4
              END, e.key
     LIMIT 5000`,
    [params.runId, ...whereParams],
  );

  const skipped: BulkAcceptSkipped[] = [];
  const accepted: Array<{ row: JoinedRow; candidate: CandidateDto | null; finalValue: string }> = [];

  for (const row of rows) {
    if (accepted.length >= params.maxCount) {
      skipped.push({ key: row.key, reason: 'limit' });
      continue;
    }
    if (row.decision_verdict !== null) {
      skipped.push({ key: row.key, reason: 'decided' });
      continue;
    }
    if (!pureManual && row.candidate_verdict !== 'KEEP') {
      skipped.push({
        key: row.key,
        reason: row.candidate_verdict === null ? 'candidate_missing' : 'candidate_not_keep',
      });
      continue;
    }
    if (row.sfw_value !== null || row.sfc_value !== null) {
      skipped.push({ key: row.key, reason: 'overlay_exists' });
      continue;
    }
    const flags = parseJsonColumn<string[]>(row.flags_json, []);
    if (flags.includes('zh_without_en')) {
      skipped.push({ key: row.key, reason: 'zh_without_en' });
      continue;
    }
    const candidateRow = db.get<CandidateRow>(
      'SELECT * FROM candidates WHERE run_id = ? AND key = ?',
      [params.runId, row.key],
    );
    const candidate = candidateRow ? toCandidateDto(candidateRow) : null;

    let validationStatus = row.validation_status;
    if (validationStatus === null) {
      const { validation } = validationForEntry(deps, row, 'keep', resolveKeepValue(row));
      validationStatus = validation.status;
    }
    if (validationStatus === 'error') {
      skipped.push({ key: row.key, reason: 'validation_error' });
      continue;
    }
    accepted.push({ row, candidate, finalValue: resolveKeepValue(row) });
  }

  if (accepted.length === 0) {
    return { batchId: '', accepted: 0, skipped };
  }

  const batchId = newId();
  const now = nowIso();
  db.transaction(() => {
    db.run(
      `INSERT INTO bulk_accept_batches (id, run_id, filter_json, accepted_count, actor, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [batchId, params.runId, JSON.stringify(params.filter), accepted.length, params.actor, now],
    );
    for (const { row, candidate, finalValue } of accepted) {
      db.run(
        `INSERT INTO review_decisions (
           run_id, key, verdict, final_value, note, actor, batch_id, revision, created_at, updated_at
         ) VALUES (?, ?, 'keep', ?, ?, ?, ?, 1, ?, ?)`,
        [params.runId, row.key, finalValue, params.note, params.actor, batchId, now, now],
      );
      const { validation } = validationForEntry(deps, row, 'keep', finalValue);
      db.run(
        `INSERT INTO entry_validations (run_id, key, value, status, issues_json, inputs_hash, checked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id, key) DO UPDATE SET
           value = excluded.value, status = excluded.status, issues_json = excluded.issues_json,
           inputs_hash = excluded.inputs_hash, checked_at = excluded.checked_at`,
        [
          params.runId,
          row.key,
          finalValue,
          validation.status,
          JSON.stringify(validation.issues),
          validation.inputsHash,
          validation.checkedAt,
        ],
      );
      db.run(
        `INSERT INTO decision_revisions (
           run_id, key, revision, action, before_json, after_json, candidate_json,
           evidence_json, actor, note, created_at
         ) VALUES (?, ?, 1, 'bulk_accepted', NULL, ?, ?, ?, ?, ?, ?)`,
        [
          params.runId,
          row.key,
          JSON.stringify({
            verdict: 'keep',
            finalValue,
            note: params.note,
            actor: params.actor,
            revision: 1,
            decidedAt: now,
            batchId,
          }),
          candidate ? JSON.stringify(candidate) : null,
          candidate ? JSON.stringify(candidate.evidenceKeys) : null,
          params.actor,
          params.note,
          now,
        ],
      );
    }
    if (run.status === 'diffed' || run.status === 'generated') {
      db.run('UPDATE runs SET status = ?, updated_at = ? WHERE id = ?', [
        'reviewing',
        now,
        params.runId,
      ]);
    }
  });

  writeAudit(db, params.actor, 'review.bulk_accepted', 'run', params.runId, {
    batchId,
    accepted: accepted.length,
    skipped: skipped.length,
    filter: params.filter,
  });

  return { batchId, accepted: accepted.length, skipped };
}

export function bulkUndo(deps: DecisionDeps, params: { runId: string; batchId: string; actor: string }) {
  const { db } = deps;
  const batch = db.get<{ id: string; run_id: string; undone_at: string | null }>(
    'SELECT * FROM bulk_accept_batches WHERE id = ? AND run_id = ?',
    [params.batchId, params.runId],
  );
  if (!batch) throw new AppError(404, 'BULK_BATCH_NOT_FOUND', `批量接受批次不存在：${params.batchId}`);
  if (batch.undone_at !== null) {
    throw new AppError(409, 'BULK_ALREADY_UNDONE', '这一批已经撤回过了', {
      batchId: params.batchId,
      undoneAt: batch.undone_at,
    });
  }

  const rows = db.all<{
    key: string;
    revision: number;
    final_value: string | null;
    note: string | null;
    actor: string;
    batch_id: string;
    created_at: string;
    updated_at: string;
  }>('SELECT * FROM review_decisions WHERE run_id = ? AND batch_id = ?', [
    params.runId,
    params.batchId,
  ]);
  const now = nowIso();
  db.transaction(() => {
    for (const row of rows) {
      db.run('DELETE FROM review_decisions WHERE run_id = ? AND key = ? AND batch_id = ?', [
        params.runId,
        row.key,
        params.batchId,
      ]);
      db.run('DELETE FROM entry_validations WHERE run_id = ? AND key = ?', [params.runId, row.key]);
      db.run(
        `INSERT INTO decision_revisions (
           run_id, key, revision, action, before_json, after_json, candidate_json,
           evidence_json, actor, note, created_at
         ) VALUES (?, ?, ?, 'bulk_undone', ?, NULL, NULL, NULL, ?, ?, ?)`,
        [
          params.runId,
          row.key,
          row.revision,
          JSON.stringify({
            verdict: 'keep',
            finalValue: row.final_value,
            sfwValue: null,
            sfcValue: null,
            note: row.note,
            actor: row.actor,
            revision: row.revision,
            decidedAt: row.updated_at,
            batchId: row.batch_id,
          }),
          params.actor,
          '批量撤回',
          now,
        ],
      );
    }
    db.run('UPDATE bulk_accept_batches SET undone_at = ? WHERE id = ?', [now, params.batchId]);
  });

  writeAudit(db, params.actor, 'review.bulk_undone', 'run', params.runId, {
    batchId: params.batchId,
    removed: rows.length,
  });
  return { removed: rows.length };
}

export function listBulkBatches(db: Database, runId: string) {
  return db
    .all<{
      id: string;
      filter_json: string;
      accepted_count: number;
      actor: string;
      created_at: string;
      undone_at: string | null;
    }>('SELECT * FROM bulk_accept_batches WHERE run_id = ? ORDER BY created_at DESC', [runId])
    .map((row) => ({
      id: row.id,
      acceptedCount: row.accepted_count,
      actor: row.actor,
      createdAt: row.created_at,
      undoneAt: row.undone_at,
    }));
}
