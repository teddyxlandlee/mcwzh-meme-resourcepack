import type { FastifyInstance } from 'fastify';
import {
  safeWordCreateSchema,
  safeWordDeleteSchema,
  safeWordModeSchema,
  safeWordOrderRevisionQuerySchema,
  safeWordReorderSchema,
  safeWordRevisionQuerySchema,
  safeWordUpdateSchema,
} from '../../shared/api';
import { parseInput } from '../lib/http';
import { getActorName } from '../lib/settings';
import type { AppServices } from '../services';
import {
  createSafeWord,
  deleteSafeWord,
  listSafeWordOrderRevisions,
  listSafeWordRevisions,
  listSafeWords,
  reorderSafeWords,
  setSafeWordsOrderMode,
  updateSafeWord,
  type SafeWordMutationDeps,
} from '../domain/safe-words/service';

export async function registerSafeWordRoutes(
  app: FastifyInstance,
  services: AppServices,
): Promise<void> {
  const { db, config } = services;
  const deps: SafeWordMutationDeps = { db, config };

  app.get('/api/safe-words', async () => listSafeWords(config, db));

  app.get('/api/safe-words/revisions', async (request) => {
    const query = parseInput(safeWordRevisionQuerySchema, request.query);
    return { items: listSafeWordRevisions(db, query) };
  });

  app.get('/api/safe-words/order-revisions', async (request) => {
    const query = parseInput(safeWordOrderRevisionQuerySchema, request.query);
    return { items: listSafeWordOrderRevisions(db, query.limit) };
  });

  app.post('/api/safe-words', async (request, reply) => {
    const input = parseInput(safeWordCreateSchema, request.body);
    const revision = createSafeWord(deps, input, getActorName(db));
    return reply.code(201).send({ revision });
  });

  app.post('/api/safe-words/update', async (request) => {
    const input = parseInput(safeWordUpdateSchema, request.body);
    return { revision: updateSafeWord(deps, input, getActorName(db)) };
  });

  app.post('/api/safe-words/delete', async (request) => {
    const input = parseInput(safeWordDeleteSchema, request.body);
    return { revision: deleteSafeWord(deps, input, getActorName(db)) };
  });

  app.post('/api/safe-words/mode', async (request) => {
    const input = parseInput(safeWordModeSchema, request.body);
    return { revision: setSafeWordsOrderMode(deps, input, getActorName(db)) };
  });

  app.post('/api/safe-words/reorder', async (request) => {
    const input = parseInput(safeWordReorderSchema, request.body);
    return { revision: reorderSafeWords(deps, input, getActorName(db)) };
  });
}
