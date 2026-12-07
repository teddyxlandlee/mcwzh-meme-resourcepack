import type { LintContext, LintRule } from './types';
import { issue } from './types';

function newlinePositions(text: string): number[] {
  const positions: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') positions.push(index);
  }
  return positions;
}

export const newlineRule: LintRule = {
  id: 'newline',
  check(context: LintContext) {
    const source = context.entry.en;
    if (source === null || source.length === 0) return [];
    const issues = [];
    const expected = newlinePositions(source);
    const actual = newlinePositions(context.value);

    if (expected.length !== actual.length) {
      issues.push(
        issue(context, 'newline', 'error', `换行数量不一致（原文 ${expected.length}，当前 ${actual.length}）`, {
          expected: String(expected.length),
          actual: String(actual.length),
        }),
      );
    } else if (
      expected.length > 0 &&
      expected.some((position, index) => position !== actual[index])
    ) {
      issues.push(
        issue(context, 'newline', 'warn', '换行位置与原文不同（数量一致）', {
          expected: expected.join(','),
          actual: actual.join(','),
        }),
      );
    }

    if (context.value.includes('\r')) {
      issues.push(issue(context, 'newline', 'warn', '值里出现 \\r，语言文件应为纯 \\n 换行'));
    }
    return issues;
  },
};
