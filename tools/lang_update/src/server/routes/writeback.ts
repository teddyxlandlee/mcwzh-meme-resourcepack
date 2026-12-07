import type { FastifyInstance } from 'fastify';
import {
  reportQuerySchema,
  writebackApplySchema,
  writebackRollbackSchema,
} from '../../shared/api';
import { AppError, parseInput } from '../lib/http';
import { getActorName } from '../lib/settings';
import type { AppServices } from '../services';

export async function registerWritebackRoutes(
  app: FastifyInstance,
  services: AppServices,
): Promise<void> {
  const { runs, runner, writeback, reports, db } = services;

  const assertIdle = (runId: string): void => {
    const active = runner.activeForRun(runId);
    if (active) {
      throw new AppError(409, 'RUN_BUSY', '该 run 已有进行中的任务，暂不能写回', {
        jobId: active.id,
      });
    }
  };

  app.post('/api/runs/:id/writeback/preview', async (request) => {
    const runId = (request.params as { id: string }).id;
    runs.requireRun(runId);
    assertIdle(runId);
    return writeback.preview(runId, getActorName(db));
  });

  app.post('/api/runs/:id/writeback/apply', async (request) => {
    const runId = (request.params as { id: string }).id;
    runs.requireRun(runId);
    assertIdle(runId);
    const input = parseInput(writebackApplySchema, request.body);
    return writeback.apply(runId, {
      writebackId: input.writebackId,
      actor: getActorName(db),
      ignoreValidationErrors: input.ignoreValidationErrors,
    });
  });

  app.post('/api/runs/:id/writeback/rollback', async (request) => {
    const runId = (request.params as { id: string }).id;
    runs.requireRun(runId);
    assertIdle(runId);
    const input = parseInput(writebackRollbackSchema, request.body);
    return { writeback: writeback.rollback(runId, { writebackId: input.writebackId, actor: getActorName(db) }) };
  });

  app.get('/api/runs/:id/writeback', async (request) => {
    const runId = (request.params as { id: string }).id;
    runs.requireRun(runId);
    return {
      latest: writeback.latest(runId),
      items: writeback.list(runId),
    };
  });

  app.get('/api/runs/:id/writeback/:writebackId/report', async (request, reply) => {
    const params = request.params as { id: string; writebackId: string };
    runs.requireRun(params.id);
    const query = parseInput(reportQuerySchema, request.query);
    const report = reports.writebackReport(params.id, params.writebackId, query.format);
    return reply
      .header('content-disposition', `attachment; filename="${report.filename}"`)
      .type(report.contentType)
      .send(report.content);
  });

  app.get('/api/runs/:id/writeback/:writebackId', async (request) => {
    const params = request.params as { id: string; writebackId: string };
    runs.requireRun(params.id);
    const dto = writeback.get(params.writebackId);
    if (dto.runId !== params.id) {
      throw new AppError(404, 'WRITEBACK_NOT_FOUND', '写回不属于该 run');
    }
    return dto;
  });
}
