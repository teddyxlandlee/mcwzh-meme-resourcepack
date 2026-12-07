import type { FastifyInstance } from 'fastify';
import { buildSchema } from '../../shared/api';
import { AppError, parseInput } from '../lib/http';
import { getActorName } from '../lib/settings';
import type { AppServices } from '../services';

export async function registerBuildRoutes(
  app: FastifyInstance,
  services: AppServices,
): Promise<void> {
  const { db, runs, runner, build } = services;

  app.post('/api/runs/:id/build', async (request, reply) => {
    const runId = (request.params as { id: string }).id;
    runs.requireRun(runId);
    const active = runner.activeForRun(runId);
    if (active) {
      throw new AppError(409, 'RUN_BUSY', '该 run 已有进行中的任务', { jobId: active.id });
    }
    parseInput(buildSchema, request.body ?? {});
    const record = build.create(runId, getActorName(db));
    const job = runner.create('build_run', { buildId: record.id, runId }, runId);
    return reply.code(202).send({ jobId: job.id, buildId: record.id });
  });

  app.get('/api/runs/:id/builds', async (request) => {
    const runId = (request.params as { id: string }).id;
    runs.requireRun(runId);
    return { items: build.listForRun(runId) };
  });

  app.get('/api/builds', async () => ({ items: build.list(100) }));

  app.get('/api/builds/:buildId', async (request) => {
    const buildId = (request.params as { buildId: string }).buildId;
    void db;
    return build.get(buildId);
  });
}
