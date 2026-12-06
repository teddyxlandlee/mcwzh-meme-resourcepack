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
  | 'failed';

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled';

export type JobType = 'fetch_run' | 'diff_run' | 'archive_baseline';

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
}

export interface QueueResponse {
  total: number;
  page: number;
  pageSize: number;
  counts: QueueCounts;
  items: QueueItem[];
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
  milestone: 'm1';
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
  milestone: 'm1';
  matchers: string[];
  features: {
    manifest: 'ok';
    fetch: 'ok';
    diff: 'ok';
    baselines: 'ok';
    glossary: 'ok';
    reviewQueue: 'read_only';
    llm: 'milestone-2';
    writeback: 'milestone-2';
    validation: 'milestone-2';
    build: 'milestone-2';
  };
  categories: Category[];
}

export interface SettingsDto {
  actorName: string;
  repoRoot: string;
  dataDir: string;
  dbPath: string;
  glossaryPath: string;
  packageRoot: string;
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
