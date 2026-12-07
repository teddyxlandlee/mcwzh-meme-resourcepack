import type { FastifyInstance } from 'fastify';
import {
  legacyCreateSchema,
  legacySearchQuerySchema,
  legacyUpdateSchema,
  publishedLookupQuerySchema,
} from '../../shared/api';
import { parseInput } from '../lib/http';
import { getActorName } from '../lib/settings';
import type { AppServices } from '../services';
import { searchLegacy } from '../domain/legacy/search';
import { lookupPublishedValues } from '../domain/published/layers';
import {
  discardCorrection,
  ensureCorrectionsValidated,
  getCorrection,
  listCorrections,
  updateCorrection,
  upsertCorrection,
  type CorrectionDeps,
} from '../domain/legacy/corrections';

export async function registerLegacyRoutes(
  app: FastifyInstance,
  services: AppServices,
): Promise<void> {
  const { db, config, glossary, matchers, runs } = services;
  const deps: CorrectionDeps = { db, config, glossary, registry: matchers };

  app.get('/api/runs/:id/published', async (request) => {
    const runId = (request.params as { id: string }).id;
    runs.requireRun(runId);
    const { keys } = parseInput(publishedLookupQuerySchema, request.query);
    return { items: lookupPublishedValues(config.repoRoot, keys) };
  });

  app.get('/api/runs/:id/legacy', async (request) => {
    const runId = (request.params as { id: string }).id;
    runs.requireRun(runId);
    const query = parseInput(legacySearchQuerySchema, request.query);
    return searchLegacy(db, config, runId, query);
  });

  app.post('/api/runs/:id/legacy', async (request, reply) => {
    const runId = (request.params as { id: string }).id;
    runs.requireRun(runId);
    const input = parseInput(legacyCreateSchema, request.body);
    const correction = upsertCorrection(deps, {
      runId,
      layer: input.layer,
      key: input.key,
      afterValue: input.afterValue,
      note: input.note ?? null,
      actor: getActorName(db),
    });
    return reply.code(201).send({ correction });
  });

  app.get('/api/runs/:id/legacy/corrections', async (request) => {
    const runId = (request.params as { id: string }).id;
    runs.requireRun(runId);
    const status = (request.query as { status?: string }).status;
    ensureCorrectionsValidated(deps, runId);
    const allowed =
      status === 'draft' || status === 'applied' || status === 'discarded' ? status : undefined;
    return { items: listCorrections(db, runId, allowed) };
  });

  app.patch('/api/runs/:id/legacy/:correctionId', async (request) => {
    const params = request.params as { id: string; correctionId: string };
    runs.requireRun(params.id);
    const input = parseInput(legacyUpdateSchema, request.body ?? {});
    const correction = updateCorrection(deps, {
      runId: params.id,
      id: params.correctionId,
      afterValue: input.afterValue,
      note: input.note,
      actor: getActorName(db),
    });
    return { correction };
  });

  app.get('/api/runs/:id/legacy/:correctionId', async (request) => {
    const params = request.params as { id: string; correctionId: string };
    runs.requireRun(params.id);
    return { correction: getCorrection(deps, params.id, params.correctionId) };
  });

  app.delete('/api/runs/:id/legacy/:correctionId', async (request) => {
    const params = request.params as { id: string; correctionId: string };
    runs.requireRun(params.id);
    return discardCorrection(deps, {
      runId: params.id,
      id: params.correctionId,
      actor: getActorName(db),
    });
  });
}
