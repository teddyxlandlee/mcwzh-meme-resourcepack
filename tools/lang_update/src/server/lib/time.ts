/** 统一使用 UTC ISO 8601（毫秒精度），可直接字典序比较。 */
export function nowIso(): string {
  return new Date().toISOString();
}

export function toIso(value: Date | number | string): string {
  return new Date(value).toISOString();
}

export function isOlderThan(iso: string, ttlMs: number, now: number = Date.now()): boolean {
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) return true;
  return now - timestamp > ttlMs;
}
