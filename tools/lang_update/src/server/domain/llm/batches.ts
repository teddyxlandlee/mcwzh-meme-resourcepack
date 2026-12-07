import type {
  CandidateVerdict,
  GenerateResultDto,
  GlossaryEntryDto,
  LlmBatchDto,
  TermHit,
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
import { evidenceFor, buildEvidenceIndex, type EvidenceIndex } from './evidence';
import { estimateBatchUsd, roundUsd } from './cost';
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
  LlmBatchEntry,
  LlmBatchInput,
  LlmBatchResult,
  LlmBatchTerm,
  LlmFormatAttempt,
  LlmFormatMode,
  LlmProvider,
  LlmSuggestion,
} from './provider';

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
  usd: number | null;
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
}

interface PreparedBatch {
  batchKey: string;
  input: LlmBatchInput;
  cacheKeys: Map<string, string>;
}

interface CacheHit {
  suggestions: LlmSuggestion[];
  warnings: string[];
  inputTokens: number | null;
  outputTokens: number | null;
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
    usd: row.usd,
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
    const provider =
      this.deps.generateProvider?.(config, capabilities) ??
      new OpenAiCompatibleProvider({
        baseUrl: config.baseUrl,
        apiKey: config.apiKey ?? '',
        model: config.model,
        temperature: config.temperature,
        maxTokens: config.maxTokens,
        formatProfile: config.formatProfile,
        usdPerMInput: config.usdPerMInput,
        usdPerMOutput: config.usdPerMOutput,
        timeoutMs: config.timeoutMs,
        capabilities,
        fetchImpl: this.deps.fetchImpl,
      });

    const roundStartSpend = this.currentRoundSpend(runId);
    let spent = roundStartSpend;
    let budgetExceeded = false;
    let failed = 0;
    let skippedBudget = 0;
    let cached = 0;
    let unsupportedFormats = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let lastAttempt: LlmFormatAttempt | null = null;

    for (let index = 0; index < prepared.length; index += 1) {
      const batch = prepared[index]!;
      const fraction = (index + 1) / prepared.length;
      const cacheHit = input.regenerate ? null : this.lookupCache(batch, config);
      if (!cacheHit && config.priced && config.roundBudgetUsd > 0) {
        const messages = buildMessages(batch.input, { schemaStrict: true });
        const estimate = estimateBatchUsd(
          messages.system.length + messages.user.length,
          config.maxTokens,
          config.usdPerMInput,
          config.usdPerMOutput,
        );
        if (estimate.usd !== null && spent + estimate.usd > config.roundBudgetUsd) {
          const remaining = prepared.slice(index);
          for (const row of remaining) this.skipBatchForBudget(runId, row);
          skippedBudget = remaining.length;
          budgetExceeded = true;
          onProgress?.({
            phase: 'budget',
            progress: fraction,
            message: `预算上限 $${config.roundBudgetUsd.toFixed(2)} 已到，剩余 ${remaining.length} 批跳过`,
          });
          break;
        }
      }

      const batchRow = this.createBatchRow(runId, batch, config);
      onProgress?.({
        phase: 'llm_batch',
        progress: ((index + 0.1) / prepared.length),
        message: `batch ${batch.batchKey} 开始（${index + 1}/${prepared.length} 批），已花 $${spent.toFixed(3)}`,
      });

      if (cacheHit) {
        cached += 1;
        lastAttempt = cacheHit.attempt;
        this.applyBatchResult(runId, batch, batchRow.id, cacheHit.suggestions, {
          cached: true,
          attempt: cacheHit.attempt,
          usage: { inputTokens: cacheHit.inputTokens, outputTokens: cacheHit.outputTokens, usd: 0 },
          request: { cacheKey: cacheHit.attempt },
          response: { suggestions: cacheHit.suggestions, warnings: cacheHit.warnings, cached: true },
        });
      } else {
        try {
          const result = await provider.generate(batch.input, new AbortController().signal);
          lastAttempt = { apiStyle: result.apiStyle, formatMode: result.formatMode };
          const allowed = new Map<string, Set<string>>();
          for (const entry of batch.input.entries) {
            allowed.set(entry.key, new Set(entry.evidence.map((ref) => ref.key)));
          }
          const normalized = normalizeBatchResult(batch.input, result.suggestions, allowed);
          this.applyBatchResult(runId, batch, batchRow.id, normalized.suggestions, {
            cached: false,
            attempt: lastAttempt,
            usage: result.usage,
            request: result.requestBody ?? batch.input,
            response: { suggestions: normalized.suggestions, warnings: normalized.warnings },
          });
          this.storeCache(batch, config, lastAttempt, result, normalized);
          inputTokens += result.usage.inputTokens;
          outputTokens += result.usage.outputTokens;
          spent += result.usage.usd ?? 0;
        } catch (error) {
          const appError = toAppError(error);
          if (appError.code === 'LLM_FORMAT_UNSUPPORTED') unsupportedFormats += 1;
          failed += 1;
          this.failBatch(batchRow.id, appError);
        }
      }
      onProgress?.({
        phase: 'llm_batch',
        progress: fraction,
        message: `batch ${batch.batchKey} 完成（${index + 1}/${prepared.length} 批），已花 $${spent.toFixed(3)}`,
      });
    }

    this.setRunStatus(runId, 'generated');
    return {
      batches: prepared.length,
      failed,
      skippedBudget,
      cached,
      apiStyle: lastAttempt?.apiStyle ?? 'none',
      formatMode: lastAttempt?.formatMode ?? 'none',
      tokens: { input: inputTokens, output: outputTokens },
      usd: roundUsd(spent - roundStartSpend) ?? 0,
      budgetExceeded,
      unsupportedFormats,
    };
  }

  private currentRoundSpend(runId: string): number {
    return (
      this.deps.db.get<{ usd: number | null }>(
        'SELECT SUM(usd) AS usd FROM llm_batches WHERE run_id = ?',
        [runId],
      )?.usd ?? 0
    );
  }

  /** 重跑单批：从 llm_batches.request_json 恢复批次输入，成功后覆盖候选。 */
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
    const stored = parseJsonColumn<{ input?: LlmBatchInput } | null>(row.request_json, null);
    if (!stored?.input) {
      throw new AppError(409, 'BATCH_NOT_FOUND', '该批次没有可复用的输入，请重新生成', {
        batchId,
      });
    }
    const batch: PreparedBatch = {
      batchKey: row.batch_key,
      input: stored!.input,
      cacheKeys: new Map(
        attemptsForProfile(stored!.input!.formatProfile).map((attempt) => [
          `${attempt.apiStyle}/${attempt.formatMode}`,
          cacheKeyFor(stored!.input!, attempt),
        ]),
      ),
    };
    const capabilities = new DbCapabilityStore(db);
    const provider =
      this.deps.generateProvider?.(config, capabilities) ??
      new OpenAiCompatibleProvider({
        baseUrl: config.baseUrl,
        apiKey: config.apiKey ?? '',
        model: config.model,
        temperature: config.temperature,
        maxTokens: config.maxTokens,
        formatProfile: config.formatProfile,
        usdPerMInput: config.usdPerMInput,
        usdPerMOutput: config.usdPerMOutput,
        timeoutMs: config.timeoutMs,
        capabilities,
        fetchImpl: this.deps.fetchImpl,
      });

    this.setBatchRunning(row.id);
    const cacheHit = options.regenerate ? null : this.lookupCache(batch, config);
    if (cacheHit) {
      this.applyBatchResult(runId, batch, row.id, cacheHit.suggestions, {
        cached: true,
        attempt: cacheHit.attempt,
        usage: { inputTokens: cacheHit.inputTokens, outputTokens: cacheHit.outputTokens, usd: 0 },
        request: { cacheKey: cacheHit.attempt },
        response: { suggestions: cacheHit.suggestions, warnings: cacheHit.warnings, cached: true },
      });
      onProgress?.({ phase: 'llm_batch', progress: 1, message: `batch ${batch.batchKey} 命中缓存` });
      return { batch: this.getBatchDto(row.id), failed: false };
    }

    try {
      const result = await provider.generate(batch.input, new AbortController().signal);
      const allowed = new Map<string, Set<string>>();
      for (const entry of batch.input.entries) {
        allowed.set(entry.key, new Set(entry.evidence.map((ref) => ref.key)));
      }
      const normalized = normalizeBatchResult(batch.input, result.suggestions, allowed);
      this.applyBatchResult(runId, batch, row.id, normalized.suggestions, {
        cached: false,
        attempt: { apiStyle: result.apiStyle, formatMode: result.formatMode },
        usage: result.usage,
        request: result.requestBody ?? batch.input,
        response: { suggestions: normalized.suggestions, warnings: normalized.warnings },
      });
      this.storeCache(batch, config, { apiStyle: result.apiStyle, formatMode: result.formatMode }, result, normalized);
      onProgress?.({ phase: 'llm_batch', progress: 1, message: `batch ${batch.batchKey} 已重跑` });
      return { batch: this.getBatchDto(row.id), failed: false };
    } catch (error) {
      this.failBatch(row.id, toAppError(error));
      return { batch: this.getBatchDto(row.id), failed: true };
    }
  }

  listBatches(runId: string, limit = 200): { items: LlmBatchDto[]; summary: Record<string, number | boolean> } {
    const rows = this.deps.db.all<BatchRow>(
      'SELECT * FROM llm_batches WHERE run_id = ? ORDER BY created_at ASC LIMIT ?',
      [runId, limit],
    );
    const items = rows.map(toBatchDto);
    const summary = {
      batches: items.length,
      succeeded: items.filter((item) => item.status === 'succeeded').length,
      failed: items.filter((item) => item.status === 'failed').length,
      skippedBudget: items.filter((item) => item.status === 'skipped_budget').length,
      cached: items.filter((item) => item.cached).length,
      inputTokens: items.reduce((sum, item) => sum + (item.inputTokens ?? 0), 0),
      outputTokens: items.reduce((sum, item) => sum + (item.outputTokens ?? 0), 0),
      usd: items.reduce((sum, item) => sum + (item.usd ?? 0), 0),
      priced: readLlmConfig(this.deps.db).priced,
    };
    return { items, summary };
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
        return {
          key: row.key,
          en: row.en_value ?? '',
          zh: row.zh_value,
          main: row.main_value,
          termHits: [...new Set(hits.map((hit) => hit.en))],
          evidence: evidenceFor(evidenceIndex, { key: row.key, en: row.en_value }),
        };
      });

      const chunks = splitByPromptSize(entries);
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
        };
        const cacheKeys = new Map(
          attemptsForProfile(config.formatProfile).map((attempt) => [
            `${attempt.apiStyle}/${attempt.formatMode}`,
            cacheKeyFor(batchInput, attempt),
          ]),
        );
        prepared.push({ batchKey, input: batchInput, cacheKeys });
      }
    }
    return prepared;
  }

  private createBatchRow(runId: string, batch: PreparedBatch, config: LlmRuntimeConfig): BatchRow {
    const id = newId();
    const now = nowIso();
    const firstAttempt = attemptsForProfile(config.formatProfile)[0] ?? {
      apiStyle: 'chat' as const,
      formatMode: 'json_object' as const,
    };
    this.deps.db.run(
      `INSERT INTO llm_batches (
         id, run_id, batch_key, status, model, prompt_version, glossary_hash,
         api_style, format_mode, entry_count, cached, request_json, created_at
       ) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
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
        JSON.stringify({ input: batch.input }),
        now,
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
         error_json
       ) VALUES (?, ?, ?, 'skipped_budget', ?, ?, ?, 'chat', 'json_object', ?, 0, ?, ?, ?, ?)`,
      [
        newId(),
        runId,
        batch.batchKey,
        batch.input.model,
        batch.input.promptVersion,
        batch.input.glossaryHash,
        batch.input.entries.length,
        JSON.stringify({ input: batch.input }),
        now,
        now,
        JSON.stringify({ code: 'LLM_BUDGET_EXCEEDED', message: '本轮预算已用尽，批次跳过' }),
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
      }>('SELECT response_json, input_tokens, output_tokens FROM llm_cache WHERE cache_key = ?', [
        cacheKey,
      ]);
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
         input_tokens, output_tokens, usd, created_at, last_used_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET
         response_json = excluded.response_json,
         input_tokens = excluded.input_tokens,
         output_tokens = excluded.output_tokens,
         usd = excluded.usd,
         last_used_at = excluded.last_used_at`,
      [
        cacheKey,
        config.model,
        batch.input.promptVersion,
        batch.input.glossaryHash,
        JSON.stringify({ suggestions: normalized.suggestions, warnings: normalized.warnings }),
        result.usage.inputTokens,
        result.usage.outputTokens,
        result.usage.usd,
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
      usage: { inputTokens: number | null; outputTokens: number | null; usd: number | null };
      request: unknown;
      response: unknown;
    },
  ): void {
    const now = nowIso();
    const { db } = this.deps;
    db.transaction(() => {
      for (const suggestion of suggestions) {
        db.run(
          `INSERT INTO candidates (
             run_id, key, verdict, value, evidence_json, confidence, risks_json,
             batch_id, model, prompt_version, cached, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(run_id, key) DO UPDATE SET
             verdict = excluded.verdict,
             value = excluded.value,
             evidence_json = excluded.evidence_json,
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
           usd = ?,
           request_json = ?,
           response_json = ?,
           error_json = NULL,
           finished_at = ?
         WHERE id = ?`,
        [
          meta.cached ? 1 : 0,
          meta.attempt.apiStyle,
          meta.attempt.formatMode,
          meta.usage.inputTokens,
          meta.usage.outputTokens,
          meta.usage.usd,
          JSON.stringify({ input: batch.input, request: meta.request }),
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
         finished_at = ?
       WHERE id = ?`,
      [
        JSON.stringify({ code: error.code, message: error.message, details: error.details ?? null }),
        now,
        batchId,
      ],
    );
  }

  private setRunStatus(runId: string, status: 'generating' | 'generated'): void {
    this.deps.db.run('UPDATE runs SET status = ?, updated_at = ? WHERE id = ?', [
      status,
      nowIso(),
      runId,
    ]);
  }
}

function splitByPromptSize(entries: LlmBatchEntry[]): LlmBatchEntry[][] {
  const probe = JSON.stringify({ entries });
  if (probe.length <= MAX_PROMPT_CHARS || entries.length <= 1) return [entries];
  const middle = Math.ceil(entries.length / 2);
  return [
    ...splitByPromptSize(entries.slice(0, middle)),
    ...splitByPromptSize(entries.slice(middle)),
  ];
}

function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  return new AppError(502, 'LLM_UPSTREAM_ERROR', error instanceof Error ? error.message : String(error), {
    phase: 'llm',
  });
}

export { userPromptChars };
