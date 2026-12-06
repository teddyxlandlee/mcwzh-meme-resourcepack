import type {
  BaselineRefDto,
  RunDetailDto,
  RunLayerDto,
  RunStats,
  RunStatus,
  RunSummaryDto,
} from '../../../shared/domain';
import type { AppConfig } from '../../config';
import type { Database } from '../../db/database';
import { writeAudit } from '../../lib/audit';
import { AppError } from '../../lib/http';
import { newId } from '../../lib/ids';
import { parseJsonColumn } from '../../lib/json';
import type { ProgressReporter } from '../../lib/progress';
import { nowIso } from '../../lib/time';
import { persistDiff } from '../diff/persist';
import { diffLanguages } from '../diff/engine';
import type { MatcherRegistry } from '../glossary/matcher';
import type { GlossaryService } from '../glossary/service';
import { loadPublishedLayers } from '../published/layers';
import { readArtifact } from '../versions/artifacts';
import type { BaselineService } from '../versions/baselines';
import { validateLanguageJson, type VersionFetchService } from '../versions/fetch';
import type { ManifestService } from '../versions/manifest';
import type { BaselineRow, VersionRow } from '../versions/types';

interface RunRow {
  id: string;
  version_id: string;
  baseline_version_id: string | null;
  status: RunStatus;
  stats_json: string;
  glossary_revision: number;
  glossary_hash: string;
  error_json: string | null;
  created_at: string;
  updated_at: string;
  fetched_at: string | null;
  diffed_at: string | null;
  version_type?: string | null;
}

export interface DiffRunResult {
  stats: RunStats;
  baselineVersionId: string | null;
}

interface ProgressRange {
  start: number;
  end: number;
}

function span(range: ProgressRange, fraction: number): number {
  return range.start + (range.end - range.start) * fraction;
}

function parseStats(raw: string): RunStats | null {
  if (raw === '' || raw === '{}') return null;
  const parsed = parseJsonColumn<RunStats | null>(raw, null);
  if (!parsed || typeof parsed !== 'object' || !parsed.categories) return null;
  return parsed;
}

function parseError(
  raw: string | null,
): { code: string; message: string; phase?: string } | null {
  if (!raw) return null;
  const parsed = parseJsonColumn<{ code?: unknown; message?: unknown; phase?: unknown } | null>(
    raw,
    null,
  );
  if (!parsed || typeof parsed !== 'object') return null;
  return {
    code: typeof parsed.code === 'string' ? parsed.code : 'INTERNAL_ERROR',
    message: typeof parsed.message === 'string' ? parsed.message : '未知错误',
    ...(typeof parsed.phase === 'string' ? { phase: parsed.phase } : {}),
  };
}

function baselineRef(row: BaselineRow): BaselineRefDto {
  return {
    versionId: row.version_id,
    releaseTime: row.release_time,
    archivedAt: row.archived_at,
    note: row.note,
  };
}

export class RunService {
  constructor(
    private readonly db: Database,
    private readonly config: AppConfig,
    private readonly manifest: ManifestService,
    private readonly fetchService: VersionFetchService,
    private readonly baselineService: BaselineService,
    private readonly glossary: GlossaryService,
    private readonly registry: MatcherRegistry,
  ) {}

  async create(
    versionId: string,
    actor: string,
  ): Promise<{ created: boolean; run: RunSummaryDto }> {
    await this.manifest.ensureFresh();
    const manifestRow = await this.manifest.findExact(versionId);
    if (!manifestRow) {
      throw new AppError(404, 'VERSION_NOT_FOUND', `${versionId} 不在 Mojang 版本清单中`, {
        suggestions: await this.manifest.suggestions(versionId),
      });
    }

    const existing = this.db.get<RunRow>(
      'SELECT * FROM runs WHERE version_id = ? ORDER BY created_at DESC LIMIT 1',
      [versionId],
    );
    if (existing) return { created: false, run: this.toSummary(existing) };

    const now = nowIso();
    const id = newId();
    this.db.transaction(() => {
      // runs.version_id 有外键约束；先写一条占位 versions 行，抓取成功后再补全元数据。
      this.db.run(
        `INSERT INTO versions (
           id, type, release_time, meta_url, client_url, client_sha1, client_size,
           asset_index_id, asset_index_url, asset_index_sha1, asset_index_size,
           metadata_json, fetched_at
         ) VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '{}', ?)
         ON CONFLICT(id) DO NOTHING`,
        [manifestRow.id, manifestRow.type, manifestRow.release_time, manifestRow.url, now],
      );
      this.db.run(
        `INSERT INTO runs (id, version_id, status, stats_json, created_at, updated_at)
         VALUES (?, ?, 'created', '{}', ?, ?)`,
        [id, versionId, now, now],
      );
      writeAudit(this.db, actor, 'run.created', 'run', id, { versionId });
    });

    const row = this.db.get<RunRow>('SELECT * FROM runs WHERE id = ?', [id]);
    if (!row) throw new AppError(500, 'INTERNAL_ERROR', 'run 创建失败');
    return { created: true, run: this.toSummary({ ...row, version_type: manifestRow.type }) };
  }

  list(limit: number): RunSummaryDto[] {
    const rows = this.db.all<RunRow>(
      `SELECT r.*, v.type AS version_type
       FROM runs r LEFT JOIN versions v ON v.id = r.version_id
       ORDER BY r.created_at DESC LIMIT ?`,
      [limit],
    );
    return rows.map((row) => this.toSummary(row));
  }

  getRunRow(id: string): RunRow | undefined {
    return this.db.get<RunRow>(
      `SELECT r.*, v.type AS version_type
       FROM runs r LEFT JOIN versions v ON v.id = r.version_id
       WHERE r.id = ?`,
      [id],
    );
  }

  requireRun(id: string): RunRow {
    const row = this.getRunRow(id);
    if (!row) throw new AppError(404, 'RUN_NOT_FOUND', `run 不存在：${id}`);
    return row;
  }

  get(id: string): RunDetailDto {
    const row = this.requireRun(id);
    const version = this.db.get<VersionRow>('SELECT * FROM versions WHERE id = ?', [
      row.version_id,
    ]);
    if (!version) {
      throw new AppError(404, 'RUN_NOT_FOUND', `run 对应的版本不存在：${row.version_id}`);
    }

    const baseline = this.resolveBaseline(row, version.release_time);
    const layers = this.db.all<{
      layer: 'main' | 'sfw' | 'sfc';
      rel_path: string;
      sha1: string;
      entry_count: number;
      loaded_at: string;
    }>(
      `SELECT * FROM run_layers WHERE run_id = ?
       ORDER BY CASE layer WHEN 'main' THEN 0 WHEN 'sfw' THEN 1 ELSE 2 END`,
      [id],
    );
    const layerDtos: RunLayerDto[] = layers.map((layer) => ({
      layer: layer.layer,
      path: layer.rel_path,
      sha1: layer.sha1,
      entryCount: layer.entry_count,
      loadedAt: layer.loaded_at,
    }));

    const meta = this.glossary.getMeta();
    const glossary =
      row.glossary_hash.length > 0
        ? {
            revision: row.glossary_revision,
            approvedHash: row.glossary_hash,
            updatedAt: meta.updatedAt,
          }
        : meta;

    return {
      id: row.id,
      versionId: row.version_id,
      versionType: row.version_type ?? version.type,
      status: row.status,
      baselineVersionId: row.baseline_version_id,
      stats: parseStats(row.stats_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      fetchedAt: row.fetched_at,
      diffedAt: row.diffed_at,
      version: {
        id: version.id,
        type: version.type,
        releaseTime: version.release_time,
      },
      baseline,
      layers: layerDtos,
      glossary,
      error: parseError(row.error_json),
    };
  }

  async fetchAndDiff(
    runId: string,
    refresh: boolean,
    onProgress?: ProgressReporter,
  ): Promise<DiffRunResult> {
    const run = this.requireRun(runId);
    this.setStatus(runId, 'fetching');
    try {
      await this.fetchService.fetchVersion(run.version_id, { refresh, onProgress });
      this.db.run(
        `UPDATE runs SET status = 'fetched', fetched_at = ?, updated_at = ? WHERE id = ?`,
        [nowIso(), nowIso(), runId],
      );
      this.setStatus(runId, 'diffing');
      const result = await this.computeDiff(runId, { start: 0.8, end: 1 }, onProgress);
      writeAudit(this.db, null, 'run.diffed', 'run', runId, {
        versionId: run.version_id,
        baselineVersionId: result.baselineVersionId,
        categories: result.stats.categories,
        baselineMissing: result.stats.baselineMissing,
      });
      return result;
    } catch (error) {
      this.markFailed(runId, error);
      throw error;
    }
  }

  async diffOnly(runId: string, onProgress?: ProgressReporter): Promise<DiffRunResult> {
    const run = this.requireRun(runId);
    if (!this.fetchService.isCached(run.version_id)) {
      throw new AppError(
        409,
        'ARTIFACTS_MISSING',
        '本地缺少完整的 en_us/zh_cn 缓存，请先抓取该版本',
        { phase: 'diff', versionId: run.version_id },
      );
    }
    this.setStatus(runId, 'diffing');
    try {
      const result = await this.computeDiff(runId, { start: 0, end: 1 }, onProgress);
      writeAudit(this.db, null, 'run.diffed', 'run', runId, {
        versionId: run.version_id,
        baselineVersionId: result.baselineVersionId,
        categories: result.stats.categories,
        baselineMissing: result.stats.baselineMissing,
      });
      return result;
    } catch (error) {
      this.markFailed(runId, error);
      throw error;
    }
  }

  private async computeDiff(
    runId: string,
    range: ProgressRange,
    onProgress?: ProgressReporter,
  ): Promise<DiffRunResult> {
    const run = this.requireRun(runId);
    const version = this.db.get<VersionRow>('SELECT * FROM versions WHERE id = ?', [
      run.version_id,
    ]);
    if (!version) throw new AppError(404, 'RUN_NOT_FOUND', `版本不存在：${run.version_id}`);

    onProgress?.({
      phase: 'published_layers',
      progress: span(range, 0.05),
      message: '读取三个已发布语言文件',
    });
    const layers = loadPublishedLayers(this.config.repoRoot);

    const enUs = readArtifact(this.db, this.config, run.version_id, 'en_us');
    const zhCn = readArtifact(this.db, this.config, run.version_id, 'zh_cn');
    if (!enUs || !zhCn) {
      throw new AppError(409, 'ARTIFACTS_MISSING', '本地缺少完整的 en_us/zh_cn 缓存，请先抓取', {
        phase: 'diff',
        versionId: run.version_id,
      });
    }

    onProgress?.({
      phase: 'published_layers',
      progress: span(range, 0.25),
      message: '检查基线快照',
    });
    const baselineRow = this.baselineService.getApplicable(version.release_time);
    const baselineContent = baselineRow ? this.baselineService.loadContent(baselineRow) : null;

    onProgress?.({ phase: 'diff', progress: span(range, 0.55), message: '计算五类差异' });
    const diff = diffLanguages({
      en: validateLanguageJson(enUs.text, 'en_us'),
      zh: validateLanguageJson(zhCn.text, 'zh_cn'),
      baselineEn: baselineContent?.enUs ?? null,
      baselineZh: baselineContent?.zhCn ?? null,
      main: layers.main.entries,
      sfw: layers.sfw.entries,
      sfc: layers.sfc.entries,
    });

    const glossaryMeta = this.glossary.getMeta();
    persistDiff(this.db, {
      runId,
      baselineVersionId: baselineRow?.version_id ?? null,
      layers,
      diff,
      terms: this.glossary.phrases(false),
      registry: this.registry,
      glossary: glossaryMeta,
    });

    onProgress?.({ phase: 'diff', progress: range.end, message: '差异计算完成' });
    return { stats: diff.stats, baselineVersionId: baselineRow?.version_id ?? null };
  }

  private resolveBaseline(row: RunRow, releaseTime: string): BaselineRefDto | null {
    if (row.baseline_version_id) {
      const recorded = this.db.get<BaselineRow>('SELECT * FROM baselines WHERE version_id = ?', [
        row.baseline_version_id,
      ]);
      if (recorded) return baselineRef(recorded);
    }
    const applicable = this.baselineService.getApplicable(releaseTime);
    return applicable ? baselineRef(applicable) : null;
  }

  private setStatus(runId: string, status: RunStatus): void {
    this.db.run('UPDATE runs SET status = ?, updated_at = ? WHERE id = ?', [
      status,
      nowIso(),
      runId,
    ]);
  }

  private markFailed(runId: string, error: unknown): void {
    const details = Object.assign(
      {},
      error instanceof AppError ? error.details : undefined,
    ) as Record<string, unknown>;
    const payload = {
      code: error instanceof AppError ? error.code : 'INTERNAL_ERROR',
      message: error instanceof Error ? error.message : String(error),
      ...(typeof details.phase === 'string' ? { phase: details.phase } : {}),
    };
    this.db.run('UPDATE runs SET status = ?, error_json = ?, updated_at = ? WHERE id = ?', [
      'failed',
      JSON.stringify(payload),
      nowIso(),
      runId,
    ]);
  }

  private toSummary(row: RunRow): RunSummaryDto {
    return {
      id: row.id,
      versionId: row.version_id,
      versionType: row.version_type ?? null,
      status: row.status,
      baselineVersionId: row.baseline_version_id,
      stats: parseStats(row.stats_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      fetchedAt: row.fetched_at,
      diffedAt: row.diffed_at,
    };
  }
}
