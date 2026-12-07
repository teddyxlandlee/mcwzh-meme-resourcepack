/** DeepSeek 官方峰谷价与 token 成本计算。价格来源：https://api-docs.deepseek.com/zh-cn/quick_start/pricing/ */

export type Currency = 'CNY' | 'USD';
export type PricePeriod = 'peak' | 'off_peak';

export interface PriceRates {
  currency: Currency;
  period: PricePeriod;
  cacheHitPerM: number;
  cacheMissPerM: number;
  outputPerM: number;
  source: 'auto' | 'custom';
  label: string;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
}

interface ModelSheet {
  peak: { cacheHit: number; cacheMiss: number; output: number };
  offPeak: { cacheHit: number; cacheMiss: number; output: number };
}

/** 单位：元 / 百万 tokens（官方人民币价）。 */
const DEEPSEEK_SHEETS: Record<string, ModelSheet> = {
  'deepseek-flash': {
    peak: { cacheHit: 0.04, cacheMiss: 2, output: 8 },
    offPeak: { cacheHit: 0.02, cacheMiss: 1, output: 4 },
  },
  'deepseek-v4-flash': {
    peak: { cacheHit: 0.04, cacheMiss: 2, output: 8 },
    offPeak: { cacheHit: 0.02, cacheMiss: 1, output: 4 },
  },
  'deepseek-v4-flash-vision-exp': {
    peak: { cacheHit: 0.04, cacheMiss: 2, output: 8 },
    offPeak: { cacheHit: 0.02, cacheMiss: 1, output: 4 },
  },
  'deepseek-v4-pro': {
    peak: { cacheHit: 0.3, cacheMiss: 9, output: 27 },
    offPeak: { cacheHit: 0.15, cacheMiss: 4.5, output: 13.5 },
  },
};

export function normalizeModel(model: string): string {
  return model.trim().toLowerCase();
}

/** 官方口径：北京时间周一至周五 09:00–12:00、14:00–18:00 为高峰；法定节假日例外暂未内置。 */
export function isPeakTime(at: Date = new Date()): boolean {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(formatter.formatToParts(at).map((part) => [part.type, part.value]));
  const weekday = parts.weekday ?? '';
  if (weekday === 'Sat' || weekday === 'Sun') return false;
  const minutes = Number(parts.hour) * 60 + Number(parts.minute);
  const morning = minutes >= 9 * 60 && minutes < 12 * 60;
  const afternoon = minutes >= 14 * 60 && minutes < 18 * 60;
  return morning || afternoon;
}

export function autoPriceFor(model: string, at: Date = new Date()): PriceRates | null {
  const key = normalizeModel(model);
  const sheet = DEEPSEEK_SHEETS[key];
  if (!sheet) return null;
  const period: PricePeriod = isPeakTime(at) ? 'peak' : 'off_peak';
  const rates = period === 'peak' ? sheet.peak : sheet.offPeak;
  return {
    currency: 'CNY',
    period,
    cacheHitPerM: rates.cacheHit,
    cacheMissPerM: rates.cacheMiss,
    outputPerM: rates.output,
    source: 'auto',
    label: `${key} · ${period === 'peak' ? '高峰' : '空闲'}价`,
  };
}

export function customPriceFor(input: {
  currency: Currency;
  cacheMissPerM: number;
  outputPerM: number;
  cacheHitPerM?: number;
}): PriceRates | null {
  if (input.cacheMissPerM <= 0 && input.outputPerM <= 0) return null;
  return {
    currency: input.currency,
    period: isPeakTime() ? 'peak' : 'off_peak',
    cacheHitPerM: input.cacheHitPerM ?? 0,
    cacheMissPerM: input.cacheMissPerM,
    outputPerM: input.outputPerM,
    source: 'custom',
    label: '自定义单价',
  };
}

export function computeUsageCost(usage: TokenUsage, rates: PriceRates | null): number | null {
  if (!rates) return null;
  const cacheHit = Math.max(0, usage.cacheHitTokens);
  const cacheMiss = Math.max(0, usage.cacheMissTokens || usage.inputTokens - cacheHit);
  const cost =
    (cacheHit * rates.cacheHitPerM +
      cacheMiss * rates.cacheMissPerM +
      usage.outputTokens * rates.outputPerM) /
    1_000_000;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

export function currencySymbol(currency: Currency | null | undefined): string {
  return currency === 'USD' ? '$' : '¥';
}

export function money(value: number | null | undefined, currency: Currency | null | undefined): string {
  if (value === null || value === undefined) return '未计价';
  return `${currencySymbol(currency)}${value.toFixed(4)}`;
}
