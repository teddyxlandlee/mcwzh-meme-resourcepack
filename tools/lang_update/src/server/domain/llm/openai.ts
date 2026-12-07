import type { ReasoningEffort } from '../../../shared/domain';
import type {
  LlmApiStyle,
  LlmAttemptRecord,
  LlmAttemptStatus,
  LlmBatchInput,
  LlmBatchResult,
  LlmCapabilitySnapshot,
  LlmCapabilityStore,
  LlmFormatAttempt,
  LlmFormatMode,
  LlmFormatProfile,
  LlmProvider,
  LlmSuggestion,
  LlmUsage,
} from './provider';
import { AppError } from '../../lib/http';
import { buildMessages, buildOutputSchema, OUTPUT_SCHEMA_NAME } from './prompts';
import { estimateBatchUsd, estimateInputTokens, roundUsd } from './cost';
import {
  autoPriceFor,
  computeUsageCost,
  customPriceFor,
  type Currency,
  type PriceRates,
} from './pricing';
import {
  isFormatUnsupported,
  LlmHttpError,
  redact,
} from './provider';

export interface OpenAiPricingOptions {
  mode: 'auto' | 'custom';
  currency: Currency;
  inputPerM: number;
  outputPerM: number;
  cacheHitPerM?: number;
}

export interface OpenAiCompatibleOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
  formatProfile: LlmFormatProfile;
  reasoningEffort: ReasoningEffort;
  timeoutMs: number;
  pricing: OpenAiPricingOptions;
  capabilities: LlmCapabilityStore;
  networkRetries?: number;
  jsonRetries?: number;
  fetchImpl?: typeof fetch;
  identifier?: string;
  /** 测试可注入，避免真的等待。 */
  sleep?: (ms: number) => Promise<void>;
  /** 每次 HTTP 调用（含重试）一行，供服务端落库。 */
  onAttempt?: (attempt: LlmAttemptRecord) => void;
}

interface RawCall {
  attempt: LlmFormatAttempt;
  requestBody: unknown;
  responseText: string;
  responseBody: unknown;
  content: string;
  usage: LlmUsage;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  httpStatus: number;
  finishReason: string | null;
  incompleteReason: string | null;
  truncated: boolean;
}

const DEFAULT_NETWORK_RETRIES = 2;
const DEFAULT_JSON_RETRIES = 2;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nowIso(): string {
  return new Date().toISOString();
}

function planAttempts(profile: LlmFormatProfile): LlmFormatAttempt[] {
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

function capabilityFlag(
  snapshot: LlmCapabilitySnapshot | null,
  attempt: LlmFormatAttempt,
): boolean | null {
  if (!snapshot) return null;
  const key = `${attempt.apiStyle}/${attempt.formatMode}`;
  if (!snapshot.tested.includes(key)) return null;
  if (attempt.apiStyle === 'responses') return snapshot.responsesSchema;
  if (attempt.formatMode === 'json_object' || attempt.formatMode === 'none') {
    return snapshot.chatObject;
  }
  return snapshot.chatSchema;
}

interface ContentPart {
  type?: string;
  text?: unknown;
}

interface OutputItem {
  type?: string;
  role?: string;
  content?: string | ContentPart[];
}

/**
 * DeepSeek Responses 在思考模式下会先返回 type=reasoning 的思维链 item，再返回 type=message。
 * 只取 message 里的 output_text / text，绝不能把 reasoning_text 拼进来。
 */
export function extractContent(style: LlmApiStyle, body: unknown): string {
  if (style === 'responses') {
    const record = body as { output_text?: unknown; output?: unknown; content?: unknown };
    if (typeof record.output_text === 'string' && record.output_text.trim().length > 0) {
      return record.output_text;
    }
    const items = Array.isArray(record.output) ? (record.output as OutputItem[]) : [];
    const chunks: string[] = [];
    for (const item of items) {
      const itemType = item.type ?? (item.role === 'assistant' ? 'message' : undefined);
      if (itemType !== 'message') continue;
      if (typeof item.content === 'string') {
        chunks.push(item.content);
        continue;
      }
      for (const part of item.content ?? []) {
        const partType = part.type ?? (typeof part.text === 'string' ? 'output_text' : undefined);
        if (partType !== 'output_text' && partType !== 'text') continue;
        if (typeof part.text === 'string') chunks.push(part.text);
      }
    }
    if (chunks.length > 0 && chunks.join('').trim().length > 0) return chunks.join('');
    throw new AppError(502, 'LLM_UPSTREAM_ERROR', '模型响应里没有 message 文本内容（可能只有思维链）', {
      phase: 'llm',
      outputTypes: items.map((item) => item.type ?? 'unknown'),
    });
  }

  const record = body as { choices?: Array<{ message?: { content?: unknown } }> };
  const content = record.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const text = content
      .map((part) => {
        if (!part || typeof part !== 'object') return null;
        const typed = part as ContentPart;
        const partType = typed.type ?? 'text';
        if (partType !== 'output_text' && partType !== 'text') return null;
        return typeof typed.text === 'string' ? typed.text : null;
      })
      .filter((part): part is string => typeof part === 'string')
      .join('');
    if (text.length > 0) return text;
  }
  throw new AppError(502, 'LLM_UPSTREAM_ERROR', '模型响应里没有文本内容', { phase: 'llm' });
}

function detectOutputLimit(
  style: LlmApiStyle,
  body: unknown,
): { finishReason: string | null; incompleteReason: string | null; truncated: boolean } {
  if (!body || typeof body !== 'object') {
    return { finishReason: null, incompleteReason: null, truncated: false };
  }
  if (style === 'chat') {
    const choice = (body as { choices?: Array<{ finish_reason?: unknown }> }).choices?.[0];
    const finishReason =
      typeof choice?.finish_reason === 'string' ? choice.finish_reason : null;
    return {
      finishReason,
      incompleteReason: null,
      truncated: finishReason === 'length',
    };
  }
  const record = body as {
    status?: unknown;
    incomplete_details?: { reason?: unknown };
    output?: Array<{ type?: unknown; content?: Array<{ type?: unknown }> }>;
  };
  const incompleteReason =
    typeof record.incomplete_details?.reason === 'string'
      ? record.incomplete_details.reason
      : null;
  const status = typeof record.status === 'string' ? record.status : null;
  // 兼容：有些代理把 Responses 的 reasoning 输出放在 message 之前，正文为空但状态 incomplete。
  return {
    finishReason: status,
    incompleteReason,
    truncated: status === 'incomplete' && incompleteReason === 'max_output_tokens',
  };
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function extractUsage(style: LlmApiStyle, body: unknown): {
  inputTokens: number;
  outputTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
} | null {
  if (!body || typeof body !== 'object') return null;
  const usage = (body as { usage?: Record<string, unknown> }).usage;
  if (!usage || typeof usage !== 'object') return null;

  const input = numberOrNull(usage[style === 'responses' ? 'input_tokens' : 'prompt_tokens']);
  const output = numberOrNull(usage[style === 'responses' ? 'output_tokens' : 'completion_tokens']);
  if (input === null || output === null) return null;

  const inputDetails = usage.input_tokens_details as { cached_tokens?: unknown } | undefined;
  const promptDetails = usage.prompt_tokens_details as { cached_tokens?: unknown } | undefined;
  const cacheHit =
    numberOrNull(inputDetails?.cached_tokens) ??
    numberOrNull(promptDetails?.cached_tokens) ??
    numberOrNull(usage.prompt_cache_hit_tokens) ??
    0;
  const explicitMiss = numberOrNull(usage.prompt_cache_miss_tokens);
  const cacheMiss = explicitMiss ?? Math.max(0, input - cacheHit);
  return { inputTokens: input, outputTokens: output, cacheHitTokens: cacheHit, cacheMissTokens: cacheMiss };
}

/** 剥掉模型偶尔带的 ```json 围栏；只有合法 JSON 才接受。 */
export function parseJsonContent(content: string): unknown {
  const trimmed = content.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const payload = fenced ? (fenced[1] ?? '') : trimmed;
  try {
    return JSON.parse(payload);
  } catch {
    throw new AppError(502, 'LLM_UPSTREAM_ERROR', '模型返回的不是合法 JSON', {
      phase: 'llm',
      sample: payload.slice(0, 500),
    });
  }
}

const VERDICTS = new Set(['KEEP', 'MODIFY', 'REVIEW', 'SKIP']);

/** 结构校验；不合 schema 的批次直接失败，不猜。 */
export function normalizeSuggestions(body: unknown): LlmSuggestion[] {
  const root = body as { suggestions?: unknown };
  if (!root || typeof root !== 'object' || !Array.isArray(root.suggestions)) {
    throw new AppError(502, 'LLM_UPSTREAM_ERROR', '模型输出缺少 suggestions 数组', {
      phase: 'llm',
    });
  }
  const result: LlmSuggestion[] = [];
  for (const raw of root.suggestions) {
    if (!raw || typeof raw !== 'object') {
      throw new AppError(502, 'LLM_UPSTREAM_ERROR', 'suggestions 中存在非对象条目', {
        phase: 'llm',
      });
    }
    const item = raw as Record<string, unknown>;
    if (typeof item.key !== 'string' || item.key.length === 0) {
      throw new AppError(502, 'LLM_UPSTREAM_ERROR', 'suggestion 缺少 key', { phase: 'llm' });
    }
    if (typeof item.verdict !== 'string' || !VERDICTS.has(item.verdict)) {
      throw new AppError(502, 'LLM_UPSTREAM_ERROR', `suggestion 的 verdict 非法：${item.key}`, {
        phase: 'llm',
        key: item.key,
      });
    }
    const value = item.value === null || item.value === undefined ? null : item.value;
    if (value !== null && typeof value !== 'string') {
      throw new AppError(502, 'LLM_UPSTREAM_ERROR', `suggestion 的 value 不是字符串：${item.key}`, {
        phase: 'llm',
        key: item.key,
      });
    }
    const evidenceKeys = Array.isArray(item.evidenceKeys)
      ? item.evidenceKeys.filter((entry): entry is string => typeof entry === 'string')
      : [];
    const confidence =
      typeof item.confidence === 'number' && Number.isFinite(item.confidence)
        ? Math.max(0, Math.min(1, item.confidence))
        : null;
    const risks = Array.isArray(item.risks)
      ? item.risks.filter((entry): entry is string => typeof entry === 'string')
      : [];
    result.push({
      key: item.key,
      verdict: item.verdict as LlmSuggestion['verdict'],
      value,
      evidenceKeys,
      confidence,
      risks,
    });
  }
  return result;
}

export class OpenAiCompatibleProvider implements LlmProvider {
  readonly id = 'openai-compatible';
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly identifier: string;
  private readonly networkRetries: number;
  private readonly jsonRetries: number;
  private reasoningBlocked: boolean;

  constructor(private readonly options: OpenAiCompatibleOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.identifier = options.identifier ?? '';
    this.networkRetries = Math.max(0, options.networkRetries ?? DEFAULT_NETWORK_RETRIES);
    this.jsonRetries = Math.max(0, options.jsonRetries ?? DEFAULT_JSON_RETRIES);
    this.reasoningBlocked =
      options.capabilities.get(options.baseUrl, options.model, this.identifier)?.reasoningUnsupported ?? false;
  }

  private rates(model: string): PriceRates | null {
    if (this.options.pricing.mode === 'custom') {
      return customPriceFor({
        currency: this.options.pricing.currency,
        cacheMissPerM: this.options.pricing.inputPerM,
        outputPerM: this.options.pricing.outputPerM,
        cacheHitPerM: this.options.pricing.cacheHitPerM,
      });
    }
    return autoPriceFor(model, new Date(), this.options.baseUrl);
  }

  async estimate(input: LlmBatchInput): Promise<{ usd: number | null; inputTokens: number }> {
    const messages = buildMessages(input, { schemaStrict: true });
    const chars = messages.system.length + messages.user.length;
    const inputTokens = estimateInputTokens(chars);
    const rates = this.rates(this.options.model);
    if (!rates) return { usd: null, inputTokens };
    const usd =
      (inputTokens * rates.cacheMissPerM +
        (input.maxOutputTokens ?? this.options.maxTokens) * rates.outputPerM) /
      1_000_000;
    return { usd: roundUsd(usd), inputTokens };
  }

  async generate(input: LlmBatchInput, signal: AbortSignal): Promise<LlmBatchResult> {
    const attempts = planAttempts(input.formatProfile || this.options.formatProfile);
    const unsupported: LlmFormatAttempt[] = [];
    let lastError: unknown = null;
    let sawSupportedFormat = false;

    for (const attempt of attempts) {
      const known = capabilityFlag(
        this.options.capabilities.get(this.options.baseUrl, this.options.model, this.identifier),
        attempt,
      );
      if (known === false) {
        unsupported.push(attempt);
        continue;
      }

      for (let jsonTry = 0; jsonTry <= this.jsonRetries; jsonTry += 1) {
        let raw: RawCall;
        try {
          raw = await this.callWithRetry(input, attempt, signal);
          sawSupportedFormat = true;
        } catch (error) {
          lastError = error;
          if (error instanceof LlmHttpError && isFormatUnsupported(error)) {
            this.options.capabilities.record(
              this.options.baseUrl,
              this.options.model,
              this.identifier,
              attempt,
              false,
              redact(error.body.slice(0, 1000), this.options.apiKey),
            );
            unsupported.push(attempt);
            break;
          }
          throw this.toUpstreamError(error);
        }

        if (raw.truncated) {
          const truncatedError = new AppError(
            502,
            'LLM_OUTPUT_TRUNCATED',
            `模型输出被截断（上限 ${this.maxTokensFor(input)} tokens），不是 JSON 语法错误`,
            {
              phase: 'llm',
              maxOutputTokens: this.maxTokensFor(input),
              outputTokens: raw.usage.outputTokens,
              entryCount: input.entries.length,
              reason: raw.finishReason ?? raw.incompleteReason,
              finishReason: raw.finishReason,
              incompleteReason: raw.incompleteReason,
            },
          );
          this.record(raw, 'parse_error', truncatedError);
          throw truncatedError;
        }

        try {
          const parsed = parseJsonContent(raw.content);
          const suggestions = normalizeSuggestions(parsed);
          this.options.capabilities.record(
            this.options.baseUrl,
            this.options.model,
            this.identifier,
            attempt,
            true,
          );
          this.record(raw, 'ok', null);
          return {
            model: this.options.model,
            promptVersion: input.promptVersion,
            usage: raw.usage,
            suggestions,
            apiStyle: attempt.apiStyle,
            formatMode: attempt.formatMode,
            requestBody: raw.requestBody,
            responseText: redact(raw.responseText, this.options.apiKey),
          };
        } catch (error) {
          lastError = error;
          const appError = error instanceof AppError ? error : null;
          const status: LlmAttemptStatus =
            appError?.message.includes('合法 JSON') === true ? 'parse_error' : 'schema_error';
          this.record(raw, status, appError);
          if (jsonTry < this.jsonRetries) {
            await this.sleep(this.backoff(jsonTry, `json retry ${jsonTry + 1}`));
            continue;
          }
          // 这个档位输出不稳定，继续试下一个档位；全都不行才失败。
          break;
        }
      }
    }

    const attemptsLabel = unsupported.map((attempt) => `${attempt.apiStyle}/${attempt.formatMode}`);
    if (!sawSupportedFormat) {
      throw new AppError(
        502,
        'LLM_FORMAT_UNSUPPORTED',
        '上游不接受 Responses / Chat json_schema / Chat json_object 三种结构化输出档位',
        { phase: 'llm', attempts: attemptsLabel, lastError: errorMessage(lastError) },
      );
    }
    throw new AppError(
      502,
      'LLM_UPSTREAM_ERROR',
      `模型连续 ${this.jsonRetries + 1} 次没有返回符合 schema 的 JSON`,
      {
        phase: 'llm',
        attempts: attemptsLabel,
        lastError: errorMessage(lastError),
        sample:
          lastError instanceof AppError &&
          typeof lastError.details?.sample === 'string'
            ? lastError.details.sample
            : null,
      },
    );
  }

  /** 极小的试连请求：只验证端点/鉴权/模型，不参与提案。 */
  async testConnection(): Promise<{ reply: string; elapsedMs: number }> {
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(this.options.timeoutMs, 20_000));
    try {
      const response = await this.fetchImpl(`${this.options.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({
          model: this.options.model,
          messages: [{ role: 'user', content: '只回复两个字：可用' }],
          max_tokens: 16,
          temperature: 0,
        }),
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) {
        throw new AppError(502, 'LLM_UPSTREAM_ERROR', `试连失败：HTTP ${response.status}`, {
          phase: 'llm',
          sample: redact(text.slice(0, 500), this.options.apiKey),
        });
      }
      const body = JSON.parse(text) as unknown;
      const content = extractContent('chat', body);
      return {
        reply: redact(content.slice(0, 200), this.options.apiKey),
        elapsedMs: Date.now() - started,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      authorization: `Bearer ${this.options.apiKey}`,
    };
  }

  private maxTokensFor(input: LlmBatchInput): number {
    return input.maxOutputTokens ?? this.options.maxTokens;
  }

  private canFallbackReasoning(error: unknown): boolean {
    return (
      !this.reasoningBlocked &&
      error instanceof LlmHttpError &&
      [400, 422].includes(error.status) &&
      /reasoning|thinking|reasoning_effort/i.test(error.body)
    );
  }

  private buildRequestBody(
    input: LlmBatchInput,
    attempt: LlmFormatAttempt,
  ): Record<string, unknown> {
    const schemaStrict = attempt.formatMode === 'json_schema';
    const messages = buildMessages(input, { schemaStrict });
    const schema = buildOutputSchema();
    if (attempt.apiStyle === 'responses') {
      return {
        model: this.options.model,
        input: [
          { role: 'system', content: [{ type: 'input_text', text: messages.system }] },
          { role: 'user', content: [{ type: 'input_text', text: messages.user }] },
        ],
        ...(attempt.formatMode === 'json_schema'
          ? {
              text: {
                format: {
                  type: 'json_schema',
                  name: OUTPUT_SCHEMA_NAME,
                  strict: true,
                  schema,
                },
              },
            }
          : {}),
        ...(this.reasoningBlocked
          ? {}
          : { reasoning: { effort: this.options.reasoningEffort === 'off' ? 'none' : this.options.reasoningEffort } }),
        max_output_tokens: this.maxTokensFor(input),
        temperature: this.options.temperature,
      };
    }
    const responseFormat =
      attempt.formatMode === 'json_schema'
        ? {
            type: 'json_schema',
            json_schema: { name: OUTPUT_SCHEMA_NAME, strict: true, schema },
          }
        : attempt.formatMode === 'json_object'
          ? { type: 'json_object' }
          : undefined;
    return {
      model: this.options.model,
      messages: [
        { role: 'system', content: messages.system },
        { role: 'user', content: messages.user },
      ],
      ...(responseFormat ? { response_format: responseFormat } : {}),
      ...(this.reasoningBlocked
        ? {}
        : this.options.reasoningEffort === 'off'
          ? { thinking: { type: 'disabled' } }
          : {
              thinking: { type: 'enabled' },
              reasoning_effort: this.options.reasoningEffort,
            }),
      max_tokens: this.maxTokensFor(input),
      temperature: this.options.temperature,
    };
  }

  private backoff(tryIndex: number, reason: string): number {
    const base = Math.min(8000, 1000 * 2 ** tryIndex);
    const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(base / 4)));
    void reason;
    return base + jitter;
  }

  private async callWithRetry(
    input: LlmBatchInput,
    attempt: LlmFormatAttempt,
    signal: AbortSignal,
  ): Promise<RawCall> {
    let lastError: unknown = null;
    for (let tryIndex = 0; tryIndex <= this.networkRetries; tryIndex += 1) {
      try {
        return await this.callOnce(input, attempt, signal);
      } catch (error) {
        lastError = error;
        this.recordFailure(attempt, error);
        if (this.canFallbackReasoning(error)) {
          this.reasoningBlocked = true;
          this.options.capabilities.markReasoningUnsupported?.(
            this.options.baseUrl,
            this.options.model,
            this.identifier,
          );
          return this.callWithRetry(input, attempt, signal);
        }
        if (!this.isRetryable(error) || tryIndex >= this.networkRetries) break;
        const waitMs =
          error instanceof LlmHttpError && error.status === 429
            ? this.retryAfterMs(error)
            : this.backoff(tryIndex, `network retry ${tryIndex + 1}`);
        if (waitMs > 0) await this.sleep(waitMs);
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private isRetryable(error: unknown): boolean {
    if (error instanceof LlmHttpError) {
      return error.status === 429 || error.status >= 500;
    }
    return error instanceof TypeError || (error instanceof Error && error.name === 'AbortError');
  }

  private retryAfterMs(error: LlmHttpError): number {
    const header = (error as LlmHttpError & { retryAfter?: string }).retryAfter;
    const seconds = header ? Number.parseInt(header, 10) : Number.NaN;
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 10_000);
    return 1000;
  }

  private async callOnce(
    input: LlmBatchInput,
    attempt: LlmFormatAttempt,
    signal: AbortSignal,
  ): Promise<RawCall> {
    const requestBody = this.buildRequestBody(input, attempt);
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    signal.addEventListener('abort', onAbort);
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs);
    const path = attempt.apiStyle === 'responses' ? '/responses' : '/chat/completions';
    const startedAt = nowIso();
    const start = Date.now();
    try {
      const response = await this.fetchImpl(`${this.options.baseUrl}${path}`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });
      const text = await response.text();
      const finishedAt = nowIso();
      if (!response.ok) {
        const error = new LlmHttpError(
          response.status,
          redact(text.slice(0, 4000), this.options.apiKey),
        );
        (error as LlmHttpError & { retryAfter?: string }).retryAfter =
          response.headers.get('retry-after') ?? undefined;
        (error as LlmHttpError & { responseText?: string }).responseText = text;
        (error as LlmHttpError & { requestBody?: unknown }).requestBody = requestBody;
        (error as LlmHttpError & { startedAt?: string }).startedAt = startedAt;
        (error as LlmHttpError & { finishedAt?: string }).finishedAt = finishedAt;
        throw error;
      }
      let body: unknown = null;
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = null;
      }
      let content = '';
      if (body !== null) {
        try {
          content = extractContent(attempt.apiStyle, body);
        } catch {
          // 只有思维链 / 没有 message：留下空内容，让上层按 parse_error 重试。
          content = '';
        }
      }
      const usage = this.usageFromBody(attempt.apiStyle, body, content.length > 0 ? content : text);
      const limit = detectOutputLimit(attempt.apiStyle, body);
      return {
        attempt,
        requestBody,
        responseText: text,
        responseBody: body,
        content,
        usage,
        startedAt,
        finishedAt,
        durationMs: Date.now() - start,
        httpStatus: response.status,
        finishReason: limit.finishReason,
        incompleteReason: limit.incompleteReason,
        truncated: limit.truncated,
      };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  private usageFromBody(style: LlmApiStyle, body: unknown, content: string): LlmUsage {
    const extracted = body === null ? null : extractUsage(style, body);
    const usage = extracted ?? {
      inputTokens: estimateInputTokens(content.length * 4),
      outputTokens: Math.max(1, Math.ceil(content.length / 4)),
      cacheHitTokens: 0,
      cacheMissTokens: estimateInputTokens(content.length * 4),
    };
    const rates = this.rates(this.options.model);
    return {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheHitTokens: usage.cacheHitTokens,
      cacheMissTokens: usage.cacheMissTokens,
      usd: roundUsd(computeUsageCost(usage, rates)),
      currency: rates?.currency ?? null,
      pricingStatus: rates?.pricingStatus ?? 'unknown',
      tokenSource: extracted === null ? 'estimated' : 'usage',
    };
  }

  private recordFailure(attempt: LlmFormatAttempt, error: unknown): void {
    const startedAt = (error as { startedAt?: string }).startedAt ?? nowIso();
    const finishedAt = (error as { finishedAt?: string }).finishedAt ?? nowIso();
    const child = error as {
      responseText?: string;
      requestBody?: unknown;
    };
    const status: LlmAttemptStatus =
      error instanceof LlmHttpError
        ? 'http_error'
        : error instanceof Error && error.name === 'AbortError'
          ? 'timeout'
          : 'network_error';
    this.emit({
      apiStyle: attempt.apiStyle,
      formatMode: attempt.formatMode,
      status,
      httpStatus: error instanceof LlmHttpError ? error.status : null,
      model: this.options.model,
      requestBody: child.requestBody ?? {},
      responseText:
        child.responseText === undefined
          ? null
          : redact(child.responseText.slice(0, 200_000), this.options.apiKey),
      error: {
        code: status === 'http_error' ? 'HTTP_ERROR' : status.toUpperCase(),
        message: errorMessage(error),
        ...(error instanceof LlmHttpError ? { details: { body: error.body.slice(0, 2000) } } : {}),
      },
      inputTokens: null,
      outputTokens: null,
      cacheHitTokens: null,
      cacheMissTokens: null,
      cost: null,
      currency: null,
      pricingStatus: 'unknown',
      tokenSource: 'legacy',
      finishReason: null,
      incompleteReason: null,
      truncated: false,
      startedAt,
      finishedAt,
      durationMs: Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)),
    });
  }

  private record(raw: RawCall, status: LlmAttemptStatus, error: AppError | null): void {
    this.emit({
      apiStyle: raw.attempt.apiStyle,
      formatMode: raw.attempt.formatMode,
      status,
      httpStatus: raw.httpStatus,
      model: this.options.model,
      requestBody: raw.requestBody,
      responseText: redact(raw.responseText, this.options.apiKey),
      error: error
        ? {
            code: error.code,
            message: error.message,
            ...(error.details !== undefined ? { details: error.details } : {}),
          }
        : null,
      inputTokens: raw.usage.inputTokens,
      outputTokens: raw.usage.outputTokens,
      cacheHitTokens: raw.usage.cacheHitTokens,
      cacheMissTokens: raw.usage.cacheMissTokens,
      cost: raw.usage.usd,
      currency: raw.usage.currency,
      pricingStatus: raw.usage.pricingStatus,
      tokenSource: raw.usage.tokenSource,
      finishReason: raw.finishReason,
      incompleteReason: raw.incompleteReason,
      truncated: raw.truncated,
      startedAt: raw.startedAt,
      finishedAt: raw.finishedAt,
      durationMs: raw.durationMs,
    });
  }

  private emit(attempt: LlmAttemptRecord): void {
    this.options.onAttempt?.(attempt);
  }

  private toUpstreamError(error: unknown): AppError {
    if (error instanceof AppError) return error;
    if (error instanceof LlmHttpError) {
      return new AppError(502, 'LLM_UPSTREAM_ERROR', `上游返回 HTTP ${error.status}`, {
        phase: 'llm',
        sample: error.body.slice(0, 500),
      });
    }
    if (error instanceof Error && error.name === 'AbortError') {
      return new AppError(502, 'LLM_UPSTREAM_ERROR', '模型请求超时或被取消', { phase: 'llm' });
    }
    return new AppError(
      502,
      'LLM_UPSTREAM_ERROR',
      error instanceof Error ? error.message : String(error),
      { phase: 'llm' },
    );
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}


export type { LlmFormatMode };
