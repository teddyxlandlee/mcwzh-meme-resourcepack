/** tokens / usd 计算：计价未配置时只统计 tokens，返回 null usd。 */

export function estimateInputTokens(promptChars: number): number {
  return Math.max(1, Math.ceil(promptChars / 4));
}

export function usdFromTokens(
  inputTokens: number,
  outputTokens: number,
  usdPerMInput: number,
  usdPerMOutput: number,
): number | null {
  if (usdPerMInput <= 0 && usdPerMOutput <= 0) return null;
  return (inputTokens * usdPerMInput + outputTokens * usdPerMOutput) / 1_000_000;
}

/** 保守估算：输入按字符/4，输出按 maxTokens 全额。 */
export function estimateBatchUsd(
  promptChars: number,
  maxTokens: number,
  usdPerMInput: number,
  usdPerMOutput: number,
): { usd: number | null; inputTokens: number } {
  const inputTokens = estimateInputTokens(promptChars);
  return {
    inputTokens,
    usd: usdFromTokens(inputTokens, maxTokens, usdPerMInput, usdPerMOutput),
  };
}

export function roundUsd(value: number | null): number | null {
  if (value === null) return null;
  return Math.round(value * 1_000_000) / 1_000_000;
}
