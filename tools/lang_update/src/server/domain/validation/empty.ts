import type { LintContext, LintRule } from './types';
import { issue } from './types';

export const emptyRule: LintRule = {
  id: 'empty',
  check(context: LintContext) {
    if (context.value.length > 0) return [];
    return [issue(context, 'empty', 'error', '需要写出的值为空串')];
  },
};
