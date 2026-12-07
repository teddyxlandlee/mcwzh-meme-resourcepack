import type { LintContext, LintRule } from './types';
import { issue } from './types';

export const emptyRule: LintRule = {
  id: 'empty',
  check(context: LintContext) {
    if (context.value.length > 0) return [];
    // 英文原文本身就是空串时，译文写空串是正确结果（例如 potion.potency.0）。
    if (context.entry.en !== null && context.entry.en.length === 0) return [];
    return [issue(context, 'empty', 'error', '需要写出的值为空串')];
  },
};
