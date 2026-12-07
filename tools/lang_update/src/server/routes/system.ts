import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type {
  CapabilitiesDto,
  HealthDto,
  LlmCapabilityDto,
  LlmTestResponse,
  SettingsDto,
} from '../../shared/domain';
import { CATEGORIES } from '../../shared/domain';
import { MAIN_LAYER_PATH, SFC_LAYER_PATH, SFW_LAYER_PATH } from '../config';
import { writeAudit } from '../lib/audit';
import { parseInput } from '../lib/http';
import { fileExists } from '../lib/paths';
import { getActorName, setActorName } from '../lib/settings';
import { nowIso } from '../lib/time';
import {
  capabilitiesClearQuerySchema,
  llmTestSchema,
  updateSettingsSchema,
} from '../../shared/api';
import type { AppServices } from '../services';
import { loadSafeWords } from '../domain/safe-words/service';
import {
  applyLlmSettingsPatch,
  llmSettingsDto,
  readLlmConfig,
  resolveApiKey,
} from '../domain/llm/settings';
import { DbCapabilityStore, listCapabilities } from '../domain/llm/capabilities';
import { OpenAiCompatibleProvider } from '../domain/llm/openai';
import { readThresholds } from '../domain/review/context';
import { setSettingMany } from '../lib/settings';

function settingsDto(services: AppServices): SettingsDto {
  const { db, config, build } = services;
  const safeWords = loadSafeWords(config, db);
  const prerequisites = build.prerequisites();
  return {
    actorName: getActorName(db),
    repoRoot: config.repoRoot,
    dataDir: config.dataDir,
    dbPath: config.dbPath,
    glossaryPath: config.glossaryFile,
    packageRoot: config.pkgRoot,
    llm: llmSettingsDto(db),
    validation: readThresholds(db),
    safeWords: {
      path: safeWords.path,
      exists: safeWords.exists,
      schemaVersion: safeWords.schemaVersion,
      updatedAt: safeWords.updatedAt,
      count: safeWords.replacements.length,
      replacements: safeWords.replacements,
      error: safeWords.error,
    },
    writeback: {
      paths: { main: MAIN_LAYER_PATH, sfw: SFW_LAYER_PATH, sfc: SFC_LAYER_PATH },
      backupDir: join(config.dataDir, 'backups'),
    },
    build: {
      scriptPath: join(config.repoRoot, 'preset_build.js'),
      prerequisites,
      ready: prerequisites.every((entry) => entry.ok),
    },
  };
}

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
      milestone: 'm2',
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
      milestone: 'm2',
      matchers: services.matchers.list(),
      features: {
        manifest: 'ok',
        fetch: 'ok',
        diff: 'ok',
        baselines: 'ok',
        glossary: 'ok',
        reviewQueue: 'ok',
        decisions: 'ok',
        validation: 'ok',
        llm: 'ok',
        writeback: 'ok',
        legacy: 'ok',
        reports: 'ok',
        build: 'ok',
      },
      categories: [...CATEGORIES],
    };
    return capabilities;
  });

  app.get('/api/settings', async () => settingsDto(services));

  app.patch('/api/settings', async (request) => {
    const input = parseInput(updateSettingsSchema, request.body);
    const previousLlm = readLlmConfig(db);
    const actor = input.actorName ?? getActorName(db);

    if (input.actorName !== undefined) {
      setActorName(db, input.actorName);
      writeAudit(db, input.actorName, 'settings.actorName', 'settings', 'actorName', {
        next: input.actorName,
      });
    }
    if (input.llm !== undefined) {
      applyLlmSettingsPatch(db, input.llm);
      const nextLlm = readLlmConfig(db);
      const changed =
        nextLlm.baseUrl !== previousLlm.baseUrl ||
        nextLlm.model !== previousLlm.model ||
        nextLlm.apiKeySource !== previousLlm.apiKeySource ||
        nextLlm.formatProfile !== previousLlm.formatProfile;
      if (changed) {
        db.run('DELETE FROM llm_capabilities');
      }
      writeAudit(db, actor, 'settings.llm', 'settings', 'llm', {
        baseUrl: nextLlm.baseUrl,
        model: nextLlm.model,
        apiKeySet: nextLlm.apiKey !== null,
        formatProfile: nextLlm.formatProfile,
      });
    }
    if (input.validation !== undefined) {
      const entries: Record<string, string> = {};
      if (input.validation.maxLengthRatio !== undefined) {
        entries['validation.maxLengthRatio'] = String(input.validation.maxLengthRatio);
      }
      if (input.validation.minLengthRatio !== undefined) {
        entries['validation.minLengthRatio'] = String(input.validation.minLengthRatio);
      }
      if (input.validation.maxChars !== undefined) {
        entries['validation.maxChars'] = String(input.validation.maxChars);
      }
      if (Object.keys(entries).length > 0) setSettingMany(db, entries);
      writeAudit(db, actor, 'settings.validation', 'settings', 'validation', input.validation);
    }
    if (input.safeWordsFile !== undefined) {
      setSettingMany(db, { safeWordsFile: input.safeWordsFile });
      writeAudit(db, actor, 'settings.safeWordsFile', 'settings', 'safeWordsFile', {
        path: input.safeWordsFile,
      });
    }
    return settingsDto(services);
  });

  app.get('/api/settings/llm/capabilities', async () => {
    const items: LlmCapabilityDto[] = listCapabilities(db);
    return { items };
  });

  app.delete('/api/settings/llm/capabilities', async (request) => {
    const query = parseInput(capabilitiesClearQuerySchema, request.query);
    const store = new DbCapabilityStore(db);
    store.clear(query.endpoint, query.model);
    writeAudit(db, getActorName(db), 'settings.llm.capabilities_cleared', 'settings', 'llm', {
      endpoint: query.endpoint ?? null,
      model: query.model ?? null,
    });
    return { items: listCapabilities(db) };
  });

  app.post('/api/settings/llm/test', async (request) => {
    const input = parseInput(llmTestSchema, request.body ?? {});
    const config = readLlmConfig(db);
    const baseUrl = (input.baseUrl ?? config.baseUrl).trim().replace(/\/+$/, '');
    const model = (input.model ?? config.model).trim();
    const apiKey =
      input.apiKey !== undefined && input.apiKey.trim() !== ''
        ? input.apiKey.trim()
        : resolveApiKey(db).value;
    if (baseUrl.length === 0 || model.length === 0 || apiKey === null) {
      const response: LlmTestResponse = {
        ok: false,
        baseUrl,
        model,
        elapsedMs: 0,
        reply: null,
        error: { code: 'LLM_NOT_CONFIGURED', message: 'base URL / 模型 / Key 不完整' },
      };
      return response;
    }
    const store = new DbCapabilityStore(db);
    const provider = new OpenAiCompatibleProvider({
      baseUrl,
      apiKey,
      model,
      temperature: config.temperature,
      maxTokens: config.maxTokens,
      formatProfile: config.formatProfile,
      reasoningEffort: config.reasoningEffort,
      pricing: {
        mode: config.pricingMode,
        currency: config.currency,
        inputPerM: config.usdPerMInput,
        outputPerM: config.usdPerMOutput,
      },
      networkRetries: 0,
      jsonRetries: 0,
      timeoutMs: Math.min(config.timeoutMs, 30_000),
      capabilities: store,
      fetchImpl: fetch,
    });
    try {
      const result = await provider.testConnection();
      writeAudit(db, getActorName(db), 'settings.llm.tested', 'settings', 'llm', {
        baseUrl,
        model,
        ok: true,
        elapsedMs: result.elapsedMs,
      });
      const response: LlmTestResponse = {
        ok: true,
        baseUrl,
        model,
        elapsedMs: result.elapsedMs,
        reply: result.reply,
        error: null,
      };
      return response;
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error
          ? String((error as { code: unknown }).code)
          : 'LLM_UPSTREAM_ERROR';
      const message = error instanceof Error ? error.message : String(error);
      const response: LlmTestResponse = {
        ok: false,
        baseUrl,
        model,
        elapsedMs: 0,
        reply: null,
        error: { code, message },
      };
      return response;
    }
  });
}
