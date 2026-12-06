import { DatabaseSync, type StatementSync } from 'node:sqlite';

export type SqlValue = string | number | bigint | null | Uint8Array;
export type SqlParams = SqlValue[] | Record<string, SqlValue>;

/**
 * node:sqlite 的薄包装：统一 PRAGMA、事务与参数风格。
 * 事务只允许最外层开启，内层直接复用（避免 SQLite 嵌套 BEGIN 报错）。
 */
export class Database {
  readonly raw: DatabaseSync;
  private depth = 0;

  constructor(path: string) {
    this.raw = new DatabaseSync(path);
    this.raw.exec('PRAGMA journal_mode = WAL');
    this.raw.exec('PRAGMA foreign_keys = ON');
    this.raw.exec('PRAGMA busy_timeout = 5000');
    this.raw.exec('PRAGMA synchronous = NORMAL');
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  prepare(sql: string): StatementSync {
    return this.raw.prepare(sql);
  }

  all<T>(sql: string, params?: SqlParams): T[] {
    const stmt = this.raw.prepare(sql);
    if (params === undefined) return stmt.all() as T[];
    if (Array.isArray(params)) return stmt.all(...params) as T[];
    return stmt.all(params) as T[];
  }

  get<T>(sql: string, params?: SqlParams): T | undefined {
    const stmt = this.raw.prepare(sql);
    if (params === undefined) return stmt.get() as T | undefined;
    if (Array.isArray(params)) return stmt.get(...params) as T | undefined;
    return stmt.get(params) as T | undefined;
  }

  run(sql: string, params?: SqlParams): { changes: number; lastInsertRowid: number } {
    const stmt = this.raw.prepare(sql);
    const result =
      params === undefined
        ? stmt.run()
        : Array.isArray(params)
          ? stmt.run(...params)
          : stmt.run(params);
    return {
      changes: Number(result.changes),
      lastInsertRowid: Number(result.lastInsertRowid),
    };
  }

  transaction<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.raw.exec('BEGIN IMMEDIATE');
    this.depth += 1;
    try {
      const result = fn();
      this.raw.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.raw.exec('ROLLBACK');
      } catch {
        // 事务已经因 SQLite 自身错误回滚，忽略二次回滚失败。
      }
      throw error;
    } finally {
      this.depth -= 1;
    }
  }

  close(): void {
    this.raw.close();
  }
}

export function openDatabase(path: string): Database {
  return new Database(path);
}
