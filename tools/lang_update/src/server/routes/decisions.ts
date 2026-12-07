import type { FastifyInstance } from 'fastify';
import {
  applyTermSchema,
  bulkAcceptSchema,
  decisionSchema,
  decisionHistoryQuerySchema,
  reworkSchema,
} from '../../shared/api';
import { parseInput } from '../lib/http';
import { getActorName } from '../lib/settings';
import type { AppServices } from '../services';
import { decide, computeApplyTerm, listDecisionRevisions, rework, type DecisionDeps } from '../domain/review/decisions';
import { bulkAcceptKeep, bulkUndo, listBulkBatches } from '../domain/review/bulk';
import { getQueueEntry } from '../domain/review/queue';

export async function registerDecisionRoutes(
  app: FastifyInstance,
  services: AppServices,
): Promise<void> {
  const { db, config, glossary, matchers, runs } = services;
  const deps: DecisionDeps = { db, config, glossary };

  app.patch('/api/runs/:id/entries/:key', async (request) => {
    const params = request.params as { id: string; key: string };
    runs.requireRun(params.id);
    const input = parseInput(decisionSchema, request.body);
    const decision = decide(deps, {
      runId: params.id,
      key: params.key,
      verdict: input.verdict,
      value: input.value,
      sfwValue: input.sfwValue,
      sfcValue: input.sfcValue,
      note: input.note ?? null,
      actor: getActorName(db),
      expectedRevision: input.expectedRevision,
    });
    return {
      decision,
      entry: getQueueEntry(db, params.id, params.key, glossary, matchers, config),
    };
  });

  app.post('/api/runs/:id/entries/:key/rework', async (request) => {
    const params = request.params as { id: string; key: string };
    runs.requireRun(params.id);
    const input = parseInput(reworkSchema, request.body ?? {});
    const result = rework(deps, {
      runId: params.id,
      key: params.key,
      actor: getActorName(db),
      note: input.note ?? null,
    });
    return {
      removed: result.removed,
      entry: getQueueEntry(db, params.id, params.key, glossary, matchers, config),
    };
  });

  app.post('/api/runs/:id/entries/:key/apply-term', async (request) => {
    const params = request.params as { id: string; key: string };
    runs.requireRun(params.id);
    const input = parseInput(applyTermSchema, request.body ?? {});
    return computeApplyTerm(deps, {
      runId: params.id,
      key: params.key,
      glossaryId: input.glossaryId,
    });
  });

  app.get('/api/runs/:id/entries/:key/revisions', async (request) => {
    const params = request.params as { id: string; key: string };
    runs.requireRun(params.id);
    const query = parseInput(decisionHistoryQuerySchema, request.query);
    return { items: listDecisionRevisions(db, params.id, params.key, query.limit) };
  });

  app.post('/api/runs/:id/entries/bulk-accept', async (request) => {
    const params = request.params as { id: string };
    runs.requireRun(params.id);
    const input = parseInput(bulkAcceptSchema, request.body);
    return bulkAcceptKeep(deps, {
      runId: params.id,
      filter: input.filter,
      maxCount: input.maxCount,
      note: input.note ?? null,
      actor: getActorName(db),
    });
  });

  app.get('/api/runs/:id/entries/bulk-accept', async (request) => {
    const params = request.params as { id: string };
    runs.requireRun(params.id);
    return { items: listBulkBatches(db, params.id) };
  });

  app.post('/api/runs/:id/entries/bulk-accept/:batchId/undo', async (request) => {
    const params = request.params as { id: string; batchId: string };
    runs.requireRun(params.id);
    return bulkUndo(deps, {
      runId: params.id,
      batchId: params.batchId,
      actor: getActorName(db),
    });
  });
}
