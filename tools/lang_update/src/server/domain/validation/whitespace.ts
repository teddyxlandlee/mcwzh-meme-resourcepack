import type { LintContext, LintRule } from './types';
import { issue } from './types';

const LEADING_RE = /^[ \t]*/;
const TRAILING_RE = /[ \t]*$/;

function count(text: string, char: string): number {
  return text.split(char).length - 1;
}

function zeroWidthCount(text: string): number {
  return [...text].filter((char) => ['\u200b', '\u200c', '\u200d', '\ufeff'].includes(char)).length;
}

function maxRun(text: string, char: string): number {
  let max = 0;
  let current = 0;
  for (const value of text) {
    if (value === char) {
      current += 1;
      if (current > max) max = current;
    } else {
      current = 0;
    }
  }
  return max;
}

export const whitespaceRule: LintRule = {
  id: 'whitespace',
  check(context: LintContext) {
    const source = context.entry.en;
    if (source === null || source.length === 0) return [];
    const issues = [];

    const expectedLeading = LEADING_RE.exec(source)?.[0] ?? '';
    const actualLeading = LEADING_RE.exec(context.value)?.[0] ?? '';
    if (expectedLeading !== actualLeading) {
      issues.push(
        issue(context, 'whitespace', 'warn', '首部空格与原文不一致', {
          expected: JSON.stringify(expectedLeading),
          actual: JSON.stringify(actualLeading),
        }),
      );
    }

    const expectedTrailing = TRAILING_RE.exec(source)?.[0] ?? '';
    const actualTrailing = TRAILING_RE.exec(context.value)?.[0] ?? '';
    if (expectedTrailing !== actualTrailing) {
      issues.push(
        issue(context, 'whitespace', 'warn', '尾部空格与原文不一致', {
          expected: JSON.stringify(expectedTrailing),
          actual: JSON.stringify(actualTrailing),
        }),
      );
    }

    if (count(source, '\u00a0') !== count(context.value, '\u00a0')) {
      issues.push(issue(context, 'whitespace', 'warn', 'NBSP（不换行空格）数量与原文不一致'));
    }

    if (zeroWidthCount(source) !== zeroWidthCount(context.value)) {
      issues.push(issue(context, 'whitespace', 'warn', '零宽字符数量与原文不一致'));
    }

    const sourceSpaces = maxRun(source, ' ');
    const valueSpaces = maxRun(context.value, ' ');
    if (valueSpaces > sourceSpaces && valueSpaces >= 2) {
      issues.push(
        issue(context, 'whitespace', 'info', '值内部出现连续空格（原文没有这么长的连续空格）', {
          expected: String(sourceSpaces),
          actual: String(valueSpaces),
        }),
      );
    } else if (valueSpaces < sourceSpaces && sourceSpaces >= 2) {
      issues.push(
        issue(context, 'whitespace', 'warn', '原文的连续空格在译文里变少了', {
          expected: String(sourceSpaces),
          actual: String(valueSpaces),
        }),
      );
    }

    return issues;
  },
};
