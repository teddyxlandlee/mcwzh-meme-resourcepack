import type { LintContext, LintRule } from './types';
import { issue } from './types';

const FORMAT_CODE_RE = /§./g;

export function extractFormatCodes(text: string): string[] {
  return [...text.matchAll(FORMAT_CODE_RE)].map((match) => match[0]);
}

export const formatCodeRule: LintRule = {
  id: 'format_code',
  check(context: LintContext) {
    const source = context.entry.en;
    if (source === null || source.length === 0) return [];
    const expected = extractFormatCodes(source);
    const actual = extractFormatCodes(context.value);
    if (expected.length === actual.length && expected.every((code, index) => code === actual[index])) {
      return [];
    }
    return [
      issue(context, 'format_code', 'error', '§ 格式码序列与英文原文不一致', {
        expected: expected.length === 0 ? '（无）' : expected.join(''),
        actual: actual.length === 0 ? '（无）' : actual.join(''),
      }),
    ];
  },
};
