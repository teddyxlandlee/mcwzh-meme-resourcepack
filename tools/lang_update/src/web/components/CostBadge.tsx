import { formatMoney } from '../../shared/money';

export function CostBadge({
  amount,
  currency,
  tokens,
  cached,
}: {
  amount: number | null;
  currency: string | null;
  tokens?: { input: number; output: number; cacheHit?: number } | null;
  cached?: boolean;
}) {
  const tokenText = tokens
    ? `${tokens.input} in / ${tokens.output} out${tokens.cacheHit ? `（缓存 ${tokens.cacheHit}）` : ''}`
    : null;
  return (
    <span className={cached ? 'chip chip-ok' : 'chip'} title={tokenText ?? undefined}>
      {cached ? '缓存命中 · ' : ''}
      {formatMoney(amount, currency)}
      {tokenText ? ` · ${tokenText}` : ''}
    </span>
  );
}
