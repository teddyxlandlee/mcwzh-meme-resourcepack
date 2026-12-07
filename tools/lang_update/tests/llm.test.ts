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

async function setup(options: { budget?: number; batchSize?: number; formatProfile?: string } = {}): Promise<LlmSetup> {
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
  setSetting(context.db, 'llm.baseUrl', 'https://fake.llm/v1');
  setSetting(context.db, 'llm.model', 'fake-model');
  setSetting(context.db, 'llm.apiKey', SECRET);
  setSetting(context.db, 'llm.temperature', '0.3');
  setSetting(context.db, 'llm.maxTokens', '1024');
  setSetting(context.db, 'llm.batchSize', String(options.batchSize ?? 2));
  setSetting(context.db, 'llm.roundBudgetUsd', String(options.budget ?? 1));
  setSetting(context.db, 'llm.usdPerMInput', '1');
  setSetting(context.db, 'llm.usdPerMOutput', '2');
  setSetting(context.db, 'llm.promptVersion', 'memify-v1');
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
    const setupResult = await setup({ formatProfile: 'responses', batchSize: 10 });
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
    // 每个批最多一次：两批 → 两次调用
    expect(fake.calls.length).toBe(result.batches);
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
    expect(refs.some((ref) => ref.key === 'block.minecraft.packed_ice')).toBe(true);
    void server;
  });
});
