import type { FastifyInstance } from 'fastify';
import type { JobEvent } from '../jobs/types';
import type { AppServices } from '../services';

export async function registerJobRoutes(
  app: FastifyInstance,
  services: AppServices,
): Promise<void> {
  const { runner, bus } = services;

  app.get('/api/jobs/:id', async (request) => {
    const id = (request.params as { id: string }).id;
    return runner.get(id);
  });

  app.get('/api/jobs/:id/events', async (request, reply) => {
    const id = (request.params as { id: string }).id;
    const job = runner.get(id);

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    reply.hijack();

    let closed = false;
    let unsubscribe: (() => void) | null = null;

    const write = (event: JobEvent): void => {
      if (closed) return;
      try {
        reply.raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`);
      } catch {
        // 客户端已断开
      }
    };

    write({ type: 'snapshot', data: job as unknown as Record<string, unknown> });

    if (job.status === 'succeeded') {
      write({ type: 'done', data: { id, status: 'succeeded', result: job.result } });
      reply.raw.end();
      return;
    }
    if (job.status === 'failed' || job.status === 'canceled') {
      write({ type: 'error', data: { id, status: job.status, error: job.error } });
      reply.raw.end();
      return;
    }

    const heartbeat = setInterval(() => {
      if (closed) return;
      try {
        reply.raw.write(': ping\n\n');
      } catch {
        // 忽略
      }
    }, 15_000);

    const finish = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe?.();
      try {
        reply.raw.end();
      } catch {
        // 忽略
      }
    };

    unsubscribe = bus.subscribe(id, (event) => {
      write(event);
      if (event.type === 'done' || event.type === 'error') finish();
    });

    request.raw.on('close', () => {
      closed = true;
      clearInterval(heartbeat);
      unsubscribe?.();
    });
  });
}
