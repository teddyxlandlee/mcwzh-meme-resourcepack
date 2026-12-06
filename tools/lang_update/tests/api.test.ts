import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app';
import { buildServices, type AppServices } from '../src/server/services';
import { sha1Hex } from '../src/server/lib/hash';
import { createTestContext, type TestContext } from './helpers';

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
    expect(capabilities.json().features.reviewQueue).toBe('read_only');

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
      headers: { origin: 'http://127.0.0.1:45170' },
      payload: { versionId: '26.4-rc-1' },
    });
    expect(allowed.statusCode).toBe(201);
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

    const readOnly = await app.inject({
      method: 'PATCH',
      url: `/api/runs/${runId}/entries/block.minecraft.chiseled_packed_ice`,
      payload: { verdict: 'KEEP' },
    });
    expect(readOnly.statusCode).toBe(404);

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

  it('占位接口返回 501，错误结构统一', async () => {
    if (!app) throw new Error('app 未初始化');
    const created = await createRun();
    const runId = created.json().run.id as string;

    for (const path of ['generate', 'writeback/preview', 'writeback/apply', 'writeback/rollback', 'build']) {
      const response = await app.inject({
        method: 'POST',
        url: `/api/runs/${runId}/${path}`,
        payload: {},
      });
      expect(response.statusCode).toBe(501);
      expect(response.json().error.code).toBe('NOT_IMPLEMENTED');
      expect(response.json().error.details.plannedIn).toBe('milestone-2');
    }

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
