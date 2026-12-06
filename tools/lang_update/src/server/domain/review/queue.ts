import type { Category, QueueItem, QueueResponse, TermHit, TermStatus } from '../../../shared/domain';
import type { QueueQuery } from '../../../shared/api';
import type { Database } from '../../db/database';
import { AppError } from '../../lib/http';
import { parseJsonColumn } from '../../lib/json';
import { escapeLike } from '../../lib/sql';
import { nowIso } from '../../lib/time';
import type { MatcherRegistry } from '../glossary/matcher';
import type { GlossaryService } from '../glossary/service';
import { evaluateTerms } from '../glossary/term-check';

interface DiffEntryRow {
  run_id: string;
  key: string;
  category: Category;
  queued: number;
  en_value: string | null;
  zh_value: string | null;
  baseline_en_value: string | null;
  baseline_zh_value: string | null;
  main_value: string | null;
  sfw_value: string | null;
  sfc_value: string | null;
  flags_json: string;
  term_status: TermStatus;
  term_hits_json: string;
}

const CATEGORY_RANK: Record<Category, number> = {
  new: 0,
  en_only: 1,
  changed_zh: 2,
  changed_en: 3,
  removed: 4,
};

const TERM_RANK: Record<TermStatus, number> = {
  violation: 0,
  hit_untranslated: 1,
  ok: 2,
  none: 3,
};

function toQueueItem(row: DiffEntryRow): QueueItem {
  return {
    key: row.key,
    category: row.category,
    queued: row.queued === 1,
    en: row.en_value,
    zh: row.zh_value,
    baselineEn: row.baseline_en_value,
    baselineZh: row.baseline_zh_value,
    values: { main: row.main_value, sfw: row.sfw_value, sfc: row.sfc_value },
    flags: parseJsonColumn<string[]>(row.flags_json, []),
    term: {
      status: row.term_status,
      hits: parseJsonColumn<TermHit[]>(row.term_hits_json, []),
    },
  };
}

/**
 * 惰性刷新：run.glossary_hash 与当前 approved_hash 不同时，在一个事务里重算该 run
 * 全部 diff_entries 的术语命中（M1 数据量足够小，不做额外缓存表）。
 */
export function ensureTermHits(
  db: Database,
  runId: string,
  glossary: GlossaryService,
  registry: MatcherRegistry,
): void {
  const run = db.get<{ glossary_hash: string; glossary_revision: number }>(
    'SELECT glossary_hash, glossary_revision FROM runs WHERE id = ?',
    [runId],
  );
  if (!run) {
    throw new AppError(404, 'RUN_NOT_FOUND', `run 不存在：${runId}`);
  }
  const meta = glossary.getMeta();
  if (run.glossary_hash === meta.approvedHash) return;

  const terms = glossary.phrases(false);
  const rows = db.all<Pick<DiffEntryRow, 'key' | 'en_value' | 'main_value' | 'sfw_value' | 'sfc_value'>>(
    'SELECT key, en_value, main_value, sfw_value, sfc_value FROM diff_entries WHERE run_id = ?',
    [runId],
  );

  db.transaction(() => {
    const update = db.prepare(
      'UPDATE diff_entries SET term_status = ?, term_hits_json = ? WHERE run_id = ? AND key = ?',
    );
    for (const row of rows) {
      const term = evaluateTerms(
        row.en_value,
        { main: row.main_value, sfw: row.sfw_value, sfc: row.sfc_value },
        terms,
        registry,
      );
      update.run(term.status, JSON.stringify(term.hits), runId, row.key);
    }
    db.run('UPDATE runs SET glossary_hash = ?, glossary_revision = ?, updated_at = ? WHERE id = ?', [
      meta.approvedHash,
      meta.revision,
      nowIso(),
      runId,
    ]);
  });
}

export function getQueuePage(
  db: Database,
  runId: string,
  query: QueueQuery,
  glossary: GlossaryService,
  registry: MatcherRegistry,
): QueueResponse {
  ensureTermHits(db, runId, glossary, registry);

  const where: string[] = ['run_id = ?', 'queued = 1'];
  const params: Array<string | number> = [runId];

  if (query.category && query.category.length > 0) {
    const placeholders = query.category.map(() => '?').join(', ');
    where.push(`category IN (${placeholders})`);
    params.push(...query.category);
  }

  switch (query.term) {
    case 'none':
      where.push("term_status = 'none'");
      break;
    case 'hit':
      where.push("term_status IN ('hit_untranslated','ok','violation')");
      break;
    case 'violation':
      where.push("term_status = 'violation'");
      break;
    case 'untranslated':
      where.push("term_status = 'hit_untranslated'");
      break;
    default:
      break;
  }

  if (query.q !== undefined && query.q.length > 0) {
    const needle = `%${escapeLike(query.q.toLowerCase())}%`;
    where.push(`(
      lower(key) LIKE ? ESCAPE '\\'
      OR lower(COALESCE(en_value,'')) LIKE ? ESCAPE '\\'
      OR lower(COALESCE(zh_value,'')) LIKE ? ESCAPE '\\'
      OR lower(COALESCE(main_value,'')) LIKE ? ESCAPE '\\'
    )`);
    params.push(needle, needle, needle, needle);
  }

  const whereSql = where.join(' AND ');
  const total = db.get<{ total: number }>(
    `SELECT COUNT(*) AS total FROM diff_entries WHERE ${whereSql}`,
    params,
  )?.total ?? 0;

  const orderBy =
    query.sort === 'key'
      ? 'key ASC'
      : query.sort === 'term'
        ? `CASE term_status
             WHEN 'violation' THEN 0
             WHEN 'hit_untranslated' THEN 1
             WHEN 'ok' THEN 2
             ELSE 3
           END, key ASC`
        : `CASE category
             WHEN 'new' THEN 0
             WHEN 'en_only' THEN 1
             WHEN 'changed_zh' THEN 2
             WHEN 'changed_en' THEN 3
             ELSE 4
           END, key ASC`;

  const offset = (query.page - 1) * query.pageSize;
  const rows = db.all<DiffEntryRow>(
    `SELECT * FROM diff_entries WHERE ${whereSql}
     ORDER BY ${orderBy}
     LIMIT ? OFFSET ?`,
    [...params, query.pageSize, offset],
  );

  // counts 始终按该 run 全量统计，不受当前筛选影响。
  const byCategory: Record<string, number> = {};
  for (const category of ['new', 'en_only', 'changed_zh', 'changed_en', 'removed'] as Category[]) {
    byCategory[category] = 0;
  }
  const categoryRows = db.all<{ category: Category; total: number }>(
    'SELECT category, COUNT(*) AS total FROM diff_entries WHERE run_id = ? AND queued = 1 GROUP BY category',
    [runId],
  );
  for (const row of categoryRows) byCategory[row.category] = row.total;

  const byTermStatus: Record<string, number> = {
    none: 0,
    hit_untranslated: 0,
    ok: 0,
    violation: 0,
  };
  const termRows = db.all<{ term_status: TermStatus; total: number }>(
    'SELECT term_status, COUNT(*) AS total FROM diff_entries WHERE run_id = ? AND queued = 1 GROUP BY term_status',
    [runId],
  );
  for (const row of termRows) byTermStatus[row.term_status] = row.total;

  return {
    total,
    page: query.page,
    pageSize: query.pageSize,
    counts: { byCategory, byTermStatus },
    items: rows.map(toQueueItem),
  };
}

export function getQueueEntry(
  db: Database,
  runId: string,
  key: string,
  glossary: GlossaryService,
  registry: MatcherRegistry,
): QueueItem {
  ensureTermHits(db, runId, glossary, registry);
  const row = db.get<DiffEntryRow>(
    'SELECT * FROM diff_entries WHERE run_id = ? AND key = ?',
    [runId, key],
  );
  if (!row) {
    throw new AppError(404, 'NOT_FOUND', `条目不存在：${key}`, { runId, key });
  }
  return toQueueItem(row);
}

export { CATEGORY_RANK, TERM_RANK };
