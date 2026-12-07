import type { ReasoningEffort } from '../../../shared/domain';

/**
 * 输出预算：旧 CLI 的经验值是每条 400 tokens。
 * 这是保守上限，不是平均输出；用于防止 53/71 条批次共用 2048 预算被截断。
 */
export const OUTPUT_TOKENS_PER_ENTRY = 400;
export const MAX_REQUEST_OUTPUT_TOKENS = 32_768;
export const REASONING_RESERVE_TOKENS = 4_096;
export const MAX_BATCH_SPLIT_DEPTH = 4;

export function reasoningReserve(effort: ReasoningEffort): number {
  return effort === 'off' ? 0 : REASONING_RESERVE_TOKENS;
}

export function requiredOutputTokens(entryCount: number, effort: ReasoningEffort): number {
  return Math.max(1, entryCount) * OUTPUT_TOKENS_PER_ENTRY + reasoningReserve(effort);
}

export function requestMaxTokens(
  entryCount: number,
  minimum: number,
  effort: ReasoningEffort,
): number {
  return Math.min(
    MAX_REQUEST_OUTPUT_TOKENS,
    Math.max(minimum, requiredOutputTokens(entryCount, effort)),
  );
}
