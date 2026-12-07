import { readFileSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import type {
  Layer,
  SafeWordDto,
  SafeWordRevisionDto,
  SafeWordsListDto,
  SafeWordsOrderMode,
  SafeWordsOrderRevisionDto,
} from '../../../shared/domain';
import type {
  SafeWordModeInput,
  SafeWordReorderInput,
  SafeWordRevisionQuery,
} from '../../../shared/api';
import type { AppConfig } from '../../config';
import type { Database } from '../../db/database';
import { writeAudit } from '../../lib/audit';
import { AppError } from '../../lib/http';
import { sha256Tagged } from '../../lib/hash';
import { parseJsonColumn } from '../../lib/json';
import { atomicWriteFile, atomicWriteJson, fileExists } from '../../lib/paths';
import { nowIso } from '../../lib/time';
import { getSetting } from '../../lib/settings';

export interface SafeWordReplacement {
  from: string;
  to: { sfw: string | null; sfc: string | null };
}

export interface SafeWordsBundle {
  path: string;
  exists: boolean;
  schemaVersion: number | null;
  updatedAt: string | null;
  orderMode: SafeWordsOrderMode;
  /** 已按 orderMode 排好序（auto = 长词优先；manual = 文件顺序）。 */
  replacements: SafeWordReplacement[];
  /** 规范化内容的 sha256；文件缺失/非法时退化为原始文本（或空串）的哈希。 */
  hash: string;
  error: string | null;
}

const replacementSchema = z.object({
  from: z.string().min(1),
  to: z.object({
    sfw: z.string().nullable().default(null),
    sfc: z.string().nullable().default(null),
  }),
});

export const safeWordsFileSchema = z.object({
  schemaVersion: z.literal(1),
  orderMode: z.enum(['auto', 'manual']).default('auto'),
  updatedAt: z.string(),
  replacements: z.array(replacementSchema).default([]),
});

export function resolveSafeWordsPath(config: AppConfig, db: Database): string {
  const configured = getSetting(db, 'safeWordsFile');
  const raw = configured !== null && configured.trim() !== '' ? configured.trim() : 'safe-words.json';
  return isAbsolute(raw) ? raw : join(config.pkgRoot, raw);
}

/** 安全词只用于 sfw / sfc 覆盖层；主文件不替换。 */
export function applySafeWords(
  value: string,
  layer: Layer,
  replacements: SafeWordReplacement[],
): { value: string; applied: number } {
  if (layer === 'main') return { value, applied: 0 };
  let result = value;
  let applied = 0;
  for (const replacement of replacements) {
    const target = layer === 'sfw' ? replacement.to.sfw : replacement.to.sfc;
    // null = 该层不替换；'' = 显式替换为空串（删除命中的原文）。
    if (target === null || target === undefined) continue;
    if (!result.includes(replacement.from)) continue;
    result = result.split(replacement.from).join(target);
    applied += 1;
  }
  return { value: result, applied };
}

/** 规范化哈希：包含顺序模式与实际应用顺序，模式/顺序变化也会让旧校验失效。 */
export function computeSafeWordsHash(
  replacements: SafeWordReplacement[],
  orderMode: SafeWordsOrderMode = 'auto',
): string {
  return sha256Tagged(
    JSON.stringify({
      orderMode,
      replacements: replacements.map((replacement) => ({
        from: replacement.from,
        sfw: replacement.to.sfw,
        sfc: replacement.to.sfc,
      })),
    }),
  );
}

export function orderSafeWords(
  replacements: SafeWordReplacement[],
  orderMode: SafeWordsOrderMode,
): SafeWordReplacement[] {
  return orderMode === 'auto' ? sortReplacements(replacements) : [...replacements];
}

export function loadSafeWords(config: AppConfig, db: Database): SafeWordsBundle {
  const path = resolveSafeWordsPath(config, db);
  if (!fileExists(path)) {
    return {
      path,
      exists: false,
      schemaVersion: null,
      updatedAt: null,
      orderMode: 'auto',
      replacements: [],
      hash: computeSafeWordsHash([], 'auto'),
      error: null,
    };
  }
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    return {
      path,
      exists: true,
      schemaVersion: null,
      updatedAt: null,
      orderMode: 'auto',
      replacements: [],
      hash: sha256Tagged(`unreadable:${error instanceof Error ? error.message : String(error)}`),
      error: error instanceof Error ? error.message : String(error),
    };
  }
  try {
    const parsed = safeWordsFileSchema.parse(JSON.parse(raw) as unknown);
    const replacements = orderSafeWords(parsed.replacements, parsed.orderMode);
    return {
      path,
      exists: true,
      schemaVersion: parsed.schemaVersion,
      updatedAt: parsed.updatedAt,
      orderMode: parsed.orderMode,
      replacements,
      hash: computeSafeWordsHash(replacements, parsed.orderMode),
      error: null,
    };
  } catch (error) {
    return {
      path,
      exists: true,
      schemaVersion: null,
      updatedAt: null,
      orderMode: 'auto',
      replacements: [],
      hash: sha256Tagged(`invalid:${raw}`),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}


// ---------- 网页编辑与追溯 ----------

export interface SafeWordMutationDeps {
  db: Database;
  config: AppConfig;
}

export interface SafeWordMutationInput {
  from: string;
  sfw?: string | null;
  sfc?: string | null;
  note?: string | null;
}

export interface SafeWordUpdateInput extends SafeWordMutationInput {
  originalFrom: string;
}

interface SafeWordRevisionRow {
  id: number;
  action: 'create' | 'update' | 'delete';
  from_text: string;
  to_text: string | null;
  before_json: string | null;
  after_json: string | null;
  actor: string;
  note: string | null;
  created_at: string;
}

function emptyToNull(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : null;
}

function toDto(replacement: SafeWordReplacement): SafeWordDto {
  return {
    from: replacement.from,
    sfw: replacement.to.sfw,
    sfc: replacement.to.sfc,
  };
}

function toReplacement(dto: SafeWordDto): SafeWordReplacement {
  return { from: dto.from, to: { sfw: dto.sfw, sfc: dto.sfc } };
}

function sortReplacements(replacements: SafeWordReplacement[]): SafeWordReplacement[] {
  return [...replacements].sort((a, b) => {
    if (b.from.length !== a.from.length) return b.from.length - a.from.length;
    return a.from < b.from ? -1 : a.from > b.from ? 1 : 0;
  });
}

function normalizeTarget(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value.trim();
}

function normalizeInput(input: SafeWordMutationInput): SafeWordDto {
  const from = input.from.trim();
  if (from.length === 0) {
    throw new AppError(400, 'VALIDATION_ERROR', '安全词原文不能为空');
  }
  const sfw = normalizeTarget(input.sfw);
  const sfc = normalizeTarget(input.sfc);
  if (sfw === null && sfc === null) {
    throw new AppError(400, 'VALIDATION_ERROR', '安全词至少需要 sfw 或 sfc 之一');
  }
  return { from, sfw, sfc };
}

function writeFile(
  config: AppConfig,
  db: Database,
  replacements: SafeWordReplacement[],
  orderMode: SafeWordsOrderMode,
): void {
  atomicWriteJson(resolveSafeWordsPath(config, db), {
    schemaVersion: 1,
    orderMode,
    updatedAt: nowIso(),
    replacements: orderSafeWords(replacements, orderMode).map((replacement) => ({
      from: replacement.from,
      to: { sfw: replacement.to.sfw, sfc: replacement.to.sfc },
    })),
  });
}

function toRevisionDto(row: SafeWordRevisionRow): SafeWordRevisionDto {
  return {
    id: row.id,
    action: row.action,
    from: row.from_text,
    to: row.to_text,
    before: parseJsonColumn<SafeWordDto | null>(row.before_json, null),
    after: parseJsonColumn<SafeWordDto | null>(row.after_json, null),
    actor: row.actor,
    note: row.note,
    createdAt: row.created_at,
  };
}

export function listSafeWords(config: AppConfig, db: Database): SafeWordsListDto {
  const bundle = loadSafeWords(config, db);
  return {
    path: bundle.path,
    exists: bundle.exists,
    schemaVersion: bundle.schemaVersion,
    updatedAt: bundle.updatedAt,
    error: bundle.error,
    orderMode: bundle.orderMode,
    replacements: bundle.replacements.map(toDto),
  };
}

export function listSafeWordRevisions(
  db: Database,
  query: SafeWordRevisionQuery,
): SafeWordRevisionDto[] {
  const rows = query.from
    ? db.all<SafeWordRevisionRow>(
        `WITH RECURSIVE chain(name) AS (
           SELECT ?
           UNION
           SELECT r.from_text FROM safe_word_revisions r JOIN chain c ON r.to_text = c.name
           UNION
           SELECT r.to_text FROM safe_word_revisions r JOIN chain c ON r.from_text = c.name
             WHERE r.to_text IS NOT NULL
         )
         SELECT * FROM safe_word_revisions
         WHERE from_text IN (SELECT name FROM chain) OR to_text IN (SELECT name FROM chain)
         ORDER BY id DESC LIMIT ?`,
        [query.from, query.limit],
      )
    : db.all<SafeWordRevisionRow>(
        'SELECT * FROM safe_word_revisions ORDER BY id DESC LIMIT ?',
        [query.limit],
      );
  return rows.map(toRevisionDto);
}

function insertRevision(
  deps: SafeWordMutationDeps,
  params: {
    action: SafeWordRevisionDto['action'];
    from: string;
    to: string | null;
    before: SafeWordDto | null;
    after: SafeWordDto | null;
    actor: string;
    note: string | null;
  },
): SafeWordRevisionDto {
  const createdAt = nowIso();
  const result = deps.db.run(
    `INSERT INTO safe_word_revisions (
       action, from_text, to_text, before_json, after_json, actor, note, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      params.action,
      params.from,
      params.to,
      params.before ? JSON.stringify(params.before) : null,
      params.after ? JSON.stringify(params.after) : null,
      params.actor,
      params.note,
      createdAt,
    ],
  );
  writeAudit(deps.db, params.actor, `safe_words.${params.action}`, 'safe_word', params.from, {
    from: params.from,
    to: params.to,
    before: params.before,
    after: params.after,
  });
  return {
    id: result.lastInsertRowid,
    action: params.action,
    from: params.from,
    to: params.to,
    before: params.before,
    after: params.after,
    actor: params.actor,
    note: params.note,
    createdAt,
  };
}

function writeAndRecord<T>(
  deps: SafeWordMutationDeps,
  previousText: string | null,
  replacements: SafeWordReplacement[],
  orderMode: SafeWordsOrderMode,
  record: () => T,
): T {
  const path = resolveSafeWordsPath(deps.config, deps.db);
  writeFile(deps.config, deps.db, replacements, orderMode);
  try {
    return deps.db.transaction(record);
  } catch (error) {
    // 文件先写、追溯后写；追溯失败时尽量把文件恢复原样。
    try {
      if (previousText === null) rmSync(path, { force: true });
      else atomicWriteFile(path, previousText);
    } catch {
      // 恢复失败只能把原始错误抛给用户；不掩盖主错误。
    }
    throw error;
  }
}

function persist(
  deps: SafeWordMutationDeps,
  previousText: string | null,
  replacements: SafeWordReplacement[],
  orderMode: SafeWordsOrderMode,
  revision: Omit<Parameters<typeof insertRevision>[1], 'actor'> & { actor: string },
): SafeWordRevisionDto {
  return writeAndRecord(deps, previousText, replacements, orderMode, () =>
    insertRevision(deps, revision),
  );
}

export function createSafeWord(
  deps: SafeWordMutationDeps,
  input: SafeWordMutationInput,
  actor: string,
): SafeWordRevisionDto {
  const bundle = loadSafeWords(deps.config, deps.db);
  if (bundle.error) {
    throw new AppError(409, 'SAFE_WORDS_FILE_INVALID', '安全词文件无法解析，拒绝覆盖', {
      error: bundle.error,
    });
  }
  const after = normalizeInput(input);
  if (bundle.replacements.some((replacement) => replacement.from === after.from)) {
    throw new AppError(409, 'SAFE_WORD_EXISTS', `安全词已存在：${after.from}`);
  }
  const path = resolveSafeWordsPath(deps.config, deps.db);
  const previousText = bundle.exists ? readFileSync(path, 'utf8') : null;
  return persist(
    deps,
    previousText,
    [...bundle.replacements, toReplacement(after)],
    bundle.orderMode,
    {
      action: 'create',
      from: after.from,
      to: after.from,
      before: null,
      after,
      actor,
      note: emptyToNull(input.note),
    },
  );
}

export function updateSafeWord(
  deps: SafeWordMutationDeps,
  input: SafeWordUpdateInput,
  actor: string,
): SafeWordRevisionDto {
  const bundle = loadSafeWords(deps.config, deps.db);
  if (bundle.error) {
    throw new AppError(409, 'SAFE_WORDS_FILE_INVALID', '安全词文件无法解析，拒绝覆盖', {
      error: bundle.error,
    });
  }
  const index = bundle.replacements.findIndex(
    (replacement) => replacement.from === input.originalFrom,
  );
  if (index === -1) {
    throw new AppError(404, 'SAFE_WORD_NOT_FOUND', `安全词不存在：${input.originalFrom}`);
  }
  const before = toDto(bundle.replacements[index]!);
  const after = normalizeInput(input);
  if (
    after.from !== before.from &&
    bundle.replacements.some((replacement) => replacement.from === after.from)
  ) {
    throw new AppError(409, 'SAFE_WORD_EXISTS', `安全词已存在：${after.from}`);
  }
  const next = [...bundle.replacements];
  next[index] = toReplacement(after);
  const path = resolveSafeWordsPath(deps.config, deps.db);
  const previousText = bundle.exists ? readFileSync(path, 'utf8') : null;
  return persist(deps, previousText, next, bundle.orderMode, {
    action: 'update',
    from: before.from,
    to: after.from,
    before,
    after,
    actor,
    note: emptyToNull(input.note),
  });
}

export function deleteSafeWord(
  deps: SafeWordMutationDeps,
  params: { from: string; note?: string | null },
  actor: string,
): SafeWordRevisionDto {
  const bundle = loadSafeWords(deps.config, deps.db);
  if (bundle.error) {
    throw new AppError(409, 'SAFE_WORDS_FILE_INVALID', '安全词文件无法解析，拒绝覆盖', {
      error: bundle.error,
    });
  }
  const index = bundle.replacements.findIndex((replacement) => replacement.from === params.from);
  if (index === -1) {
    throw new AppError(404, 'SAFE_WORD_NOT_FOUND', `安全词不存在：${params.from}`);
  }
  const before = toDto(bundle.replacements[index]!);
  const next = bundle.replacements.filter((replacement) => replacement.from !== params.from);
  const path = resolveSafeWordsPath(deps.config, deps.db);
  const previousText = bundle.exists ? readFileSync(path, 'utf8') : null;
  return persist(deps, previousText, next, bundle.orderMode, {
    action: 'delete',
    from: before.from,
    to: null,
    before,
    after: null,
    actor,
    note: emptyToNull(params.note),
  });
}


interface SafeWordOrderRevisionRow {
  id: number;
  mode: SafeWordsOrderMode;
  before_mode: SafeWordsOrderMode | null;
  order_json: string;
  before_order_json: string | null;
  actor: string;
  note: string | null;
  created_at: string;
}

function toOrderRevisionDto(row: SafeWordOrderRevisionRow): SafeWordsOrderRevisionDto {
  return {
    id: row.id,
    mode: row.mode,
    beforeMode: row.before_mode,
    order: parseJsonColumn<string[]>(row.order_json, []),
    beforeOrder: parseJsonColumn<string[] | null>(row.before_order_json, null),
    actor: row.actor,
    note: row.note,
    createdAt: row.created_at,
  };
}

function insertOrderRevision(
  deps: SafeWordMutationDeps,
  params: {
    mode: SafeWordsOrderMode;
    beforeMode: SafeWordsOrderMode | null;
    order: string[];
    beforeOrder: string[] | null;
    actor: string;
    note: string | null;
    kind: 'mode' | 'reorder';
  },
): SafeWordsOrderRevisionDto {
  const createdAt = nowIso();
  const result = deps.db.run(
    `INSERT INTO safe_word_order_revisions (
       mode, before_mode, order_json, before_order_json, actor, note, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      params.mode,
      params.beforeMode,
      JSON.stringify(params.order),
      params.beforeOrder ? JSON.stringify(params.beforeOrder) : null,
      params.actor,
      params.note,
      createdAt,
    ],
  );
  writeAudit(
    deps.db,
    params.actor,
    `safe_words.${params.kind}`,
    'safe_word_order',
    null,
    {
      mode: params.mode,
      beforeMode: params.beforeMode,
      order: params.order,
      beforeOrder: params.beforeOrder,
    },
  );
  return {
    id: result.lastInsertRowid,
    mode: params.mode,
    beforeMode: params.beforeMode,
    order: params.order,
    beforeOrder: params.beforeOrder,
    actor: params.actor,
    note: params.note,
    createdAt,
  };
}

export function listSafeWordOrderRevisions(
  db: Database,
  limit: number,
): SafeWordsOrderRevisionDto[] {
  return db
    .all<SafeWordOrderRevisionRow>(
      'SELECT * FROM safe_word_order_revisions ORDER BY id DESC LIMIT ?',
      [limit],
    )
    .map(toOrderRevisionDto);
}

export function setSafeWordsOrderMode(
  deps: SafeWordMutationDeps,
  input: SafeWordModeInput,
  actor: string,
): SafeWordsOrderRevisionDto {
  const bundle = loadSafeWords(deps.config, deps.db);
  if (bundle.error) {
    throw new AppError(409, 'SAFE_WORDS_FILE_INVALID', '安全词文件无法解析，拒绝覆盖', {
      error: bundle.error,
    });
  }
  const beforeMode = bundle.orderMode;
  const beforeOrder = bundle.replacements.map((replacement) => replacement.from);
  const ordered = orderSafeWords(bundle.replacements, input.orderMode);
  const path = resolveSafeWordsPath(deps.config, deps.db);
  const previousText = bundle.exists ? readFileSync(path, 'utf8') : null;
  return writeAndRecord(deps, previousText, ordered, input.orderMode, () =>
    insertOrderRevision(deps, {
      mode: input.orderMode,
      beforeMode,
      order: ordered.map((replacement) => replacement.from),
      beforeOrder,
      actor,
      note: emptyToNull(input.note),
      kind: 'mode',
    }),
  );
}

export function reorderSafeWords(
  deps: SafeWordMutationDeps,
  input: SafeWordReorderInput,
  actor: string,
): SafeWordsOrderRevisionDto {
  const bundle = loadSafeWords(deps.config, deps.db);
  if (bundle.error) {
    throw new AppError(409, 'SAFE_WORDS_FILE_INVALID', '安全词文件无法解析，拒绝覆盖', {
      error: bundle.error,
    });
  }
  if (bundle.orderMode !== 'manual') {
    throw new AppError(409, 'SAFE_WORDS_ORDER_AUTO', '当前是自动排序，请先切换到手动排序');
  }
  const byFrom = new Map(
    bundle.replacements.map((replacement) => [replacement.from, replacement] as const),
  );
  const seen = new Set<string>();
  for (const from of input.froms) {
    if (!byFrom.has(from) || seen.has(from)) {
      throw new AppError(400, 'SAFE_WORDS_ORDER_INVALID', '排序清单必须与当前安全词一一对应');
    }
    seen.add(from);
  }
  if (seen.size !== bundle.replacements.length) {
    throw new AppError(400, 'SAFE_WORDS_ORDER_INVALID', '排序清单必须包含全部安全词');
  }
  const ordered = input.froms.map((from) => byFrom.get(from)!);
  const path = resolveSafeWordsPath(deps.config, deps.db);
  const previousText = bundle.exists ? readFileSync(path, 'utf8') : null;
  return writeAndRecord(deps, previousText, ordered, 'manual', () =>
    insertOrderRevision(deps, {
      mode: 'manual',
      beforeMode: 'manual',
      order: input.froms,
      beforeOrder: bundle.replacements.map((replacement) => replacement.from),
      actor,
      note: emptyToNull(input.note),
      kind: 'reorder',
    }),
  );
}
