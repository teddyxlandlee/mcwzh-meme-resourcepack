import type { FastifyInstance } from 'fastify';
import {
  glossaryApproveSchema,
  glossaryCreateSchema,
  glossaryDeprecateSchema,
  glossaryListQuerySchema,
  glossaryUpdateSchema,
  termMatchPreviewSchema,
} from '../../shared/glossary';
import { parseInput } from '../lib/http';
import { getActorName } from '../lib/settings';
import type { AppServices } from '../services';

export async function registerGlossaryRoutes(
  app: FastifyInstance,
  services: AppServices,
): Promise<void> {
  const { db, glossary, matchers } = services;

  app.get('/api/glossary/export', async (_request, reply) => {
    const snapshot = glossary.exportSnapshot();
    return reply
      .header('content-disposition', 'attachment; filename="glossary.json"')
      .type('application/json')
      .send(snapshot);
  });

  app.get('/api/glossary', async (request) => {
    const query = parseInput(glossaryListQuerySchema, request.query);
    return glossary.list(query);
  });

  app.post('/api/glossary', async (request, reply) => {
    const input = parseInput(glossaryCreateSchema, request.body);
    const result = glossary.create(input, getActorName(db));
    return reply.code(201).send(result);
  });

  app.get('/api/glossary/:id', async (request) => {
    const id = (request.params as { id: string }).id;
    const entry = glossary.get(id);
    return { entry, revisions: glossary.revisions(id).slice(0, 20) };
  });

  app.patch('/api/glossary/:id', async (request) => {
    const id = (request.params as { id: string }).id;
    const input = parseInput(glossaryUpdateSchema, request.body);
    return glossary.update(id, input, getActorName(db));
  });

  app.post('/api/glossary/:id/approve', async (request) => {
    const id = (request.params as { id: string }).id;
    const input = parseInput(glossaryApproveSchema, request.body);
    return glossary.approve(id, input, getActorName(db));
  });

  app.post('/api/glossary/:id/deprecate', async (request) => {
    const id = (request.params as { id: string }).id;
    const input = parseInput(glossaryDeprecateSchema, request.body ?? {});
    return glossary.deprecate(id, input, getActorName(db));
  });

  app.delete('/api/glossary/:id', async (request) => {
    const id = (request.params as { id: string }).id;
    return glossary.remove(id, getActorName(db));
  });

  app.get('/api/glossary/:id/revisions', async (request) => {
    const id = (request.params as { id: string }).id;
    return { items: glossary.revisions(id) };
  });

  app.post('/api/term-match/preview', async (request) => {
    const input = parseInput(termMatchPreviewSchema, request.body);
    const phrases = glossary.phrases(input.includeDraft);
    const hits = matchers.matchAll(input.text, phrases);
    return { hits, glossary: glossary.getMeta() };
  });
}
