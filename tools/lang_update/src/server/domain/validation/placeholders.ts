import type { LintContext, LintRule } from './types';
import { issue } from './types';

const PLACEHOLDER_RE = /%%|%(\d+\$)?[sd]/g;

export interface PlaceholderToken {
  raw: string;
  kind: 'percent' | 'format';
  type: 's' | 'd' | null;
  index: number | null;
}

export function extractPlaceholders(text: string): PlaceholderToken[] {
  const tokens: PlaceholderToken[] = [];
  for (const match of text.matchAll(PLACEHOLDER_RE)) {
    const raw = match[0];
    if (raw === '%%') {
      tokens.push({ raw, kind: 'percent', type: null, index: null });
      continue;
    }
    const index = match[1] ? Number.parseInt(match[1], 10) : null;
    tokens.push({ raw, kind: 'format', type: raw.endsWith('s') ? 's' : 'd', index });
  }
  return tokens;
}

function describe(tokens: PlaceholderToken[]): string {
  return tokens.length === 0 ? '（无）' : tokens.map((token) => token.raw).join(' ');
}

export const placeholderRule: LintRule = {
  id: 'placeholder',
  check(context: LintContext) {
    const source = context.entry.en;
    if (source === null || source.length === 0) return [];
    const expected = extractPlaceholders(source);
    const actual = extractPlaceholders(context.value);
    const same =
      expected.length === actual.length &&
      expected.every((token, index) => {
        const other = actual[index]!;
        return token.raw === other.raw && token.type === other.type && token.index === other.index;
      });
    if (same) return [];
    return [
      issue(context, 'placeholder', 'error', '占位符的类型/数量/编号/顺序与英文原文不一致', {
        expected: describe(expected),
        actual: describe(actual),
      }),
    ];
  },
};
