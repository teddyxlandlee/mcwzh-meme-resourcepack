/** SQLite TEXT 列里存的 JSON；解析失败时返回调用方给的兜底值。 */
export function parseJsonColumn<T>(raw: string | null | undefined, fallback: T): T {
  if (raw === null || raw === undefined || raw === '') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function toJsonColumn(value: unknown): string {
  return JSON.stringify(value ?? null);
}
