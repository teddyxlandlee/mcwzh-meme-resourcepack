import type {
  CandidateVerdict,
  GenerateResultDto,
  GlossaryEntryDto,
  LlmAttemptDto,
  LlmBatchDto,
  PricingStatus,
  ReasoningEffort,
  TermHit,
  TokenSource,
} from '../../../shared/domain';
import type { AppConfig } from '../../config';
import type { Database } from '../../db/database';
import { sha256Tagged } from '../../lib/hash';
import { AppError } from '../../lib/http';
import { newId } from '../../lib/ids';
import { parseJsonColumn } from '../../lib/json';
import { nowIso } from '../../lib/time';
import type { GlossaryService } from '../glossary/service';
import type { GenerateInput } from '../../../shared/api';
import { DbCapabilityStore } from './capabilities';
import { evidenceFor, buildEvidenceIndex, type EvidenceIndex, type EvidenceRef } from './evidence';
import { roundUsd } from './cost';
import {
  MAX_BATCH_SPLIT_DEPTH,
  MAX_REQUEST_OUTPUT_TOKENS,
  OUTPUT_TOKENS_PER_ENTRY,
  reasoningReserve,
  requestMaxTokens,
} from './budget';
import {
  buildMessages,
  userPromptChars,
} from './prompts';
import {
  isLlmConfigured,
  readLlmConfig,
  type LlmRuntimeConfig,
} from './settings';
import { OpenAiCompatibleProvider } from './openai';
import type {
  LlmAttemptRecord,
  LlmBatchEntry,
  LlmBatchInput,
  LlmBatchResult,
  LlmBatchTerm,
  LlmFormatAttempt,
  LlmFormatMode,
  LlmProvider,
  LlmSuggestion,
  LlmUsage,
} from './provider';
import { autoPriceFor, customPriceFor, currencySymbol, type PriceRates } from './pricing';

const CATEGORY_RANK: Record<string, number> = {
  new: 0,
  en_only: 1,
  changed_zh: 2,
  changed_en: 3,
  removed: 4,
};

const MAX_PROMPT_CHARS = 24_000;

interface DiffEntryRow {
  key: string;
  category: string;
  en_value: string | null;
  zh_value: string | null;
  main_value: string | null;
  term_hits_json: string;
}

interface BatchRow {
  id: string;
  run_id: string;
  batch_key: string;
  status: LlmBatchDto['status'];
  model: string;
  prompt_version: string;
  glossary_hash: string;
  api_style: 'chat' | 'responses';
  format_mode: LlmFormatMode;
  entry_count: number;
  cached: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_hit_tokens: number | null;
  cache_miss_tokens: number | null;
  usd: number | null;
  currency: string | null;
  cost_amount: number | null;
  cost_currency: string | null;
  pricing_status: PricingStatus;
  pricing_note: string | null;
  token_source: TokenSource | null;
  retry_of: string | null;
  superseded_by: string | null;
  reserved_usd: number;
  request_json: string;
  response_json: string | null;
  error_json: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface GenerationDeps {
  db: Database;
  config: AppConfig;
  glossary: GlossaryService;
  fetchImpl?: typeof fetch;
  generateProvider?: (config: LlmRuntimeConfig, capabilities: DbCapabilityStore) => LlmProvider;
  /** 测试注入，避免真的睡眠。 */
  sleep?: (ms: number) => Promise<void>;
}

interface PreparedBatch {
  batchKey: string;
  input: LlmBatchInput;
  cacheKeys: Map<string, string>;
  splitDepth?: number;
  /** 生成时提供给模型的旁证快照（含值、命中依据）；不进入提示词与缓存 key。 */
  evidenceRefs: Map<string, EvidenceRef[]>;
}

interface CacheHit {
  suggestions: LlmSuggestion[];
  warnings: string[];
  inputTokens: number | null;
  outputTokens: number | null;
  cacheHitTokens: number | null;
  cacheMissTokens: number | null;
  usd: number | null;
  currency: string | null;
  attempt: LlmFormatAttempt;
}

function prefixOf(key: string): string {
  const index = key.indexOf('.');
  return index === -1 ? key : key.slice(0, index);
}

function toTerm(entry: GlossaryEntryDto): LlmBatchTerm {
  return {
    en: entry.en,
    zhCn: entry.zhCn,
    zhMeme: entry.zhMeme,
    sfw: entry.sfw,
    sfc: entry.sfc,
    severity: entry.severity,
  };
}

function cacheKeyFor(
  input: LlmBatchInput,
  attempt: LlmFormatAttempt,
): string {
  return sha256Tagged(
    JSON.stringify({
      model: input.model,
      promptVersion: input.promptVersion,
      glossaryHash: input.glossaryHash,
      apiStyle: attempt.apiStyle,
      formatMode: attempt.formatMode,
      entries: input.entries,
      terms: input.terms,
      evidence: input.entries.map((entry) => entry.evidence),
    }),
  );
}

function attemptsForProfile(profile: LlmBatchInput['formatProfile']): LlmFormatAttempt[] {
  switch (profile) {
    case 'responses':
      return [{ apiStyle: 'responses', formatMode: 'json_schema' }];
    case 'chat':
      return [{ apiStyle: 'chat', formatMode: 'json_schema' }];
    case 'object':
      return [{ apiStyle: 'chat', formatMode: 'json_object' }];
    case 'auto':
    default:
      return [
        { apiStyle: 'responses', formatMode: 'json_schema' },
        { apiStyle: 'chat', formatMode: 'json_schema' },
        { apiStyle: 'chat', formatMode: 'json_object' },
      ];
  }
}

function toBatchDto(row: BatchRow): LlmBatchDto {
  return {
    id: row.id,
    runId: row.run_id,
    batchKey: row.batch_key,
    status: row.status,
    model: row.model,
    promptVersion: row.prompt_version,
    glossaryHash: row.glossary_hash,
    apiStyle: row.api_style,
    formatMode: row.format_mode,
    entryCount: row.entry_count,
    cached: row.cached === 1,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheHitTokens: row.cache_hit_tokens,
    cacheMissTokens: row.cache_miss_tokens,
    usd: row.usd,
    currency: row.currency,
    costAmount: row.cost_amount ?? row.usd,
    costCurrency: row.cost_currency ?? row.currency,
    pricingStatus: row.pricing_status ?? 'legacy_unknown',
    tokenSource: row.token_source ?? 'legacy',
    retryOf: row.retry_of,
    supersededBy: row.superseded_by,
    error: parseJsonColumn<LlmBatchDto['error']>(row.error_json, null),
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

/**
 * 结果归一（服务端强制）：多余 key 丢弃、缺失补 REVIEW、MODIFY 无值/无旁证降级 REVIEW。
 * 候选不因占位符丢失而被丢弃——留给校验阶段报 error。
 */
export function normalizeBatchResult(
  input: LlmBatchInput,
  suggestions: LlmSuggestion[],
  allowedEvidence: Map<string, Set<string>>,
): { suggestions: LlmSuggestion[]; warnings: string[] } {
  const warnings: string[] = [];
  const byKey = new Map<string, LlmSuggestion>();
  for (const suggestion of suggestions) {
    if (!allowedEvidence.has(suggestion.key)) {
      warnings.push(`丢弃本批之外的 key：${suggestion.key}`);
      continue;
    }
    if (byKey.has(suggestion.key)) {
      warnings.push(`重复的 key，保留第一条：${suggestion.key}`);
      continue;
    }
    byKey.set(suggestion.key, suggestion);
  }

  const normalized: LlmSuggestion[] = [];
  for (const entry of input.entries) {
    const raw = byKey.get(entry.key);
    if (!raw) {
      normalized.push({
        key: entry.key,
        verdict: 'REVIEW',
        value: null,
        evidenceKeys: [],
        confidence: null,
        risks: ['missing_from_response'],
      });
      continue;
    }
    let verdict = raw.verdict;
    let value = raw.value;
    const risks = [...raw.risks];
    const evidenceKeys = raw.evidenceKeys.filter((key) => allowedEvidence.get(entry.key)?.has(key));

    if (verdict === 'MODIFY') {
      if (value === null || value.trim().length === 0) {
        verdict = 'REVIEW';
        value = null;
        risks.push('empty_modify');
      } else if (evidenceKeys.length === 0) {
        verdict = 'REVIEW';
        risks.push('no_evidence');
      }
    }
    if (verdict === 'KEEP' || verdict === 'SKIP') value = null;

    normalized.push({
      key: entry.key,
      verdict,
      value,
      evidenceKeys,
      confidence: raw.confidence,
      risks,
    });
  }
  return { suggestions: normalized, warnings };
}

export class LlmGenerationService {
  constructor(private readonly deps: GenerationDeps) {}

  /** 生成任务入口：分批 → 缓存/预算 → 调模型 → 归一 → 写候选。 */
  async generate(
    runId: string,
    input: GenerateInput,
    onProgress?: (update: { phase: string; progress: number; message: string }) => void,
  ): Promise<GenerateResultDto> {
    const { db } = this.deps;
    const config = readLlmConfig(db);
    if (!isLlmConfigured(config)) {
      throw new AppError(409, 'LLM_NOT_CONFIGURED', '请先在设置页填写 base URL、模型与 API Key', {
        baseUrl: config.baseUrl.length > 0,
        model: config.model.length > 0,
        apiKey: config.apiKey !== null,
      });
    }

    const prepared = this.prepareBatches(runId, input, config);
    if (prepared.length === 0) {
      throw new AppError(409, 'NOTHING_TO_WRITEBACK', '没有可生成的差异条目', {
        runId,
        filters: input,
      });
    }

    this.setRunStatus(runId, 'generating');
    const capabilities = new DbCapabilityStore(db);
    const totals = { input: 0, output: 0, cacheHit: 0, cacheMiss: 0, cost: 0 };
    let failed = 0;
    let skippedBudget = 0;
    let cached = 0;
    let unsupportedFormats = 0;
    const lastAttemptRef: { value: LlmFormatAttempt | null } = { value: null };
    let costCurrency: string | null = null;
    let budgetExhausted = false;
    let completed = 0;
    const symbol = currencySymbol(this.rates(config)?.currency ?? config.currency);
    const queue = [...prepared];
    const total = prepared.length;

    const worker = async (): Promise<void> => {
      for (;;) {
        if (budgetExhausted) return;
        const batch = queue.shift();
        if (!batch) return;

        const outcome = await this.executePreparedBatch(
          runId,
          batch,
          config,
          capabilities,
          input.regenerate,
          onProgress,
        );

        if (outcome.budgetDenied) {
          budgetExhausted = true;
          this.skipBatchForBudget(runId, batch);
          skippedBudget += 1 + queue.length;
          for (const remaining of queue.splice(0)) this.skipBatchForBudget(runId, remaining);
          onProgress?.({
            phase: 'budget',
            progress: 1,
            message: `预算上限 ${symbol}${config.roundBudgetUsd.toFixed(2)} 已到，剩余 ${skippedBudget} 批跳过`,
          });
          return;
        }

        if (outcome.usage) {
          this.accumulate(totals, outcome.usage);
          if (outcome.usage.cost !== null) {
            costCurrency = outcome.usage.currency ?? costCurrency;
          }
        }

        if (outcome.split && outcome.split.length > 1) {
          // 截断：父批保留为失败/已替代，子批继续；不把父批计入最终 failed。
          const parentId = outcome.batchId;
          const childKeys = outcome.split.map((child) => child.batchKey);
          if (parentId) {
            this.deps.db.run('UPDATE llm_batches SET superseded_by = ? WHERE id = ?', [
              childKeys.join(','),
              parentId,
            ]);
          }
          queue.unshift(...outcome.split.reverse());
          completed += 1;
          continue;
        }

        if (outcome.failed) failed += 1;
        if (outcome.cached) cached += 1;
        if (outcome.unsupportedFormat) unsupportedFormats += 1;
        if (outcome.attempt) lastAttemptRef.value = outcome.attempt;
        completed += 1;
        onProgress?.({
          phase: 'llm_batch',
          progress: Math.min(1, completed / Math.max(1, total)),
          message: `batch ${batch.batchKey} 完成（${completed}/${total} 批），已花 ${symbol}${this.currentRoundSpend(runId).toFixed(3)}`,
        });
      }
    };

    const workers = Math.max(1, Math.min(config.concurrency, prepared.length));
    await Promise.all(Array.from({ length: workers }, () => worker()));

    this.setRunStatus(runId, 'generated');
    const rates = this.rates(config);
    return {
      batches: total,
      failed,
      skippedBudget,
      cached,
      apiStyle: lastAttemptRef.value?.apiStyle ?? 'none',
      formatMode: lastAttemptRef.value?.formatMode ?? 'none',
      tokens: {
        input: totals.input,
        output: totals.output,
        cacheHit: totals.cacheHit,
        cacheMiss: totals.cacheMiss,
      },
      usd: config.priced ? roundUsd(totals.cost) : null,
      currency: costCurrency ?? rates?.currency ?? (config.pricingMode === 'custom' ? config.currency : null),
      priced: config.priced,
      pricingStatus: config.pricingStatus,
      unknownBatches: config.priced ? 0 : total,
      budgetExceeded: budgetExhausted,
      unsupportedFormats,
    };
  }

  private async executePreparedBatch(
    runId: string,
    batch: PreparedBatch,
    config: LlmRuntimeConfig,
    capabilities: DbCapabilityStore,
    regenerate: boolean,
    onProgress?: (update: { phase: string; progress: number; message: string }) => void,
  ): Promise<{
    batchId: string | null;
    failed: boolean;
    cached: boolean;
    unsupportedFormat: boolean;
    attempt: LlmFormatAttempt | null;
    usage: { input: number; output: number; cacheHit: number; cacheMiss: number; cost: number | null; currency: string | null } | null;
    budgetDenied: boolean;
    split?: PreparedBatch[];
  }> {
    const cacheHit = regenerate ? null : this.lookupCache(batch, config);
    const estimate = cacheHit ? null : this.estimateBatchCost(batch.input, config);
    const reserved = this.createBatchRowForBudget(runId, batch, config, estimate);
    if (!reserved.row) {
      return {
        batchId: null,
        failed: false,
        cached: false,
        unsupportedFormat: false,
        attempt: null,
        usage: null,
        budgetDenied: true,
      };
    }
    const row = reserved.row;
    onProgress?.({
      phase: 'llm_batch',
      progress: 0,
      message: `batch ${batch.batchKey} 开始`,
    });

    if (cacheHit) {
      this.applyBatchResult(runId, batch, row.id, cacheHit.suggestions, {
        cached: true,
        attempt: cacheHit.attempt,
        usage: {
          inputTokens: cacheHit.inputTokens,
          outputTokens: cacheHit.outputTokens,
          cacheHitTokens: cacheHit.cacheHitTokens,
          cacheMissTokens: cacheHit.cacheMissTokens,
          usd: 0,
          currency: cacheHit.currency ?? this.rates(config)?.currency ?? config.currency,
          pricingStatus: config.pricingStatus,
          tokenSource: 'usage',
        },
        request: { cacheKey: cacheHit.attempt },
        response: { suggestions: cacheHit.suggestions, warnings: cacheHit.warnings, cached: true },
      });
      return {
        batchId: row.id,
        failed: false,
        cached: true,
        unsupportedFormat: false,
        attempt: cacheHit.attempt,
        usage: {
          input: cacheHit.inputTokens ?? 0,
          output: cacheHit.outputTokens ?? 0,
          cacheHit: cacheHit.cacheHitTokens ?? 0,
          cacheMiss: cacheHit.cacheMissTokens ?? 0,
          cost: 0,
          currency: cacheHit.currency ?? null,
        },
        budgetDenied: false,
      };
    }

    const provider =
      this.deps.generateProvider?.(config, capabilities) ??
      this.createProvider(config, capabilities, () => row.id);

    try {
      this.setBatchRunning(row.id);
      const result = await provider.generate(batch.input, new AbortController().signal);
      const attempt = { apiStyle: result.apiStyle, formatMode: result.formatMode };
      const allowed = new Map<string, Set<string>>();
      for (const entry of batch.input.entries) {
        allowed.set(entry.key, new Set(entry.evidence.map((ref) => ref.key)));
      }
      const normalized = normalizeBatchResult(batch.input, result.suggestions, allowed);
      this.applyBatchResult(runId, batch, row.id, normalized.suggestions, {
        cached: false,
        attempt,
        usage: {
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
          cacheHitTokens: result.usage.cacheHitTokens,
          cacheMissTokens: result.usage.cacheMissTokens,
          usd: result.usage.usd,
          currency: result.usage.currency,
          pricingStatus: result.usage.pricingStatus,
          tokenSource: result.usage.tokenSource,
        },
        request: result.requestBody ?? batch.input,
        response: { suggestions: normalized.suggestions, warnings: normalized.warnings },
      });
      const usage = this.refreshBatchUsage(row.id);
      this.storeCache(batch, config, attempt, result, normalized);
      return {
        batchId: row.id,
        failed: false,
        cached: false,
        unsupportedFormat: false,
        attempt,
        usage,
        budgetDenied: false,
      };
    } catch (error) {
      const appError = toAppError(error);
      this.failBatch(row.id, appError);
      const usage = this.refreshBatchUsage(row.id);
      if (appError.code === 'LLM_OUTPUT_TRUNCATED' && batch.input.entries.length > 1) {
        const split = this.splitPreparedBatch(batch, config);
        if (split.length > 1) {
          return {
            batchId: row.id,
            failed: false,
            cached: false,
            unsupportedFormat: false,
            attempt: null,
            usage,
            budgetDenied: false,
            split,
          };
        }
      }
      return {
        batchId: row.id,
        failed: true,
        cached: false,
        unsupportedFormat: appError.code === 'LLM_FORMAT_UNSUPPORTED',
        attempt: null,
        usage,
        budgetDenied: false,
      };
    }
  }

  private splitPreparedBatch(batch: PreparedBatch, config: LlmRuntimeConfig): PreparedBatch[] {
    const depth = batch.splitDepth ?? 0;
    if (depth >= MAX_BATCH_SPLIT_DEPTH) return [batch];
    const entries = batch.input.entries;
    if (entries.length <= 1) return [batch];
    const middle = Math.ceil(entries.length / 2);
    return [
      this.childBatch(batch, entries.slice(0, middle), depth + 1, 1, config),
      this.childBatch(batch, entries.slice(middle), depth + 1, 2, config),
    ];
  }

  private childBatch(
    batch: PreparedBatch,
    entries: LlmBatchEntry[],
    depth: number,
    suffix: number,
    config: LlmRuntimeConfig,
  ): PreparedBatch {
    const batchKey = `${batch.batchKey}.${suffix}`;
    const input: LlmBatchInput = {
      ...batch.input,
      batchId: batchKey,
      entries,
      maxOutputTokens: requestMaxTokens(entries.length, config.maxTokens, config.reasoningEffort),
    };
    const cacheKeys = new Map(
      attemptsForProfile(input.formatProfile).map((attempt) => [
        `${attempt.apiStyle}/${attempt.formatMode}`,
        cacheKeyFor(input, attempt),
      ]),
    );
    return {
      batchKey,
      input,
      cacheKeys,
      splitDepth: depth,
      evidenceRefs: new Map(
        entries.map((entry) => [entry.key, batch.evidenceRefs.get(entry.key) ?? []]),
      ),
    };
  }

  private createBatchRowForBudget(
    runId: string,
    batch: PreparedBatch,
    config: LlmRuntimeConfig,
    estimate: number | null,
  ): { row: BatchRow | null } {
    return this.deps.db.transaction(() => {
      if (estimate !== null && config.roundBudgetUsd > 0) {
        const spent = this.currentRoundSpend(runId);
        if (spent + estimate > config.roundBudgetUsd) return { row: null };
      }
      return { row: this.createBatchRow(runId, batch, config, estimate ?? 0) };
    });
  }

  /** 只重跑本轮所有失败批次；后台任务用。 */
  async retryFailed(
    runId: string,
    options: { regenerate: boolean },
    onProgress?: (update: { phase: string; progress: number; message: string }) => void,
  ): Promise<{ attempted: number; succeeded: number; failed: number }> {
    const rows = this.deps.db.all<{ id: string; batch_key: string }>(
      "SELECT id, batch_key FROM llm_batches WHERE run_id = ? AND status IN ('failed','skipped_budget') AND superseded_by IS NULL ORDER BY created_at",
      [runId],
    );
    const config = readLlmConfig(this.deps.db);
    const queue = [...rows];
    let succeeded = 0;
    let failed = 0;
    let completed = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const row = queue.shift();
        if (!row) return;
        onProgress?.({
          phase: 'llm_batch',
          progress: Math.min(1, completed / Math.max(1, rows.length)),
          message: `重跑失败批 ${row.batch_key}（${queue.length + 1} 待跑）`,
        });
        const result = await this.retryBatch(runId, row.id, options);
        completed += 1;
        if (result.failed) failed += 1;
        else succeeded += 1;
        onProgress?.({
          phase: 'llm_batch',
          progress: Math.min(1, completed / Math.max(1, rows.length)),
          message: `重跑失败批 ${row.batch_key} 完成（${completed}/${rows.length}）`,
        });
      }
    };
    const workers = Math.max(1, Math.min(config.concurrency, rows.length));
    await Promise.all(Array.from({ length: workers }, () => worker()));
    return { attempted: rows.length, succeeded, failed };
  }

  private currentRoundSpend(runId: string): number {
    return (
      this.deps.db.get<{ usd: number | null }>(
        'SELECT SUM(COALESCE(cost_amount, usd, 0) + COALESCE(reserved_usd, 0)) AS usd FROM llm_batches WHERE run_id = ?',
        [runId],
      )?.usd ?? 0
    );
  }

  /** 重跑单批：按当前 batchSize/输出预算重切旧输入，旧行保留为已替代。 */
  async retryBatch(
    runId: string,
    batchId: string,
    options: { regenerate: boolean },
    onProgress?: (update: { phase: string; progress: number; message: string }) => void,
  ): Promise<{ batch: LlmBatchDto; failed: boolean }> {
    const { db } = this.deps;
    const config = readLlmConfig(db);
    if (!isLlmConfigured(config)) {
      throw new AppError(409, 'LLM_NOT_CONFIGURED', '请先在设置页填写 base URL、模型与 API Key');
    }
    const row = db.get<BatchRow>('SELECT * FROM llm_batches WHERE id = ? AND run_id = ?', [
      batchId,
      runId,
    ]);
    if (!row) throw new AppError(404, 'BATCH_NOT_FOUND', `批次不存在：${batchId}`);
    const stored = parseJsonColumn<{
      input?: LlmBatchInput;
      evidenceRefs?: Array<[string, EvidenceRef[]]>;
    } | null>(row.request_json, null);
    if (!stored?.input?.entries?.length) {
      throw new AppError(409, 'BATCH_NOT_FOUND', '该批次没有可复用的输入，请重新生成', {
        batchId,
      });
    }

    const storedEvidence = new Map(stored.evidenceRefs ?? []);
    const chunks = chunkForPolicy(stored.input.entries, config.batchSize, config);
    const prepared: PreparedBatch[] = chunks.map((entries, index) => {
      const batchKey = `${row.batch_key}.r${index + 1}`;
      const input: LlmBatchInput = {
        ...stored.input!,
        batchId: batchKey,
        maxOutputTokens: requestMaxTokens(entries.length, config.maxTokens, config.reasoningEffort),
        entries,
      };
      return {
        batchKey,
        input,
        cacheKeys: new Map(
          attemptsForProfile(input.formatProfile).map((attempt) => [
            `${attempt.apiStyle}/${attempt.formatMode}`,
            cacheKeyFor(input, attempt),
          ]),
        ),
        evidenceRefs: new Map(
          entries.map((entry) => [
            entry.key,
            storedEvidence.get(entry.key) ??
              entry.evidence.map((ref) => ({ ...ref, reasons: [] })),
          ]),
        ),
      };
    });

    const capabilities = new DbCapabilityStore(db);
    const queue = [...prepared];
    const children: string[] = [];
    let failed = false;
    let firstBatch: LlmBatchDto | null = null;
    while (queue.length > 0) {
      const batch = queue.shift()!;
      const outcome = await this.executePreparedBatch(
        runId,
        batch,
        config,
        capabilities,
        options.regenerate,
        onProgress,
      );
      if (outcome.batchId) {
        children.push(outcome.batchId);
        db.run('UPDATE llm_batches SET retry_of = ? WHERE id = ?', [row.id, outcome.batchId]);
        if (!firstBatch) firstBatch = this.getBatchDto(outcome.batchId);
      }
      if (outcome.budgetDenied) {
        this.skipBatchForBudget(runId, batch);
        failed = true;
        continue;
      }
      if (outcome.split && outcome.split.length > 1) {
        if (outcome.batchId) {
          db.run('UPDATE llm_batches SET superseded_by = ? WHERE id = ?', [
            outcome.split.map((child) => child.batchKey).join(','),
            outcome.batchId,
          ]);
        }
        queue.unshift(...outcome.split.reverse());
        continue;
      }
      if (outcome.failed) failed = true;
    }

    db.run(
      `UPDATE llm_batches SET superseded_by = ?, finished_at = COALESCE(finished_at, ?)
       WHERE id = ?`,
      [children.join(',') || null, nowIso(), row.id],
    );
    return {
      batch: firstBatch ?? this.getBatchDto(row.id),
      failed,
    };
  }

  listBatches(runId: string, limit = 200): {
    items: LlmBatchDto[];
    total: number;
    summary: {
      batches: number;
      succeeded: number;
      failed: number;
      skippedBudget: number;
      cached: number;
      inputTokens: number;
      outputTokens: number;
      cacheHitTokens: number;
      cacheMissTokens: number;
      usd: number | null;
      currency: string | null;
      priced: boolean;
      pricingStatus: PricingStatus;
      unknownBatches: number;
    };
  } {
    const config = readLlmConfig(this.deps.db);
    const rows = this.deps.db.all<BatchRow>(
      'SELECT * FROM llm_batches WHERE run_id = ? ORDER BY created_at DESC, id DESC LIMIT ?',
      [runId, limit],
    );
    const items = rows.map(toBatchDto);
    const visible = items.filter((item) => !item.supersededBy);
    const withCost = visible.filter((item) => item.costAmount !== null);
    const currency = withCost.find((item) => item.costCurrency !== null)?.costCurrency ?? null;
    const unknownBatches = visible.filter(
      (item) => item.pricingStatus === 'unknown' || item.pricingStatus === 'legacy_unknown',
    ).length;
    const summary = {
      batches: visible.length,
      succeeded: visible.filter((item) => item.status === 'succeeded').length,
      failed: visible.filter((item) => item.status === 'failed').length,
      skippedBudget: visible.filter((item) => item.status === 'skipped_budget').length,
      cached: visible.filter((item) => item.cached).length,
      inputTokens: visible.reduce((sum, item) => sum + (item.inputTokens ?? 0), 0),
      outputTokens: visible.reduce((sum, item) => sum + (item.outputTokens ?? 0), 0),
      cacheHitTokens: visible.reduce((sum, item) => sum + (item.cacheHitTokens ?? 0), 0),
      cacheMissTokens: visible.reduce((sum, item) => sum + (item.cacheMissTokens ?? 0), 0),
      usd: withCost.length > 0 ? withCost.reduce((sum, item) => sum + (item.costAmount ?? 0), 0) : null,
      currency,
      priced: config.priced,
      pricingStatus: config.pricingStatus,
      unknownBatches,
    };
    return { items, total: items.length, summary };
  }

  getBatchDto(batchId: string): LlmBatchDto {
    const row = this.deps.db.get<BatchRow>('SELECT * FROM llm_batches WHERE id = ?', [batchId]);
    if (!row) throw new AppError(404, 'BATCH_NOT_FOUND', `批次不存在：${batchId}`);
    return toBatchDto(row);
  }

  // -------------------------------------------------------------------------

  private prepareBatches(runId: string, input: GenerateInput, config: LlmRuntimeConfig): PreparedBatch[] {
    const { db, glossary } = this.deps;
    const where: string[] = ['run_id = ?', 'queued = 1'];
    const params: Array<string | number> = [runId];
    if (input.category && input.category.length > 0) {
      where.push(`category IN (${input.category.map(() => '?').join(', ')})`);
      params.push(...input.category);
    }
    const rows = db.all<DiffEntryRow>(
      `SELECT key, category, en_value, zh_value, main_value, term_hits_json
       FROM diff_entries WHERE ${where.join(' AND ')}`,
      params,
    );
    if (rows.length === 0) return [];

    const evidenceIndex = buildEvidenceIndex(db, this.deps.config, runId);
    const termsById = new Map<string, GlossaryEntryDto>();
    const groups = new Map<string, DiffEntryRow[]>();
    for (const row of rows) {
      const prefix = prefixOf(row.key);
      if (input.prefixes && input.prefixes.length > 0 && !input.prefixes.includes(prefix)) continue;
      const bucket = groups.get(prefix) ?? [];
      bucket.push(row);
      groups.set(prefix, bucket);
    }

    const batchSize = Math.max(1, input.batchSize ?? config.batchSize);
    const prepared: PreparedBatch[] = [];
    for (const prefix of [...groups.keys()].sort()) {
      const group = groups.get(prefix) ?? [];
      group.sort((a, b) => {
        const rank = (CATEGORY_RANK[a.category] ?? 9) - (CATEGORY_RANK[b.category] ?? 9);
        if (rank !== 0) return rank;
        return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
      });

      const rowsByKey = new Map(group.map((row) => [row.key, row] as const));
      const evidenceByKey = new Map<string, EvidenceRef[]>();
      const entries: LlmBatchEntry[] = group.map((row) => {
        const hits = parseJsonColumn<TermHit[]>(row.term_hits_json, []);
        for (const hit of hits) {
          if (!termsById.has(hit.glossaryId)) {
            try {
              termsById.set(hit.glossaryId, glossary.get(hit.glossaryId));
            } catch {
              // 术语可能刚刚被硬删除；忽略该命中。
            }
          }
        }
        const refs = evidenceFor(evidenceIndex, { key: row.key, en: row.en_value });
        evidenceByKey.set(row.key, refs);
        return {
          key: row.key,
          en: row.en_value ?? '',
          zh: row.zh_value,
          main: row.main_value,
          termHits: [...new Set(hits.map((hit) => hit.en))],
          // 提示词与缓存 key 只看见 key/value；reason 单独随候选落库。
          evidence: refs.map(({ key, value }) => ({ key, value })),
        };
      });

      const chunks = chunkForPolicy(entries, batchSize, config);
      let index = 0;
      for (const chunk of chunks) {
        const termIds = new Set<string>();
        for (const entry of chunk) {
          const row = rowsByKey.get(entry.key);
          if (!row) continue;
          for (const hit of parseJsonColumn<TermHit[]>(row.term_hits_json, [])) {
            termIds.add(hit.glossaryId);
          }
        }
        const terms = [...termIds]
          .map((id) => termsById.get(id))
          .filter((entry): entry is GlossaryEntryDto => entry !== undefined)
          .map(toTerm);
        const batchKey = `${prefix}#${index}`;
        index += 1;
        const batchInput: LlmBatchInput = {
          runId,
          batchId: batchKey,
          model: config.model,
          promptVersion: config.promptVersion,
          glossaryHash: glossary.getMeta().approvedHash,
          formatProfile: config.formatProfile,
          entries: chunk,
          terms,
          maxOutputTokens: requestMaxTokens(chunk.length, config.maxTokens, config.reasoningEffort),
        };
        const cacheKeys = new Map(
          attemptsForProfile(config.formatProfile).map((attempt) => [
            `${attempt.apiStyle}/${attempt.formatMode}`,
            cacheKeyFor(batchInput, attempt),
          ]),
        );
        prepared.push({
          batchKey,
          input: batchInput,
          cacheKeys,
          evidenceRefs: new Map(
            chunk.map((entry) => [entry.key, evidenceByKey.get(entry.key) ?? []]),
          ),
        });
      }
    }
    return prepared;
  }

  private createBatchRow(
    runId: string,
    batch: PreparedBatch,
    config: LlmRuntimeConfig,
    reservedUsd = 0,
  ): BatchRow {
    const id = newId();
    const now = nowIso();
    const firstAttempt = attemptsForProfile(config.formatProfile)[0] ?? {
      apiStyle: 'chat' as const,
      formatMode: 'json_object' as const,
    };
    this.deps.db.run(
      `INSERT INTO llm_batches (
         id, run_id, batch_key, status, model, prompt_version, glossary_hash,
         api_style, format_mode, entry_count, cached, request_json, created_at,
         pricing_status, token_source, retry_of, reserved_usd
       ) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        runId,
        batch.batchKey,
        config.model,
        config.promptVersion,
        batch.input.glossaryHash,
        firstAttempt.apiStyle,
        firstAttempt.formatMode,
        batch.input.entries.length,
        JSON.stringify({
          input: batch.input,
          evidenceRefs: [...batch.evidenceRefs.entries()],
        }),
        now,
        config.pricingStatus,
        null,
        null,
        reservedUsd,
      ],
    );
    return this.deps.db.get<BatchRow>('SELECT * FROM llm_batches WHERE id = ?', [id])!;
  }

  private skipBatchForBudget(runId: string, batch: PreparedBatch): void {
    const now = nowIso();
    this.deps.db.run(
      `INSERT INTO llm_batches (
         id, run_id, batch_key, status, model, prompt_version, glossary_hash,
         api_style, format_mode, entry_count, cached, request_json, created_at, finished_at,
         error_json, pricing_status, token_source, reserved_usd
       ) VALUES (?, ?, ?, 'skipped_budget', ?, ?, ?, 'chat', 'json_object', ?, 0, ?, ?, ?, ?, ?, ?, 0)`,
      [
        newId(),
        runId,
        batch.batchKey,
        batch.input.model,
        batch.input.promptVersion,
        batch.input.glossaryHash,
        batch.input.entries.length,
        JSON.stringify({
          input: batch.input,
          evidenceRefs: [...batch.evidenceRefs.entries()],
        }),
        now,
        now,
        JSON.stringify({ code: 'LLM_BUDGET_EXCEEDED', message: '本轮预算已用尽，批次跳过' }),
        'unknown',
        'legacy',
      ],
    );
  }

  private lookupCache(batch: PreparedBatch, config: LlmRuntimeConfig): CacheHit | null {
    for (const attempt of attemptsForProfile(config.formatProfile)) {
      const cacheKey = batch.cacheKeys.get(`${attempt.apiStyle}/${attempt.formatMode}`);
      if (!cacheKey) continue;
      const row = this.deps.db.get<{
        response_json: string;
        input_tokens: number | null;
        output_tokens: number | null;
        cache_hit_tokens: number | null;
        cache_miss_tokens: number | null;
        usd: number | null;
        currency: string | null;
      }>(
        `SELECT response_json, input_tokens, output_tokens, cache_hit_tokens, cache_miss_tokens, usd, currency
         FROM llm_cache WHERE cache_key = ?`,
        [cacheKey],
      );
      if (!row) continue;
      const payload = parseJsonColumn<{ suggestions?: LlmSuggestion[]; warnings?: string[] }>(
        row.response_json,
        { suggestions: [] },
      );
      this.deps.db.run('UPDATE llm_cache SET last_used_at = ? WHERE cache_key = ?', [
        nowIso(),
        cacheKey,
      ]);
      return {
        suggestions: payload.suggestions ?? [],
        warnings: payload.warnings ?? [],
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        cacheHitTokens: row.cache_hit_tokens,
        cacheMissTokens: row.cache_miss_tokens,
        usd: row.usd,
        currency: row.currency,
        attempt,
      };
    }
    return null;
  }

  private storeCache(
    batch: PreparedBatch,
    config: LlmRuntimeConfig,
    attempt: LlmFormatAttempt,
    result: LlmBatchResult,
    normalized: { suggestions: LlmSuggestion[]; warnings: string[] },
  ): void {
    const cacheKey = batch.cacheKeys.get(`${attempt.apiStyle}/${attempt.formatMode}`);
    if (!cacheKey) return;
    const now = nowIso();
    this.deps.db.run(
      `INSERT INTO llm_cache (
         cache_key, model, prompt_version, glossary_hash, response_json,
         input_tokens, output_tokens, cache_hit_tokens, cache_miss_tokens, usd, currency,
         created_at, last_used_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET
         response_json = excluded.response_json,
         input_tokens = excluded.input_tokens,
         output_tokens = excluded.output_tokens,
         cache_hit_tokens = excluded.cache_hit_tokens,
         cache_miss_tokens = excluded.cache_miss_tokens,
         usd = excluded.usd,
         currency = excluded.currency,
         last_used_at = excluded.last_used_at`,
      [
        cacheKey,
        config.model,
        batch.input.promptVersion,
        batch.input.glossaryHash,
        JSON.stringify({ suggestions: normalized.suggestions, warnings: normalized.warnings }),
        result.usage.inputTokens,
        result.usage.outputTokens,
        result.usage.cacheHitTokens,
        result.usage.cacheMissTokens,
        result.usage.usd,
        result.usage.currency,
        now,
        now,
      ],
    );
  }

  private setBatchRunning(batchId: string): void {
    this.deps.db.run(
      `UPDATE llm_batches SET status = 'running', started_at = ?, error_json = NULL WHERE id = ?`,
      [nowIso(), batchId],
    );
  }

  private applyBatchResult(
    runId: string,
    batch: PreparedBatch,
    batchId: string,
    suggestions: LlmSuggestion[],
    meta: {
      cached: boolean;
      attempt: LlmFormatAttempt;
      usage: {
        inputTokens: number | null;
        outputTokens: number | null;
        cacheHitTokens: number | null;
        cacheMissTokens: number | null;
        usd: number | null;
        currency: string | null;
        pricingStatus?: PricingStatus;
        tokenSource?: TokenSource;
      };
      request: unknown;
      response: unknown;
    },
  ): void {
    const now = nowIso();
    const { db } = this.deps;
    db.transaction(() => {
      for (const suggestion of suggestions) {
        const cited = new Set(suggestion.evidenceKeys);
        const refs = (batch.evidenceRefs.get(suggestion.key) ?? []).map((ref) => ({
          ...ref,
          cited: cited.has(ref.key),
        }));
        db.run(
          `INSERT INTO candidates (
             run_id, key, verdict, value, evidence_json, evidence_refs_json,
             confidence, risks_json, batch_id, model, prompt_version, cached, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(run_id, key) DO UPDATE SET
             verdict = excluded.verdict,
             value = excluded.value,
             evidence_json = excluded.evidence_json,
             evidence_refs_json = excluded.evidence_refs_json,
             confidence = excluded.confidence,
             risks_json = excluded.risks_json,
             batch_id = excluded.batch_id,
             model = excluded.model,
             prompt_version = excluded.prompt_version,
             cached = excluded.cached,
             created_at = excluded.created_at`,
          [
            runId,
            suggestion.key,
            suggestion.verdict as CandidateVerdict,
            suggestion.value,
            JSON.stringify(suggestion.evidenceKeys),
            JSON.stringify(refs),
            suggestion.confidence,
            JSON.stringify(suggestion.risks),
            batchId,
            batch.input.model,
            batch.input.promptVersion,
            meta.cached ? 1 : 0,
            now,
          ],
        );
      }
      db.run(
        `UPDATE llm_batches SET
           status = 'succeeded',
           cached = ?,
           api_style = ?,
           format_mode = ?,
           input_tokens = ?,
           output_tokens = ?,
           cache_hit_tokens = ?,
           cache_miss_tokens = ?,
           usd = ?,
           currency = ?,
           cost_amount = ?,
           cost_currency = ?,
           pricing_status = ?,
           token_source = ?,
           request_json = ?,
           response_json = ?,
           error_json = NULL,
           reserved_usd = 0,
           finished_at = ?
         WHERE id = ?`,
        [
          meta.cached ? 1 : 0,
          meta.attempt.apiStyle,
          meta.attempt.formatMode,
          meta.usage.inputTokens,
          meta.usage.outputTokens,
          meta.usage.cacheHitTokens,
          meta.usage.cacheMissTokens,
          meta.usage.usd,
          meta.usage.currency,
          meta.usage.usd,
          meta.usage.currency,
          meta.usage.pricingStatus ?? 'unknown',
          meta.usage.tokenSource ?? 'usage',
          JSON.stringify({
            input: batch.input,
            evidenceRefs: [...batch.evidenceRefs.entries()],
            request: meta.request,
          }),
          JSON.stringify(meta.response),
          now,
          batchId,
        ],
      );
    });
  }

  private failBatch(batchId: string, error: AppError): void {
    const now = nowIso();
    this.deps.db.run(
      `UPDATE llm_batches SET
         status = 'failed',
         error_json = ?,
         reserved_usd = 0,
         finished_at = ?
       WHERE id = ?`,
      [
        JSON.stringify({ code: error.code, message: error.message, details: error.details ?? null }),
        now,
        batchId,
      ],
    );
  }

  rates(config: LlmRuntimeConfig): PriceRates | null {
    if (config.pricingMode === 'custom') {
      return customPriceFor({
        currency: config.currency,
        cacheMissPerM: config.usdPerMInput,
        outputPerM: config.usdPerMOutput,
      });
    }
    return autoPriceFor(config.model, new Date(), config.baseUrl);
  }

  private estimateBatchCost(input: LlmBatchInput, config: LlmRuntimeConfig): number | null {
    const rates = this.rates(config);
    if (!rates) return null;
    const messages = buildMessages(input, { schemaStrict: true });
    const inputTokens = Math.max(1, Math.ceil((messages.system.length + messages.user.length) / 4));
    const cost =
      (inputTokens * rates.cacheMissPerM +
        (input.maxOutputTokens ?? config.maxTokens) * rates.outputPerM) /
      1_000_000;
    return roundUsd(cost);
  }

  private createProvider(
    config: LlmRuntimeConfig,
    capabilities: DbCapabilityStore,
    batchId: () => string,
  ): LlmProvider {
    return new OpenAiCompatibleProvider({
      baseUrl: config.baseUrl,
      apiKey: config.apiKey ?? '',
      model: config.model,
      temperature: config.temperature,
      maxTokens: config.maxTokens,
      formatProfile: config.formatProfile,
      reasoningEffort: config.reasoningEffort,
      pricing: {
        mode: config.pricingMode,
        currency: config.currency,
        inputPerM: config.usdPerMInput,
        outputPerM: config.usdPerMOutput,
      },
      networkRetries: config.networkRetries,
      jsonRetries: config.jsonRetries,
      timeoutMs: config.timeoutMs,
      capabilities,
      fetchImpl: this.deps.fetchImpl,
      sleep: this.deps.sleep,
      onAttempt: (attempt) => this.recordAttempt(batchId(), attempt),
    });
  }

  private recordAttempt(batchId: string, attempt: LlmAttemptRecord): void {
    if (batchId.length === 0) return;
    const now = nowIso();
    const next =
      this.deps.db.get<{ n: number }>(
        'SELECT COALESCE(MAX(attempt_no), 0) + 1 AS n FROM llm_attempts WHERE batch_id = ?',
        [batchId],
      )?.n ?? 1;
    this.deps.db.transaction(() => {
      this.deps.db.run(
        `INSERT INTO llm_attempts (
           id, batch_id, attempt_no, api_style, format_mode, status, http_status, model,
           request_json, response_text, error_json, input_tokens, output_tokens,
           cache_hit_tokens, cache_miss_tokens, cost, currency, pricing_status, token_source,
           finish_reason, incomplete_reason, started_at, finished_at, duration_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          newId(),
          batchId,
          next,
          attempt.apiStyle,
          attempt.formatMode,
          attempt.status,
          attempt.httpStatus,
          attempt.model,
          JSON.stringify(attempt.requestBody ?? null),
          attempt.responseText === null ? null : attempt.responseText.slice(0, 200_000),
          attempt.error ? JSON.stringify(attempt.error) : null,
          attempt.inputTokens,
          attempt.outputTokens,
          attempt.cacheHitTokens,
          attempt.cacheMissTokens,
          attempt.cost,
          attempt.currency,
          attempt.pricingStatus,
          attempt.tokenSource,
          attempt.finishReason,
          attempt.incompleteReason,
          attempt.startedAt,
          attempt.finishedAt,
          attempt.durationMs,
        ],
      );
      if (attempt.inputTokens !== null) {
        this.deps.db.run(
          `UPDATE llm_batches SET
             input_tokens = COALESCE(input_tokens, 0) + ?,
             output_tokens = COALESCE(output_tokens, 0) + ?,
             cache_hit_tokens = COALESCE(cache_hit_tokens, 0) + ?,
             cache_miss_tokens = COALESCE(cache_miss_tokens, 0) + ?,
             usd = CASE WHEN ? IS NULL THEN usd ELSE COALESCE(usd, 0) + ? END,
             cost_amount = CASE WHEN ? IS NULL THEN cost_amount ELSE COALESCE(cost_amount, 0) + ? END,
             currency = COALESCE(?, currency),
             cost_currency = COALESCE(?, cost_currency),
             pricing_status = CASE WHEN ? = 'unknown' THEN 'unknown' ELSE COALESCE(?, pricing_status) END,
             token_source = ?
           WHERE id = ?`,
          [
            attempt.inputTokens,
            attempt.outputTokens ?? 0,
            attempt.cacheHitTokens ?? 0,
            attempt.cacheMissTokens ?? 0,
            attempt.cost,
            attempt.cost,
            attempt.cost,
            attempt.cost,
            attempt.currency,
            attempt.currency,
            attempt.pricingStatus,
            attempt.pricingStatus,
            attempt.tokenSource,
            batchId,
          ],
        );
      } else if (attempt.currency !== null) {
        this.deps.db.run('UPDATE llm_batches SET currency = COALESCE(?, currency) WHERE id = ?', [
          attempt.currency,
          batchId,
        ]);
      }
      void now;
    });
  }

  batchUsage(batchId: string): {
    input: number;
    output: number;
    cacheHit: number;
    cacheMiss: number;
    cost: number | null;
    currency: string | null;
  } {
    const row = this.deps.db.get<{
      input: number;
      output: number;
      cacheHit: number;
      cacheMiss: number;
      cost: number | null;
      costN: number;
      tokenN: number;
      currency: string | null;
    }>(
      `SELECT
         COALESCE(SUM(input_tokens), 0) AS input,
         COALESCE(SUM(output_tokens), 0) AS output,
         COALESCE(SUM(cache_hit_tokens), 0) AS cacheHit,
         COALESCE(SUM(cache_miss_tokens), 0) AS cacheMiss,
         SUM(cost) AS cost,
         COUNT(cost) AS costN,
         COUNT(input_tokens) AS tokenN,
         (SELECT currency FROM llm_attempts WHERE batch_id = ? AND currency IS NOT NULL
          ORDER BY attempt_no DESC LIMIT 1) AS currency
       FROM llm_attempts WHERE batch_id = ?`,
      [batchId, batchId],
    );
    if (!row || row.tokenN === 0) {
      return { input: 0, output: 0, cacheHit: 0, cacheMiss: 0, cost: null, currency: row?.currency ?? null };
    }
    return {
      input: row.input,
      output: row.output,
      cacheHit: row.cacheHit,
      cacheMiss: row.cacheMiss,
      cost: row.costN > 0 ? roundUsd(row.cost) : null,
      currency: row.currency,
    };
  }

  private refreshBatchUsage(batchId: string): {
    input: number;
    output: number;
    cacheHit: number;
    cacheMiss: number;
    cost: number | null;
    currency: string | null;
  } {
    const usage = this.batchUsage(batchId);
    const empty = usage.input === 0 && usage.cacheHit === 0 && usage.cacheMiss === 0 && usage.output === 0;
    const last = this.deps.db.get<{
      api_style: 'chat' | 'responses';
      format_mode: LlmFormatMode;
      pricing_status: PricingStatus;
      token_source: TokenSource | null;
    }>(
      `SELECT api_style, format_mode, pricing_status, token_source
       FROM llm_attempts WHERE batch_id = ? ORDER BY attempt_no DESC LIMIT 1`,
      [batchId],
    );
    this.deps.db.run(
      `UPDATE llm_batches SET
         input_tokens = ?, output_tokens = ?, cache_hit_tokens = ?, cache_miss_tokens = ?,
         usd = ?, currency = ?, cost_amount = ?, cost_currency = ?,
         pricing_status = COALESCE(?, pricing_status),
         token_source = COALESCE(?, token_source),
         api_style = COALESCE(?, api_style), format_mode = COALESCE(?, format_mode),
         reserved_usd = 0
       WHERE id = ?`,
      [
        empty ? null : usage.input,
        empty ? null : usage.output,
        empty ? null : usage.cacheHit,
        empty ? null : usage.cacheMiss,
        usage.cost,
        usage.currency,
        usage.cost,
        usage.currency,
        last?.pricing_status ?? null,
        last?.token_source ?? null,
        last?.api_style ?? null,
        last?.format_mode ?? null,
        batchId,
      ],
    );
    return usage;
  }

  private accumulate(
    totals: { input: number; output: number; cacheHit: number; cacheMiss: number; cost: number },
    usage: { input: number; output: number; cacheHit: number; cacheMiss: number; cost: number | null },
  ): void {
    totals.input += usage.input;
    totals.output += usage.output;
    totals.cacheHit += usage.cacheHit;
    totals.cacheMiss += usage.cacheMiss;
    totals.cost += usage.cost ?? 0;
  }

  listAttempts(batchId: string, limit = 100): LlmAttemptDto[] {
    return this.deps.db
      .all<{
        id: string;
        batch_id: string;
        attempt_no: number;
        api_style: 'chat' | 'responses';
        format_mode: LlmFormatMode;
        status: LlmAttemptDto['status'];
        http_status: number | null;
        model: string;
        request_json: string;
        response_text: string | null;
        error_json: string | null;
        input_tokens: number | null;
        output_tokens: number | null;
        cache_hit_tokens: number | null;
        cache_miss_tokens: number | null;
        cost: number | null;
        currency: string | null;
        pricing_status: PricingStatus;
        token_source: TokenSource | null;
        finish_reason: string | null;
        incomplete_reason: string | null;
        started_at: string;
        finished_at: string;
        duration_ms: number;
      }>(
        'SELECT * FROM llm_attempts WHERE batch_id = ? ORDER BY attempt_no ASC LIMIT ?',
        [batchId, limit],
      )
      .map((row) => ({
        id: row.id,
        batchId: row.batch_id,
        attemptNo: row.attempt_no,
        apiStyle: row.api_style,
        formatMode: row.format_mode,
        status: row.status,
        httpStatus: row.http_status,
        model: row.model,
        request: parseJsonColumn<unknown>(row.request_json, null),
        responseText: row.response_text,
        error: parseJsonColumn<LlmAttemptDto['error']>(row.error_json, null),
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        cacheHitTokens: row.cache_hit_tokens,
        cacheMissTokens: row.cache_miss_tokens,
        cost: row.cost,
        currency: row.currency,
        pricingStatus: row.pricing_status ?? 'legacy_unknown',
        tokenSource: row.token_source ?? 'legacy',
        finishReason: row.finish_reason,
        incompleteReason: row.incomplete_reason,
        truncated:
          row.finish_reason === 'length' || row.incomplete_reason === 'max_output_tokens',
        startedAt: row.started_at,
        finishedAt: row.finished_at,
        durationMs: row.duration_ms,
      }));
  }

  private setRunStatus(runId: string, status: 'generating' | 'generated'): void {
    this.deps.db.run('UPDATE runs SET status = ?, updated_at = ? WHERE id = ?', [
      status,
      nowIso(),
      runId,
    ]);
  }
}

function chunkBySize(entries: LlmBatchEntry[], batchSize: number): LlmBatchEntry[][] {
  const chunks: LlmBatchEntry[][] = [];
  for (let index = 0; index < entries.length; index += batchSize) {
    chunks.push(entries.slice(index, index + batchSize));
  }
  return chunks;
}

function chunkForPolicy(
  entries: LlmBatchEntry[],
  batchSize: number,
  config: LlmRuntimeConfig,
): LlmBatchEntry[][] {
  return chunkBySize(entries, batchSize).flatMap((chunk) =>
    splitForBudget(chunk, config.reasoningEffort, 0),
  );
}

function splitForBudget(
  entries: LlmBatchEntry[],
  reasoning: ReasoningEffort,
  depth: number,
): LlmBatchEntry[][] {
  if (entries.length <= 1) return [entries];
  const rawRequired = entries.length * OUTPUT_TOKENS_PER_ENTRY + reasoningReserve(reasoning);
  const promptChars = JSON.stringify({ entries }).length;
  const overLimit = rawRequired > MAX_REQUEST_OUTPUT_TOKENS;
  if (!overLimit && promptChars <= MAX_PROMPT_CHARS) return [entries];
  if (depth >= MAX_BATCH_SPLIT_DEPTH) return [entries];
  const middle = Math.ceil(entries.length / 2);
  return [
    ...splitForBudget(entries.slice(0, middle), reasoning, depth + 1),
    ...splitForBudget(entries.slice(middle), reasoning, depth + 1),
  ];
}

function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  return new AppError(502, 'LLM_UPSTREAM_ERROR', error instanceof Error ? error.message : String(error), {
    phase: 'llm',
  });
}

export { userPromptChars };
