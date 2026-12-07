import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AppConfig } from './config';
import type { Database } from './db/database';
import { errorEnvelope, installErrorHandling, makeOriginGuard } from './lib/http';
import { buildServices, type AppServices } from './services';
import type { FetchLike } from './domain/versions/fetch';
import { registerBaselineRoutes } from './routes/baselines';
import { registerBuildRoutes } from './routes/build';
import { registerDecisionRoutes } from './routes/decisions';
import { registerGlossaryImpactRoutes, registerGlossaryRoutes } from './routes/glossary';
import { registerJobRoutes } from './routes/jobs';
import { registerLegacyRoutes } from './routes/legacy';
import { registerLlmRoutes } from './routes/llm';
import { registerRunRoutes } from './routes/runs';
import { registerSafeWordRoutes } from './routes/safe-words';
import { registerSystemRoutes } from './routes/system';
import { registerValidationRoutes } from './routes/validation';
import { registerVersionRoutes } from './routes/versions';
import { registerWritebackRoutes } from './routes/writeback';

export interface BuildAppOptions {
  db: Database;
  config: AppConfig;
  services?: AppServices;
  fetchImpl?: FetchLike;
  /** 测试里传 false 关闭请求日志。 */
  logger?: boolean;
}

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const { db, config } = options;
  const services = options.services ?? buildServices(db, config, { fetchImpl: options.fetchImpl });
  const app = Fastify({
    logger: options.logger === false ? false : { level: config.logLevel },
    bodyLimit: 2 * 1024 * 1024,
  });

  app.addHook('onRequest', makeOriginGuard(new Set(config.allowedOrigins)));
  installErrorHandling(app);

  await registerSystemRoutes(app, services);
  await registerVersionRoutes(app, services);
  await registerRunRoutes(app, services);
  await registerBaselineRoutes(app, services);
  await registerGlossaryRoutes(app, services);
  await registerGlossaryImpactRoutes(app, services);
  await registerSafeWordRoutes(app, services);
  await registerJobRoutes(app, services);
  await registerDecisionRoutes(app, services);
  await registerLlmRoutes(app, services);
  await registerValidationRoutes(app, services);
  await registerWritebackRoutes(app, services);
  await registerLegacyRoutes(app, services);
  await registerBuildRoutes(app, services);

  const indexHtmlPath = join(config.webDistDir, 'index.html');
  if (existsSync(indexHtmlPath)) {
    await app.register(fastifyStatic, {
      root: config.webDistDir,
      prefix: '/',
      index: ['index.html'],
    });
  }

  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/api')) {
      return reply
        .code(404)
        .send(errorEnvelope('NOT_FOUND', `未找到接口：${request.method} ${request.url}`));
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return reply.code(404).send(errorEnvelope('NOT_FOUND', `未找到路由：${request.method} ${request.url}`));
    }
    if (existsSync(indexHtmlPath)) {
      return reply.type('text/html; charset=utf-8').send(readFileSync(indexHtmlPath, 'utf8'));
    }
    return reply
      .code(404)
      .type('text/plain; charset=utf-8')
      .send('前端尚未构建：请运行 pnpm build，或使用 pnpm dev 打开 Vite 开发服务器。');
  });

  return app;
}
