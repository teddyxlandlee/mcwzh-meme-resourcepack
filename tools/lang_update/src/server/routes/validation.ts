import type { FastifyInstance } from 'fastify';
import {
  reportQuerySchema,
  validationListQuerySchema,
} from '../../shared/api';
import { AppError, parseInput } from '../lib/http';
import type { AppServices } from '../services';
import { ensureRunValidations, listValidations } from '../domain/validation/recompute';
import { readThresholds } from '../domain/review/context';

export async function registerValidationRoutes(
  app: FastifyInstance,
  services: AppServices,
): Promise<void> {
  const { db, config, glossary, runner, reports, runs } = services;

  app.post('/api/runs/:id/validate', async (request, reply) => {
    const runId = (request.params as { id: string }).id;
    runs.requireRun(runId);
    const active = runner.activeForRun(runId);
    if (active) {
      throw new AppError(409, 'RUN_BUSY', '该 run 已有进行中的任务', { jobId: active.id });
    }
    const job = runner.create('validate_run', { runId }, runId);
    return reply.code(202).send({ jobId: job.id });
  });

  app.get('/api/runs/:id/validations', async (request) => {
    const runId = (request.params as { id: string }).id;
    runs.requireRun(runId);
    const query = parseInput(validationListQuerySchema, request.query);
    ensureRunValidations(db, config, glossary, runId);
    const page = listValidations(db, runId, query);
    return {
      runId,
      ...page,
      thresholds: readThresholds(db),
      glossary: glossary.getMeta(),
    };
  });

  app.get('/api/runs/:id/report', async (request, reply) => {
    const runId = (request.params as { id: string }).id;
    runs.requireRun(runId);
    const query = parseInput(reportQuerySchema, request.query);
    const report = reports.runReport(runId, query.format);
    return reply
      .header('content-disposition', `attachment; filename="${report.filename}"`)
      .type(report.contentType)
      .send(report.content);
  });
}
