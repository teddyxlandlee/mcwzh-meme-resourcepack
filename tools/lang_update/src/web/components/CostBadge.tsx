export function CostBadge({
  usd,
  tokens,
  cached,
  priced = true,
}: {
  usd: number | null;
  tokens?: { input: number; output: number } | null;
  cached?: boolean;
  priced?: boolean;
}) {
  const usdText =
    usd === null || !priced ? '未配置计价' : `$${usd.toFixed(4)}`;
  const tokenText = tokens ? `${tokens.input} in / ${tokens.output} out` : null;
  return (
    <span className={cached ? 'chip chip-ok' : 'chip'} title={tokenText ?? undefined}>
      {cached ? '缓存命中 · ' : ''}
      {usdText}
      {tokenText ? ` · ${tokenText}` : ''}
    </span>
  );
}
