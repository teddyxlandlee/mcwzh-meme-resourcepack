import type { GlossaryMetaDto } from '../../../shared/domain';
import type { Database } from '../../db/database';
import { nowIso } from '../../lib/time';
import type { MatcherRegistry } from '../glossary/matcher';
import { evaluateTerms } from '../glossary/term-check';
import type { TermPhrase } from '../glossary/types';
import type { PublishedLayers } from '../published/layers';
import type { DiffResult } from './types';

export interface PersistDiffParams {
  runId: string;
  baselineVersionId: string | null;
  layers: PublishedLayers;
  diff: DiffResult;
  terms: TermPhrase[];
  registry: MatcherRegistry;
  glossary: GlossaryMetaDto;
}

/**
 * 替换 run 的 run_layers / diff_entries，并在同一事务里把 run 推进到 diffed。
 * 术语命中在这里一次算完，避免队列每次打开都全量重算。
 */
export function persistDiff(db: Database, params: PersistDiffParams): void {
  const { runId, baselineVersionId, layers, diff, terms, registry, glossary } = params;
  const now = nowIso();

  db.transaction(() => {
    db.run('DELETE FROM run_layers WHERE run_id = ?', [runId]);
    db.run('DELETE FROM diff_entries WHERE run_id = ?', [runId]);

    const insertLayer = db.prepare(
      `INSERT INTO run_layers (run_id, layer, rel_path, sha1, entry_count, loaded_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const layer of [layers.main, layers.sfw, layers.sfc]) {
      insertLayer.run(runId, layer.layer, layer.relPath, layer.sha1, layer.entryCount, layer.loadedAt);
    }

    const insertEntry = db.prepare(
      `INSERT INTO diff_entries (
         run_id, key, category, queued, en_value, zh_value, baseline_en_value, baseline_zh_value,
         main_value, sfw_value, sfc_value, flags_json, term_status, term_hits_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const entry of diff.entries) {
      const term = evaluateTerms(
        entry.enValue,
        { main: entry.mainValue, sfw: entry.sfwValue, sfc: entry.sfcValue },
        terms,
        registry,
      );
      insertEntry.run(
        runId,
        entry.key,
        entry.category,
        entry.queued ? 1 : 0,
        entry.enValue,
        entry.zhValue,
        entry.baselineEnValue,
        entry.baselineZhValue,
        entry.mainValue,
        entry.sfwValue,
        entry.sfcValue,
        JSON.stringify(entry.flags),
        term.status,
        JSON.stringify(term.hits),
      );
    }

    db.run(
      `UPDATE runs SET
         status = 'diffed',
         baseline_version_id = ?,
         stats_json = ?,
         glossary_revision = ?,
         glossary_hash = ?,
         error_json = NULL,
         diffed_at = ?,
         updated_at = ?
       WHERE id = ?`,
      [
        baselineVersionId,
        JSON.stringify(diff.stats),
        glossary.revision,
        glossary.approvedHash,
        now,
        now,
        runId,
      ],
    );
  });
}
