import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app';
import { buildServices, type AppServices } from '../src/server/services';
import { sha1Hex } from '../src/server/lib/hash';
import { createTestContext, writeSafeWords, type TestContext } from './helpers';

let ctx: TestContext | null = null;
let app: FastifyInstance | null = null;
let services: AppServices | null = null;

beforeEach(async () => {
  ctx = createTestContext();
  services = buildServices(ctx.db, ctx.config, { fetchImpl: ctx.server.fetchImpl });
  app = await buildApp({
    db: ctx.db,
    config: ctx.config,
    services,
    logger: false,
  });
});

afterEach(async () => {
  await app?.close();
  ctx?.cleanup();
  app = null;
  ctx = null;
  services = null;
});

async function createRun(versionId = '26.4-rc-1') {
  if (!app) throw new Error('app 未初始化');
  const response = await app.inject({
    method: 'POST',
    url: '/api/runs',
    payload: { versionId },
  });
  return response;
}

async function waitForJob(jobId: string) {
  if (!app) throw new Error('app 未初始化');
  for (let i = 0; i < 200; i += 1) {
    const response = await app.inject({ method: 'GET', url: `/api/jobs/${jobId}` });
    const job = response.json() as { status: string; error: unknown };
    if (job.status === 'succeeded' || job.status === 'failed' || job.status === 'canceled') {
      return job;
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error('任务超时');
}

async function startFetch(runId: string) {
  if (!app) throw new Error('app 未初始化');
  const response = await app.inject({
    method: 'POST',
    url: `/api/runs/${runId}/fetch`,
    payload: {},
  });
  expect(response.statusCode).toBe(202);
  const { jobId } = response.json() as { jobId: string };
  const job = await waitForJob(jobId);
  expect(job.status).toBe('succeeded');
  return jobId;
}

describe('HTTP API', () => {
  it('健康检查 / 能力 / 设置', async () => {
    if (!app) throw new Error('app 未初始化');
    const health = await app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json().repo.missing).toEqual([]);
    expect(health.json().db).toBe('ok');

    const capabilities = await app.inject({ method: 'GET', url: '/api/capabilities' });
    expect(capabilities.json().matchers).toEqual(['exact']);
    expect(capabilities.json().features.reviewQueue).toBe('ok');

    const settings = await app.inject({ method: 'GET', url: '/api/settings' });
    expect(settings.json().actorName).toBe('local');

    const patched = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { actorName: 'tester' },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().actorName).toBe('tester');
  });

  it('run 的活动任务端点：评审页可重新接上后台任务', async () => {
    if (!app || !services) throw new Error('app 未初始化');
    const created = await createRun();
    const runId = (created.json() as { run: { id: string } }).run.id;
    services.db.run(
      `INSERT INTO jobs (id, type, run_id, status, phase, progress, message, payload_json, created_at)
       VALUES ('active-job-test', 'generate_run', ?, 'running', 'llm_batch', 0.5, '测试', '{}', ?)`,
      [runId, '2026-12-07T05:00:00.000Z'],
    );
    const response = await app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/jobs/active`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().job.id).toBe('active-job-test');
  });

  it('精确版本：缺失时 404 并给相近版本', async () => {
    const missing = await createRun('26.4-rc-2');
    expect(missing.statusCode).toBe(404);
    const body = missing.json();
    expect(body.error.code).toBe('VERSION_NOT_FOUND');
    expect(body.error.details.suggestions).toContain('26.4-rc-1');
  });

  it('创建 run 幂等复用，并出现在列表里', async () => {
    if (!app) throw new Error('app 未初始化');
    const first = await createRun();
    expect(first.statusCode).toBe(201);
    const firstBody = first.json();
    expect(firstBody.created).toBe(true);
    expect(firstBody.run.status).toBe('created');

    const second = await createRun();
    expect(second.statusCode).toBe(200);
    expect(second.json().created).toBe(false);
    expect(second.json().run.id).toBe(firstBody.run.id);

    const list = await app.inject({ method: 'GET', url: '/api/runs' });
    expect(list.json().items).toHaveLength(1);
  });

  it('Origin 白名单校验', async () => {
    if (!app) throw new Error('app 未初始化');
    const evil = await app.inject({
      method: 'POST',
      url: '/api/runs',
      headers: { origin: 'http://evil.example' },
      payload: { versionId: '26.4-rc-1' },
    });
    expect(evil.statusCode).toBe(403);
    expect(evil.json().error.code).toBe('ORIGIN_NOT_ALLOWED');

    const allowed = await app.inject({
      method: 'POST',
      url: '/api/runs',
      headers: { origin: 'http://127.0.0.1:43779' },
      payload: { versionId: '26.4-rc-1' },
    });
    expect(allowed.statusCode).toBe(201);
  });

  it('安全词 CRUD 与追溯', async () => {
    if (!app || !ctx) throw new Error('app 未初始化');
    writeSafeWords(ctx, []);

    const created = await app.inject({
      method: 'POST',
      url: '/api/safe-words',
      payload: { from: '死', sfc: '失败', note: '初建' },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().revision.action).toBe('create');

    const list = await app.inject({ method: 'GET', url: '/api/safe-words' });
    expect(list.statusCode).toBe(200);
    expect(list.json().replacements).toEqual([{ from: '死', sfw: null, sfc: '失败' }]);

    const updated = await app.inject({
      method: 'POST',
      url: '/api/safe-words/update',
      payload: { originalFrom: '死', from: '死亡', sfc: '失败' },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().revision.action).toBe('update');

    const revisions = await app.inject({
      method: 'GET',
      url: `/api/safe-words/revisions?from=${encodeURIComponent('死亡')}&limit=10`,
    });
    expect(revisions.statusCode).toBe(200);
    expect(
      (revisions.json().items as Array<{ action: string }>).map((item) => item.action),
    ).toEqual(['update', 'create']);

    const removed = await app.inject({
      method: 'POST',
      url: '/api/safe-words/delete',
      payload: { from: '死亡', note: '清理' },
    });
    expect(removed.statusCode).toBe(200);
    expect(removed.json().revision.action).toBe('delete');

    const after = await app.inject({ method: 'GET', url: '/api/safe-words' });
    expect(after.json().replacements).toEqual([]);
  });

  it('安全词空串目标与 null 区分', async () => {
    if (!app || !ctx) throw new Error('app 未初始化');
    writeSafeWords(ctx, []);
    const created = await app.inject({
      method: 'POST',
      url: '/api/safe-words',
      payload: { from: '♂', sfw: '', sfc: '' },
    });
    expect(created.statusCode).toBe(201);

    const list = await app.inject({ method: 'GET', url: '/api/safe-words' });
    expect(list.json().replacements).toEqual([{ from: '♂', sfw: '', sfc: '' }]);

    const nullTarget = await app.inject({
      method: 'POST',
      url: '/api/safe-words',
      payload: { from: '死', sfw: null, sfc: '' },
    });
    expect(nullTarget.statusCode).toBe(201);
    const after = await app.inject({ method: 'GET', url: '/api/safe-words' });
    expect(
      (after.json().replacements as Array<{ from: string; sfw: string | null; sfc: string | null }>).find(
        (word) => word.from === '死',
      ),
    ).toEqual({ from: '死', sfw: null, sfc: '' });
  });

  it('安全词顺序模式与重排', async () => {
    if (!app || !ctx) throw new Error('app 未初始化');
    writeSafeWords(ctx, []);

    for (const [from, sfc] of [
      ['死', '失败'],
      ['啊我死了', '失败了'],
    ] as const) {
      const created = await app.inject({
        method: 'POST',
        url: '/api/safe-words',
        payload: { from, sfc },
      });
      expect(created.statusCode).toBe(201);
    }

    const manual = await app.inject({
      method: 'POST',
      url: '/api/safe-words/mode',
      payload: { orderMode: 'manual', note: '需要手动排序' },
    });
    expect(manual.statusCode).toBe(200);
    expect(manual.json().revision.mode).toBe('manual');

    const reordered = await app.inject({
      method: 'POST',
      url: '/api/safe-words/reorder',
      payload: { froms: ['死', '啊我死了'] },
    });
    expect(reordered.statusCode).toBe(200);
    expect(reordered.json().revision.order).toEqual(['死', '啊我死了']);

    const list = await app.inject({ method: 'GET', url: '/api/safe-words' });
    expect(list.json().orderMode).toBe('manual');
    expect(
      (list.json().replacements as Array<{ from: string }>).map((word) => word.from),
    ).toEqual(['死', '啊我死了']);

    const orders = await app.inject({
      method: 'GET',
      url: '/api/safe-words/order-revisions?limit=10',
    });
    expect(orders.statusCode).toBe(200);
    expect(
      (orders.json().items as Array<{ mode: string }>).map((item) => item.mode),
    ).toEqual(['manual', 'manual']);

    const auto = await app.inject({
      method: 'POST',
      url: '/api/safe-words/mode',
      payload: { orderMode: 'auto' },
    });
    expect(auto.statusCode).toBe(200);
    const sorted = await app.inject({ method: 'GET', url: '/api/safe-words' });
    expect(
      (sorted.json().replacements as Array<{ from: string }>).map((word) => word.from),
    ).toEqual(['啊我死了', '死']);
  });

  it('已发布值精确查询：旁证展开用', async () => {
    if (!app) throw new Error('app 未初始化');
    const created = await createRun();
    const runId = (created.json() as { run: { id: string } }).run.id;
    const keys = 'block.minecraft.packed_ice,existing.key,missing.key';
    const response = await app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/published?keys=${encodeURIComponent(keys)}`,
    });
    expect(response.statusCode).toBe(200);
    const items = response.json().items as Array<{
      key: string;
      main: string | null;
      sfw: string | null;
      sfc: string | null;
    }>;
    expect(items.map((item) => item.key)).toEqual(keys.split(','));
    expect(items[0]).toEqual({
      key: 'block.minecraft.packed_ice',
      main: '商 品 冰',
      sfw: null,
      sfc: null,
    });
    expect(items[1]?.sfc).toBe('安全值');
    expect(items[2]).toEqual({
      key: 'missing.key',
      main: null,
      sfw: null,
      sfc: null,
    });

    const empty = await app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/published?keys=`,
    });
    expect(empty.statusCode).toBe(400);
  });

  it('裁决级 sfw/sfc 覆盖：接口保存并回读', async () => {
    if (!app) throw new Error('app 未初始化');
    const created = await createRun();
    const runId = (created.json() as { run: { id: string } }).run.id;
    await startFetch(runId);

    const key = 'block.minecraft.packed_ice_bricks';
    const saved = await app.inject({
      method: 'PATCH',
      url: `/api/runs/${runId}/entries/${encodeURIComponent(key)}`,
      payload: {
        verdict: 'modify',
        value: '商 品 冰砖',
        sfwValue: '商品 冰砖',
        sfcValue: '商品 冰砖（安全）',
      },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().decision.sfwValue).toBe('商品 冰砖');
    expect(saved.json().decision.sfcValue).toBe('商品 冰砖（安全）');

    const queue = await app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/entries?pageSize=10&q=${encodeURIComponent('packed_ice_bricks')}`,
    });
    const item = (queue.json().items as Array<{ key: string; decision: { sfwValue: string } | null }>).find(
      (entry) => entry.key === key,
    );
    expect(item?.decision?.sfwValue).toBe('商品 冰砖');
  });

  it('抓取 job → diffed；队列可读且无裁决写入口', async () => {
    if (!app) throw new Error('app 未初始化');
    const created = await createRun();
    const runId = created.json().run.id as string;
    const jobId = await startFetch(runId);

    const detail = await app.inject({ method: 'GET', url: `/api/runs/${runId}` });
    expect(detail.statusCode).toBe(200);
    const run = detail.json();
    expect(run.status).toBe('diffed');
    expect(run.version.id).toBe('26.4-rc-1');
    expect(run.stats.categories.new).toBe(2);
    expect(run.stats.categories.en_only).toBe(1);
    expect(run.stats.categories.changed_zh).toBeNull();
    expect(run.stats.baselineMissing).toBe(true);
    expect(run.stats.extras.publishedOnlyKeys).toBe(1);
    expect(run.layers).toHaveLength(3);

    const entries = await app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/entries?pageSize=10`,
    });
    expect(entries.statusCode).toBe(200);
    expect(entries.json().total).toBe(3);

    const decided = await app.inject({
      method: 'PATCH',
      url: `/api/runs/${runId}/entries/block.minecraft.chiseled_packed_ice`,
      payload: { verdict: 'keep' },
    });
    expect(decided.statusCode).toBe(200);
    expect(decided.json().decision.verdict).toBe('keep');
    expect(decided.json().entry.decision.verdict).toBe('keep');

    const reworked = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/entries/block.minecraft.chiseled_packed_ice/rework`,
      payload: {},
    });
    expect(reworked.statusCode).toBe(200);
    expect(reworked.json().removed).toBe(true);

    // 已结束任务的 SSE 会先推 snapshot 再推 done 后关闭。
    const sse = await app.inject({
      method: 'GET',
      url: `/api/jobs/${jobId}/events`,
    });
    expect(sse.statusCode).toBe(200);
    expect(sse.body).toContain('event: snapshot');
    expect(sse.body).toContain('event: done');
  });

  it('术语 CRUD / 批准 / 预览，并影响队列命中', async () => {
    if (!app) throw new Error('app 未初始化');
    const created = await createRun();
    const runId = created.json().run.id as string;
    await startFetch(runId);

    const invalid = await app.inject({ method: 'POST', url: '/api/glossary', payload: {} });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('VALIDATION_ERROR');
    expect(Array.isArray(invalid.json().error.details.issues)).toBe(true);

    const createEntry = await app.inject({
      method: 'POST',
      url: '/api/glossary',
      payload: {
        en: 'Packed Ice',
        aliases: ['Packed Ice Block'],
        zhCn: '浮冰',
        zhMeme: '商 品 冰',
        severity: 'error',
        matchMode: 'exact',
      },
    });
    expect(createEntry.statusCode).toBe(201);
    const entry = createEntry.json().entry;
    expect(entry.status).toBe('draft');

    const approve = await app.inject({
      method: 'POST',
      url: `/api/glossary/${entry.id}/approve`,
      payload: { expectedRevision: 1, note: '验收术语' },
    });
    expect(approve.statusCode).toBe(200);
    expect(approve.json().entry.status).toBe('approved');

    const preview = await app.inject({
      method: 'POST',
      url: '/api/term-match/preview',
      payload: { text: 'Chiseled Packed Ice Bricks' },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().hits.length).toBeGreaterThan(0);

    const queued = await app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/entries?term=hit`,
    });
    expect(queued.statusCode).toBe(200);
    expect(queued.json().total).toBe(2);

    const conflict = await app.inject({
      method: 'POST',
      url: '/api/glossary',
      payload: { en: 'Packed Ice', zhMeme: '别的' },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('GLOSSARY_CONFLICT');
  });

  it('显式归档基线后重算 diff，changed_* 从 null 变成具体数字；删除基线再变回 null', async () => {
    if (!app || !ctx) throw new Error('app 未初始化');
    const created = await createRun();
    const runId = created.json().run.id as string;
    await startFetch(runId);

    // 手工造一份比目标版本更早的基线内容（en 相同、zh 有一处不同）。
    const baselineEn = ctx.fixture.en;
    const baselineZh = { ...ctx.fixture.zh, 'existing.key': '旧官方' };
    const baselineDir = join(ctx.config.baselinesDir, 'base1');
    mkdirSync(baselineDir, { recursive: true });
    const enText = JSON.stringify(baselineEn, null, 2);
    const zhText = JSON.stringify(baselineZh, null, 2);
    writeFileSync(join(baselineDir, 'en_us.json'), enText);
    writeFileSync(join(baselineDir, 'zh_cn.json'), zhText);
    ctx.db.run(
      `INSERT INTO versions (id, type, release_time, meta_url, metadata_json, fetched_at)
       VALUES ('base1', 'snapshot', '2026-11-01T00:00:00.000Z', 'u', '{}', ?)`,
      [new Date().toISOString()],
    );
    ctx.db.run(
      `INSERT INTO baselines (
         version_id, en_us_rel_path, zh_cn_rel_path, en_us_sha1, zh_cn_sha1,
         release_time, archived_at, archived_by, note
       ) VALUES ('base1', 'baselines/base1/en_us.json', 'baselines/base1/zh_cn.json', ?, ?, ?, ?, 'tester', '测试基线')`,
      [
        sha1Hex(enText),
        sha1Hex(zhText),
        '2026-11-01T00:00:00.000Z',
        new Date().toISOString(),
      ],
    );

    const diffResponse = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/diff`,
      payload: {},
    });
    expect(diffResponse.statusCode).toBe(202);
    const job = await waitForJob(diffResponse.json().jobId);
    expect(job.status).toBe('succeeded');

    const detail = await app.inject({ method: 'GET', url: `/api/runs/${runId}` });
    const stats = detail.json().stats;
    expect(stats.baselineMissing).toBe(false);
    expect(stats.categories).toEqual({
      new: 2,
      en_only: 1,
      changed_zh: 1,
      changed_en: 0,
      removed: 0,
      unchanged: 2,
    });
    expect(stats.unknownCategories).toEqual([]);
    expect(detail.json().baseline.versionId).toBe('base1');

    const baselines = await app.inject({ method: 'GET', url: '/api/baselines' });
    expect(baselines.json().items).toHaveLength(1);

    const removed = await app.inject({ method: 'DELETE', url: '/api/baselines/base1' });
    expect(removed.statusCode).toBe(204);

    const diffAgain = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/diff`,
      payload: {},
    });
    const jobAgain = await waitForJob(diffAgain.json().jobId);
    expect(jobAgain.status).toBe('succeeded');
    const detailAgain = await app.inject({ method: 'GET', url: `/api/runs/${runId}` });
    expect(detailAgain.json().stats.categories.changed_zh).toBeNull();
  });

  it('里程碑 2 端点走真实实现，错误码不再 501', async () => {
    if (!app) throw new Error('app 未初始化');
    const created = await createRun();
    const runId = created.json().run.id as string;

    const generate = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/generate`,
      payload: {},
    });
    expect(generate.statusCode).toBe(409);
    expect(generate.json().error.code).toBe('LLM_NOT_CONFIGURED');

    const preview = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/writeback/preview`,
      payload: {},
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().blockers.map((blocker: { code: string }) => blocker.code)).toContain(
      'NOTHING_TO_WRITEBACK',
    );

    const apply = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/writeback/apply`,
      payload: { writebackId: 'missing', confirm: true },
    });
    expect(apply.statusCode).toBe(404);
    expect(apply.json().error.code).toBe('WRITEBACK_NOT_FOUND');

    const build = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/build`,
      payload: { target: 'preset-all', confirm: true },
    });
    expect(build.statusCode).toBe(409);
    expect(build.json().error.code).toBe('BUILD_PREREQUISITE');

    const unknown = await app.inject({ method: 'GET', url: '/api/does-not-exist' });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error.code).toBe('NOT_FOUND');
  });

  it('上游失败返回 502 UPSTREAM_ERROR', async () => {
    if (!app || !ctx) throw new Error('app 未初始化');
    ctx.server.tamperZhCn = true;
    const created = await createRun();
    const response = await app.inject({
      method: 'POST',
      url: `/api/runs/${created.json().run.id}/fetch`,
      payload: {},
    });
    expect(response.statusCode).toBe(202);
    const job = await waitForJob(response.json().jobId);
    expect(job.status).toBe('failed');
    expect((job.error as { code: string; details: { phase?: string } }).code).toBe('UPSTREAM_ERROR');
    expect((job.error as { details: { phase?: string } }).details.phase).toBe('zh_cn');

    const detail = await app.inject({
      method: 'GET',
      url: `/api/runs/${created.json().run.id}`,
    });
    expect(detail.json().status).toBe('failed');
    expect(detail.json().error.code).toBe('UPSTREAM_ERROR');
  });
});

describe('里程碑 2 API', () => {
  it('单条裁决 / 修订史 / 打回 / 套用术语', async () => {
    if (!app) throw new Error('app 未初始化');
    const created = await createRun();
    const runId = created.json().run.id as string;
    await startFetch(runId);

    const key = 'block.minecraft.packed_ice_bricks';
    const decided = await app.inject({
      method: 'PATCH',
      url: `/api/runs/${runId}/entries/${encodeURIComponent(key)}`,
      payload: { verdict: 'keep', note: '跟官方' },
    });
    expect(decided.statusCode).toBe(200);
    expect(decided.json().decision.finalValue).toBe('浮冰砖');
    expect(decided.json().entry.validation).not.toBeNull();

    const revisions = await app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/entries/${encodeURIComponent(key)}/revisions`,
    });
    expect(revisions.json().items[0].action).toBe('decided');

    // 术语：新建 + 批准；读取队列时惰性重算命中。
    const term = await app.inject({
      method: 'POST',
      url: '/api/glossary',
      payload: {
        en: 'Packed Ice',
        zhCn: '浮冰',
        zhMeme: '商 品 冰',
        aliases: [],
        severity: 'error',
      },
    });
    const glossaryId = term.json().entry.id as string;
    await app.inject({
      method: 'POST',
      url: `/api/glossary/${glossaryId}/approve`,
      payload: { expectedRevision: 1 },
    });
    const queue = await app.inject({ method: 'GET', url: `/api/runs/${runId}/entries?pageSize=10` });
    expect(queue.statusCode).toBe(200);

    const appliedTerm = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/entries/${encodeURIComponent(key)}/apply-term`,
      payload: {},
    });
    expect(appliedTerm.statusCode).toBe(200);
    expect(appliedTerm.json().value).toBe('商 品 冰砖');

    const reworked = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/entries/${encodeURIComponent(key)}/rework`,
      payload: { note: '重来' },
    });
    expect(reworked.json().removed).toBe(true);
  });

  it('批量接受 / 撤回 / 纯人工模式', async () => {
    if (!app) throw new Error('app 未初始化');
    const created = await createRun();
    const runId = created.json().run.id as string;
    await startFetch(runId);

    const bulk = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/entries/bulk-accept`,
      payload: { filter: { sort: 'category' }, maxCount: 200, confirm: true },
    });
    expect(bulk.statusCode).toBe(200);
    expect(bulk.json().accepted).toBeGreaterThan(0);

    const batches = await app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/entries/bulk-accept`,
    });
    expect(batches.json().items[0].undoneAt).toBeNull();

    const undo = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/entries/bulk-accept/${bulk.json().batchId as string}/undo`,
      payload: {},
    });
    expect(undo.json().removed).toBe(bulk.json().accepted);

    const twice = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/entries/bulk-accept/${bulk.json().batchId as string}/undo`,
      payload: {},
    });
    expect(twice.statusCode).toBe(409);
  });

  it('全量校验任务 / 校验清单', async () => {
    if (!app) throw new Error('app 未初始化');
    const created = await createRun();
    const runId = created.json().run.id as string;
    await startFetch(runId);

    await app.inject({
      method: 'PATCH',
      url: `/api/runs/${runId}/entries/${encodeURIComponent('block.minecraft.packed_ice_bricks')}`,
      payload: { verdict: 'modify', value: '商 品 冰砖' },
    });

    const accepted = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/validate`,
      payload: {},
    });
    expect(accepted.statusCode).toBe(202);
    const job = await waitForJob(accepted.json().jobId as string);
    expect(job.status).toBe('succeeded');

    const list = await app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/validations?pageSize=10`,
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().summary.pending).toBeGreaterThan(0);
    expect(list.json().items.length).toBeGreaterThan(0);
  });

  it('写回预演 / 报告导出 / 翻旧账 CRUD / 术语影响面 / 设置', async () => {
    if (!app) throw new Error('app 未初始化');
    const created = await createRun();
    const runId = created.json().run.id as string;
    await startFetch(runId);

    const preview = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/writeback/preview`,
      payload: {},
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().blockers.map((blocker: { code: string }) => blocker.code)).toContain(
      'NOTHING_TO_WRITEBACK',
    );

    const report = await app.inject({ method: 'GET', url: `/api/runs/${runId}/report?format=md` });
    expect(report.statusCode).toBe(200);
    expect(report.headers['content-type']).toContain('text/markdown');

    const legacy = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/legacy`,
      payload: { layer: 'main', key: 'block.minecraft.packed_ice', afterValue: '商 品 冰', note: '翻旧账' },
    });
    expect(legacy.statusCode).toBe(201);
    const correctionId = legacy.json().correction.id as string;

    const corrections = await app.inject({
      method: 'GET',
      url: `/api/runs/${runId}/legacy/corrections`,
    });
    expect(corrections.json().items).toHaveLength(1);

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/runs/${runId}/legacy/${correctionId}`,
      payload: { afterValue: '商 品 冰（改）' },
    });
    expect(patched.json().correction.afterValue).toBe('商 品 冰（改）');

    const search = await app.inject({ method: 'GET', url: `/api/runs/${runId}/legacy?q=packed_ice` });
    expect(search.statusCode).toBe(200);
    expect(search.json().total).toBeGreaterThan(0);

    const discarded = await app.inject({
      method: 'DELETE',
      url: `/api/runs/${runId}/legacy/${correctionId}`,
    });
    expect(discarded.json().discarded).toBe(true);

    const term = await app.inject({
      method: 'POST',
      url: '/api/glossary',
      payload: { en: 'Packed Ice', zhCn: '浮冰', zhMeme: '商 品 冰', aliases: [] },
    });
    const impact = await app.inject({
      method: 'GET',
      url: `/api/glossary/${term.json().entry.id as string}/impact`,
    });
    expect(impact.statusCode).toBe(200);
    expect(impact.json().main).toBeGreaterThan(0);
    expect(impact.json().runId).toBe(runId);

    const settings = await app.inject({ method: 'GET', url: '/api/settings' });
    expect(settings.statusCode).toBe(200);
    expect(settings.json().llm.apiKeySet).toBe(false);
    expect(settings.json().llm.baseUrl).toBe('');
    expect(settings.json().llm.reasoningEffort).toBe('off');
    expect(settings.json().llm.officialEndpoint).toBe(false);
    expect(settings.json().llm.concurrency).toBe(1);
    expect(settings.json().llm.effectiveBatchSize).toBe(40);
    expect(settings.json().validation.maxChars).toBe(200);
    expect(settings.json().safeWords).toBeDefined();
    expect(settings.json().build.prerequisites.length).toBeGreaterThan(0);

    const cleared = await app.inject({ method: 'DELETE', url: '/api/settings/llm/capabilities' });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().items).toEqual([]);
  });

  it('打包前置条件缺失返回具体路径', async () => {
    if (!app) throw new Error('app 未初始化');
    const created = await createRun();
    const runId = created.json().run.id as string;
    await startFetch(runId);
    const build = await app.inject({
      method: 'POST',
      url: `/api/runs/${runId}/build`,
      payload: { target: 'preset-all', confirm: true },
    });
    expect(build.statusCode).toBe(409);
    expect(build.json().error.code).toBe('BUILD_PREREQUISITE');
    expect(build.json().error.details.missing).toContain('preset_build.js');
  });
});
