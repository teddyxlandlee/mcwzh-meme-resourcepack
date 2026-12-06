/** 转义 SQL LIKE 的通配符，配合 `ESCAPE '\'` 使用。 */
export function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/g, (char) => `\\${char}`);
}
