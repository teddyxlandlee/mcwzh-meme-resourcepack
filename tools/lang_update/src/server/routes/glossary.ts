import type { FastifyInstance } from 'fastify';
import { glossaryImpactQuerySchema } from '../../shared/api';
import { parseJsonColumn } from '../lib/json';
import { loadPublishedLayers } from '../domain/published/layers';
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

/** 术语影响面：主文件 / 覆盖层命中多少条，本轮候选/已裁决各涉及多少条。 */
export async function registerGlossaryImpactRoutes(
  app: FastifyInstance,
  services: AppServices,
): Promise<void> {
  const { db, config, glossary } = services;

  app.get('/api/glossary/:id/impact', async (request) => {
    const id = (request.params as { id: string }).id;
    const entry = glossary.get(id);
    const query = parseInput(glossaryImpactQuerySchema, request.query);
    const runId =
      query.runId ??
      db.get<{ id: string }>('SELECT id FROM runs ORDER BY created_at DESC LIMIT 1')?.id ??
      null;

    const layers = loadPublishedLayers(config.repoRoot);
    const needles = [entry.zhMeme, entry.zhCn].filter(
      (value): value is string => value !== null && value.length > 0,
    );
    const countLayer = (layer: 'main' | 'sfw' | 'sfc'): number => {
      if (needles.length === 0) return 0;
      let total = 0;
      for (const value of Object.values(layers[layer].entries)) {
        if (needles.some((needle) => value.includes(needle))) total += 1;
      }
      return total;
    };

    let candidates = 0;
    let decisions = 0;
    if (runId !== null) {
      const rows = db.all<{ key: string; term_hits_json: string }>(
        'SELECT key, term_hits_json FROM diff_entries WHERE run_id = ?',
        [runId],
      );
      const keys = new Set<string>();
      for (const row of rows) {
        const hits = parseJsonColumn<Array<{ glossaryId?: string }>>(row.term_hits_json, []);
        if (hits.some((hit) => hit.glossaryId === id)) keys.add(row.key);
      }
      for (const key of keys) {
        if (
          db.get<{ key: string }>('SELECT key FROM candidates WHERE run_id = ? AND key = ?', [
            runId,
            key,
          ])
        ) {
          candidates += 1;
        }
        if (
          db.get<{ key: string }>('SELECT key FROM review_decisions WHERE run_id = ? AND key = ?', [
            runId,
            key,
          ])
        ) {
          decisions += 1;
        }
      }
    }

    return {
      glossaryId: id,
      runId,
      main: countLayer('main'),
      sfw: countLayer('sfw'),
      sfc: countLayer('sfc'),
      candidates,
      decisions,
    };
  });
}
