import { afterEach, describe, expect, it } from 'vitest';
import type { TestContext } from './helpers';
import { buildFixtureServer, createTestContext, createDiffedRun, makeServices } from './helpers';
import type { Database } from '../src/server/db/database';
import type { AppConfig } from '../src/server/config';
import type { GlossaryService } from '../src/server/domain/glossary/service';
import { LlmGenerationService } from '../src/server/domain/llm/batches';
import { setSetting } from '../src/server/lib/settings';
import { buildEvidenceIndex, evidenceFor } from '../src/server/domain/llm/evidence';

const contexts: TestContext[] = [];
const SECRET = 'sk-secret-key-123456';

afterEach(() => {
  while (contexts.length > 0) contexts.pop()?.cleanup();
});

interface Call {
  url: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

type Responder = (call: Call) => Response;

function makeFakeFetch(responder: Responder): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let body: Record<string, unknown> = {};
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        body = {};
      }
    }
    const headers: Record<string, string> = {};
    const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
    for (const [key, value] of Object.entries(rawHeaders)) headers[key.toLowerCase()] = value;
    const call: Call = { url, body, headers };
    calls.push(call);
    return responder(call);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function entriesOf(call: Call): Array<{ key: string; en: string; evidence: Array<{ key: string }> }> {
  const style = call.url.endsWith('/responses') ? 'responses' : 'chat';
  const messages = style === 'responses'
    ? (call.body.input as Array<{ content: Array<{ text?: string }> }> | undefined)
    : (call.body.messages as Array<{ content?: string }> | undefined);
  const userText: unknown =
    style === 'responses'
      ? (messages as Array<{ content: Array<{ text?: string }> }> | undefined)?.[1]?.content?.[0]?.text
      : (messages as Array<{ content?: string }> | undefined)?.[1]?.content;
  if (typeof userText !== 'string') return [];
  const parsed = JSON.parse(userText) as { entries?: Array<{ key: string; en: string; evidence: Array<{ key: string }> }> };
  return parsed.entries ?? [];
}

function suggestionsBody(call: Call, override?: (key: string, en: string) => Record<string, unknown>) {
  const suggestions = entriesOf(call).map((entry) => {
    const base = {
      key: entry.key,
      verdict: 'KEEP',
      value: null,
      evidenceKeys: [] as string[],
      confidence: 0.8,
      risks: [] as string[],
    };
    return override ? { ...base, ...override(entry.key, entry.en) } : base;
  });
  return { suggestions };
}

function chatReply(content: string, usage = { prompt_tokens: 120, completion_tokens: 60 }) {
  return jsonResponse({ choices: [{ message: { content } }], usage });
}

function responsesReply(content: string) {
  return jsonResponse({ output_text: content, usage: { input_tokens: 120, output_tokens: 60 } });
}

interface LlmSetup {
  context: TestContext;
  db: Database;
  config: AppConfig;
  glossary: GlossaryService;
  runId: string;
  service: (fetchImpl: typeof fetch) => LlmGenerationService;
}

async function setup(options: { budget?: number; batchSize?: number; formatProfile?: string; model?: string; pricingMode?: 'auto' | 'custom'; currency?: 'CNY' | 'USD'; baseUrl?: string } = {}): Promise<LlmSetup> {
  const context = createTestContext();
  contexts.push(context);
  const services = makeServices(context);
  const created = services.glossary.create(
    {
      en: 'Packed Ice',
      aliases: [],
      zhCn: '浮冰',
      zhMeme: '商 品 冰',
      sfw: '安 全 冰',
      sfc: null,
      notes: null,
      severity: 'error',
      matchMode: 'exact',
    },
    'tester',
  );
  services.glossary.approve(created.entry.id, { expectedRevision: 1 }, 'tester');
  const runId = await createDiffedRun(services);
  setSetting(context.db, 'llm.baseUrl', options.baseUrl ?? 'https://fake.llm/v1');
  setSetting(context.db, 'llm.model', options.model ?? 'fake-model');
  setSetting(context.db, 'llm.apiKey', SECRET);
  setSetting(context.db, 'llm.temperature', '0.3');
  setSetting(context.db, 'llm.maxTokens', '1024');
  setSetting(context.db, 'llm.batchSize', String(options.batchSize ?? 2));
  setSetting(context.db, 'llm.roundBudgetUsd', String(options.budget ?? 1));
  setSetting(context.db, 'llm.usdPerMInput', '1');
  setSetting(context.db, 'llm.usdPerMOutput', '2');
  setSetting(context.db, 'llm.promptVersion', 'memify-v1');
  setSetting(context.db, 'llm.pricingMode', options.pricingMode ?? 'custom');
  setSetting(context.db, 'llm.currency', options.currency ?? 'USD');
  setSetting(context.db, 'llm.networkRetries', '2');
  setSetting(context.db, 'llm.jsonRetries', '2');
  setSetting(context.db, 'llm.formatProfile', options.formatProfile ?? 'auto');
  setSetting(context.db, 'llm.timeoutMs', '5000');
  return {
    context,
    db: context.db,
    config: context.config,
    glossary: services.glossary,
    runId,
    service: (fetchImpl) =>
      new LlmGenerationService({
        db: context.db,
        config: context.config,
        glossary: services.glossary,
        fetchImpl,
        sleep: async () => undefined,
      }),
  };
}

describe('AI 提案：格式能力链', () => {
  it('Responses schema → Chat schema → Chat object 逐级降级；能力缓存后不再打被拒档位', async () => {
    const setupResult = await setup({ batchSize: 2 });
    const fake = makeFakeFetch((call) => {
      if (call.url.endsWith('/responses')) {
        return jsonResponse({ error: { message: 'response_format unsupported' } }, 400);
      }
      if (call.body.response_format && (call.body.response_format as { type?: string }).type === 'json_schema') {
        return jsonResponse({ error: { message: 'json_schema is not supported' } }, 400);
      }
      return chatReply(JSON.stringify(suggestionsBody(call)));
    });
    const service = setupResult.service(fake.fetchImpl);

    const first = await service.generate(setupResult.runId, { regenerate: false });
    expect(first.batches).toBe(2);
    expect(first.failed).toBe(0);
    expect(first.apiStyle).toBe('chat');
    expect(first.formatMode).toBe('json_object');

    const capability = setupResult.db.get<{
      responses_schema: number;
      chat_schema: number;
      chat_object: number;
    }>('SELECT responses_schema, chat_schema, chat_object FROM llm_capabilities WHERE model = ?', [
      'fake-model',
    ]);
    expect(capability).toMatchObject({ responses_schema: 0, chat_schema: 0, chat_object: 1 });

    const callsBefore = fake.calls.length;
    const second = await service.generate(setupResult.runId, { regenerate: true });
    expect(second.failed).toBe(0);
    const newCalls = fake.calls.slice(callsBefore);
    expect(newCalls.every((call) => call.url.endsWith('/chat/completions'))).toBe(true);
    expect(
      newCalls.every((call) =>
        call.body.response_format
          ? (call.body.response_format as { type?: string }).type === 'json_object'
          : false,
      ),
    ).toBe(true);
  });

  it('401 不降级：批次失败但其他批不受影响，Key 不出现在落库错误里', async () => {
    const setupResult = await setup({ formatProfile: 'auto' });
    const fake = makeFakeFetch(() =>
      jsonResponse({ error: { message: `invalid api key ${SECRET}` } }, 401),
    );
    const service = setupResult.service(fake.fetchImpl);
    const result = await service.generate(setupResult.runId, { regenerate: true });
    expect(result.failed).toBe(2);
    expect(fake.calls.every((call) => call.url.endsWith('/responses'))).toBe(true);

    const batches = setupResult.db.all<{ error_json: string; request_json: string }>(
      'SELECT error_json, request_json FROM llm_batches WHERE run_id = ?',
      [setupResult.runId],
    );
    for (const batch of batches) {
      expect(batch.error_json).not.toContain(SECRET);
      expect(batch.request_json).not.toContain(SECRET);
      expect(batch.error_json).toContain('LLM_UPSTREAM_ERROR');
      expect(batch.error_json).toContain('[REDACTED]');
    }
    expect(fake.calls[0]!.headers['authorization']).toBe(`Bearer ${SECRET}`);
  });

  it('429 退避后重试一次；请求带 schema 结构', async () => {
    const setupResult = await setup({ formatProfile: 'responses', batchSize: 10, model: 'deepseek-flash' });
    let attempts = 0;
    const fake = makeFakeFetch((call) => {
      attempts += 1;
      if (attempts === 1) {
        return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '0' },
        });
      }
      expect((call.body.text as { format?: { type?: string } }).format?.type).toBe('json_schema');
      return responsesReply(JSON.stringify(suggestionsBody(call)));
    });
    const service = setupResult.service(fake.fetchImpl);
    const result = await service.generate(setupResult.runId, { regenerate: true });
    expect(result.failed).toBe(0);
    // 两批：第一批 429 + 重试成功，第二批直接成功。
    expect(fake.calls).toHaveLength(3);
    expect(attempts).toBe(3);
  });

  it('非法 JSON 让该批失败，不无限重试', async () => {
    const setupResult = await setup({ formatProfile: 'object' });
    const fake = makeFakeFetch(() => chatReply('这不是 JSON'));
    const service = setupResult.service(fake.fetchImpl);
    const result = await service.generate(setupResult.runId, { regenerate: true });
    expect(result.failed).toBeGreaterThan(0);
    // 每个批在一个档位内重试 3 次（1 次 + jsonRetries=2），两批共 6 次。
    expect(fake.calls.length).toBe(result.batches * 3);
    const errors = setupResult.db.all<{ error_json: string }>(
      'SELECT error_json FROM llm_batches WHERE run_id = ? AND status = ?',
      [setupResult.runId, 'failed'],
    );
    expect(errors.every((row) => row.error_json.includes('LLM_UPSTREAM_ERROR'))).toBe(true);
  });

  it('证据过滤：MODIFY 引用集合外的旁证 → 降级 REVIEW', async () => {
    const setupResult = await setup({ formatProfile: 'object', batchSize: 10 });
    const fake = makeFakeFetch((call) =>
      chatReply(
        JSON.stringify(
          suggestionsBody(call, (key, en) =>
            key === 'block.minecraft.packed_ice_bricks'
              ? { verdict: 'MODIFY', value: '商 品 冰砖', evidenceKeys: ['not.allowed.key'] }
              : {},
          ),
        ),
      ),
    );
    const service = setupResult.service(fake.fetchImpl);
    await service.generate(setupResult.runId, { regenerate: true });

    const candidate = setupResult.db.get<{ verdict: string; value: string | null; risks_json: string }>(
      'SELECT verdict, value, risks_json FROM candidates WHERE run_id = ? AND key = ?',
      [setupResult.runId, 'block.minecraft.packed_ice_bricks'],
    );
    expect(candidate?.verdict).toBe('REVIEW');
    // 降级为 REVIEW 时保留建议值，供人参考；风险标记说明缺旁证。
    expect(candidate?.value).toBe('商 品 冰砖');
    expect(candidate?.risks_json).toContain('no_evidence');

    // 旁证快照独立于模型引用：被过滤掉的引用仍保留“生成时提供”的值与依据。
    const snapshotRow = setupResult.db.get<{ evidence_refs_json: string }>(
      'SELECT evidence_refs_json FROM candidates WHERE run_id = ? AND key = ?',
      [setupResult.runId, 'block.minecraft.packed_ice_bricks'],
    );
    const snapshot = JSON.parse(snapshotRow?.evidence_refs_json ?? '[]') as Array<{
      key: string;
      value: string;
      reasons: string[];
      cited: boolean;
    }>;
    expect(snapshot.length).toBeGreaterThan(0);
    expect(snapshot.every((ref) => ref.cited === false)).toBe(true);
    expect(snapshot.every((ref) => ref.value.length > 0)).toBe(true);
    expect(snapshot.every((ref) => ref.reasons.length > 0)).toBe(true);

    const allowed = setupResult.db.get<{ verdict: string }>(
      'SELECT verdict FROM candidates WHERE run_id = ? AND key = ?',
      [setupResult.runId, 'block.minecraft.chiseled_packed_ice'],
    );
    expect(allowed?.verdict).toBe('KEEP');
  });

  it('缓存命中不计费；重新生成才真花钱', async () => {
    const setupResult = await setup({ formatProfile: 'object', batchSize: 10 });
    const fake = makeFakeFetch((call) => chatReply(JSON.stringify(suggestionsBody(call))));
    const service = setupResult.service(fake.fetchImpl);

    const first = await service.generate(setupResult.runId, { regenerate: false });
    expect(first.failed).toBe(0);
    const callsAfterFirst = fake.calls.length;

    const cached = await service.generate(setupResult.runId, { regenerate: false });
    expect(cached.cached).toBe(2);
    expect(cached.usd).toBe(0);
    expect(fake.calls.length).toBe(callsAfterFirst);
    const cachedRows = setupResult.db.all<{ cached: number; usd: number | null }>(
      'SELECT cached, usd FROM llm_batches WHERE run_id = ? AND cached = 1',
      [setupResult.runId],
    );
    expect(cachedRows.length).toBe(2);
    expect(cachedRows.every((row) => row.usd === 0)).toBe(true);

    await service.generate(setupResult.runId, { regenerate: true });
    expect(fake.calls.length).toBe(callsAfterFirst * 2);
  });

  it('预算到上限后剩余批次标 skipped_budget', async () => {
    const setupResult = await setup({ budget: 0.000001, batchSize: 1, formatProfile: 'object' });
    const fake = makeFakeFetch((call) => chatReply(JSON.stringify(suggestionsBody(call))));
    const service = setupResult.service(fake.fetchImpl);
    const result = await service.generate(setupResult.runId, { regenerate: true });
    expect(result.budgetExceeded).toBe(true);
    expect(result.skippedBudget).toBeGreaterThan(0);
    expect(result.failed).toBe(0);
    expect(fake.calls).toHaveLength(0);
    const skipped = setupResult.db.all<{ status: string }>(
      'SELECT status FROM llm_batches WHERE run_id = ?',
      [setupResult.runId],
    );
    expect(skipped.every((row) => row.status === 'skipped_budget')).toBe(true);
  });

  it('没有配置时明确报 LLM_NOT_CONFIGURED', async () => {
    const context = createTestContext();
    contexts.push(context);
    const services = makeServices(context);
    const runId = await createDiffedRun(services);
    const service = new LlmGenerationService({
      db: context.db,
      config: context.config,
      glossary: services.glossary,
      fetchImpl: context.server.fetchImpl,
      sleep: async () => undefined,
    });
    await expect(service.generate(runId, { regenerate: false })).rejects.toThrowError(/base URL、模型与 API Key/);
  });
});

describe('旁证检索', () => {
  it('同前缀/同英文词的键进入旁证，且排除自身', () => {
    const { server } = buildFixtureServer();
    const context = createTestContext();
    contexts.push(context);
    const services = makeServices(context);
    void services;
    const index = buildEvidenceIndex(context.db, context.config, 'run-x');
    const refs = evidenceFor(index, { key: 'block.minecraft.packed_ice_bricks', en: 'Packed Ice Bricks' });
    expect(refs.length).toBeGreaterThan(0);
    expect(refs.every((ref) => ref.key !== 'block.minecraft.packed_ice_bricks')).toBe(true);
    const packedIce = refs.find((ref) => ref.key === 'block.minecraft.packed_ice');
    expect(packedIce).toBeDefined();
    expect(packedIce?.value).toBe('商 品 冰');
    expect(packedIce?.reasons.length).toBeGreaterThan(0);
    expect(packedIce?.reasons.join(' ')).toMatch(/同段|同末段|同前缀|英文词/);
    void server;
  });
});

describe('LLM 调用日志与成本', () => {
  it('Responses 只取 message 的 output_text，忽略 reasoning 思维链', async () => {
    const setupResult = await setup({ formatProfile: 'responses', batchSize: 10, model: 'deepseek-flash' });
    const fake = makeFakeFetch((call) => {
      const content = JSON.stringify(suggestionsBody(call));
      return jsonResponse({
        output: [
          {
            type: 'reasoning',
            content: [{ type: 'reasoning_text', text: 'We need answer JSON only. Let me think...' }],
          },
          {
            type: 'message',
            content: [{ type: 'output_text', text: content }],
          },
        ],
        usage: {
          input_tokens: 900,
          output_tokens: 120,
          input_tokens_details: { cached_tokens: 400 },
          output_tokens_details: { reasoning_tokens: 80 },
        },
      });
    });
    const service = setupResult.service(fake.fetchImpl);
    const result = await service.generate(setupResult.runId, { regenerate: true });
    expect(result.failed).toBe(0);
    expect(result.batches).toBe(2);
    expect((fake.calls[0]!.body.reasoning as { effort?: string }).effort).toBe('none');
    const candidates = setupResult.db.all<{ verdict: string }>(
      'SELECT verdict FROM candidates WHERE run_id = ?',
      [setupResult.runId],
    );
    expect(candidates.length).toBeGreaterThan(0);
    expect(candidates.every((row) => row.verdict === 'KEEP')).toBe(true);

    const attempt = setupResult.db.get<{
      response_text: string;
      input_tokens: number;
      output_tokens: number;
      cache_hit_tokens: number;
      cache_miss_tokens: number;
      status: string;
    }>('SELECT * FROM llm_attempts WHERE status = ? LIMIT 1', ['ok']);
    expect(attempt?.status).toBe('ok');
    expect(attempt?.response_text).toContain('reasoning_text');
    expect(attempt?.input_tokens).toBe(900);
    expect(attempt?.output_tokens).toBe(120);
    expect(attempt?.cache_hit_tokens).toBe(400);
    expect(attempt?.cache_miss_tokens).toBe(500);
  });

  it('每次调用落库 request/response；批次与 attempts 都记录成本', async () => {
    const setupResult = await setup({ formatProfile: 'object', batchSize: 10, model: 'deepseek-flash' });
    const fake = makeFakeFetch((call) => chatReply(JSON.stringify(suggestionsBody(call))));
    const service = setupResult.service(fake.fetchImpl);
    await service.generate(setupResult.runId, { regenerate: true });
    expect((fake.calls[0]!.body.thinking as { type?: string }).type).toBe('disabled');

    const attempts = setupResult.db.all<{
      request_json: string;
      response_text: string | null;
      cost: number;
      currency: string;
      status: string;
    }>('SELECT request_json, response_text, cost, currency, status FROM llm_attempts');
    expect(attempts.length).toBe(2);
    for (const attempt of attempts) {
      expect(attempt.status).toBe('ok');
      expect(attempt.request_json).toContain('deepseek-flash');
      expect(attempt.response_text).toContain('suggestions');
      expect(attempt.cost).toBeGreaterThan(0);
      expect(attempt.currency).toBe('USD');
    }

    const batch = setupResult.db.get<{ usd: number; currency: string; input_tokens: number }>(
      'SELECT usd, currency, input_tokens FROM llm_batches WHERE status = ? LIMIT 1',
      ['succeeded'],
    );
    expect(batch?.usd).toBeGreaterThan(0);
    expect(batch?.currency).toBe('USD');
    expect(batch?.input_tokens).toBe(120);
  });

  it('坏 JSON 重试后仍失败：失败批也计入 tokens 与成本', async () => {
    const setupResult = await setup({ formatProfile: 'object', batchSize: 10 });
    const fake = makeFakeFetch(() => chatReply('这不是 JSON，只是分析过程'));
    const service = setupResult.service(fake.fetchImpl);
    const result = await service.generate(setupResult.runId, { regenerate: true });
    expect(result.failed).toBe(2);
    expect(result.usd).not.toBeNull();
    expect(result.usd).toBeGreaterThan(0);
    const attempts = setupResult.db.all<{ status: string; cost: number | null }>(
      'SELECT status, cost FROM llm_attempts',
    );
    // 两批 × 3 次（1 次 + jsonRetries=2）
    expect(attempts.length).toBe(6);
    expect(attempts.every((row) => row.status === 'parse_error')).toBe(true);
    const batch = setupResult.db.get<{ usd: number; currency: string; input_tokens: number }>(
      'SELECT usd, currency, input_tokens FROM llm_batches LIMIT 1',
    );
    expect(batch?.usd).toBeGreaterThan(0);
    expect(batch?.currency).toBe('USD');
    expect(batch?.input_tokens).toBe(360);
  });

  it('DeepSeek 自动峰谷价：无需手填单价即可显示 CNY 成本', async () => {
    const setupResult = await setup({
      formatProfile: 'object',
      batchSize: 10,
      model: 'deepseek-flash',
      pricingMode: 'auto',
      baseUrl: 'https://api.deepseek.com/v1',
    });
    const fake = makeFakeFetch((call) => chatReply(JSON.stringify(suggestionsBody(call))));
    const service = setupResult.service(fake.fetchImpl);
    const result = await service.generate(setupResult.runId, { regenerate: true });
    expect(result.failed).toBe(0);
    expect(result.priced).toBe(true);
    expect(result.currency).toBe('CNY');
    expect(result.usd).toBeGreaterThan(0);
    const batch = setupResult.db.get<{ currency: string; usd: number }>(
      'SELECT currency, usd FROM llm_batches LIMIT 1',
    );
    expect(batch?.currency).toBe('CNY');
    expect(batch?.usd).toBeGreaterThan(0);
  });

  it('retryFailed 只重跑失败批次并写入新的调用日志', async () => {
    const setupResult = await setup({ formatProfile: 'object', batchSize: 10 });
    let failing = true;
    const fake = makeFakeFetch((call) =>
      failing
        ? chatReply('先分析一下，这不是 JSON')
        : chatReply(JSON.stringify(suggestionsBody(call))),
    );
    const service = setupResult.service(fake.fetchImpl);
    const first = await service.generate(setupResult.runId, { regenerate: true });
    expect(first.failed).toBe(2);

    failing = false;
    const retried = await service.retryFailed(setupResult.runId, { regenerate: false });
    expect(retried.attempted).toBe(2);
    expect(retried.succeeded).toBe(2);
    expect(retried.failed).toBe(0);
    const statuses = setupResult.db.all<{ status: string }>(
      'SELECT status FROM llm_batches WHERE run_id = ? AND superseded_by IS NULL',
      [setupResult.runId],
    );
    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses.every((row) => row.status === 'succeeded')).toBe(true);
    const attempts = setupResult.db.all<{ status: string }>(
      'SELECT status FROM llm_attempts WHERE status = ?',
      ['ok'],
    );
    expect(attempts.length).toBe(2);
  });
});

describe('M2.1 输出稳定性', () => {
  it('batchSize 真正生效，输出预算按条目数放大', async () => {
    const setupResult = await setup({ batchSize: 20, formatProfile: 'object' });
    for (let index = 0; index < 80; index += 1) {
      setupResult.db.run(
        `INSERT INTO diff_entries (run_id, key, category, queued, en_value, zh_value, main_value, flags_json, term_hits_json)
         VALUES (?, ?, 'new', 1, ?, ?, NULL, '[]', '[]')`,
        [setupResult.runId, `bulk.test_${index}`, `Bulk ${index}`, `批量 ${index}`],
      );
    }
    const fake = makeFakeFetch((call) => chatReply(JSON.stringify(suggestionsBody(call))));
    const result = await setupResult.service(fake.fetchImpl).generate(setupResult.runId, {
      regenerate: true,
    });
    expect(result.failed).toBe(0);
    const batches = setupResult.db.all<{ entry_count: number }>(
      'SELECT entry_count FROM llm_batches WHERE run_id = ? AND superseded_by IS NULL',
      [setupResult.runId],
    );
    expect(batches.length).toBeGreaterThan(4);
    expect(Math.max(...batches.map((row) => row.entry_count))).toBeLessThanOrEqual(20);

    const bigCall = fake.calls.find((call) => entriesOf(call).length === 20);
    expect(bigCall).toBeDefined();
    expect(bigCall!.body.max_tokens as number).toBeGreaterThanOrEqual(8000);
  });

  it('截断单独报 LLM_OUTPUT_TRUNCATED，不按坏 JSON 重试', async () => {
    const setupResult = await setup({ batchSize: 20, formatProfile: 'object' });
    const first = setupResult.db.get<{ key: string }>(
      'SELECT key FROM diff_entries WHERE run_id = ? LIMIT 1',
      [setupResult.runId],
    );
    expect(first).toBeDefined();
    setupResult.db.run('UPDATE diff_entries SET queued = 0 WHERE run_id = ? AND key != ?', [
      setupResult.runId,
      first!.key,
    ]);
    const fake = makeFakeFetch(() =>
      jsonResponse({
        choices: [
          {
            message: { content: '{"suggestions":[' },
            finish_reason: 'length',
          },
        ],
        usage: { prompt_tokens: 200, completion_tokens: 2048 },
      }),
    );
    const result = await setupResult.service(fake.fetchImpl).generate(setupResult.runId, {
      regenerate: true,
    });
    expect(result.failed).toBe(1);
    expect(fake.calls).toHaveLength(1);

    const batch = setupResult.db.get<{ error_json: string; pricing_status: string }>(
      'SELECT error_json, pricing_status FROM llm_batches WHERE run_id = ?',
      [setupResult.runId],
    );
    expect(batch?.error_json).toContain('LLM_OUTPUT_TRUNCATED');
    expect(batch?.error_json).not.toContain('不是合法 JSON');

    const attempt = setupResult.db.get<{
      status: string;
      finish_reason: string;
      incomplete_reason: string | null;
    }>('SELECT status, finish_reason, incomplete_reason FROM llm_attempts LIMIT 1');
    expect(attempt?.status).toBe('parse_error');
    expect(attempt?.finish_reason).toBe('length');
  });

  it('reasoning 默认关闭，路由式模型名也一样；手动开启才发送强度', async () => {
    const setupResult = await setup({
      batchSize: 10,
      formatProfile: 'chat',
      model: 'deepseek/deepseek-v4.1-flash-1017',
    });
    const fake = makeFakeFetch((call) => chatReply(JSON.stringify(suggestionsBody(call))));
    const service = setupResult.service(fake.fetchImpl);
    await service.generate(setupResult.runId, { regenerate: true });
    expect(fake.calls.length).toBeGreaterThan(0);
    expect(
      fake.calls.every((call) => (call.body.thinking as { type?: string }).type === 'disabled'),
    ).toBe(true);
    expect(fake.calls.every((call) => call.body.reasoning_effort === undefined)).toBe(true);

    setSetting(setupResult.db, 'llm.reasoningEffort', 'high');
    const before = fake.calls.length;
    await service.generate(setupResult.runId, { regenerate: true });
    const highCalls = fake.calls.slice(before);
    expect(
      highCalls.every((call) => (call.body.thinking as { type?: string }).type === 'enabled'),
    ).toBe(true);
    expect(highCalls.every((call) => call.body.reasoning_effort === 'high')).toBe(true);
  });

  it('非官方端点 + auto 不套官方价：消费未知、cost 为 null', async () => {
    const setupResult = await setup({
      batchSize: 10,
      formatProfile: 'object',
      model: 'deepseek-flash',
      pricingMode: 'auto',
      baseUrl: 'https://proxy.example.com/v1',
    });
    const fake = makeFakeFetch((call) => chatReply(JSON.stringify(suggestionsBody(call))));
    const result = await setupResult.service(fake.fetchImpl).generate(setupResult.runId, {
      regenerate: true,
    });
    expect(result.priced).toBe(false);
    expect(result.usd).toBeNull();
    expect(result.pricingStatus).toBe('unknown');
    const batch = setupResult.db.get<{ pricing_status: string; cost_amount: number | null }>(
      'SELECT pricing_status, cost_amount FROM llm_batches LIMIT 1',
    );
    expect(batch?.pricing_status).toBe('unknown');
    expect(batch?.cost_amount).toBeNull();
  });
});

describe('M2.1 并发', () => {
  it('concurrency 限制在飞请求数，默认串行可退', async () => {
    const setupResult = await setup({ batchSize: 1, formatProfile: 'object' });
    for (let index = 0; index < 20; index += 1) {
      setupResult.db.run(
        `INSERT INTO diff_entries (run_id, key, category, queued, en_value, zh_value, main_value, flags_json, term_hits_json)
         VALUES (?, ?, 'new', 1, ?, ?, NULL, '[]', '[]')`,
        [setupResult.runId, `parallel.test_${index}`, `Parallel ${index}`, `并行 ${index}`],
      );
    }
    setSetting(setupResult.db, 'llm.concurrency', '3');
    let active = 0;
    let maxActive = 0;
    const fake = makeFakeFetch((call) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise<Response>((resolve) => {
        setTimeout(() => {
          active -= 1;
          resolve(chatReply(JSON.stringify(suggestionsBody(call))));
        }, 5);
      }) as unknown as Response;
    });
    const result = await setupResult.service(fake.fetchImpl).generate(setupResult.runId, {
      regenerate: true,
    });
    expect(result.failed).toBe(0);
    expect(maxActive).toBeLessThanOrEqual(3);
    expect(maxActive).toBeGreaterThan(1);
  });
});

describe('M2.1 缓存兼容', () => {
  it('改 reasoning/maxTokens 不改变 cache key，旧结果继续命中', async () => {
    const setupResult = await setup({ batchSize: 10, formatProfile: 'object' });
    const fake = makeFakeFetch((call) => chatReply(JSON.stringify(suggestionsBody(call))));
    const service = setupResult.service(fake.fetchImpl);
    const first = await service.generate(setupResult.runId, { regenerate: false });
    expect(first.cached).toBe(0);
    const calls = fake.calls.length;

    setSetting(setupResult.db, 'llm.reasoningEffort', 'high');
    setSetting(setupResult.db, 'llm.maxTokens', '4096');
    const second = await service.generate(setupResult.runId, { regenerate: false });
    expect(second.cached).toBe(first.batches);
    expect(fake.calls.length).toBe(calls);
  });
});

describe('M2.1 预算跳过重试', () => {
  it('预算跳过批进入重跑范围；调高预算后可成功', async () => {
    const setupResult = await setup({ budget: 0.000001, batchSize: 1, formatProfile: 'object' });
    const fake = makeFakeFetch((call) => chatReply(JSON.stringify(suggestionsBody(call))));
    const service = setupResult.service(fake.fetchImpl);
    const first = await service.generate(setupResult.runId, { regenerate: true });
    expect(first.skippedBudget).toBeGreaterThan(0);
    expect(fake.calls).toHaveLength(0);

    setSetting(setupResult.db, 'llm.roundBudgetUsd', '1');
    const retried = await service.retryFailed(setupResult.runId, { regenerate: false });
    expect(retried.attempted).toBe(first.skippedBudget);
    expect(retried.failed).toBe(0);
    expect(retried.succeeded).toBe(first.skippedBudget);
    expect(fake.calls.length).toBeGreaterThan(0);
  });
});
