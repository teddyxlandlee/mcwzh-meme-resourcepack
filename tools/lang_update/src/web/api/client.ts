import type { ApiErrorEnvelope } from '../../shared/errors';

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  const response = await fetch(path, { ...init, headers });
  const text = await response.text();
  let body: unknown = null;
  if (text.length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  if (!response.ok) {
    const envelope = body as ApiErrorEnvelope | null;
    const code = envelope?.error?.code ?? 'HTTP_ERROR';
    const message = envelope?.error?.message ?? `请求失败（HTTP ${response.status}）`;
    throw new ApiRequestError(response.status, code, message, envelope?.error?.details);
  }
  return body as T;
}

export function apiGet<T>(path: string): Promise<T> {
  return request<T>(path);
}

export function apiPost<T>(path: string, body?: unknown): Promise<T> {
  return request<T>(path, { method: 'POST', body: JSON.stringify(body ?? {}) });
}

export function apiPatch<T>(path: string, body: unknown): Promise<T> {
  return request<T>(path, { method: 'PATCH', body: JSON.stringify(body) });
}

export function apiDelete<T>(path: string): Promise<T> {
  return request<T>(path, { method: 'DELETE' });
}

export function errorText(error: unknown): string {
  if (error instanceof ApiRequestError) {
    const suggestions = error.details?.suggestions;
    if (Array.isArray(suggestions) && suggestions.length > 0) {
      return `${error.message}（相近版本：${suggestions.join('、')}）`;
    }
    return error.message;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}
