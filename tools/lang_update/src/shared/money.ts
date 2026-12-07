/** 金额/数量展示：金额一律是估算，未知时明确说“消费未知”，不写 0。 */

const COUNT_FORMATTER = new Intl.NumberFormat('en-US');

export function currencySymbol(currency: string | null | undefined): string {
  return currency === 'USD' ? '$' : '¥';
}

export function formatCount(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : COUNT_FORMATTER.format(value);
}

export function formatMoney(
  amount: number | null | undefined,
  currency: string | null | undefined,
  options: { estimated?: boolean; unknownLabel?: string } = {},
): string {
  if (amount === null || amount === undefined) {
    return options.unknownLabel ?? '消费未知';
  }
  const estimated = options.estimated !== false;
  const value = `${currencySymbol(currency)}${amount.toFixed(4)}`;
  return estimated ? `估算 ${value}` : value;
}

export function formatTokens(value: number | null | undefined): string {
  return formatCount(value);
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('zh-CN', { hour12: false });
}

export function formatTimeShort(iso: string | null | undefined): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false });
}
