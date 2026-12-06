/** 统一错误结构：所有非 2xx 响应均为 `{ error: { code, message, details? } }`。 */

export const API_ERROR_CODES = [
  'VALIDATION_ERROR',
  'NOT_FOUND',
  'ORIGIN_NOT_ALLOWED',
  'VERSION_NOT_FOUND',
  'RUN_NOT_FOUND',
  'GLOSSARY_NOT_FOUND',
  'JOB_NOT_FOUND',
  'RUN_BUSY',
  'REVISION_CONFLICT',
  'GLOSSARY_CONFLICT',
  'APPROVED_MUST_DEPRECATE',
  'REPO_FILES_MISSING',
  'REPO_FILES_INVALID',
  'ARTIFACTS_MISSING',
  'UNKNOWN_MATCH_MODE',
  'NOT_IMPLEMENTED',
  'UPSTREAM_ERROR',
  'INTERNAL_ERROR',
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export interface ApiErrorEnvelope {
  error: {
    code: ApiErrorCode | string;
    message: string;
    details?: Record<string, unknown>;
  };
}
