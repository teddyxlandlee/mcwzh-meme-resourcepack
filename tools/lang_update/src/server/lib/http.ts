import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError, type ZodType } from 'zod';
import type { ApiErrorEnvelope } from '../../shared/errors';

export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

export function errorEnvelope(
  code: string,
  message: string,
  details?: Record<string, unknown>,
): ApiErrorEnvelope {
  const error: ApiErrorEnvelope['error'] = { code, message };
  if (details !== undefined) error.details = details;
  return { error };
}

/** 解析并校验请求数据；失败统一抛 400 VALIDATION_ERROR。 */
export function parseInput<T>(schema: ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new AppError(400, 'VALIDATION_ERROR', '请求参数不合法', {
      issues: result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
        code: issue.code,
      })),
    });
  }
  return result.data;
}

export function installErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      return reply
        .code(error.statusCode)
        .send(errorEnvelope(error.code, error.message, error.details));
    }
    if (error instanceof ZodError) {
      return reply.code(400).send(
        errorEnvelope(
          'VALIDATION_ERROR',
          '请求参数不合法',
          {
            issues: error.issues.map((issue) => ({
              path: issue.path.join('.'),
              message: issue.message,
              code: issue.code,
            })),
          },
        ),
      );
    }
    const statusCode = (error as { statusCode?: number }).statusCode;
    if (statusCode === 400) {
      return reply
        .code(400)
        .send(
          errorEnvelope(
            'VALIDATION_ERROR',
            error instanceof Error ? error.message : '请求参数不合法',
          ),
        );
    }
    request.log.error({ err: error }, 'unhandled error');
    return reply.code(500).send(errorEnvelope('INTERNAL_ERROR', '服务器内部错误'));
  });
}

export type OriginGuard = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

/**
 * 非 GET 请求校验 Origin：允许本机端口与 Vite 开发源。
 * 无 Origin（本地 CLI / 测试）放行；服务只监听 loopback。
 */
export function makeOriginGuard(allowedOrigins: ReadonlySet<string>): OriginGuard {
  return async (request, reply) => {
    const method = request.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;
    const origin = request.headers.origin;
    if (origin === undefined || origin === '') return;
    if (!allowedOrigins.has(origin)) {
      await reply
        .code(403)
        .send(
          errorEnvelope('ORIGIN_NOT_ALLOWED', `不接受的请求来源：${origin}`, {
            allowed: [...allowedOrigins],
          }),
        );
    }
  };
}
