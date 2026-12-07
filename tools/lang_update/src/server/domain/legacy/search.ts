import type { Layer, LegacyHitDto, LegacySearchResponse } from '../../../shared/domain';
import type { Database } from '../../db/database';
import type { AppConfig } from '../../config';
import { loadPublishedLayers } from '../published/layers';
import { escapeLike } from '../../lib/sql';

const LAYERS: Layer[] = ['main', 'sfw', 'sfc'];

export interface LegacySearchQuery {
  q?: string;
  layer?: Layer;
  page: number;
  pageSize: number;
}

/** 搜索当前已发布三层（不是本轮快照）；key / 值 LIKE，转义 % _。 */
export function searchLegacy(
  db: Database,
  config: AppConfig,
  runId: string,
  query: LegacySearchQuery,
): LegacySearchResponse {
  const layers = loadPublishedLayers(config.repoRoot);
  const needle = query.q !== undefined && query.q.length > 0 ? query.q.toLowerCase() : null;
  const inRun = new Set(
    db
      .all<{ key: string }>('SELECT key FROM diff_entries WHERE run_id = ?', [runId])
      .map((row) => row.key),
  );
  const decisions = new Set(
    db
      .all<{ key: string }>('SELECT key FROM review_decisions WHERE run_id = ?', [runId])
      .map((row) => row.key),
  );
  const corrections = new Set(
    db
      .all<{ layer: Layer; key: string }>(
        "SELECT layer, key FROM legacy_corrections WHERE run_id = ? AND status <> 'discarded'",
        [runId],
      )
      .map((row) => `${row.layer}:${row.key}`),
  );

  const all: LegacyHitDto[] = [];
  for (const layer of LAYERS) {
    if (query.layer !== undefined && query.layer !== layer) continue;
    for (const [key, value] of Object.entries(layers[layer].entries)) {
      if (needle !== null) {
        const haystack = `${key.toLowerCase()}\n${value.toLowerCase()}`;
        if (!haystack.includes(needle)) continue;
      }
      all.push({
        layer,
        key,
        value,
        inRun: inRun.has(key),
        hasDecision: decisions.has(key),
        hasCorrection: corrections.has(`${layer}:${key}`),
      });
    }
  }

  all.sort((a, b) => {
    if (a.key !== b.key) return a.key < b.key ? -1 : 1;
    return a.layer < b.layer ? -1 : a.layer > b.layer ? 1 : 0;
  });

  const total = all.length;
  const start = (query.page - 1) * query.pageSize;
  return {
    total,
    page: query.page,
    pageSize: query.pageSize,
    items: all.slice(start, start + query.pageSize),
  };
}

export { escapeLike };
