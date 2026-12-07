import type { LlmCapabilitySnapshot, LlmCapabilityStore } from './provider';
import { AppError } from '../../lib/http';
import {
  buildMessages,
  buildOutputSchema,
  OUTPUT_SCHEMA_NAME,
} from './prompts';
import { estimateBatchUsd, roundUsd, usdFromTokens } from './cost';
import {
  isFormatUnsupported,
  LlmHttpError,
  redact,
  type LlmApiStyle,
  type LlmBatchInput,
  type LlmBatchResult,
  type LlmFormatAttempt,
  type LlmFormatMode,
  type LlmFormatProfile,
  type LlmProvider,
  type LlmSuggestion,
} from './provider';

export interface OpenAiCompatibleOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxTokens: number;
  formatProfile: LlmFormatProfile;
  usdPerMInput: number;
  usdPerMOutput: number;
  timeoutMs: number;
  capabilities: LlmCapabilityStore;
  fetchImpl?: typeof fetch;
  identifier?: string;
  /** 测试可注入，避免真的等待。 */
  sleep?: (ms: number) => Promise<void>;
}

interface RawCall {
  attempt: LlmFormatAttempt;
  requestBody: unknown;
  responseText: string;
  responseBody: unknown;
  content: string;
  usage: { inputTokens: number; outputTokens: number } | null;
}

const MAX_TRANSPORT_RETRIES = 1;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  // 没实际探测过的位是“未知”，不能当成不支持。
  if (!snapshot.tested.includes(key)) return null;
  if (attempt.apiStyle === 'responses') return snapshot.responsesSchema;
  if (attempt.formatMode === 'json_object' || attempt.formatMode === 'none') {
    return snapshot.chatObject;
  }
  return snapshot.chatSchema;
}

function extractContent(style: LlmApiStyle, body: unknown): string {
  if (style === 'responses') {
    const record = body as {
      output_text?: unknown;
      output?: Array<{ content?: Array<{ text?: unknown }> }>;
    };
    if (typeof record.output_text === 'string' && record.output_text.length > 0) {
      return record.output_text;
    }
    const chunks: string[] = [];
    for (const item of record.output ?? []) {
      for (const content of item.content ?? []) {
        if (typeof content.text === 'string') chunks.push(content.text);
      }
    }
    if (chunks.length > 0) return chunks.join('');
    throw new AppError(502, 'LLM_UPSTREAM_ERROR', '模型响应里没有文本内容', { phase: 'llm' });
  }
  const record = body as {
    choices?: Array<{ message?: { content?: unknown } }>;
  };
  const content = record.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const text = content
      .map((part) => (part && typeof part === 'object' ? (part as { text?: unknown }).text : null))
      .filter((part): part is string => typeof part === 'string')
      .join('');
    if (text.length > 0) return text;
  }
  throw new AppError(502, 'LLM_UPSTREAM_ERROR', '模型响应里没有文本内容', { phase: 'llm' });
}

function extractUsage(style: LlmApiStyle, body: unknown): { inputTokens: number; outputTokens: number } | null {
  const record = body as {
    usage?: {
      input_tokens?: unknown;
      output_tokens?: unknown;
      prompt_tokens?: unknown;
      completion_tokens?: unknown;
    };
  };
  const usage = record.usage;
  if (!usage || typeof usage !== 'object') return null;
  const input =
    style === 'responses'
      ? usage.input_tokens
      : (usage.prompt_tokens ?? usage.input_tokens);
  const output =
    style === 'responses'
      ? usage.output_tokens
      : (usage.completion_tokens ?? usage.output_tokens);
  if (typeof input !== 'number' || typeof output !== 'number') return null;
  return { inputTokens: input, outputTokens: output };
}

/** 剥掉模型偶尔带的 ```json 围栏，再解析。 */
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

  constructor(private readonly options: OpenAiCompatibleOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.identifier = options.identifier ?? '';
  }

  async estimate(input: LlmBatchInput): Promise<{ usd: number | null; inputTokens: number }> {
    const messages = buildMessages(input, { schemaStrict: true });
    const chars = messages.system.length + messages.user.length;
    const estimate = estimateBatchUsd(
      chars,
      this.options.maxTokens,
      this.options.usdPerMInput,
      this.options.usdPerMOutput,
    );
    return { usd: roundUsd(estimate.usd), inputTokens: estimate.inputTokens };
  }

  async generate(input: LlmBatchInput, signal: AbortSignal): Promise<LlmBatchResult> {
    const attempts = planAttempts(input.formatProfile || this.options.formatProfile);
    const unsupported: LlmFormatAttempt[] = [];
    let lastError: unknown = null;

    for (const attempt of attempts) {
      const known = capabilityFlag(
        this.options.capabilities.get(this.options.baseUrl, this.options.model, this.identifier),
        attempt,
      );
      if (known === false) {
        unsupported.push(attempt);
        continue;
      }
      try {
        const raw = await this.callWithRetry(input, attempt, signal);
        this.options.capabilities.record(
          this.options.baseUrl,
          this.options.model,
          this.identifier,
          attempt,
          true,
        );
        const parsed = parseJsonContent(raw.content);
        const suggestions = normalizeSuggestions(parsed);
        const usage = raw.usage
          ? {
              inputTokens: raw.usage.inputTokens,
              outputTokens: raw.usage.outputTokens,
              usd: roundUsd(
                usdFromTokens(
                  raw.usage.inputTokens,
                  raw.usage.outputTokens,
                  this.options.usdPerMInput,
                  this.options.usdPerMOutput,
                ),
              ),
            }
          : this.fallbackUsage(raw);
        return {
          model: this.options.model,
          promptVersion: input.promptVersion,
          usage,
          suggestions,
          apiStyle: attempt.apiStyle,
          formatMode: attempt.formatMode,
          requestBody: raw.requestBody,
          responseText: redact(raw.responseText, this.options.apiKey),
        };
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
          continue;
        }
        throw this.toUpstreamError(error);
      }
    }

    throw new AppError(
      502,
      'LLM_FORMAT_UNSUPPORTED',
      '上游不接受 Responses / Chat json_schema / Chat json_object 三种结构化输出档位',
      {
        phase: 'llm',
        attempts: unsupported.map((attempt) => `${attempt.apiStyle}/${attempt.formatMode}`),
        lastError: lastError instanceof Error ? lastError.message : null,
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
      return { reply: redact(content.slice(0, 200), this.options.apiKey), elapsedMs: Date.now() - started };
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

  private fallbackUsage(raw: RawCall): LlmBatchResult['usage'] {
    const messages = raw.requestBody;
    const chars = JSON.stringify(messages ?? '').length;
    const inputTokens = Math.max(1, Math.ceil(chars / 4));
    const outputTokens = Math.max(1, Math.ceil(raw.content.length / 4));
    return {
      inputTokens,
      outputTokens,
      usd: roundUsd(
        usdFromTokens(
          inputTokens,
          outputTokens,
          this.options.usdPerMInput,
          this.options.usdPerMOutput,
        ),
      ),
    };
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
        max_output_tokens: this.options.maxTokens,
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
      max_tokens: this.options.maxTokens,
      temperature: this.options.temperature,
    };
  }

  private async callWithRetry(
    input: LlmBatchInput,
    attempt: LlmFormatAttempt,
    signal: AbortSignal,
  ): Promise<RawCall> {
    let lastError: unknown = null;
    for (let tryIndex = 0; tryIndex <= MAX_TRANSPORT_RETRIES; tryIndex += 1) {
      try {
        return await this.callOnce(input, attempt, signal);
      } catch (error) {
        lastError = error;
        if (!this.isRetryable(error) || tryIndex >= MAX_TRANSPORT_RETRIES) break;
        const waitMs = error instanceof LlmHttpError && error.status === 429 ? this.retryAfterMs(error) : 0;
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
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 5000);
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
    try {
      const response = await this.fetchImpl(`${this.options.baseUrl}${path}`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) {
        const error = new LlmHttpError(response.status, redact(text.slice(0, 2000), this.options.apiKey));
        (error as LlmHttpError & { retryAfter?: string }).retryAfter =
          response.headers.get('retry-after') ?? undefined;
        throw error;
      }
      let body: unknown;
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        throw new AppError(502, 'LLM_UPSTREAM_ERROR', '上游响应不是合法 JSON', {
          phase: 'llm',
          sample: redact(text.slice(0, 500), this.options.apiKey),
        });
      }
      const content = extractContent(attempt.apiStyle, body);
      const usage = extractUsage(attempt.apiStyle, body);
      return { attempt, requestBody, responseText: text, responseBody: body, content, usage };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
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
    return new AppError(502, 'LLM_UPSTREAM_ERROR', error instanceof Error ? error.message : String(error), {
      phase: 'llm',
    });
  }
}

export type { LlmFormatMode };
