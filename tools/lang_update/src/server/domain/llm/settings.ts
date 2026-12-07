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
import { autoPriceFor, type Currency } from './pricing';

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
  pricingMode: 'auto' | 'custom';
  currency: Currency;
  promptVersion: string;
  formatProfile: LlmFormatProfile;
  thinking: 'auto' | 'enabled' | 'disabled';
  timeoutMs: number;
  networkRetries: number;
  jsonRetries: number;
  /** 计价未配置时只统计 tokens、不拦预算。 */
  priced: boolean;
}

const FORMAT_PROFILES: readonly LlmFormatProfile[] = ['auto', 'responses', 'chat', 'object'];

function thinkingMode(raw: string | null): 'auto' | 'enabled' | 'disabled' {
  return raw === 'enabled' || raw === 'auto' ? raw : 'disabled';
}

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
  const pricingMode = getSetting(db, 'llm.pricingMode') === 'custom' ? 'custom' : 'auto';
  const currency: Currency = getSetting(db, 'llm.currency') === 'USD' ? 'USD' : 'CNY';
  const model = (getSetting(db, 'llm.model') ?? '').trim();
  return {
    baseUrl: (getSetting(db, 'llm.baseUrl') ?? '').trim().replace(/\/+$/, ''),
    model,
    apiKey: apiKey.value,
    apiKeySource: apiKey.source,
    temperature: getSettingNumber(db, 'llm.temperature', 0.3),
    maxTokens: Math.trunc(getSettingNumber(db, 'llm.maxTokens', 2048)),
    batchSize: Math.max(1, Math.trunc(getSettingNumber(db, 'llm.batchSize', 40))),
    roundBudgetUsd: Math.max(0, getSettingNumber(db, 'llm.roundBudgetUsd', 1)),
    usdPerMInput,
    usdPerMOutput,
    pricingMode,
    currency,
    promptVersion: getSetting(db, 'llm.promptVersion') || 'memify-v1',
    formatProfile: formatProfile(getSetting(db, 'llm.formatProfile')),
    thinking: thinkingMode(getSetting(db, 'llm.thinking')),
    timeoutMs: Math.max(1000, Math.trunc(getSettingNumber(db, 'llm.timeoutMs', 120_000))),
    networkRetries: Math.max(0, Math.trunc(getSettingNumber(db, 'llm.networkRetries', 2))),
    jsonRetries: Math.max(0, Math.trunc(getSettingNumber(db, 'llm.jsonRetries', 2))),
    priced:
      pricingMode === 'auto'
        ? autoPriceFor(model) !== null
        : usdPerMInput > 0 || usdPerMOutput > 0,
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
  pricingMode?: 'auto' | 'custom';
  currency?: Currency;
  promptVersion?: string;
  formatProfile?: LlmFormatProfile;
  thinking?: 'auto' | 'enabled' | 'disabled';
  timeoutMs?: number;
  networkRetries?: number;
  jsonRetries?: number;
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
  if (patch.pricingMode !== undefined) entries['llm.pricingMode'] = patch.pricingMode;
  if (patch.currency !== undefined) entries['llm.currency'] = patch.currency;
  if (patch.networkRetries !== undefined) entries['llm.networkRetries'] = String(patch.networkRetries);
  if (patch.jsonRetries !== undefined) entries['llm.jsonRetries'] = String(patch.jsonRetries);
  if (patch.promptVersion !== undefined) entries['llm.promptVersion'] = patch.promptVersion;
  if (patch.formatProfile !== undefined) entries['llm.formatProfile'] = patch.formatProfile;
  if (patch.thinking !== undefined) entries['llm.thinking'] = patch.thinking;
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
  const auto = config.pricingMode === 'auto' ? autoPriceFor(config.model) : null;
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
    pricingMode: config.pricingMode,
    currency: config.currency,
    autoPricing: auto
      ? {
          label: auto.label,
          currency: auto.currency,
          period: auto.period,
          cacheHitPerM: auto.cacheHitPerM,
          cacheMissPerM: auto.cacheMissPerM,
          outputPerM: auto.outputPerM,
        }
      : null,
    promptVersion: config.promptVersion,
    formatProfile: config.formatProfile,
    thinking: config.thinking,
    timeoutMs: config.timeoutMs,
    networkRetries: config.networkRetries,
    jsonRetries: config.jsonRetries,
    capabilities: listCapabilities(db),
  };
}

export function writeSetting(db: Database, key: string, value: string): void {
  setSetting(db, key, value);
}
