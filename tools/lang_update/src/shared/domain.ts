/**
 * 共享领域类型：服务端与前端共用，只包含类型与常量，不引入 Node API。
 */

export const CATEGORIES = ['new', 'changed_zh', 'changed_en', 'removed', 'en_only'] as const;
export type Category = (typeof CATEGORIES)[number];

export const SEVERITIES = ['error', 'warn', 'info'] as const;
export type Severity = (typeof SEVERITIES)[number];

export const GLOSSARY_STATUSES = ['draft', 'approved', 'deprecated'] as const;
export type GlossaryStatus = (typeof GLOSSARY_STATUSES)[number];

export const TERM_STATUSES = ['none', 'hit_untranslated', 'ok', 'violation'] as const;
export type TermStatus = (typeof TERM_STATUSES)[number];

export const LAYERS = ['main', 'sfw', 'sfc'] as const;
export type Layer = (typeof LAYERS)[number];

export type RunStatus =
  | 'created'
  | 'fetching'
  | 'fetched'
  | 'diffing'
  | 'diffed'
  | 'generating'
  | 'generated'
  | 'reviewing'
  | 'validating'
  | 'validated'
  | 'applied'
  | 'audited'
  | 'built'
  | 'rolled_back'
  | 'failed';

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled';

export type JobType =
  | 'fetch_run'
  | 'diff_run'
  | 'archive_baseline'
  | 'generate_run'
  | 'validate_run'
  | 'build_run';

export interface CategoryStats {
  new: number;
  en_only: number;
  changed_zh: number | null;
  changed_en: number | null;
  removed: number | null;
  unchanged: number | null;
}

export interface RunStats {
  categories: CategoryStats;
  unknownCategories: Category[];
  baselineMissing: boolean;
  extras: { publishedOnlyKeys: number };
}

export interface TermHit {
  glossaryId: string;
  en: string;
  matchedText: string;
  source: 'en' | 'alias';
  start: number;
  end: number;
  severity: Severity;
  expected: Record<Layer, string>;
  checks: Record<Layer, 'ok' | 'violation' | 'no_value'>;
}

export interface QueueItem {
  key: string;
  category: Category;
  queued: boolean;
  en: string | null;
  zh: string | null;
  baselineEn: string | null;
  baselineZh: string | null;
  values: { main: string | null; sfw: string | null; sfc: string | null };
  flags: string[];
  term: { status: TermStatus; hits: TermHit[] };
}

export interface GlossaryEntryDto {
  id: string;
  en: string;
  aliases: string[];
  zhCn: string | null;
  zhMeme: string;
  sfw: string | null;
  sfc: string | null;
  notes: string | null;
  severity: Severity;
  status: GlossaryStatus;
  matchMode: string;
  revision: number;
  createdAt: string;
  createdBy: string | null;
  updatedAt: string;
  updatedBy: string | null;
  approvedAt: string | null;
  approvedBy: string | null;
}

export interface GlossaryMetaDto {
  revision: number;
  approvedHash: string;
  updatedAt: string;
}

export interface GlossaryRevisionDto {
  id: number;
  glossaryId: string;
  revision: number;
  action: string;
  before: unknown;
  after: unknown;
  actor: string | null;
  note: string | null;
  createdAt: string;
}

export interface RunLayerDto {
  layer: Layer;
  path: string;
  sha1: string;
  entryCount: number;
  loadedAt: string;
}

export interface BaselineRefDto {
  versionId: string;
  releaseTime: string;
  archivedAt: string;
  note: string | null;
}

export interface BaselineDto extends BaselineRefDto {
  archivedBy: string | null;
  enUsSha1: string;
  zhCnSha1: string;
  entryCounts: { enUs: number; zhCn: number };
}

export interface RunSummaryDto {
  id: string;
  versionId: string;
  versionType: string | null;
  status: RunStatus;
  baselineVersionId: string | null;
  stats: RunStats | null;
  createdAt: string;
  updatedAt: string;
  fetchedAt: string | null;
  diffedAt: string | null;
}

export interface RunDetailDto extends RunSummaryDto {
  version: { id: string; type: string; releaseTime: string };
  baseline: BaselineRefDto | null;
  layers: RunLayerDto[];
  glossary: GlossaryMetaDto;
  error: { code: string; message: string; phase?: string } | null;
}

export interface JobDto {
  id: string;
  type: JobType;
  runId: string | null;
  status: JobStatus;
  phase: string | null;
  progress: number;
  message: string | null;
  payload: Record<string, unknown>;
  result: unknown;
  error: { code: string; message: string; details?: unknown } | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface VersionSummaryDto {
  id: string;
  type: string;
  releaseTime: string;
  time: string;
  sha1: string;
}

export interface VersionArtifactDto {
  kind: 'version_meta' | 'en_us' | 'zh_cn' | 'asset_index';
  sha1: string;
  size: number;
  fetchedAt: string;
}

export interface VersionDetailDto {
  id: string;
  type: string;
  releaseTime: string;
  time: string;
  manifestSha1: string;
  fetched: boolean;
  client: { sha1: string; size: number } | null;
  assetIndex: { id: string; sha1: string; size: number } | null;
  artifacts: VersionArtifactDto[];
  isBaseline: boolean;
}

export interface QueueCounts {
  byCategory: Record<string, number>;
  byTermStatus: Record<string, number>;
  byDecision: Record<string, number>;
  byValidation: Record<string, number>;
  byCandidate: Record<string, number>;
}

export interface QueueResponse {
  total: number;
  page: number;
  pageSize: number;
  counts: QueueCounts;
  items: ReviewEntryDto[];
}

export interface PreviewHit {
  glossaryId: string;
  en: string;
  matchedText: string;
  source: 'en' | 'alias';
  start: number;
  end: number;
  severity: Severity;
  expected: Record<Layer, string>;
}

export interface TermMatchPreviewResponse {
  hits: PreviewHit[];
  glossary: GlossaryMetaDto;
}

export interface HealthDto {
  ok: boolean;
  time: string;
  node: string;
  milestone: 'm2';
  db: 'ok' | 'error';
  repo: {
    root: string;
    files: { main: boolean; sfw: boolean; sfc: boolean };
    missing: string[];
  };
  dataDir: string;
  dbPath: string;
  glossaryFile: 'ok' | 'stale' | 'missing';
}

export interface CapabilitiesDto {
  milestone: 'm2';
  matchers: string[];
  features: {
    manifest: 'ok';
    fetch: 'ok';
    diff: 'ok';
    baselines: 'ok';
    glossary: 'ok';
    reviewQueue: 'ok';
    decisions: 'ok';
    validation: 'ok';
    llm: 'ok';
    writeback: 'ok';
    legacy: 'ok';
    reports: 'ok';
    build: 'ok';
  };
  categories: Category[];
}

export type SafeWordsOrderMode = 'auto' | 'manual';

export interface SafeWordDto {
  from: string;
  sfw: string | null;
  sfc: string | null;
}

export interface SafeWordsListDto {
  path: string;
  exists: boolean;
  schemaVersion: number | null;
  updatedAt: string | null;
  error: string | null;
  /** auto = 原文长度降序；manual = 按 replacements 数组顺序。 */
  orderMode: SafeWordsOrderMode;
  /** 按实际应用顺序返回。 */
  replacements: SafeWordDto[];
}

export interface SafeWordRevisionDto {
  id: number;
  action: 'create' | 'update' | 'delete';
  from: string;
  to: string | null;
  before: SafeWordDto | null;
  after: SafeWordDto | null;
  actor: string;
  note: string | null;
  createdAt: string;
}

export interface SafeWordsOrderRevisionDto {
  id: number;
  mode: SafeWordsOrderMode;
  beforeMode: SafeWordsOrderMode | null;
  order: string[];
  beforeOrder: string[] | null;
  actor: string;
  note: string | null;
  createdAt: string;
}

export interface SafeWordsPreviewDto {
  path: string;
  exists: boolean;
  schemaVersion: number | null;
  updatedAt: string | null;
  count: number;
  replacements: Array<{
    from: string;
    to: { sfw: string | null; sfc: string | null };
  }>;
  error: string | null;
}

export interface SettingsDto {
  actorName: string;
  repoRoot: string;
  dataDir: string;
  dbPath: string;
  glossaryPath: string;
  packageRoot: string;
  llm: LlmSettingsDto;
  validation: ValidationThresholds;
  safeWords: SafeWordsPreviewDto;
  writeback: {
    paths: { main: string; sfw: string; sfc: string };
    backupDir: string;
  };
  build: {
    scriptPath: string;
    prerequisites: BuildPrerequisiteDto[];
    ready: boolean;
  };
}

export interface BuildPrerequisiteDto {
  id: string;
  label: string;
  path: string;
  ok: boolean;
}

export interface ApiErrorDetail {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface GlossaryListResponse {
  items: GlossaryEntryDto[];
  total: number;
  page: number;
  pageSize: number;
  glossary: GlossaryMetaDto;
}

export interface GlossaryMutationResponse {
  entry: GlossaryEntryDto;
  glossary: GlossaryMetaDto;
}

export interface GlossaryDeleteResponse {
  id: string;
  glossary: GlossaryMetaDto;
}

export interface RunListResponse {
  items: RunSummaryDto[];
}

export interface CreateRunResponse {
  created: boolean;
  run: RunSummaryDto;
}

export interface BaselineListResponse {
  items: BaselineDto[];
}

export interface VersionListResponse {
  items: VersionSummaryDto[];
  total: number;
  stale: boolean;
  fetchedAt: string | null;
}

export interface JobAcceptedResponse {
  jobId: string;
}

// ---------------------------------------------------------------------------
// 里程碑 2：候选 / 裁决 / 校验 / 写回 / 翻旧账 / 打包
// ---------------------------------------------------------------------------

export const CANDIDATE_VERDICTS = ['KEEP', 'MODIFY', 'REVIEW', 'SKIP'] as const;
export type CandidateVerdict = (typeof CANDIDATE_VERDICTS)[number];

export const DECISION_VERDICTS = ['keep', 'modify', 'skip'] as const;
export type DecisionVerdict = (typeof DECISION_VERDICTS)[number];

export const VALIDATION_STATUSES = ['ok', 'warn', 'error', 'skipped'] as const;
export type ValidationStatus = (typeof VALIDATION_STATUSES)[number];

export const VALIDATION_RULES = [
  'placeholder',
  'format_code',
  'newline',
  'whitespace',
  'length',
  'term',
  'empty',
] as const;
export type ValidationRule = (typeof VALIDATION_RULES)[number];

export interface ValidationThresholds {
  maxLengthRatio: number;
  minLengthRatio: number;
  maxChars: number;
}

export interface ValidationIssue {
  rule: ValidationRule;
  severity: Severity;
  layer: Layer;
  message: string;
  expected?: string;
  actual?: string;
  glossaryId?: string;
}

export interface CandidateEvidenceRefDto {
  key: string;
  /** 生成时提供给模型的值（截断到 120 字符）。 */
  value: string;
  /** 为什么这条会被检索出来；旧候选为空数组。 */
  reasons: string[];
  /** 模型是否真的引用了它。 */
  cited: boolean;
}

export interface CandidateDto {
  verdict: CandidateVerdict;
  value: string | null;
  evidenceKeys: string[];
  /** 生成时的旁证快照；旧候选为空数组，界面退回到按 key 查当前值。 */
  evidenceRefs: CandidateEvidenceRefDto[];
  confidence: number | null;
  risks: string[];
  model: string;
  promptVersion: string;
  cached: boolean;
  createdAt: string;
}

export interface DecisionDto {
  verdict: DecisionVerdict;
  finalValue: string | null;
  /** 显式覆盖层；null = 保留已发布值，否则自动派生。 */
  sfwValue: string | null;
  sfcValue: string | null;
  note: string | null;
  actor: string;
  revision: number;
  decidedAt: string;
  batchId: string | null;
}

export interface DecisionRevisionDto {
  id: number;
  key: string;
  revision: number;
  action: 'decided' | 'reworked' | 'bulk_accepted' | 'bulk_undone';
  before: DecisionDto | null;
  after: DecisionDto | null;
  candidate: CandidateDto | null;
  evidenceKeys: string[];
  actor: string | null;
  note: string | null;
  createdAt: string;
}

export interface EntryValidationDto {
  status: ValidationStatus;
  issues: ValidationIssue[];
  inputsHash: string;
  checkedAt: string;
}

export interface ReviewEntryDto extends QueueItem {
  candidate: CandidateDto | null;
  decision: DecisionDto | null;
  validation: EntryValidationDto | null;
}

export interface ValidationSummary {
  error: number;
  warn: number;
  ok: number;
  skipped: number;
  pending: number;
}

export interface WritebackLayerStats {
  added: number;
  changed: number;
  kept: number;
  removed: number;
}

export interface WritebackStats {
  main: WritebackLayerStats;
  sfw: WritebackLayerStats;
  sfc: WritebackLayerStats;
  legacy: { main: number; sfw: number; sfc: number };
  totalKeys: number;
}

export interface WritebackBlocker {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface WritebackInputs {
  files: Record<Layer, string>;
  glossaryHash: string;
  safeWordsHash: string;
  decisionsDigest: string;
  correctionsDigest: string;
}

export interface WritebackDiffEntry {
  key: string;
  before: string | null;
  after: string | null;
}

export interface WritebackDiffs {
  main: WritebackDiffEntry[];
  sfw: WritebackDiffEntry[];
  sfc: WritebackDiffEntry[];
  truncated: Record<Layer, boolean>;
}

export interface WritebackPreviewDto {
  writebackId: string;
  stats: WritebackStats;
  blockers: WritebackBlocker[];
  warnings: WritebackBlocker[];
  idempotent: boolean;
  inputs: WritebackInputs;
  diffs: WritebackDiffs;
}

export interface WritebackAuditCheck {
  id: string;
  status: 'ok' | 'fail';
  detail: string;
}

export interface WritebackAudit {
  status: 'ok' | 'issues';
  checks: WritebackAuditCheck[];
  completedAt: string;
}

export interface WritebackFileInfo {
  path: string;
  sha1: string;
  backup: string | null;
}

export interface WritebackDto {
  id: string;
  runId: string;
  status: 'preview' | 'applied' | 'audited' | 'rolled_back' | 'failed';
  stats: WritebackStats;
  blockers: WritebackBlocker[];
  warnings: WritebackBlocker[];
  inputs: WritebackInputs;
  audit: WritebackAudit | null;
  backupDir: string | null;
  outputSha1: Record<Layer, string> | null;
  createdBy: string | null;
  createdAt: string;
  appliedAt: string | null;
  auditedAt: string | null;
  rolledBackAt: string | null;
}

export interface WritebackApplyDto {
  writeback: WritebackDto;
  files: Record<Layer, WritebackFileInfo>;
  audit: WritebackAudit;
}

export interface LegacyCorrectionDto {
  id: string;
  runId: string;
  layer: Layer;
  key: string;
  beforeValue: string | null;
  afterValue: string;
  note: string | null;
  actor: string;
  status: 'draft' | 'applied' | 'discarded';
  validation: { status: ValidationStatus | null; issues: ValidationIssue[] };
  createdAt: string;
  updatedAt: string;
  appliedAt: string | null;
}

export interface LegacyHitDto {
  layer: Layer;
  key: string;
  value: string;
  inRun: boolean;
  hasDecision: boolean;
  hasCorrection: boolean;
}

export interface LegacySearchResponse {
  total: number;
  page: number;
  pageSize: number;
  items: LegacyHitDto[];
}

export interface PublishedValueDto {
  key: string;
  main: string | null;
  sfw: string | null;
  sfc: string | null;
}

export interface PublishedLookupResponse {
  items: PublishedValueDto[];
}

export interface BuildOutputDto {
  path: string;
  size: number;
  sha1: string;
  modifiedAt: string;
}

export interface BuildDto {
  id: string;
  runId: string;
  writebackId: string | null;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  target: string;
  log: string | null;
  outputs: BuildOutputDto[];
  error: { code: string; message: string } | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface LlmCapabilityDto {
  endpoint: string;
  model: string;
  identifier: string;
  responsesSchema: boolean;
  chatSchema: boolean;
  chatObject: boolean;
  reasoningUnsupported: boolean;
  checkedAt: string;
  lastError: string | null;
  /** 已实际探测的档位；未探测的布尔位不代表“不支持”。 */
  tested: string[];
}

export type ReasoningEffort = 'off' | 'low' | 'high' | 'max';

export type PricingStatus =
  | 'official_estimate'
  | 'custom_estimate'
  | 'unknown'
  | 'legacy_estimate'
  | 'legacy_unknown';

export type TokenSource = 'usage' | 'estimated' | 'legacy';

export interface LlmAutoPricingDto {
  label: string;
  currency: 'CNY' | 'USD';
  period: 'peak' | 'off_peak';
  cacheHitPerM: number;
  cacheMissPerM: number;
  outputPerM: number;
}

export interface LlmSettingsDto {
  baseUrl: string;
  model: string;
  apiKeySet: boolean;
  apiKeySource: 'settings' | 'env' | 'none';
  temperature: number;
  maxTokens: number;
  batchSize: number;
  effectiveBatchSize: number;
  outputTokensPerEntry: number;
  concurrency: number;
  roundBudgetUsd: number;
  usdPerMInput: number;
  usdPerMOutput: number;
  pricingMode: 'auto' | 'custom';
  currency: 'CNY' | 'USD';
  autoPricing: LlmAutoPricingDto | null;
  officialEndpoint: boolean;
  pricingStatus: PricingStatus;
  catalogUpdatedAt: string | null;
  promptVersion: string;
  formatProfile: 'auto' | 'responses' | 'chat' | 'object';
  reasoningEffort: ReasoningEffort;
  /** @deprecated M2.1 起使用 reasoningEffort；保留一个版本供旧前端/API 读取。 */
  thinking: 'auto' | 'enabled' | 'disabled';
  timeoutMs: number;
  networkRetries: number;
  jsonRetries: number;
  capabilities: LlmCapabilityDto[];
}

export interface LlmTestResponse {
  ok: boolean;
  baseUrl: string;
  model: string;
  elapsedMs: number;
  reply: string | null;
  error: { code: string; message: string } | null;
}

export interface LlmBatchDto {
  id: string;
  runId: string;
  batchKey: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'skipped_budget';
  model: string;
  promptVersion: string;
  glossaryHash: string;
  apiStyle: 'chat' | 'responses';
  formatMode: 'json_schema' | 'json_object' | 'none';
  entryCount: number;
  cached: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheHitTokens: number | null;
  cacheMissTokens: number | null;
  usd: number | null;
  currency: string | null;
  costAmount: number | null;
  costCurrency: string | null;
  pricingStatus: PricingStatus;
  tokenSource: TokenSource;
  retryOf: string | null;
  supersededBy: string | null;
  error: { code: string; message: string; details?: unknown } | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface LlmAttemptDto {
  id: string;
  batchId: string;
  attemptNo: number;
  apiStyle: 'chat' | 'responses';
  formatMode: 'json_schema' | 'json_object' | 'none';
  status:
    | 'ok'
    | 'parse_error'
    | 'schema_error'
    | 'http_error'
    | 'network_error'
    | 'timeout';
  httpStatus: number | null;
  model: string;
  request: unknown;
  responseText: string | null;
  error: { code: string; message: string; details?: unknown } | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheHitTokens: number | null;
  cacheMissTokens: number | null;
  cost: number | null;
  currency: string | null;
  pricingStatus: PricingStatus;
  tokenSource: TokenSource;
  finishReason: string | null;
  incompleteReason: string | null;
  truncated: boolean;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
}

export interface LlmBatchesResponse {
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
}

export interface GenerateResultDto {
  batches: number;
  failed: number;
  skippedBudget: number;
  cached: number;
  apiStyle: 'chat' | 'responses' | 'none';
  formatMode: 'json_schema' | 'json_object' | 'none';
  tokens: { input: number; output: number; cacheHit: number; cacheMiss: number };
  usd: number | null;
  currency: string | null;
  priced: boolean;
  pricingStatus: PricingStatus;
  unknownBatches: number;
  budgetExceeded: boolean;
  unsupportedFormats: number;
}

export interface GlossaryImpactDto {
  glossaryId: string;
  runId: string | null;
  main: number;
  sfw: number;
  sfc: number;
  candidates: number;
  decisions: number;
}

export interface BulkAcceptSkipped {
  key: string;
  reason: string;
}

export interface BulkAcceptResponse {
  batchId: string;
  accepted: number;
  skipped: BulkAcceptSkipped[];
}

export interface ApplyTermResponse {
  value: string;
  replacements: Array<{ glossaryId: string; from: string; to: string }>;
}

export interface WritebackReportBundle {
  run: RunDetailDto;
  writeback: WritebackDto;
  corrections: LegacyCorrectionDto[];
  decisions: DecisionDto[];
}

export interface ValidationReportResponse {
  runId: string;
  total: number;
  page: number;
  pageSize: number;
  summary: ValidationSummary;
  thresholds: ValidationThresholds;
  glossary: GlossaryMetaDto;
  items: Array<{
    key: string;
    category: Category;
    en: string | null;
    zh: string | null;
    value: string | null;
    status: ValidationStatus | 'pending';
    issues: ValidationIssue[];
    checkedAt: string | null;
  }>;
}

export type ReportFormat = 'md' | 'json';

