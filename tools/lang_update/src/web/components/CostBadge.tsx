import { formatCount, formatMoney } from '../../shared/money';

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
    ? `${formatCount(tokens.input)} in / ${formatCount(tokens.output)} out${tokens.cacheHit ? `（缓存 ${formatCount(tokens.cacheHit)}）` : ''}`
    : null;
  return (
    <span className={cached ? 'chip chip-ok' : 'chip'} title={tokenText ?? undefined}>
      {cached ? '缓存命中 · ' : ''}
      {tokenText ? `${tokenText} · ` : ''}
      {formatMoney(amount, currency)}
    </span>
  );
}
