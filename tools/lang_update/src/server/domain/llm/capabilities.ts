import type { LlmCapabilityDto } from '../../../shared/domain';
import type { Database } from '../../db/database';
import { nowIso } from '../../lib/time';
import type {
  LlmCapabilitySnapshot,
  LlmCapabilityStore,
  LlmFormatAttempt,
} from './provider';

interface CapabilityRow {
  endpoint: string;
  model: string;
  identifier: string;
  responses_schema: number;
  chat_schema: number;
  chat_object: number;
  reasoning_unsupported: number;
  checked_at: string;
  last_error_json: string | null;
  tested_json: string;
}

function rowToSnapshot(row: CapabilityRow): LlmCapabilitySnapshot {
  return {
    responsesSchema: row.responses_schema === 1,
    chatSchema: row.chat_schema === 1,
    chatObject: row.chat_object === 1,
    reasoningUnsupported: row.reasoning_unsupported === 1,
    checkedAt: row.checked_at,
    lastError: row.last_error_json,
    tested: parseTested(row.tested_json),
  };
}

function parseTested(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch {
    return [];
  }
}

export class DbCapabilityStore implements LlmCapabilityStore {
  constructor(private readonly db: Database) {}

  get(endpoint: string, model: string, identifier = ''): LlmCapabilitySnapshot | null {
    const row = this.db.get<CapabilityRow>(
      `SELECT * FROM llm_capabilities
       WHERE endpoint = ? AND model = ? AND identifier = ?`,
      [endpoint, model, identifier],
    );
    return row ? rowToSnapshot(row) : null;
  }

  record(
    endpoint: string,
    model: string,
    identifier: string,
    attempt: LlmFormatAttempt,
    ok: boolean,
    error?: string,
  ): void {
    const current = this.get(endpoint, model, identifier);
    const bit = ok ? 1 : 0;
    const column =
      attempt.apiStyle === 'responses'
        ? 'responses_schema'
        : attempt.formatMode === 'json_object' || attempt.formatMode === 'none'
          ? 'chat_object'
          : 'chat_schema';
    const errorText = ok ? null : (error ?? null);
    const responses = column === 'responses_schema' ? bit : current?.responsesSchema ? 1 : 0;
    const chatSchema = column === 'chat_schema' ? bit : current?.chatSchema ? 1 : 0;
    const chatObject = column === 'chat_object' ? bit : current?.chatObject ? 1 : 0;
    const attemptKey = `${attempt.apiStyle}/${attempt.formatMode}`;
    const tested = [...new Set([...(current?.tested ?? []), attemptKey])];
    this.db.run(
      `INSERT INTO llm_capabilities (
         endpoint, model, identifier, responses_schema, chat_schema, chat_object,
         reasoning_unsupported, checked_at, last_error_json, tested_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(endpoint, model, identifier) DO UPDATE SET
         responses_schema = excluded.responses_schema,
         chat_schema = excluded.chat_schema,
         chat_object = excluded.chat_object,
         reasoning_unsupported = excluded.reasoning_unsupported,
         checked_at = excluded.checked_at,
         last_error_json = excluded.last_error_json,
         tested_json = excluded.tested_json`,
      [
        endpoint,
        model,
        identifier,
        responses,
        chatSchema,
        chatObject,
        current?.reasoningUnsupported ? 1 : 0,
        nowIso(),
        errorText,
        JSON.stringify(tested),
      ],
    );
  }

  markReasoningUnsupported(endpoint: string, model: string, identifier = ''): void {
    const current = this.get(endpoint, model, identifier);
    this.db.run(
      `INSERT INTO llm_capabilities (
         endpoint, model, identifier, responses_schema, chat_schema, chat_object,
         reasoning_unsupported, checked_at, last_error_json, tested_json
       ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
       ON CONFLICT(endpoint, model, identifier) DO UPDATE SET
         reasoning_unsupported = 1,
         checked_at = excluded.checked_at`,
      [
        endpoint,
        model,
        identifier,
        current?.responsesSchema ? 1 : 0,
        current?.chatSchema ? 1 : 0,
        current?.chatObject ? 1 : 0,
        nowIso(),
        current?.lastError ?? null,
        JSON.stringify(current?.tested ?? []),
      ],
    );
  }

  clear(endpoint?: string, model?: string, identifier?: string): void {
    const where: string[] = [];
    const params: string[] = [];
    if (endpoint !== undefined && endpoint !== '') {
      where.push('endpoint = ?');
      params.push(endpoint);
    }
    if (model !== undefined && model !== '') {
      where.push('model = ?');
      params.push(model);
    }
    if (identifier !== undefined && identifier !== '') {
      where.push('identifier = ?');
      params.push(identifier);
    }
    const whereSql = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '';
    this.db.run(`DELETE FROM llm_capabilities${whereSql}`, params);
  }
}

/** 能力矩阵：所有已探测的 endpoint/model。 */
export function listCapabilities(db: Database): LlmCapabilityDto[] {
  return db
    .all<CapabilityRow>('SELECT * FROM llm_capabilities ORDER BY checked_at DESC')
    .map((row) => ({
      endpoint: row.endpoint,
      model: row.model,
      identifier: row.identifier,
      responsesSchema: row.responses_schema === 1,
      chatSchema: row.chat_schema === 1,
      chatObject: row.chat_object === 1,
      reasoningUnsupported: row.reasoning_unsupported === 1,
      checkedAt: row.checked_at,
      lastError: row.last_error_json,
      tested: parseTested(row.tested_json),
    }));
}
