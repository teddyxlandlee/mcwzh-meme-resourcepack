import type { LlmSettingsDto, PricingStatus, ReasoningEffort } from '../../../shared/domain';
import type { Database } from '../../db/database';
import {
  getSetting,
  getSettingNumber,
  setSetting,
  setSettingMany,
} from '../../lib/settings';
import { OUTPUT_TOKENS_PER_ENTRY } from './budget';
import { listCapabilities } from './capabilities';
import type { LlmFormatProfile } from './provider';
import {
  autoPriceFor,
  customPriceFor,
  DEEPSEEK_CATALOG_UPDATED_AT,
  isOfficialDeepSeekEndpoint,
  pricingStatusFor,
  type Currency,
  type PriceRates,
} from './pricing';

export interface LlmRuntimeConfig {
  baseUrl: string;
  model: string;
  apiKey: string | null;
  apiKeySource: 'settings' | 'env' | 'none';
  temperature: number;
  maxTokens: number;
  batchSize: number;
  concurrency: number;
  roundBudgetUsd: number;
  usdPerMInput: number;
  usdPerMOutput: number;
  pricingMode: 'auto' | 'custom';
  currency: Currency;
  promptVersion: string;
  formatProfile: LlmFormatProfile;
  reasoningEffort: ReasoningEffort;
  /** @deprecated 由 reasoningEffort 派生，保留给旧 UI/测试。 */
  thinking: 'auto' | 'enabled' | 'disabled';
  timeoutMs: number;
  networkRetries: number;
  jsonRetries: number;
  officialEndpoint: boolean;
  pricingStatus: PricingStatus;
  /** 计价未配置时只统计 tokens、不拦预算。 */
  priced: boolean;
}

const FORMAT_PROFILES: readonly LlmFormatProfile[] = ['auto', 'responses', 'chat', 'object'];
const REASONING_EFFORTS: readonly ReasoningEffort[] = ['off', 'low', 'high', 'max'];

function reasoningMode(raw: string | null): ReasoningEffort {
  return REASONING_EFFORTS.includes(raw as ReasoningEffort) ? (raw as ReasoningEffort) : 'off';
}

function legacyReasoning(rawThinking: string | null, rawEffort: string | null): ReasoningEffort {
  if (rawEffort !== null && rawEffort.trim() !== '') return reasoningMode(rawEffort);
  if (rawThinking === 'enabled') return 'high';
  // disabled / auto / missing 在 M2.1 都按关闭处理；auto 不再表示“模型默认开启”。
  return 'off';
}

function thinkingMode(effort: ReasoningEffort): 'auto' | 'enabled' | 'disabled' {
  return effort === 'off' ? 'disabled' : 'enabled';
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
  const baseUrl = (getSetting(db, 'llm.baseUrl') ?? '').trim().replace(/\/+$/, '');
  const reasoningEffort = legacyReasoning(
    getSetting(db, 'llm.thinking'),
    getSetting(db, 'llm.reasoningEffort'),
  );
  const officialEndpoint = isOfficialDeepSeekEndpoint(baseUrl);
  const rates = ratesFor({
    pricingMode,
    currency,
    model,
    baseUrl,
    usdPerMInput,
    usdPerMOutput,
  });
  return {
    baseUrl,
    model,
    apiKey: apiKey.value,
    apiKeySource: apiKey.source,
    temperature: getSettingNumber(db, 'llm.temperature', 0.3),
    maxTokens: Math.trunc(getSettingNumber(db, 'llm.maxTokens', 2048)),
    batchSize: Math.max(1, Math.trunc(getSettingNumber(db, 'llm.batchSize', 40))),
    concurrency: Math.max(1, Math.min(4, Math.trunc(getSettingNumber(db, 'llm.concurrency', 1)))),
    roundBudgetUsd: Math.max(0, getSettingNumber(db, 'llm.roundBudgetUsd', 1)),
    usdPerMInput,
    usdPerMOutput,
    pricingMode,
    currency,
    promptVersion: getSetting(db, 'llm.promptVersion') || 'memify-v1',
    formatProfile: formatProfile(getSetting(db, 'llm.formatProfile')),
    reasoningEffort,
    thinking: thinkingMode(reasoningEffort),
    timeoutMs: Math.max(1000, Math.trunc(getSettingNumber(db, 'llm.timeoutMs', 120_000))),
    networkRetries: Math.max(0, Math.trunc(getSettingNumber(db, 'llm.networkRetries', 2))),
    jsonRetries: Math.max(0, Math.trunc(getSettingNumber(db, 'llm.jsonRetries', 2))),
    officialEndpoint,
    pricingStatus: pricingStatusFor(rates),
    priced: rates !== null,
  };
}

/** 按当前配置解析价格；非官方端点绝不套用内置官方价。 */
export function ratesFor(input: {
  pricingMode: 'auto' | 'custom';
  currency: Currency;
  model: string;
  baseUrl: string;
  usdPerMInput: number;
  usdPerMOutput: number;
}): PriceRates | null {
  if (input.pricingMode === 'custom') {
    return customPriceFor({
      currency: input.currency,
      cacheMissPerM: input.usdPerMInput,
      outputPerM: input.usdPerMOutput,
    });
  }
  return autoPriceFor(input.model, new Date(), input.baseUrl);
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
  concurrency?: number;
  roundBudgetUsd?: number;
  usdPerMInput?: number;
  usdPerMOutput?: number;
  pricingMode?: 'auto' | 'custom';
  currency?: Currency;
  promptVersion?: string;
  formatProfile?: LlmFormatProfile;
  reasoningEffort?: ReasoningEffort;
  /** @deprecated M2.1 起使用 reasoningEffort。 */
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
  if (patch.concurrency !== undefined) {
    entries['llm.concurrency'] = String(Math.max(1, Math.min(4, Math.trunc(patch.concurrency))));
  }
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
  if (patch.reasoningEffort !== undefined) {
    entries['llm.reasoningEffort'] = patch.reasoningEffort;
    entries['llm.thinking'] = patch.reasoningEffort === 'off' ? 'disabled' : 'enabled';
  } else if (patch.thinking !== undefined) {
    entries['llm.thinking'] = patch.thinking;
    entries['llm.reasoningEffort'] =
      patch.thinking === 'enabled' ? 'high' : 'off';
  }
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
  const auto = config.pricingMode === 'auto' ? autoPriceFor(config.model, new Date(), config.baseUrl) : null;
  return {
    baseUrl: config.baseUrl,
    model: config.model,
    apiKeySet: config.apiKey !== null,
    apiKeySource: config.apiKeySource,
    temperature: config.temperature,
    maxTokens: config.maxTokens,
    batchSize: config.batchSize,
    effectiveBatchSize: config.batchSize,
    outputTokensPerEntry: OUTPUT_TOKENS_PER_ENTRY,
    concurrency: config.concurrency,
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
    officialEndpoint: config.officialEndpoint,
    pricingStatus: config.pricingStatus,
    catalogUpdatedAt: DEEPSEEK_CATALOG_UPDATED_AT,
    promptVersion: config.promptVersion,
    formatProfile: config.formatProfile,
    reasoningEffort: config.reasoningEffort,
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
