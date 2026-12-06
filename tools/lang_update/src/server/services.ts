import { AppConfig } from './config';
import type { Database } from './db/database';
import { RunService } from './domain/runs/service';
import { GlossaryService } from './domain/glossary/service';
import { MatcherRegistry } from './domain/glossary/matcher';
import { BaselineService } from './domain/versions/baselines';
import { VersionFetchService, type FetchLike } from './domain/versions/fetch';
import { ManifestService } from './domain/versions/manifest';
import { JobEventBus } from './jobs/events';
import { JobRunner } from './jobs/runner';
import type { JobHandler } from './jobs/types';
import { getActorName } from './lib/settings';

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
}

export interface BuildServicesOptions {
  fetchImpl?: FetchLike;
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

  const handlers: Record<'fetch_run' | 'diff_run' | 'archive_baseline', JobHandler> = {
    fetch_run: async (ctx) => {
      const runId = String(ctx.payload.runId ?? '');
      const refresh = ctx.payload.refresh === true;
      ctx.progress({ phase: 'starting', progress: 0, message: '开始抓取版本' });
      const result = await runs.fetchAndDiff(runId, refresh, (update) => ctx.progress(update));
      return { runId, stats: result.stats, baselineVersionId: result.baselineVersionId };
    },
    diff_run: async (ctx) => {
      const runId = String(ctx.payload.runId ?? '');
      ctx.progress({ phase: 'starting', progress: 0, message: '开始重算差异' });
      const result = await runs.diffOnly(runId, (update) => ctx.progress(update));
      return { runId, stats: result.stats, baselineVersionId: result.baselineVersionId };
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
  };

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
  };
}
