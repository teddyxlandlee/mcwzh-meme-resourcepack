import type { LintContext, LintRule } from './types';
import { issue } from './types';

export const lengthRule: LintRule = {
  id: 'length',
  check(context: LintContext) {
    const issues = [];
    const source = context.entry.en;
    if (source !== null && source.length > 0) {
      const ratio = context.value.length / source.length;
      if (ratio > context.thresholds.maxLengthRatio) {
        issues.push(
          issue(context, 'length', 'warn', `译文长度是英文的 ${ratio.toFixed(2)} 倍，超过上限`, {
            expected: `≤ ${context.thresholds.maxLengthRatio}`,
            actual: ratio.toFixed(2),
          }),
        );
      } else if (ratio < context.thresholds.minLengthRatio) {
        issues.push(
          issue(context, 'length', 'warn', `译文长度只有英文的 ${ratio.toFixed(2)} 倍，低于下限`, {
            expected: `≥ ${context.thresholds.minLengthRatio}`,
            actual: ratio.toFixed(2),
          }),
        );
      }
    }
    if (context.value.length > context.thresholds.maxChars) {
      issues.push(
        issue(context, 'length', 'warn', `译文超过绝对长度上限（${context.thresholds.maxChars} 字符）`, {
          expected: `≤ ${context.thresholds.maxChars}`,
          actual: String(context.value.length),
        }),
      );
    }
    return issues;
  },
};
