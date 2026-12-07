import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  Layer,
  WritebackDiffEntry,
  LegacyCorrectionDto,
  TermHit,
  WritebackBlocker,
  WritebackDiffs,
  WritebackInputs,
  WritebackLayerStats,
  WritebackStats,
} from '../../../shared/domain';
import type { AppConfig } from '../../config';
import type { Database } from '../../db/database';
import { sha256Tagged } from '../../lib/hash';
import { AppError } from '../../lib/http';
import type { MatcherRegistry } from '../glossary/matcher';
import type { GlossaryService } from '../glossary/service';
import { evaluateTerms } from '../glossary/term-check';
import { loadPublishedLayers, type LoadedLayer, type PublishedLayers } from '../published/layers';
import { readArtifact } from '../versions/artifacts';
import { buildReviewContext, type ReviewContext } from '../review/context';
import { parseJsonColumn } from '../../lib/json';
import { ensureRunValidations } from '../validation/recompute';
import {
  correctionsDigest,
  ensureCorrectionsValidated,
  listCorrections,
} from '../legacy/corrections';
import {
  detectFileStyle,
  mergeLayer,
  serializeLanguageFile,
  type LanguageFileStyle,
} from './merge';
import { planOverlayLayers, type OverlayTerm } from './overlay';

const DIFF_SAMPLE_LIMIT = 200;

interface DecisionEntryRow {
  key: string;
  verdict: 'keep' | 'modify';
  final_value: string | null;
  sfw_value: string | null;
  sfc_value: string | null;
  revision: number;
  actor: string;
  updated_at: string;
  en_value: string | null;
  zh_value: string | null;
  baseline_zh_value: string | null;
  term_hits_json: string;
}

export interface WritebackPlan {
  stats: WritebackStats;
  blockers: WritebackBlocker[];
  warnings: WritebackBlocker[];
  inputs: WritebackInputs;
  idempotent: boolean;
  diffs: WritebackDiffs;
  before: Record<Layer, Record<string, string>>;
  merged: Record<Layer, Record<string, string>>;
  styles: Record<Layer, LanguageFileStyle>;
  newKeys: Record<Layer, string[]>;
  decisionsDigest: string;
  corrections: LegacyCorrectionDto[];
  decisions: Array<{
    key: string;
    verdict: 'keep' | 'modify';
    finalValue: string | null;
    sfwValue: string | null;
    sfcValue: string | null;
    revision: number;
  }>;
}

export interface PlanDeps {
  db: Database;
  config: AppConfig;
  glossary: GlossaryService;
  registry: MatcherRegistry;
}

function emptyLayerStats(): WritebackLayerStats {
  return { added: 0, changed: 0, kept: 0, removed: 0 };
}

function entryHits(row: { term_hits_json: string }): TermHit[] {
  return parseJsonColumn<TermHit[]>(row.term_hits_json, []);
}

function overlayTermsFor(
  deps: PlanDeps,
  runId: string,
  key: string,
  context: ReviewContext,
): OverlayTerm[] {
  const diff = deps.db.get<{ term_hits_json: string; en_value: string | null }>(
    'SELECT term_hits_json, en_value FROM diff_entries WHERE run_id = ? AND key = ?',
    [runId, key],
  );
  if (diff) return context.termsFor(entryHits(diff)).overlayTerms;
  const run = deps.db.get<{ version_id: string }>('SELECT version_id FROM runs WHERE id = ?', [runId]);
  if (!run) return [];
  const enText = readArtifact(deps.db, deps.config, run.version_id, 'en_us')?.text ?? null;
  if (!enText) return [];
  const en = (JSON.parse(enText) as Record<string, string>)[key] ?? null;
  if (!en) return [];
  const hits = evaluateTerms(en, { main: null, sfw: null, sfc: null }, deps.glossary.phrases(false), deps.registry).hits;
  return context.termsFor(hits).overlayTerms;
}

function decisionsDigest(
  decisions: Array<{
    key: string;
    verdict: string;
    finalValue: string | null;
    sfwValue: string | null;
    sfcValue: string | null;
    revision: number;
  }>,
): string {
  return sha256Tagged(
    JSON.stringify(
      [...decisions]
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
        .map((decision) => ({
          key: decision.key,
          verdict: decision.verdict,
          finalValue: decision.finalValue,
          sfwValue: decision.sfwValue,
          sfcValue: decision.sfcValue,
          revision: decision.revision,
        })),
    ),
  );
}

/**
 * 写回预演：算三层变更、阻断、警告与输入指纹；只读，不碰文件。
 * 覆盖层“已有值一律保留”，只给没有值的键派生。
 */
export function buildWritebackPlan(deps: PlanDeps, runId: string): WritebackPlan {
  const run = deps.db.get<{ id: string; status: string }>('SELECT id, status FROM runs WHERE id = ?', [runId]);
  if (!run) throw new AppError(404, 'RUN_NOT_FOUND', `run 不存在：${runId}`);

  ensureRunValidations(deps.db, deps.config, deps.glossary, runId);
  ensureCorrectionsValidated(deps, runId);

  const layers: PublishedLayers = loadPublishedLayers(deps.config.repoRoot);
  const styles: Record<Layer, LanguageFileStyle> = {
    main: detectFileStyle(readRaw(deps.config.repoRoot, layers.main)),
    sfw: detectFileStyle(readRaw(deps.config.repoRoot, layers.sfw)),
    sfc: detectFileStyle(readRaw(deps.config.repoRoot, layers.sfc)),
  };
  const before: Record<Layer, Record<string, string>> = {
    main: { ...layers.main.entries },
    sfw: { ...layers.sfw.entries },
    sfc: { ...layers.sfc.entries },
  };
  const context = buildReviewContext(deps.db, deps.config, deps.glossary);
  const safeWords = context.safeWords.replacements;

  const decisions = deps.db.all<DecisionEntryRow>(
    `SELECT d.key, d.verdict, d.final_value, d.sfw_value, d.sfc_value,
            d.revision, d.actor, d.updated_at,
            e.en_value, e.zh_value, e.baseline_zh_value, e.term_hits_json
     FROM review_decisions d
     JOIN diff_entries e ON e.run_id = d.run_id AND e.key = d.key
     WHERE d.run_id = ? AND d.verdict IN ('keep','modify')
     ORDER BY e.category, d.key`,
    [runId],
  );
  const corrections = listCorrections(deps.db, runId, 'draft');
  const correctionsByLayerKey = new Map<string, LegacyCorrectionDto>();
  for (const correction of corrections) {
    correctionsByLayerKey.set(`${correction.layer}:${correction.key}`, correction);
  }

  const updates: Record<Layer, Map<string, string>> = {
    main: new Map(),
    sfw: new Map(),
    sfc: new Map(),
  };
  const overlayKeptKeys = new Set<string>();
  const mainChangingKeys = new Set<string>();
  const overlayConflicts: Array<{
    layer: 'sfw' | 'sfc';
    key: string;
    correction: string;
    decision: string;
  }> = [];

  const decisionsByKey = new Map(decisions.map((decision) => [decision.key, decision] as const));
  const decisionKeys = new Set(decisions.map((decision) => decision.key));
  const scopeKeys = new Set<string>([...decisionKeys]);
  for (const correction of corrections) scopeKeys.add(correction.key);

  for (const key of scopeKeys) {
    const decision = decisionsByKey.get(key);
    const correctionMain = correctionsByLayerKey.get(`main:${key}`);
    const currentMain = before.main[key];
    const baseMain =
      correctionMain?.afterValue ??
      (decision?.verdict === 'keep' || decision?.verdict === 'modify' ? decision.final_value ?? '' : null) ??
      currentMain ??
      '';

    if (decision !== undefined || correctionMain !== undefined) {
      updates.main.set(key, baseMain);
      if (currentMain !== baseMain) mainChangingKeys.add(key);
    }

    const plan = planOverlayLayers({
      mainValue: baseMain,
      existing: { sfw: before.sfw[key] ?? null, sfc: before.sfc[key] ?? null },
      terms: overlayTermsFor(deps, runId, key, context),
      safeWords,
      corrections: {
        main: correctionMain?.afterValue,
        // 翻旧账修正压过裁决级覆盖；裁决覆盖再压过“已有值 / 自动派生”。
        sfw:
          correctionsByLayerKey.get(`sfw:${key}`)?.afterValue ??
          decision?.sfw_value ??
          undefined,
        sfc:
          correctionsByLayerKey.get(`sfc:${key}`)?.afterValue ??
          decision?.sfc_value ??
          undefined,
      },
    });

    const correctionSfw = correctionsByLayerKey.get(`sfw:${key}`)?.afterValue ?? null;
    const correctionSfc = correctionsByLayerKey.get(`sfc:${key}`)?.afterValue ?? null;
    const decisionSfw = decision?.sfw_value ?? null;
    const decisionSfc = decision?.sfc_value ?? null;
    if (correctionSfw !== null && decisionSfw !== null && correctionSfw !== decisionSfw) {
      overlayConflicts.push({
        layer: 'sfw',
        key,
        correction: correctionSfw,
        decision: decisionSfw,
      });
    }
    if (correctionSfc !== null && decisionSfc !== null && correctionSfc !== decisionSfc) {
      overlayConflicts.push({
        layer: 'sfc',
        key,
        correction: correctionSfc,
        decision: decisionSfc,
      });
    }

    for (const layer of ['sfw', 'sfc'] as const) {
      const layerPlan = plan[layer];
      if (layerPlan.written && layerPlan.value !== null) {
        updates[layer].set(key, layerPlan.value);
      } else if (layerPlan.source === 'existing' && currentMain !== baseMain) {
        // 已有覆盖值被保留，而主文件本轮会变：预演只警告，不阻断。
        overlayKeptKeys.add(key);
      }
    }
  }

  const stats: WritebackStats = {
    main: emptyLayerStats(),
    sfw: emptyLayerStats(),
    sfc: emptyLayerStats(),
    legacy: {
      main: corrections.filter((correction) => correction.layer === 'main').length,
      sfw: corrections.filter((correction) => correction.layer === 'sfw').length,
      sfc: corrections.filter((correction) => correction.layer === 'sfc').length,
    },
    totalKeys: scopeKeys.size,
  };
  const newKeys: Record<Layer, string[]> = { main: [], sfw: [], sfc: [] };
  const merged: Record<Layer, Record<string, string>> = { main: {}, sfw: {}, sfc: {} };
  const diffs: WritebackDiffs = {
    main: [],
    sfw: [],
    sfc: [],
    truncated: { main: false, sfw: false, sfc: false },
  };

  const layerDiffs: Record<Layer, WritebackDiffEntry[]> = {
    main: diffs.main,
    sfw: diffs.sfw,
    sfc: diffs.sfc,
  };
  for (const layer of ['main', 'sfw', 'sfc'] as const) {
    const result = mergeLayer(
      before[layer],
      updates[layer],
      layer === 'main' ? 'after-prefix' : 'append',
    );
    merged[layer] = result.merged;
    newKeys[layer] = result.newKeys;
    const statsLayer = stats[layer];
    const diffList = layerDiffs[layer];
    for (const key of result.newKeys) {
      statsLayer.added += 1;
      if (diffList.length < DIFF_SAMPLE_LIMIT) {
        diffList.push({ key, before: null, after: updates[layer].get(key) ?? '' });
      } else {
        diffs.truncated[layer] = true;
      }
    }
    for (const key of result.changedKeys) {
      statsLayer.changed += 1;
      if (diffList.length < DIFF_SAMPLE_LIMIT) {
        diffList.push({ key, before: before[layer][key] ?? null, after: updates[layer].get(key) ?? '' });
      } else {
        diffs.truncated[layer] = true;
      }
    }
    statsLayer.kept =
      updates[layer].size - result.newKeys.length - result.changedKeys.length;
  }

  const blockers: WritebackBlocker[] = [];
  const pendingRows = deps.db.all<{ key: string }>(
    `SELECT e.key FROM diff_entries e
     LEFT JOIN review_decisions d ON d.run_id = e.run_id AND d.key = e.key
     WHERE e.run_id = ? AND e.queued = 1 AND d.key IS NULL
     ORDER BY e.category, e.key`,
    [runId],
  );
  if (pendingRows.length > 0) {
    blockers.push({
      code: 'PENDING_ENTRIES',
      message: `还有 ${pendingRows.length} 条未裁决`,
      details: { count: pendingRows.length, sample: pendingRows.slice(0, 10).map((row) => row.key) },
    });
  }

  const errorRows = deps.db.all<{ key: string; issues_json: string }>(
    `SELECT v.key, v.issues_json FROM entry_validations v
     JOIN review_decisions d ON d.run_id = v.run_id AND d.key = v.key
     WHERE v.run_id = ? AND v.status = 'error'
     ORDER BY v.key`,
    [runId],
  );
  const correctionErrors = corrections.filter(
    (correction) => correction.validation.status === 'error',
  );
  if (errorRows.length > 0 || correctionErrors.length > 0) {
    blockers.push({
      code: 'VALIDATION_ERRORS',
      message: `${errorRows.length + correctionErrors.length} 条有严重校验问题`,
      details: {
        count: errorRows.length + correctionErrors.length,
        sample: errorRows.slice(0, 10).map((row) => row.key),
        corrections: correctionErrors.slice(0, 10).map((correction) => ({
          layer: correction.layer,
          key: correction.key,
        })),
      },
    });
  }

  const conflicts = corrections
    .map((correction) => {
      const actual = before[correction.layer][correction.key] ?? null;
      return actual === correction.beforeValue
        ? null
        : {
            layer: correction.layer,
            key: correction.key,
            expected: correction.beforeValue,
            actual,
          };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  if (conflicts.length > 0) {
    blockers.push({
      code: 'CORRECTION_CONFLICT',
      message: `${conflicts.length} 条翻旧账修正的旧值已与当前文件不一致`,
      details: { count: conflicts.length, conflicts: conflicts.slice(0, 20) },
    });
  }

  if (decisions.length === 0 && corrections.length === 0) {
    blockers.push({
      code: 'NOTHING_TO_WRITEBACK',
      message: '没有任何可写内容（没有 keep/modify 裁决，也没有翻旧账修正）',
    });
  }

  const warnings: WritebackBlocker[] = [];
  if (overlayKeptKeys.size > 0) {
    warnings.push({
      code: 'overlay_kept',
      message: `${overlayKeptKeys.size} 个键的主文件值会变，但覆盖层保留旧值`,
      details: { keys: [...overlayKeptKeys].slice(0, 50), count: overlayKeptKeys.size },
    });
  }
  if (overlayConflicts.length > 0) {
    warnings.push({
      code: 'decision_overlay_conflict',
      message: `${overlayConflicts.length} 处裁决覆盖值与翻旧账修正不同，写回采用翻旧账值`,
      details: {
        count: overlayConflicts.length,
        conflicts: overlayConflicts.slice(0, 20),
      },
    });
  }

  const snapshotRows = deps.db.all<{ layer: Layer; sha1: string }>(
    'SELECT layer, sha1 FROM run_layers WHERE run_id = ?',
    [runId],
  );
  const currentSha1: Record<Layer, string> = {
    main: layers.main.sha1,
    sfw: layers.sfw.sha1,
    sfc: layers.sfc.sha1,
  };
  const changedLayers = snapshotRows
    .filter((row) => currentSha1[row.layer] !== row.sha1)
    .map((row) => ({ layer: row.layer, expected: row.sha1, actual: currentSha1[row.layer] }));
  if (changedLayers.length > 0) {
    warnings.push({
      code: 'files_changed_since_diff',
      message: '当前语言文件与差异计算时的快照不同',
      details: { layers: changedLayers },
    });
  }

  if (corrections.length > 0) {
    warnings.push({
      code: 'corrections_pending',
      message: `${corrections.length} 条翻旧账修正会随本轮写回生效，并压过同一键的裁决`,
      details: {
        count: corrections.length,
        items: corrections.slice(0, 50).map((correction) => ({
          layer: correction.layer,
          key: correction.key,
        })),
      },
    });
  }

  const idempotent = (['main', 'sfw', 'sfc'] as const).every(
    (layer) => updates[layer].size === 0 || diffs[layer].length === 0,
  );

  const inputs: WritebackInputs = {
    files: currentSha1,
    glossaryHash: context.glossaryHash,
    safeWordsHash: context.safeWordsHash,
    decisionsDigest: decisionsDigest(
      decisions.map((decision) => ({
        key: decision.key,
        verdict: decision.verdict,
        finalValue: decision.final_value,
        sfwValue: decision.sfw_value,
        sfcValue: decision.sfc_value,
        revision: decision.revision,
      })),
    ),
    correctionsDigest: correctionsDigest(corrections),
  };

  return {
    stats,
    blockers,
    warnings,
    inputs,
    idempotent,
    diffs,
    before,
    merged,
    styles,
    newKeys,
    decisionsDigest: inputs.decisionsDigest,
    corrections,
    decisions: decisions.map((decision) => ({
      key: decision.key,
      verdict: decision.verdict,
      finalValue: decision.final_value,
      sfwValue: decision.sfw_value,
      sfcValue: decision.sfc_value,
      revision: decision.revision,
    })),
  };
}

function readRaw(repoRoot: string, layer: LoadedLayer): string {
  return readFileSync(join(repoRoot, layer.relPath), 'utf8');
}

export { serializeLanguageFile };
