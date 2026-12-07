import type { LintContext, LintRule, ValidationTerm } from './types';
import { issue } from './types';

/**
 * 术语逐层期望值：
 * - main 必须包含 zhMeme；
 * - sfw 只有术语显式提供 sfw 变体时才要求；
 * - sfc 用 sfc ?? sfw；两者都没有则不要求。
 * 这与覆盖层派生规则一致（缺层变体的术语跳过替换）。
 */
export function expectedForLayer(term: ValidationTerm, layer: 'main' | 'sfw' | 'sfc'): string | null {
  if (layer === 'main') return term.zhMeme.length > 0 ? term.zhMeme : null;
  if (layer === 'sfw') return term.sfw && term.sfw.length > 0 ? term.sfw : null;
  const sfc = term.sfc && term.sfc.length > 0 ? term.sfc : term.sfw && term.sfw.length > 0 ? term.sfw : null;
  return sfc;
}

export const termTemplateRule: LintRule = {
  id: 'term',
  check(context: LintContext) {
    const issues = [];
    for (const term of context.terms) {
      const expected = expectedForLayer(term, context.layer);
      if (expected === null) continue;
      if (context.value.includes(expected)) continue;
      issues.push(
        issue(context, 'term', term.severity, `未包含术语「${term.en}」在该层的译法`, {
          expected,
          actual: context.value,
          glossaryId: term.glossaryId,
        }),
      );
    }
    return issues;
  },
};
