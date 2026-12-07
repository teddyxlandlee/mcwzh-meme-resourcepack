/** 金额展示：币种由后端计价结果决定，未计价时明确显示“未计价”。 */
export function currencySymbol(currency: string | null | undefined): string {
  return currency === 'USD' ? '$' : '¥';
}

export function formatMoney(amount: number | null | undefined, currency: string | null | undefined): string {
  if (amount === null || amount === undefined) return '未计价';
  return `${currencySymbol(currency)}${amount.toFixed(4)}`;
}

export function formatTokens(value: number | null | undefined): string {
  return value === null || value === undefined ? '—' : String(value);
}
