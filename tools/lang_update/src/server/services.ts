import { AppConfig } from './config';
import { AppError } from './lib/http';
import type { Database } from './db/database';
import { RunService } from './domain/runs/service';
import { GlossaryService } from './domain/glossary/service';
import { MatcherRegistry } from './domain/glossary/matcher';
import { BaselineService } from './domain/versions/baselines';
import { VersionFetchService, type FetchLike } from './domain/versions/fetch';
import { ManifestService } from './domain/versions/manifest';
import { JobEventBus } from './jobs/events';
import { JobRunner } from './jobs/runner';
import { JobHandler } from './jobs/types';
import { getActorName } from './lib/settings';
import { nowIso } from './lib/time';
import { LlmGenerationService } from './domain/llm/batches';
import { WritebackService } from './domain/writeback/service';
import { ReportService } from './domain/writeback/report';
import { BuildService, type SpawnLike } from './domain/build/service';
import { ensureRunValidations, markRunValidated } from './domain/validation/recompute';
import type { GenerateInput } from '../shared/api';

export interface AppServices {
  db: Database;
  config: AppConfig;
  matchers: MatcherRegistry;
  manifest: ManifestService;
  fetchService: VersionFetchService;
  baselines: BaselineService;
  glossary: GlossaryService;
  runs: RunService;
  bus: JobEventBus;
  runner: JobRunner;
  llm: LlmGenerationService;
  writeback: WritebackService;
  reports: ReportService;
  build: BuildService;
}

export interface BuildServicesOptions {
  fetchImpl?: FetchLike;
  /** 测试注入：假 spawn / 假模型。 */
  spawnImpl?: SpawnLike;
  llmProviderFactory?: import('./domain/llm/batches').GenerationDeps['generateProvider'];
}

export function buildServices(
  db: Database,
  config: AppConfig,
  options: BuildServicesOptions = {},
): AppServices {
  const matchers = new MatcherRegistry();
  const glossary = new GlossaryService(db, config, matchers);
  const manifest = new ManifestService(db, config, options.fetchImpl ?? fetch);
  const fetchService = new VersionFetchService(db, config, manifest, options.fetchImpl ?? fetch);
  const baselines = new BaselineService(db, config, fetchService);
  const runs = new RunService(db, config, manifest, fetchService, baselines, glossary, matchers);
  const bus = new JobEventBus();
  const llm = new LlmGenerationService({
    db,
    config,
    glossary,
    fetchImpl: options.fetchImpl,
    generateProvider: options.llmProviderFactory,
  });
  const writeback = new WritebackService(db, config, glossary, matchers);
  const reports = new ReportService(db, runs, glossary, writeback);
  const build = new BuildService({
    db,
    config,
    writeback,
    spawnImpl: options.spawnImpl,
  });

  const failRun = (runId: string, error: unknown): void => {
    const payload = error instanceof AppError
      ? { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) }
      : {
          code: 'INTERNAL_ERROR',
          message: error instanceof Error ? error.message : String(error),
        };
    db.run(`UPDATE runs SET status = 'failed', error_json = ?, updated_at = ? WHERE id = ?`, [
      JSON.stringify(payload),
      nowIso(),
      runId,
    ]);
  };

  const handlers: Record<
    'fetch_run' | 'diff_run' | 'archive_baseline' | 'generate_run' | 'validate_run' | 'build_run',
    JobHandler
  > = {
    fetch_run: async (ctx) => {
      const runId = String(ctx.payload.runId ?? '');
      const refresh = ctx.payload.refresh === true;
      ctx.progress({ phase: 'starting', progress: 0, message: '开始抓取版本' });
      try {
        const result = await runs.fetchAndDiff(runId, refresh, (update) => ctx.progress(update));
        return { runId, stats: result.stats, baselineVersionId: result.baselineVersionId };
      } catch (error) {
        failRun(runId, error);
        throw error;
      }
    },
    diff_run: async (ctx) => {
      const runId = String(ctx.payload.runId ?? '');
      ctx.progress({ phase: 'starting', progress: 0, message: '开始重算差异' });
      try {
        const result = await runs.diffOnly(runId, (update) => ctx.progress(update));
        return { runId, stats: result.stats, baselineVersionId: result.baselineVersionId };
      } catch (error) {
        failRun(runId, error);
        throw error;
      }
    },
    archive_baseline: async (ctx) => {
      const versionId = String(ctx.payload.versionId ?? '');
      const note = typeof ctx.payload.note === 'string' ? ctx.payload.note : null;
      const actor = getActorName(db);
      const baseline = await baselines.archive(versionId, actor, note, (update) =>
        ctx.progress(update),
      );
      return { baseline };
    },
    generate_run: async (ctx) => {
      const runId = String(ctx.payload.runId ?? '');
      const input = (ctx.payload.input ?? {}) as GenerateInput;
      const retryBatchId =
        typeof ctx.payload.retryBatchId === 'string' ? ctx.payload.retryBatchId : null;
      const retryFailed = ctx.payload.retryFailed === true;
      try {
        if (retryFailed) {
          return await llm.retryFailed(
            runId,
            { regenerate: input.regenerate === true },
            (update) => ctx.progress(update),
          );
        }
        if (retryBatchId !== null) {
          return await llm.retryBatch(
            runId,
            retryBatchId,
            { regenerate: input.regenerate === true },
            (update) => ctx.progress(update),
          );
        }
        const result = await llm.generate(runId, input, (update) => ctx.progress(update));
        return result;
      } catch (error) {
        failRun(runId, error);
        throw error;
      }
    },
    validate_run: async (ctx) => {
      const runId = String(ctx.payload.runId ?? '');
      ctx.progress({ phase: 'validation', progress: 0.1, message: '重算全部裁决校验' });
      try {
        ensureRunValidations(db, config, glossary, runId, true);
        const summary = db.get<{ total: number }>(
          "SELECT COUNT(*) AS total FROM entry_validations WHERE run_id = ? AND status = 'error'",
          [runId],
        );
        markRunValidated(db, runId);
        ctx.progress({ phase: 'validation', progress: 1, message: '校验完成' });
        return { runId, errors: summary?.total ?? 0 };
      } catch (error) {
        failRun(runId, error);
        throw error;
      }
    },
    build_run: async (ctx) => {
      const buildId = String(ctx.payload.buildId ?? '');
      const build = db.get<{ run_id: string }>('SELECT run_id FROM builds WHERE id = ?', [buildId]);
      try {
        return await buildServiceRun(buildId, ctx);
      } catch (error) {
        const payload = {
          code: error instanceof AppError ? error.code : 'INTERNAL_ERROR',
          message: error instanceof Error ? error.message : String(error),
        };
        db.run(
          `UPDATE builds SET status = 'failed', error_json = ?, finished_at = ? WHERE id = ?`,
          [JSON.stringify(payload), nowIso(), buildId],
        );
        if (build) failRun(build.run_id, error);
        throw error;
      }
    },
  };

  async function buildServiceRun(
    buildId: string,
    ctx: import('./jobs/types').JobContext,
  ): Promise<unknown> {
    return build.run(
      buildId,
      (message) => ctx.log(message),
      (update) => ctx.progress(update),
    );
  }

  const runner = new JobRunner(db, handlers, bus);
  return {
    db,
    config,
    matchers,
    manifest,
    fetchService,
    baselines,
    glossary,
    runs,
    bus,
    runner,
    llm,
    writeback,
    reports,
    build,
  };
}
