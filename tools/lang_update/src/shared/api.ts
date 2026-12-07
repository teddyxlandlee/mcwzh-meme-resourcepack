import { z } from 'zod';
import { CANDIDATE_VERDICTS, CATEGORIES, DECISION_VERDICTS, LAYERS, VALIDATION_STATUSES } from './domain';

/** 请求侧共享 schema（响应 DTO 见 domain.ts）。 */

export const createRunSchema = z.object({
  versionId: z.string().trim().min(1).max(64),
});

export const fetchRunSchema = z.object({
  refresh: z.boolean().default(false),
});

export const refreshManifestSchema = z.object({}).default({});

export const createBaselineSchema = z.object({
  versionId: z.string().trim().min(1).max(64),
  note: z.string().trim().max(1000).nullable().optional(),
});

export const listVersionsQuerySchema = z.object({
  query: z.string().trim().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});

export const listRunsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const categoriesSchema = z
  .string()
  .transform((raw) =>
    raw
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0),
  )
  .pipe(z.array(z.enum(CATEGORIES)).min(1));

export const queueQuerySchema = z.object({
  category: categoriesSchema.optional(),
  term: z.enum(['none', 'hit', 'violation', 'untranslated']).optional(),
  verdict: z
    .string()
    .transform((raw) =>
      raw
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.length > 0),
    )
    .pipe(z.array(z.enum([...DECISION_VERDICTS, 'pending'] as const)).min(1))
    .optional(),
  validation: z.enum(['error', 'warn', 'ok', 'pending', 'skipped']).optional(),
  candidate: z.enum(CANDIDATE_VERDICTS).optional(),
  q: z.string().trim().max(200).optional(),
  qField: z
    .enum(['all', 'key', 'en', 'zh', 'candidate', 'decision', 'value'])
    .optional(),
  sort: z.enum(['category', 'key', 'term', 'decision']).default('category'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

export type QueueQuery = z.infer<typeof queueQuerySchema>;

export const updateSettingsSchema = z
  .object({
    actorName: z.string().trim().min(1).max(64).optional(),
    llm: z
      .object({
        baseUrl: z.string().trim().max(500).optional(),
        model: z.string().trim().max(200).optional(),
        apiKey: z.string().trim().max(500).optional(),
        clearApiKey: z.boolean().optional(),
        temperature: z.number().min(0).max(2).optional(),
        maxTokens: z.number().int().min(16).max(32768).optional(),
        batchSize: z.number().int().min(1).max(200).optional(),
        concurrency: z.number().int().min(1).max(4).optional(),
        roundBudgetUsd: z.number().min(0).max(1000).optional(),
        usdPerMInput: z.number().min(0).max(10000).optional(),
        usdPerMOutput: z.number().min(0).max(10000).optional(),
        pricingMode: z.enum(['auto', 'custom']).optional(),
        currency: z.enum(['CNY', 'USD']).optional(),
        promptVersion: z.string().trim().min(1).max(64).optional(),
        formatProfile: z.enum(['auto', 'responses', 'chat', 'object']).optional(),
        reasoningEffort: z.enum(['off', 'low', 'high', 'max']).optional(),
        /** @deprecated 兼容 M2；服务端映射 disabled→off、enabled→high、auto→off。 */
        thinking: z.enum(['auto', 'enabled', 'disabled']).optional(),
        timeoutMs: z.number().int().min(1000).max(600000).optional(),
        networkRetries: z.number().int().min(0).max(10).optional(),
        jsonRetries: z.number().int().min(0).max(10).optional(),
      })
      .optional(),
    validation: z
      .object({
        maxLengthRatio: z.number().min(0.1).max(20).optional(),
        minLengthRatio: z.number().min(0).max(10).optional(),
        maxChars: z.number().int().min(10).max(2000).optional(),
      })
      .optional(),
    safeWordsFile: z.string().trim().max(500).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: '至少提供一个设置项' });

export type UpdateSettingsInput = z.infer<typeof updateSettingsSchema>;

export const jobIdParamsSchema = z.object({
  id: z.string().trim().min(1),
});

// ---------------------------------------------------------------------------
// 里程碑 2
// ---------------------------------------------------------------------------

export const generateSchema = z.object({
  category: categoriesSchema.optional(),
  prefixes: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
  batchSize: z.number().int().min(1).max(200).optional(),
  regenerate: z.boolean().default(false),
});

export type GenerateInput = z.infer<typeof generateSchema>;

export const batchRetrySchema = z.object({
  regenerate: z.boolean().default(false),
});

export const decisionSchema = z.object({
  verdict: z.enum(DECISION_VERDICTS),
  value: z.string().max(4000).optional(),
  /** 单键覆盖层；省略/null/空串 = 不显式覆盖。 */
  sfwValue: z.string().max(4000).nullable().optional(),
  sfcValue: z.string().max(4000).nullable().optional(),
  note: z.string().trim().max(2000).nullable().optional(),
  expectedRevision: z.number().int().positive().optional(),
});

export type DecisionInput = z.infer<typeof decisionSchema>;

export const reworkSchema = z.object({
  note: z.string().trim().max(2000).nullable().optional(),
});

export const applyTermSchema = z.object({
  glossaryId: z.string().trim().min(1).max(64).optional(),
});

export const bulkAcceptSchema = z.object({
  filter: queueQuerySchema.omit({ page: true, pageSize: true }),
  maxCount: z.number().int().min(1).max(500).default(200),
  note: z.string().trim().max(2000).nullable().optional(),
  confirm: z.literal(true),
});

export type BulkAcceptInput = z.infer<typeof bulkAcceptSchema>;

export const validationListQuerySchema = z.object({
  status: z.enum(['error', 'warn', 'ok', 'pending', 'skipped']).optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

export const writebackApplySchema = z.object({
  writebackId: z.string().trim().min(1),
  confirm: z.literal(true),
  /**
   * 临时逃生阀：人工确认后忽略 `VALIDATION_ERRORS` 阻断。
   * 只放行校验 error，不放行待办、修正冲突等其他阻断；会在写回警告、报告和审计日志里留痕。
   */
  ignoreValidationErrors: z.boolean().default(false),
});

export const writebackRollbackSchema = z.object({
  writebackId: z.string().trim().min(1),
  confirm: z.literal(true),
});

export const reportQuerySchema = z.object({
  format: z.enum(['md', 'json']).default('md'),
});

export const legacySearchQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  layer: z.enum(LAYERS).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

export type LegacySearchQuery = z.infer<typeof legacySearchQuerySchema>;

/** 按精确 key 批量查当前已发布三层值（旁证展开用）。 */
export const publishedLookupQuerySchema = z.object({
  keys: z
    .string()
    .trim()
    .min(1)
    .max(8000)
    .transform((raw) =>
      raw
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.length > 0),
    )
    .pipe(z.array(z.string().min(1).max(500)).min(1).max(50)),
});

export const legacyCreateSchema = z.object({
  layer: z.enum(LAYERS),
  key: z.string().trim().min(1).max(500),
  afterValue: z.string().max(4000),
  note: z.string().trim().max(2000).nullable().optional(),
});

export type LegacyCreateInput = z.infer<typeof legacyCreateSchema>;

export const legacyUpdateSchema = z.object({
  afterValue: z.string().max(4000).optional(),
  note: z.string().trim().max(2000).nullable().optional(),
});

export type LegacyUpdateInput = z.infer<typeof legacyUpdateSchema>;

const safeWordTarget = z.string().max(2000).nullable().optional();

export const safeWordCreateSchema = z.object({
  from: z.string().trim().min(1).max(500),
  sfw: safeWordTarget,
  sfc: safeWordTarget,
  note: z.string().trim().max(2000).nullable().optional(),
});

export const safeWordUpdateSchema = safeWordCreateSchema.extend({
  originalFrom: z.string().trim().min(1).max(500),
});

export const safeWordDeleteSchema = z.object({
  from: z.string().trim().min(1).max(500),
  note: z.string().trim().max(2000).nullable().optional(),
});

export const safeWordRevisionQuerySchema = z.object({
  from: z.string().trim().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const safeWordModeSchema = z.object({
  orderMode: z.enum(['auto', 'manual']),
  note: z.string().trim().max(2000).nullable().optional(),
});

export type SafeWordModeInput = z.infer<typeof safeWordModeSchema>;

export const safeWordReorderSchema = z.object({
  froms: z.array(z.string().trim().min(1).max(500)).max(2000),
  note: z.string().trim().max(2000).nullable().optional(),
});

export type SafeWordReorderInput = z.infer<typeof safeWordReorderSchema>;

export const safeWordOrderRevisionQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export type SafeWordRevisionQuery = z.infer<typeof safeWordRevisionQuerySchema>;

export const buildSchema = z.object({
  target: z.literal('preset-all').default('preset-all'),
  confirm: z.literal(true),
});

export const llmTestSchema = z.object({
  baseUrl: z.string().trim().max(500).optional(),
  model: z.string().trim().max(200).optional(),
  apiKey: z.string().trim().max(500).optional(),
});

export const glossaryImpactQuerySchema = z.object({
  runId: z.string().trim().min(1).max(64).optional(),
});

export const capabilitiesClearQuerySchema = z.object({
  endpoint: z.string().trim().max(500).optional(),
  model: z.string().trim().max(200).optional(),
});

export const decisionHistoryQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const validationSummaryQuerySchema = z.object({
  runId: z.string().trim().min(1).max(64).optional(),
});

export const batchListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

export const candidateListQuerySchema = z.object({
  verdict: z.enum(CANDIDATE_VERDICTS).optional(),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});
