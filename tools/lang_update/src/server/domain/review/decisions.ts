import type {
  CandidateDto,
  DecisionDto,
  DecisionRevisionDto,
  DecisionVerdict,
  EntryValidationDto,
  TermHit,
} from '../../../shared/domain';
import type { AppConfig } from '../../config';
import type { Database } from '../../db/database';
import { AppError } from '../../lib/http';
import { parseJsonColumn } from '../../lib/json';
import { writeAudit } from '../../lib/audit';
import { nowIso } from '../../lib/time';
import type { GlossaryService } from '../glossary/service';
import { applyTermVariants } from '../writeback/overlay';
import { buildReviewContext, type ReviewContext } from './context';
import { lintEntry, skippedValidation } from '../validation/engine';
import { planOverlayLayers } from '../writeback/overlay';

export interface DiffEntryFullRow {
  run_id: string;
  key: string;
  category: string;
  queued: number;
  en_value: string | null;
  zh_value: string | null;
  baseline_en_value: string | null;
  baseline_zh_value: string | null;
  main_value: string | null;
  sfw_value: string | null;
  sfc_value: string | null;
  flags_json: string;
  term_status: string;
  term_hits_json: string;
}

interface DecisionRow {
  run_id: string;
  key: string;
  verdict: DecisionVerdict;
  final_value: string | null;
  sfw_value: string | null;
  sfc_value: string | null;
  note: string | null;
  actor: string;
  batch_id: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
}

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

interface RevisionRow {
  id: number;
  run_id: string;
  key: string;
  revision: number;
  action: DecisionRevisionDto['action'];
  before_json: string | null;
  after_json: string | null;
  candidate_json: string | null;
  evidence_json: string | null;
  actor: string | null;
  note: string | null;
  created_at: string;
}

export interface DecisionDeps {
  db: Database;
  config: AppConfig;
  glossary: GlossaryService;
}

export function toDecisionDto(row: DecisionRow): DecisionDto {
  return {
    verdict: row.verdict,
    finalValue: row.final_value,
    sfwValue: row.sfw_value,
    sfcValue: row.sfc_value,
    note: row.note,
    actor: row.actor,
    revision: row.revision,
    decidedAt: row.updated_at,
    batchId: row.batch_id,
  };
}

export function toCandidateDto(row: CandidateRow): CandidateDto {
  return {
    verdict: row.verdict,
    value: row.value,
    evidenceKeys: parseJsonColumn<string[]>(row.evidence_json, []),
    evidenceRefs: parseJsonColumn<CandidateDto['evidenceRefs']>(row.evidence_refs_json ?? '[]', []),
    confidence: row.confidence,
    risks: parseJsonColumn<string[]>(row.risks_json, []),
    model: row.model,
    promptVersion: row.prompt_version,
    cached: row.cached === 1,
    createdAt: row.created_at,
  };
}

export function getDecisionRow(db: Database, runId: string, key: string): DecisionRow | undefined {
  return db.get<DecisionRow>('SELECT * FROM review_decisions WHERE run_id = ? AND key = ?', [
    runId,
    key,
  ]);
}

export function getDecision(deps: DecisionDeps, runId: string, key: string): DecisionDto | null {
  const row = getDecisionRow(deps.db, runId, key);
  return row ? toDecisionDto(row) : null;
}

export function getCandidateRow(db: Database, runId: string, key: string): CandidateRow | undefined {
  return db.get<CandidateRow>('SELECT * FROM candidates WHERE run_id = ? AND key = ?', [runId, key]);
}

export function requireDiffEntry(db: Database, runId: string, key: string): DiffEntryFullRow {
  const row = db.get<DiffEntryFullRow>('SELECT * FROM diff_entries WHERE run_id = ? AND key = ?', [
    runId,
    key,
  ]);
  if (!row) {
    throw new AppError(404, 'NOT_FOUND', `条目不存在：${key}`, { runId, key });
  }
  return row;
}

/** keep 的服务端解析：官方 zh ?? en（空串原样保留，交给 empty 规则）。 */
export function resolveKeepValue(row: DiffEntryFullRow): string {
  return row.zh_value ?? row.en_value ?? '';
}

export function termHitsOf(row: DiffEntryFullRow): TermHit[] {
  return parseJsonColumn<TermHit[]>(row.term_hits_json, []);
}

export interface EntryValidationResult {
  validation: EntryValidationDto;
  values: Record<'main' | 'sfw' | 'sfc', string | null>;
}

/** 对一条裁决结果做校验：只校验本轮实际会写出的值（保留的旧覆盖值不参与）。 */
export function validationForEntry(
  deps: DecisionDeps,
  row: DiffEntryFullRow,
  verdict: DecisionVerdict,
  finalValue: string | null,
  overlays?: { sfw: string | null; sfc: string | null },
  context?: ReviewContext,
): EntryValidationResult {
  const review = context ?? buildReviewContext(deps.db, deps.config, deps.glossary);
  const termContext = review.termsFor(termHitsOf(row));

  if (verdict === 'skip') {
    return {
      validation: skippedValidation({
        value: null,
        values: { main: null, sfw: null, sfc: null },
        thresholds: review.thresholds,
        glossaryHash: review.glossaryHash,
        safeWordsHash: review.safeWordsHash,
      }),
      values: { main: null, sfw: null, sfc: null },
    };
  }

  const mainValue = finalValue ?? '';
  const plan = planOverlayLayers({
    mainValue,
    existing: { sfw: row.sfw_value, sfc: row.sfc_value },
    terms: termContext.overlayTerms,
    safeWords: review.safeWords.replacements,
    corrections: {
      sfw: overlays?.sfw ?? undefined,
      sfc: overlays?.sfc ?? undefined,
    },
  });

  const values: Record<'main' | 'sfw' | 'sfc', string | null> = {
    main: mainValue,
    sfw: plan.sfw.written ? plan.sfw.value : null,
    sfc: plan.sfc.written ? plan.sfc.value : null,
  };

  const validation = lintEntry({
    entry: {
      key: row.key,
      en: row.en_value,
      zh: row.zh_value,
      baselineZh: row.baseline_zh_value,
    },
    values,
    terms: termContext.validationTerms,
    thresholds: review.thresholds,
    glossaryHash: review.glossaryHash,
    safeWordsHash: review.safeWordsHash,
  });
  return { validation, values };
}

export interface DecideParams {
  runId: string;
  key: string;
  verdict: DecisionVerdict;
  value?: string | null;
  /** 单键覆盖层；null/空串 = 不显式覆盖（保留已发布值或自动派生）。 */
  sfwValue?: string | null;
  sfcValue?: string | null;
  note?: string | null;
  actor: string;
  expectedRevision?: number;
}

function normalizeOverlay(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : null;
}

export function decide(deps: DecisionDeps, params: DecideParams): DecisionDto {
  const { db } = deps;
  const run = db.get<{ id: string; status: string }>('SELECT id, status FROM runs WHERE id = ?', [
    params.runId,
  ]);
  if (!run) throw new AppError(404, 'RUN_NOT_FOUND', `run 不存在：${params.runId}`);
  const row = requireDiffEntry(db, params.runId, params.key);
  const existing = getDecisionRow(db, params.runId, params.key);

  if (
    params.expectedRevision !== undefined &&
    existing !== undefined &&
    existing.revision !== params.expectedRevision
  ) {
    throw new AppError(409, 'REVISION_CONFLICT', '裁决已被其他人修改，请刷新后重试', {
      expected: params.expectedRevision,
      actual: existing.revision,
    });
  }

  let finalValue: string | null;
  if (params.verdict === 'keep') {
    finalValue = resolveKeepValue(row);
  } else if (params.verdict === 'modify') {
    const value = params.value ?? '';
    if (value.trim().length === 0) {
      throw new AppError(400, 'VALIDATION_ERROR', 'modify 必须带非空 value');
    }
    finalValue = value;
  } else {
    finalValue = null;
  }

  const sfwValue = params.verdict === 'skip' ? null : normalizeOverlay(params.sfwValue);
  const sfcValue = params.verdict === 'skip' ? null : normalizeOverlay(params.sfcValue);

  const now = nowIso();
  const revision = (existing?.revision ?? 0) + 1;
  const candidate = getCandidateRow(db, params.runId, params.key);
  const candidateDto = candidate ? toCandidateDto(candidate) : null;
  const { validation } = validationForEntry(deps, row, params.verdict, finalValue, {
    sfw: sfwValue,
    sfc: sfcValue,
  });
  const note = params.note ?? null;

  db.transaction(() => {
    if (existing) {
      db.run(
        `UPDATE review_decisions SET
           verdict = ?, final_value = ?, sfw_value = ?, sfc_value = ?,
           note = ?, actor = ?, batch_id = NULL,
           revision = ?, updated_at = ?
         WHERE run_id = ? AND key = ?`,
        [
          params.verdict,
          finalValue,
          sfwValue,
          sfcValue,
          note,
          params.actor,
          revision,
          now,
          params.runId,
          params.key,
        ],
      );
    } else {
      db.run(
        `INSERT INTO review_decisions (
           run_id, key, verdict, final_value, sfw_value, sfc_value,
           note, actor, batch_id, revision, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
        [
          params.runId,
          params.key,
          params.verdict,
          finalValue,
          sfwValue,
          sfcValue,
          note,
          params.actor,
          revision,
          now,
          now,
        ],
      );
    }

    db.run(
      `INSERT INTO decision_revisions (
         run_id, key, revision, action, before_json, after_json, candidate_json,
         evidence_json, actor, note, created_at
       ) VALUES (?, ?, ?, 'decided', ?, ?, ?, ?, ?, ?, ?)`,
      [
        params.runId,
        params.key,
        revision,
        existing ? JSON.stringify(toDecisionDto(existing)) : null,
        JSON.stringify({
          verdict: params.verdict,
          finalValue,
          sfwValue,
          sfcValue,
          note,
          actor: params.actor,
          revision,
          decidedAt: now,
          batchId: null,
        }),
        candidateDto ? JSON.stringify(candidateDto) : null,
        candidateDto ? JSON.stringify(candidateDto.evidenceKeys) : null,
        params.actor,
        note,
        now,
      ],
    );

    db.run(
      `INSERT INTO entry_validations (run_id, key, value, status, issues_json, inputs_hash, checked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id, key) DO UPDATE SET
         value = excluded.value,
         status = excluded.status,
         issues_json = excluded.issues_json,
         inputs_hash = excluded.inputs_hash,
         checked_at = excluded.checked_at`,
      [
        params.runId,
        params.key,
        finalValue,
        validation.status,
        JSON.stringify(validation.issues),
        validation.inputsHash,
        validation.checkedAt,
      ],
    );

    if (run.status === 'diffed' || run.status === 'generated') {
      db.run('UPDATE runs SET status = ?, updated_at = ? WHERE id = ?', [
        'reviewing',
        now,
        params.runId,
      ]);
    }
  });

  writeAudit(db, params.actor, 'review.decided', 'diff_entry', `${params.runId}:${params.key}`, {
    runId: params.runId,
    key: params.key,
    verdict: params.verdict,
    finalValue,
    sfwValue,
    sfcValue,
    note,
    revision,
  });

  return {
    verdict: params.verdict,
    finalValue,
    sfwValue,
    sfcValue,
    note,
    actor: params.actor,
    revision,
    decidedAt: now,
    batchId: null,
  };
}

export function rework(
  deps: DecisionDeps,
  params: { runId: string; key: string; actor: string; note?: string | null },
): { removed: boolean } {
  const { db } = deps;
  requireDiffEntry(db, params.runId, params.key);
  const existing = getDecisionRow(db, params.runId, params.key);
  if (!existing) return { removed: false };
  const now = nowIso();
  const note = params.note ?? null;
  db.transaction(() => {
    db.run('DELETE FROM review_decisions WHERE run_id = ? AND key = ?', [params.runId, params.key]);
    db.run('DELETE FROM entry_validations WHERE run_id = ? AND key = ?', [params.runId, params.key]);
    db.run(
      `INSERT INTO decision_revisions (
         run_id, key, revision, action, before_json, after_json, candidate_json,
         evidence_json, actor, note, created_at
       ) VALUES (?, ?, ?, 'reworked', ?, NULL, NULL, NULL, ?, ?, ?)`,
      [
        params.runId,
        params.key,
        existing.revision,
        JSON.stringify(toDecisionDto(existing)),
        params.actor,
        note,
        now,
      ],
    );
  });
  writeAudit(db, params.actor, 'review.reworked', 'diff_entry', `${params.runId}:${params.key}`, {
    runId: params.runId,
    key: params.key,
    note,
  });
  return { removed: true };
}

export interface ApplyTermResult {
  value: string;
  replacements: Array<{ glossaryId: string; from: string; to: string }>;
}

/**
 * 套用术语：基准值 = 当前裁决值 ?? 主文件现值 ?? 官方中文 ?? 英文；
 * 把命中的 zhCn 替换成 zhMeme（按长度降序）。只返回建议值，不直接写裁决。
 */
export function computeApplyTerm(
  deps: DecisionDeps,
  params: { runId: string; key: string; glossaryId?: string },
): ApplyTermResult {
  const row = requireDiffEntry(deps.db, params.runId, params.key);
  const decision = getDecisionRow(deps.db, params.runId, params.key);
  const base =
    (decision?.verdict === 'skip' ? null : decision?.final_value) ??
    row.main_value ??
    row.zh_value ??
    row.en_value ??
    '';
  if (base.length === 0) {
    throw new AppError(409, 'TERM_NOT_APPLICABLE', '该条没有可套用术语的基准文本');
  }

  const hits = termHitsOf(row).filter(
    (hit) => params.glossaryId === undefined || hit.glossaryId === params.glossaryId,
  );
  const terms = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    if (seen.has(hit.glossaryId)) continue;
    seen.add(hit.glossaryId);
    try {
      const entry = deps.glossary.get(hit.glossaryId);
      if (entry.zhCn === null || entry.zhCn.length === 0) continue;
      terms.push({
        glossaryId: entry.id,
        zhCn: entry.zhCn,
        zhMeme: entry.zhMeme,
        sfw: entry.sfw,
        sfc: entry.sfc,
      });
    } catch {
      // 术语已删除，忽略。
    }
  }
  if (terms.length === 0) {
    throw new AppError(409, 'TERM_NOT_APPLICABLE', '该条没有命中带官方中文译法的已批准术语', {
      key: params.key,
    });
  }

  const sorted = [...terms].sort((a, b) => (b.zhCn?.length ?? 0) - (a.zhCn?.length ?? 0));
  let value = base;
  const replacements: ApplyTermResult['replacements'] = [];
  for (const term of sorted) {
    const from = term.zhCn ?? '';
    if (from.length === 0 || !value.includes(from)) continue;
    value = value.split(from).join(term.zhMeme);
    replacements.push({ glossaryId: term.glossaryId, from, to: term.zhMeme });
  }
  if (replacements.length === 0) {
    throw new AppError(409, 'TERM_NOT_APPLICABLE', '基准值里没有出现任何命中的官方中文译法', {
      key: params.key,
      base,
    });
  }
  return { value, replacements };
}

/** 供批量接受/校验重算复用的 applyTermVariants 包装（保持单一实现）。 */
export function applyAllTerms(value: string, layer: 'main' | 'sfw' | 'sfc', terms: Parameters<typeof applyTermVariants>[2]) {
  return applyTermVariants(value, layer, terms);
}

function normalizeDecisionSnapshot(decision: DecisionDto | null): DecisionDto | null {
  if (!decision) return null;
  return { ...decision, sfwValue: decision.sfwValue ?? null, sfcValue: decision.sfcValue ?? null };
}

function normalizeCandidateSnapshot(candidate: CandidateDto | null): CandidateDto | null {
  if (!candidate) return null;
  return { ...candidate, evidenceRefs: candidate.evidenceRefs ?? [] };
}

export function listDecisionRevisions(
  db: Database,
  runId: string,
  key: string,
  limit: number,
): DecisionRevisionDto[] {
  const rows = db.all<RevisionRow>(
    'SELECT * FROM decision_revisions WHERE run_id = ? AND key = ? ORDER BY id DESC LIMIT ?',
    [runId, key, limit],
  );
  return rows.map((row) => ({
    id: row.id,
    key: row.key,
    revision: row.revision,
    action: row.action,
    before: normalizeDecisionSnapshot(parseJsonColumn<DecisionDto | null>(row.before_json, null)),
    after: normalizeDecisionSnapshot(parseJsonColumn<DecisionDto | null>(row.after_json, null)),
    candidate: normalizeCandidateSnapshot(parseJsonColumn<CandidateDto | null>(row.candidate_json, null)),
    evidenceKeys: parseJsonColumn<string[]>(row.evidence_json, []),
    actor: row.actor,
    note: row.note,
    createdAt: row.created_at,
  }));
}
