import type { PricingStatus, Severity, TokenSource } from '../../../shared/domain';

/** 里程碑 2：LLM 只提案，人签字。 */

export type LlmFormatProfile = 'auto' | 'responses' | 'chat' | 'object';

export type LlmApiStyle = 'responses' | 'chat';
export type LlmFormatMode = 'json_schema' | 'json_object' | 'none';

export interface LlmFormatAttempt {
  apiStyle: LlmApiStyle;
  formatMode: LlmFormatMode;
}

export interface LlmEvidenceRef {
  key: string;
  value: string;
}

export interface LlmBatchTerm {
  en: string;
  zhCn: string | null;
  zhMeme: string;
  sfw: string | null;
  sfc: string | null;
  severity: Severity;
}

export interface LlmBatchEntry {
  key: string;
  en: string;
  zh: string | null;
  main: string | null;
  termHits: string[];
  evidence: LlmEvidenceRef[];
}

export interface LlmBatchInput {
  runId: string;
  batchId: string;
  model: string;
  promptVersion: string;
  glossaryHash: string;
  formatProfile: LlmFormatProfile;
  entries: LlmBatchEntry[];
  terms: LlmBatchTerm[];
  /** 本批实际输出预算；缺省时 provider 用全局 maxTokens。 */
  maxOutputTokens?: number;
}

export interface LlmSuggestion {
  key: string;
  verdict: 'KEEP' | 'MODIFY' | 'REVIEW' | 'SKIP';
  value: string | null;
  evidenceKeys: string[];
  confidence: number | null;
  risks: string[];
}

export type LlmAttemptStatus =
  | 'ok'
  | 'parse_error'
  | 'schema_error'
  | 'http_error'
  | 'network_error'
  | 'timeout';

export interface LlmAttemptRecord {
  apiStyle: LlmApiStyle;
  formatMode: LlmFormatMode;
  status: LlmAttemptStatus;
  httpStatus: number | null;
  model: string;
  requestBody: unknown;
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

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  /** 计价金额；币种见 currency。字段名沿用历史列 usd。 */
  usd: number | null;
  currency: string | null;
  pricingStatus: PricingStatus;
  tokenSource: TokenSource;
}

export interface LlmBatchResult {
  model: string;
  promptVersion: string;
  usage: LlmUsage;
  suggestions: LlmSuggestion[];
  apiStyle: LlmApiStyle;
  formatMode: LlmFormatMode;
  /** 审计用：实际发出的请求体与收到的原始响应文本（已脱敏）。 */
  requestBody?: unknown;
  responseText?: string;
}

export interface LlmProvider {
  readonly id: string;
  estimate(input: LlmBatchInput): Promise<{ usd: number | null; inputTokens: number }>;
  generate(input: LlmBatchInput, signal: AbortSignal): Promise<LlmBatchResult>;
}

export interface LlmCapabilityStore {
  get(endpoint: string, model: string, identifier?: string): LlmCapabilitySnapshot | null;
  markReasoningUnsupported?(endpoint: string, model: string, identifier?: string): void;
  record(
    endpoint: string,
    model: string,
    identifier: string,
    attempt: LlmFormatAttempt,
    ok: boolean,
    error?: string,
  ): void;
  clear(endpoint?: string, model?: string, identifier?: string): void;
}

export interface LlmCapabilitySnapshot {
  responsesSchema: boolean;
  chatSchema: boolean;
  chatObject: boolean;
  reasoningUnsupported: boolean;
  checkedAt: string;
  lastError: string | null;
  /** 已经实际探测过的档位（`responses/json_schema` 等）；未在列表里的位是“未知”而非“不支持”。 */
  tested: string[];
}

/** 上游 HTTP 错误：保留状态码与脱敏后的响应片段，方便降级/重试判定。 */
export class LlmHttpError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string) {
    super(`上游返回 HTTP ${status}`);
    this.name = 'LlmHttpError';
    this.status = status;
    this.body = body;
  }
}

export function isFormatUnsupported(error: LlmHttpError): boolean {
  if (![400, 404, 422].includes(error.status)) return false;
  const body = error.body.toLowerCase();
  if (body.length === 0) return false;
  return [
    'response_format',
    'json_schema',
    'json schema',
    'text.format',
    'format',
    'schema',
    'unsupported',
    'not support',
    'not supported',
    'unknown parameter',
    'invalid parameter',
    'not found',
    'does not exist',
    'unsupported_value',
    'invalid_request_error',
  ].some((needle) => body.includes(needle));
}

export function redact(text: string, secret: string | null): string {
  if (!secret || secret.length < 4) return text;
  return text.split(secret).join('[REDACTED]');
}
