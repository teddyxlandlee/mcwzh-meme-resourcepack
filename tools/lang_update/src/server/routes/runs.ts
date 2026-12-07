import type { FastifyInstance } from 'fastify';
import { createRunSchema, fetchRunSchema, listRunsQuerySchema, queueQuerySchema } from '../../shared/api';
import { AppError, parseInput } from '../lib/http';
import { getActorName } from '../lib/settings';
import type { AppServices } from '../services';
import { getQueueEntry, getQueuePage } from '../domain/review/queue';

export async function registerRunRoutes(
  app: FastifyInstance,
  services: AppServices,
): Promise<void> {
  const { db, config, runs, runner, fetchService, glossary, matchers } = services;

  app.post('/api/runs', async (request, reply) => {
    const input = parseInput(createRunSchema, request.body);
    const result = await runs.create(input.versionId, getActorName(db));
    return reply.code(result.created ? 201 : 200).send(result);
  });

  app.get('/api/runs', async (request) => {
    const query = parseInput(listRunsQuerySchema, request.query);
    return { items: runs.list(query.limit) };
  });

  app.get('/api/runs/:id', async (request) => {
    const runId = (request.params as { id: string }).id;
    return runs.get(runId);
  });

  /** 评审页刷新/离开后回来时，用它重新接上正在跑的任务，避免误报 RUN_BUSY。 */
  app.get('/api/runs/:id/jobs/active', async (request) => {
    const runId = (request.params as { id: string }).id;
    runs.requireRun(runId);
    return { job: runner.activeForRun(runId) };
  });

  app.post('/api/runs/:id/fetch', async (request, reply) => {
    const runId = (request.params as { id: string }).id;
    runs.requireRun(runId);
    const active = runner.activeForRun(runId);
    if (active) {
      throw new AppError(409, 'RUN_BUSY', '该 run 已有进行中的任务', { jobId: active.id });
    }
    const input = parseInput(fetchRunSchema, request.body ?? {});
    const job = runner.create('fetch_run', { runId, refresh: input.refresh }, runId);
    return reply.code(202).send({ jobId: job.id });
  });

  app.post('/api/runs/:id/diff', async (request, reply) => {
    const runId = (request.params as { id: string }).id;
    const run = runs.requireRun(runId);
    const active = runner.activeForRun(runId);
    if (active) {
      throw new AppError(409, 'RUN_BUSY', '该 run 已有进行中的任务', { jobId: active.id });
    }
    if (!fetchService.isCached(run.version_id)) {
      throw new AppError(409, 'ARTIFACTS_MISSING', '本地缺少完整的 en_us/zh_cn 缓存，请先抓取', {
        versionId: run.version_id,
      });
    }
    const job = runner.create('diff_run', { runId }, runId);
    return reply.code(202).send({ jobId: job.id });
  });

  app.get('/api/runs/:id/entries', async (request) => {
    const runId = (request.params as { id: string }).id;
    const query = parseInput(queueQuerySchema, request.query);
    runs.requireRun(runId);
    return getQueuePage(db, runId, query, glossary, matchers, config);
  });

  app.get('/api/runs/:id/entries/:key', async (request) => {
    const params = request.params as { id: string; key: string };
    runs.requireRun(params.id);
    return getQueueEntry(db, params.id, params.key, glossary, matchers, config);
  });
}
