import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { CapabilitiesDto, HealthDto, SettingsDto } from '../../shared/domain';
import { CATEGORIES } from '../../shared/domain';
import { MAIN_LAYER_PATH, SFC_LAYER_PATH, SFW_LAYER_PATH } from '../config';
import { writeAudit } from '../lib/audit';
import { parseInput } from '../lib/http';
import { fileExists } from '../lib/paths';
import { getActorName, setActorName } from '../lib/settings';
import { nowIso } from '../lib/time';
import { updateSettingsSchema } from '../../shared/api';
import type { AppServices } from '../services';

export async function registerSystemRoutes(
  app: FastifyInstance,
  services: AppServices,
): Promise<void> {
  const { db, config, glossary } = services;

  app.get('/api/health', async () => {
    const files = {
      main: fileExists(join(config.repoRoot, MAIN_LAYER_PATH)),
      sfw: fileExists(join(config.repoRoot, SFW_LAYER_PATH)),
      sfc: fileExists(join(config.repoRoot, SFC_LAYER_PATH)),
    };
    const missing = [
      ...(files.main ? [] : [MAIN_LAYER_PATH]),
      ...(files.sfw ? [] : [SFW_LAYER_PATH]),
      ...(files.sfc ? [] : [SFC_LAYER_PATH]),
    ];
    let dbStatus: 'ok' | 'error' = 'ok';
    try {
      db.get('SELECT 1');
    } catch {
      dbStatus = 'error';
    }
    const health: HealthDto = {
      ok: dbStatus === 'ok' && missing.length === 0,
      time: nowIso(),
      node: process.version,
      milestone: 'm1',
      db: dbStatus,
      repo: { root: config.repoRoot, files, missing },
      dataDir: config.dataDir,
      dbPath: config.dbPath,
      glossaryFile: glossary.snapshotFileStatus(),
    };
    return health;
  });

  app.get('/api/capabilities', async () => {
    const capabilities: CapabilitiesDto = {
      milestone: 'm1',
      matchers: services.matchers.list(),
      features: {
        manifest: 'ok',
        fetch: 'ok',
        diff: 'ok',
        baselines: 'ok',
        glossary: 'ok',
        reviewQueue: 'read_only',
        llm: 'milestone-2',
        writeback: 'milestone-2',
        validation: 'milestone-2',
        build: 'milestone-2',
      },
      categories: [...CATEGORIES],
    };
    return capabilities;
  });

  app.get('/api/settings', async () => {
    const settings: SettingsDto = {
      actorName: getActorName(db),
      repoRoot: config.repoRoot,
      dataDir: config.dataDir,
      dbPath: config.dbPath,
      glossaryPath: config.glossaryFile,
      packageRoot: config.pkgRoot,
    };
    return settings;
  });

  app.patch('/api/settings', async (request) => {
    const input = parseInput(updateSettingsSchema, request.body);
    const previous = getActorName(db);
    setActorName(db, input.actorName);
    writeAudit(db, input.actorName, 'settings.actorName', 'settings', 'actorName', {
      previous,
      next: input.actorName,
    });
    const settings: SettingsDto = {
      actorName: input.actorName,
      repoRoot: config.repoRoot,
      dataDir: config.dataDir,
      dbPath: config.dbPath,
      glossaryPath: config.glossaryFile,
      packageRoot: config.pkgRoot,
    };
    return settings;
  });
}
