import type { FastifyInstance } from 'fastify';
import { createBaselineSchema } from '../../shared/api';
import { AppError, parseInput } from '../lib/http';
import { getActorName } from '../lib/settings';
import type { AppServices } from '../services';

export async function registerBaselineRoutes(
  app: FastifyInstance,
  services: AppServices,
): Promise<void> {
  const { db, manifest, baselines, runner } = services;

  app.get('/api/baselines', async () => {
    return { items: baselines.list() };
  });

  app.post('/api/baselines', async (request, reply) => {
    const input = parseInput(createBaselineSchema, request.body);
    await manifest.ensureFresh();
    const manifestRow = await manifest.findExact(input.versionId);
    if (!manifestRow) {
      throw new AppError(404, 'VERSION_NOT_FOUND', `${input.versionId} 不在 Mojang 版本清单中`, {
        suggestions: await manifest.suggestions(input.versionId),
      });
    }
    const job = runner.create('archive_baseline', {
      versionId: input.versionId,
      note: input.note ?? null,
    });
    return reply.code(202).send({ jobId: job.id });
  });

  app.delete('/api/baselines/:versionId', async (request, reply) => {
    const versionId = (request.params as { versionId: string }).versionId;
    baselines.remove(versionId, getActorName(db));
    return reply.code(204).send();
  });
}
