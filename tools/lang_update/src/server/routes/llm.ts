import type { FastifyInstance } from 'fastify';
import {
  batchListQuerySchema,
  batchRetrySchema,
  candidateListQuerySchema,
  generateSchema,
} from '../../shared/api';
import { AppError, parseInput } from '../lib/http';
import type { AppServices } from '../services';
import { isLlmConfigured, readLlmConfig } from '../domain/llm/settings';
import { toCandidateDto } from '../domain/review/decisions';
import { escapeLike } from '../lib/sql';

export async function registerLlmRoutes(
  app: FastifyInstance,
  services: AppServices,
): Promise<void> {
  const { db, runs, runner, llm } = services;

  app.post('/api/runs/:id/generate', async (request, reply) => {
    const runId = (request.params as { id: string }).id;
    runs.requireRun(runId);
    const config = readLlmConfig(db);
    if (!isLlmConfigured(config)) {
      throw new AppError(409, 'LLM_NOT_CONFIGURED', '请先在设置页填写 base URL、模型与 API Key', {
        baseUrl: config.baseUrl.length > 0,
        model: config.model.length > 0,
        apiKey: config.apiKey !== null,
      });
    }
    const active = runner.activeForRun(runId);
    if (active) {
      throw new AppError(409, 'RUN_BUSY', '该 run 已有进行中的任务', { jobId: active.id });
    }
    const input = parseInput(generateSchema, request.body ?? {});
    const job = runner.create('generate_run', { runId, input }, runId);
    return reply.code(202).send({ jobId: job.id });
  });

  app.get('/api/runs/:id/batches', async (request) => {
    const runId = (request.params as { id: string }).id;
    runs.requireRun(runId);
    const query = parseInput(batchListQuerySchema, request.query);
    return llm.listBatches(runId, query.limit);
  });

  app.post('/api/runs/:id/batches/retry-failed', async (request, reply) => {
    const runId = (request.params as { id: string }).id;
    runs.requireRun(runId);
    const active = runner.activeForRun(runId);
    if (active) {
      throw new AppError(409, 'RUN_BUSY', '该 run 已有进行中的任务', { jobId: active.id });
    }
    const config = readLlmConfig(db);
    if (!isLlmConfigured(config)) {
      throw new AppError(409, 'LLM_NOT_CONFIGURED', '请先在设置页填写 base URL、模型与 API Key');
    }
    const input = parseInput(batchRetrySchema, request.body ?? {});
    const job = runner.create(
      'generate_run',
      { runId, retryFailed: true, input },
      runId,
    );
    return reply.code(202).send({ jobId: job.id });
  });

  app.get('/api/runs/:id/batches/:batchId/attempts', async (request) => {
    const params = request.params as { id: string; batchId: string };
    runs.requireRun(params.id);
    return { items: llm.listAttempts(params.batchId) };
  });

  app.post('/api/runs/:id/batches/:batchId/retry', async (request, reply) => {
    const params = request.params as { id: string; batchId: string };
    runs.requireRun(params.id);
    const active = runner.activeForRun(params.id);
    if (active) {
      throw new AppError(409, 'RUN_BUSY', '该 run 已有进行中的任务', { jobId: active.id });
    }
    const config = readLlmConfig(db);
    if (!isLlmConfigured(config)) {
      throw new AppError(409, 'LLM_NOT_CONFIGURED', '请先在设置页填写 base URL、模型与 API Key');
    }
    const input = parseInput(batchRetrySchema, request.body ?? {});
    const job = runner.create(
      'generate_run',
      { runId: params.id, retryBatchId: params.batchId, input },
      params.id,
    );
    return reply.code(202).send({ jobId: job.id });
  });

  app.get('/api/runs/:id/candidates', async (request) => {
    const runId = (request.params as { id: string }).id;
    runs.requireRun(runId);
    const query = parseInput(candidateListQuerySchema, request.query);
    const where: string[] = ['c.run_id = ?'];
    const params: Array<string | number> = [runId];
    if (query.verdict !== undefined) {
      where.push('c.verdict = ?');
      params.push(query.verdict);
    }
    if (query.q !== undefined && query.q.length > 0) {
      const needle = `%${escapeLike(query.q.toLowerCase())}%`;
      where.push(`lower(c.key) LIKE ? ESCAPE '\\'`);
      params.push(needle);
    }
    const whereSql = where.join(' AND ');
    const total =
      db.get<{ total: number }>(`SELECT COUNT(*) AS total FROM candidates c WHERE ${whereSql}`, params)
        ?.total ?? 0;
    const rows = db.all<{
      run_id: string;
      key: string;
      verdict: 'KEEP' | 'MODIFY' | 'REVIEW' | 'SKIP';
      value: string | null;
      evidence_json: string;
      evidence_refs_json: string;
      confidence: number | null;
      risks_json: string;
      batch_id: string | null;
      model: string;
      prompt_version: string;
      cached: number;
      created_at: string;
    }>(
      `SELECT * FROM candidates c WHERE ${whereSql}
       ORDER BY CASE c.verdict WHEN 'MODIFY' THEN 0 WHEN 'REVIEW' THEN 1 WHEN 'KEEP' THEN 2 ELSE 3 END, c.key
       LIMIT ? OFFSET ?`,
      [...params, query.pageSize, (query.page - 1) * query.pageSize],
    );
    return {
      total,
      page: query.page,
      pageSize: query.pageSize,
      items: rows.map((row) => ({ key: row.key, candidate: toCandidateDto(row) })),
    };
  });
}
