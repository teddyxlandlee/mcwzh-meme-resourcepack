import type { FastifyInstance } from 'fastify';
import { AppError } from '../lib/http';
import type { AppServices } from '../services';

function notImplemented(capability: string, message: string): never {
  throw new AppError(501, 'NOT_IMPLEMENTED', message, {
    capability,
    plannedIn: 'milestone-2',
  });
}

/** M1 只留接口：LLM / 写回 / 构建一律诚实返回 501。 */
export async function registerStubRoutes(
  app: FastifyInstance,
  services: AppServices,
): Promise<void> {
  app.post('/api/runs/:id/generate', async (request) => {
    services.runs.requireRun((request.params as { id: string }).id);
    notImplemented('llm', 'LLM 生成属于下一里程碑');
  });

  app.post('/api/runs/:id/writeback/preview', async (request) => {
    services.runs.requireRun((request.params as { id: string }).id);
    notImplemented('writeback', '写回预演属于下一里程碑');
  });

  app.post('/api/runs/:id/writeback/apply', async (request) => {
    services.runs.requireRun((request.params as { id: string }).id);
    notImplemented('writeback', '写回属于下一里程碑');
  });

  app.post('/api/runs/:id/writeback/rollback', async (request) => {
    services.runs.requireRun((request.params as { id: string }).id);
    notImplemented('writeback', '写回撤回属于下一里程碑');
  });

  app.post('/api/runs/:id/build', async (request) => {
    services.runs.requireRun((request.params as { id: string }).id);
    notImplemented('build', '构建资源包属于下一里程碑');
  });
}
