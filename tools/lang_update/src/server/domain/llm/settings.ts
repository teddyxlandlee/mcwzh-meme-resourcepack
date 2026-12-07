import type { LlmSettingsDto } from '../../../shared/domain';
import type { Database } from '../../db/database';
import {
  getSetting,
  getSettingNumber,
  setSetting,
  setSettingMany,
} from '../../lib/settings';
import { listCapabilities } from './capabilities';
import type { LlmFormatProfile } from './provider';

export interface LlmRuntimeConfig {
  baseUrl: string;
  model: string;
  apiKey: string | null;
  apiKeySource: 'settings' | 'env' | 'none';
  temperature: number;
  maxTokens: number;
  batchSize: number;
  roundBudgetUsd: number;
  usdPerMInput: number;
  usdPerMOutput: number;
  promptVersion: string;
  formatProfile: LlmFormatProfile;
  timeoutMs: number;
  /** 计价未配置时只统计 tokens、不拦预算。 */
  priced: boolean;
}

const FORMAT_PROFILES: readonly LlmFormatProfile[] = ['auto', 'responses', 'chat', 'object'];

function formatProfile(raw: string | null): LlmFormatProfile {
  return FORMAT_PROFILES.includes(raw as LlmFormatProfile)
    ? (raw as LlmFormatProfile)
    : 'auto';
}

export function resolveApiKey(db: Database): { value: string | null; source: 'settings' | 'env' | 'none' } {
  const stored = getSetting(db, 'llm.apiKey');
  if (stored !== null && stored.trim() !== '') {
    return { value: stored.trim(), source: 'settings' };
  }
  const fromEnv = process.env.LLM_API_KEY?.trim();
  if (fromEnv) return { value: fromEnv, source: 'env' };
  return { value: null, source: 'none' };
}

export function readLlmConfig(db: Database): LlmRuntimeConfig {
  const apiKey = resolveApiKey(db);
  const usdPerMInput = getSettingNumber(db, 'llm.usdPerMInput', 0);
  const usdPerMOutput = getSettingNumber(db, 'llm.usdPerMOutput', 0);
  return {
    baseUrl: (getSetting(db, 'llm.baseUrl') ?? '').trim().replace(/\/+$/, ''),
    model: (getSetting(db, 'llm.model') ?? '').trim(),
    apiKey: apiKey.value,
    apiKeySource: apiKey.source,
    temperature: getSettingNumber(db, 'llm.temperature', 0.3),
    maxTokens: Math.trunc(getSettingNumber(db, 'llm.maxTokens', 2048)),
    batchSize: Math.max(1, Math.trunc(getSettingNumber(db, 'llm.batchSize', 40))),
    roundBudgetUsd: Math.max(0, getSettingNumber(db, 'llm.roundBudgetUsd', 1)),
    usdPerMInput,
    usdPerMOutput,
    promptVersion: getSetting(db, 'llm.promptVersion') || 'memify-v1',
    formatProfile: formatProfile(getSetting(db, 'llm.formatProfile')),
    timeoutMs: Math.max(1000, Math.trunc(getSettingNumber(db, 'llm.timeoutMs', 120_000))),
    priced: usdPerMInput > 0 || usdPerMOutput > 0,
  };
}

export function isLlmConfigured(config: LlmRuntimeConfig): boolean {
  return config.baseUrl.length > 0 && config.model.length > 0 && config.apiKey !== null;
}

export interface LlmSettingsPatch {
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  temperature?: number;
  maxTokens?: number;
  batchSize?: number;
  roundBudgetUsd?: number;
  usdPerMInput?: number;
  usdPerMOutput?: number;
  promptVersion?: string;
  formatProfile?: LlmFormatProfile;
  timeoutMs?: number;
}

export function applyLlmSettingsPatch(db: Database, patch: LlmSettingsPatch): void {
  const entries: Record<string, string> = {};
  if (patch.baseUrl !== undefined) entries['llm.baseUrl'] = patch.baseUrl.trim();
  if (patch.model !== undefined) entries['llm.model'] = patch.model.trim();
  if (patch.clearApiKey === true) entries['llm.apiKey'] = '';
  else if (patch.apiKey !== undefined && patch.apiKey.trim() !== '') {
    entries['llm.apiKey'] = patch.apiKey.trim();
  }
  if (patch.temperature !== undefined) entries['llm.temperature'] = String(patch.temperature);
  if (patch.maxTokens !== undefined) entries['llm.maxTokens'] = String(patch.maxTokens);
  if (patch.batchSize !== undefined) entries['llm.batchSize'] = String(patch.batchSize);
  if (patch.roundBudgetUsd !== undefined) {
    entries['llm.roundBudgetUsd'] = patch.roundBudgetUsd.toFixed(2);
  }
  if (patch.usdPerMInput !== undefined) entries['llm.usdPerMInput'] = String(patch.usdPerMInput);
  if (patch.usdPerMOutput !== undefined) entries['llm.usdPerMOutput'] = String(patch.usdPerMOutput);
  if (patch.promptVersion !== undefined) entries['llm.promptVersion'] = patch.promptVersion;
  if (patch.formatProfile !== undefined) entries['llm.formatProfile'] = patch.formatProfile;
  if (patch.timeoutMs !== undefined) entries['llm.timeoutMs'] = String(patch.timeoutMs);
  if (Object.keys(entries).length > 0) setSettingMany(db, entries);
}

/** 设置变更导致能力缓存失效：格式档位/端点/模型/Key 变化时清空对应行。 */
export function invalidateCapabilitiesForSettingsChange(
  db: Database,
  config: LlmRuntimeConfig,
): void {
  db.run('DELETE FROM llm_capabilities WHERE endpoint = ? OR model = ?', [
    config.baseUrl,
    config.model,
  ]);
}

export function llmSettingsDto(db: Database): LlmSettingsDto {
  const config = readLlmConfig(db);
  return {
    baseUrl: config.baseUrl,
    model: config.model,
    apiKeySet: config.apiKey !== null,
    apiKeySource: config.apiKeySource,
    temperature: config.temperature,
    maxTokens: config.maxTokens,
    batchSize: config.batchSize,
    roundBudgetUsd: config.roundBudgetUsd,
    usdPerMInput: config.usdPerMInput,
    usdPerMOutput: config.usdPerMOutput,
    promptVersion: config.promptVersion,
    formatProfile: config.formatProfile,
    timeoutMs: config.timeoutMs,
    capabilities: listCapabilities(db),
  };
}

export function writeSetting(db: Database, key: string, value: string): void {
  setSetting(db, key, value);
}
