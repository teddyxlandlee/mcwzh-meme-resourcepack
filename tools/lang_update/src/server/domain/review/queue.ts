import type {
  CandidateDto,
  Category,
  DecisionVerdict,
  QueueItem,
  QueueResponse,
  ReviewEntryDto,
  TermHit,
  TermStatus,
  ValidationStatus,
} from '../../../shared/domain';
import type { QueueQuery } from '../../../shared/api';
import type { Database } from '../../db/database';
import type { AppConfig } from '../../config';
import { AppError } from '../../lib/http';
import { parseJsonColumn } from '../../lib/json';
import { nowIso } from '../../lib/time';
import type { MatcherRegistry } from '../glossary/matcher';
import type { GlossaryService } from '../glossary/service';
import { evaluateTerms } from '../glossary/term-check';
import { toCandidateDto, toDecisionDto } from './decisions';
import { buildQueueTextFilter } from './filters';
import { ensureRunValidations } from '../validation/recompute';

interface DiffEntryRow {
  run_id: string;
  key: string;
  category: Category;
  queued: number;
  en_value: string | null;
  zh_value: string | null;
  baseline_en_value: string | null;
  baseline_zh_value: string | null;
  main_value: string | null;
  sfw_value: string | null;
  sfc_value: string | null;
  flags_json: string;
  term_status: TermStatus;
  term_hits_json: string;
}

interface CandidateJoinRow {
  candidate_verdict: CandidateDto['verdict'] | null;
  candidate_value: string | null;
  candidate_evidence_json: string | null;
  candidate_evidence_refs_json: string | null;
  candidate_confidence: number | null;
  candidate_risks_json: string | null;
  candidate_model: string | null;
  candidate_prompt_version: string | null;
  candidate_cached: number | null;
  candidate_created_at: string | null;
}

interface DecisionJoinRow {
  decision_verdict: DecisionVerdict | null;
  decision_final_value: string | null;
  decision_sfw_value: string | null;
  decision_sfc_value: string | null;
  decision_note: string | null;
  decision_actor: string | null;
  decision_revision: number | null;
  decision_updated_at: string | null;
  decision_batch_id: string | null;
}

interface ValidationJoinRow {
  validation_status: ValidationStatus | null;
  validation_issues_json: string | null;
  validation_inputs_hash: string | null;
  validation_checked_at: string | null;
}

type JoinedRow = DiffEntryRow & CandidateJoinRow & DecisionJoinRow & ValidationJoinRow;

const CATEGORY_RANK: Record<Category, number> = {
  new: 0,
  en_only: 1,
  changed_zh: 2,
  changed_en: 3,
  removed: 4,
};

const TERM_RANK: Record<TermStatus, number> = {
  violation: 0,
  hit_untranslated: 1,
  ok: 2,
  none: 3,
};

function toQueueItem(row: DiffEntryRow): QueueItem {
  return {
    key: row.key,
    category: row.category,
    queued: row.queued === 1,
    en: row.en_value,
    zh: row.zh_value,
    baselineEn: row.baseline_en_value,
    baselineZh: row.baseline_zh_value,
    values: { main: row.main_value, sfw: row.sfw_value, sfc: row.sfc_value },
    flags: parseJsonColumn<string[]>(row.flags_json, []),
    term: {
      status: row.term_status,
      hits: parseJsonColumn<TermHit[]>(row.term_hits_json, []),
    },
  };
}

function toReviewEntry(row: JoinedRow): ReviewEntryDto {
  const item = toQueueItem(row);
  const candidate =
    row.candidate_verdict === null
      ? null
      : {
          verdict: row.candidate_verdict,
          value: row.candidate_value,
          evidenceKeys: parseJsonColumn<string[]>(row.candidate_evidence_json ?? '[]', []),
          evidenceRefs: parseJsonColumn<CandidateDto['evidenceRefs']>(
            row.candidate_evidence_refs_json ?? '[]',
            [],
          ),
          confidence: row.candidate_confidence,
          risks: parseJsonColumn<string[]>(row.candidate_risks_json ?? '[]', []),
          model: row.candidate_model ?? '',
          promptVersion: row.candidate_prompt_version ?? '',
          cached: row.candidate_cached === 1,
          createdAt: row.candidate_created_at ?? '',
        };
  const decision =
    row.decision_verdict === null
      ? null
      : {
          verdict: row.decision_verdict,
          finalValue: row.decision_final_value,
          sfwValue: row.decision_sfw_value,
          sfcValue: row.decision_sfc_value,
          note: row.decision_note,
          actor: row.decision_actor ?? '',
          revision: row.decision_revision ?? 1,
          decidedAt: row.decision_updated_at ?? '',
          batchId: row.decision_batch_id,
        };
  const validation =
    row.validation_status === null
      ? null
      : {
          status: row.validation_status,
          issues: parseJsonColumn(row.validation_issues_json ?? '[]', []),
          inputsHash: row.validation_inputs_hash ?? '',
          checkedAt: row.validation_checked_at ?? '',
        };
  return { ...item, candidate, decision, validation };
}

const JOIN_SQL = `
  LEFT JOIN candidates c ON c.run_id = e.run_id AND c.key = e.key
  LEFT JOIN review_decisions d ON d.run_id = e.run_id AND d.key = e.key
  LEFT JOIN entry_validations v ON v.run_id = e.run_id AND v.key = e.key
`;

const JOIN_COLUMNS = `
  c.verdict AS candidate_verdict,
  c.value AS candidate_value,
  c.evidence_json AS candidate_evidence_json,
  c.evidence_refs_json AS candidate_evidence_refs_json,
  c.confidence AS candidate_confidence,
  c.risks_json AS candidate_risks_json,
  c.model AS candidate_model,
  c.prompt_version AS candidate_prompt_version,
  c.cached AS candidate_cached,
  c.created_at AS candidate_created_at,
  d.verdict AS decision_verdict,
  d.final_value AS decision_final_value,
  d.sfw_value AS decision_sfw_value,
  d.sfc_value AS decision_sfc_value,
  d.note AS decision_note,
  d.actor AS decision_actor,
  d.revision AS decision_revision,
  d.updated_at AS decision_updated_at,
  d.batch_id AS decision_batch_id,
  v.status AS validation_status,
  v.issues_json AS validation_issues_json,
  v.inputs_hash AS validation_inputs_hash,
  v.checked_at AS validation_checked_at
`;

/**
 * 惰性刷新：run.glossary_hash 与当前 approved_hash 不同时，在一个事务里重算该 run
 * 全部 diff_entries 的术语命中（M1 数据量足够小，不做额外缓存表）。
 */
export function ensureTermHits(
  db: Database,
  runId: string,
  glossary: GlossaryService,
  registry: MatcherRegistry,
): void {
  const run = db.get<{ glossary_hash: string; glossary_revision: number }>(
    'SELECT glossary_hash, glossary_revision FROM runs WHERE id = ?',
    [runId],
  );
  if (!run) {
    throw new AppError(404, 'RUN_NOT_FOUND', `run 不存在：${runId}`);
  }
  const meta = glossary.getMeta();
  if (run.glossary_hash === meta.approvedHash) return;

  const terms = glossary.phrases(false);
  const rows = db.all<Pick<DiffEntryRow, 'key' | 'en_value' | 'main_value' | 'sfw_value' | 'sfc_value'>>(
    'SELECT key, en_value, main_value, sfw_value, sfc_value FROM diff_entries WHERE run_id = ?',
    [runId],
  );

  db.transaction(() => {
    const update = db.prepare(
      'UPDATE diff_entries SET term_status = ?, term_hits_json = ? WHERE run_id = ? AND key = ?',
    );
    for (const row of rows) {
      const term = evaluateTerms(
        row.en_value,
        { main: row.main_value, sfw: row.sfw_value, sfc: row.sfc_value },
        terms,
        registry,
      );
      update.run(term.status, JSON.stringify(term.hits), runId, row.key);
    }
    db.run('UPDATE runs SET glossary_hash = ?, glossary_revision = ?, updated_at = ? WHERE id = ?', [
      meta.approvedHash,
      meta.revision,
      nowIso(),
      runId,
    ]);
  });
}

export function getQueuePage(
  db: Database,
  runId: string,
  query: QueueQuery,
  glossary: GlossaryService,
  registry: MatcherRegistry,
  config?: AppConfig,
): QueueResponse {
  ensureTermHits(db, runId, glossary, registry);
  if (config) ensureRunValidations(db, config, glossary, runId);

  const where: string[] = ['e.run_id = ?', 'e.queued = 1'];
  const params: Array<string | number> = [runId];

  if (query.category && query.category.length > 0) {
    const placeholders = query.category.map(() => '?').join(', ');
    where.push(`e.category IN (${placeholders})`);
    params.push(...query.category);
  }

  switch (query.term) {
    case 'none':
      where.push("e.term_status = 'none'");
      break;
    case 'hit':
      where.push("e.term_status IN ('hit_untranslated','ok','violation')");
      break;
    case 'violation':
      where.push("e.term_status = 'violation'");
      break;
    case 'untranslated':
      where.push("e.term_status = 'hit_untranslated'");
      break;
    default:
      break;
  }

  if (query.verdict && query.verdict.length > 0) {
    const wantsPending = query.verdict.includes('pending');
    const values = query.verdict.filter((value) => value !== 'pending');
    const clauses: string[] = [];
    if (values.length > 0) {
      clauses.push(`d.verdict IN (${values.map(() => '?').join(', ')})`);
      params.push(...values);
    }
    if (wantsPending) clauses.push('d.key IS NULL');
    where.push(`(${clauses.join(' OR ')})`);
  }

  if (query.validation !== undefined) {
    if (query.validation === 'pending') {
      where.push('(d.key IS NULL OR v.status IS NULL)');
    } else {
      where.push('v.status = ?');
      params.push(query.validation);
    }
  }

  if (query.candidate !== undefined) {
    where.push('c.verdict = ?');
    params.push(query.candidate);
  }

  const textFilter = buildQueueTextFilter(query.q, query.qField);
  if (textFilter) {
    where.push(textFilter.sql);
    params.push(...textFilter.params);
  }

  const whereSql = where.join(' AND ');
  const total =
    db.get<{ total: number }>(
      `SELECT COUNT(*) AS total FROM diff_entries e ${JOIN_SQL} WHERE ${whereSql}`,
      params,
    )?.total ?? 0;

  const orderBy =
    query.sort === 'key'
      ? 'e.key ASC'
      : query.sort === 'term'
        ? `CASE e.term_status
             WHEN 'violation' THEN 0
             WHEN 'hit_untranslated' THEN 1
             WHEN 'ok' THEN 2
             ELSE 3
           END, e.key ASC`
        : query.sort === 'decision'
          ? `CASE
               WHEN d.key IS NULL THEN 0
               WHEN v.status = 'error' THEN 1
               ELSE 2
             END, e.key ASC`
          : `CASE e.category
               WHEN 'new' THEN 0
               WHEN 'en_only' THEN 1
               WHEN 'changed_zh' THEN 2
               WHEN 'changed_en' THEN 3
               ELSE 4
             END, e.key ASC`;

  const offset = (query.page - 1) * query.pageSize;
  const rows = db.all<JoinedRow>(
    `SELECT e.*, ${JOIN_COLUMNS}
     FROM diff_entries e ${JOIN_SQL}
     WHERE ${whereSql}
     ORDER BY ${orderBy}
     LIMIT ? OFFSET ?`,
    [...params, query.pageSize, offset],
  );

  return {
    total,
    page: query.page,
    pageSize: query.pageSize,
    counts: queueCounts(db, runId),
    items: rows.map(toReviewEntry),
  };
}

export function queueCounts(db: Database, runId: string): QueueResponse['counts'] {
  const byCategory: Record<string, number> = {};
  for (const category of ['new', 'en_only', 'changed_zh', 'changed_en', 'removed'] as Category[]) {
    byCategory[category] = 0;
  }
  const categoryRows = db.all<{ category: Category; total: number }>(
    'SELECT category, COUNT(*) AS total FROM diff_entries WHERE run_id = ? AND queued = 1 GROUP BY category',
    [runId],
  );
  for (const row of categoryRows) byCategory[row.category] = row.total;

  const byTermStatus: Record<string, number> = {
    none: 0,
    hit_untranslated: 0,
    ok: 0,
    violation: 0,
  };
  const termRows = db.all<{ term_status: TermStatus; total: number }>(
    'SELECT term_status, COUNT(*) AS total FROM diff_entries WHERE run_id = ? AND queued = 1 GROUP BY term_status',
    [runId],
  );
  for (const row of termRows) byTermStatus[row.term_status] = row.total;

  const byDecision: Record<string, number> = { keep: 0, modify: 0, skip: 0, pending: 0 };
  const decisionRows = db.all<{ verdict: string | null; total: number }>(
    `SELECT d.verdict AS verdict, COUNT(*) AS total
     FROM diff_entries e
     LEFT JOIN review_decisions d ON d.run_id = e.run_id AND d.key = e.key
     WHERE e.run_id = ? AND e.queued = 1
     GROUP BY d.verdict`,
    [runId],
  );
  for (const row of decisionRows) byDecision[row.verdict ?? 'pending'] = row.total;

  const byValidation: Record<string, number> = {
    error: 0,
    warn: 0,
    ok: 0,
    skipped: 0,
    pending: 0,
  };
  const validationRows = db.all<{ status: string | null; total: number }>(
    `SELECT v.status AS status, COUNT(*) AS total
     FROM diff_entries e
     LEFT JOIN review_decisions d ON d.run_id = e.run_id AND d.key = e.key
     LEFT JOIN entry_validations v ON v.run_id = e.run_id AND v.key = e.key
     WHERE e.run_id = ? AND e.queued = 1
     GROUP BY CASE WHEN d.key IS NULL OR v.status IS NULL THEN 'pending' ELSE v.status END`,
    [runId],
  );
  for (const row of validationRows) {
    const key = row.status ?? 'pending';
    byValidation[key] = row.total;
  }

  const byCandidate: Record<string, number> = {
    KEEP: 0,
    MODIFY: 0,
    REVIEW: 0,
    SKIP: 0,
    none: 0,
  };
  const candidateRows = db.all<{ verdict: string | null; total: number }>(
    `SELECT c.verdict AS verdict, COUNT(*) AS total
     FROM diff_entries e
     LEFT JOIN candidates c ON c.run_id = e.run_id AND c.key = e.key
     WHERE e.run_id = ? AND e.queued = 1
     GROUP BY c.verdict`,
    [runId],
  );
  for (const row of candidateRows) byCandidate[row.verdict ?? 'none'] = row.total;

  return { byCategory, byTermStatus, byDecision, byValidation, byCandidate };
}

export function getQueueEntry(
  db: Database,
  runId: string,
  key: string,
  glossary: GlossaryService,
  registry: MatcherRegistry,
  config?: AppConfig,
): ReviewEntryDto {
  ensureTermHits(db, runId, glossary, registry);
  if (config) ensureRunValidations(db, config, glossary, runId);
  const row = db.get<JoinedRow>(
    `SELECT e.*, ${JOIN_COLUMNS} FROM diff_entries e ${JOIN_SQL}
     WHERE e.run_id = ? AND e.key = ?`,
    [runId, key],
  );
  if (!row) {
    throw new AppError(404, 'NOT_FOUND', `条目不存在：${key}`, { runId, key });
  }
  return toReviewEntry(row);
}

export { CATEGORY_RANK, TERM_RANK };
