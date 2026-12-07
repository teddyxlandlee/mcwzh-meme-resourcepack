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

interface PlaceholderSignature {
  percentCount: number;
  /** 参数位置 → 类型；顺序不参与比较，中文语序可以自由调整。 */
  args: string[];
}

/**
 * 把占位符归一化成“参数位置 + 类型”的签名。
 * - `%2$s %1$s` 与 `%s %s` 等价；
 * - `%1$s %2$s` 与 `%2$s %1$s` 等价；
 * - `%s %d` 与 `%d %s` 不等价（参数位置上的类型变了）；
 * - `%%` 只比较数量。
 */
export function placeholderSignature(tokens: PlaceholderToken[]): PlaceholderSignature {
  let percentCount = 0;
  let implicitIndex = 0;
  const args: string[] = [];
  for (const token of tokens) {
    if (token.kind === 'percent') {
      percentCount += 1;
      continue;
    }
    const position = token.index ?? (implicitIndex += 1);
    args.push(`${position}:${token.type ?? ''}`);
  }
  args.sort((a, b) => {
    const [pa = '', ta = ''] = a.split(':');
    const [pb = '', tb = ''] = b.split(':');
    return Number(pa) - Number(pb) || ta.localeCompare(tb);
  });
  return { percentCount, args };
}

export const placeholderRule: LintRule = {
  id: 'placeholder',
  check(context: LintContext) {
    const source = context.entry.en;
    if (source === null || source.length === 0) return [];
    const expected = extractPlaceholders(source);
    const actual = extractPlaceholders(context.value);
    const expectedSignature = placeholderSignature(expected);
    const actualSignature = placeholderSignature(actual);
    const same =
      expectedSignature.percentCount === actualSignature.percentCount &&
      expectedSignature.args.length === actualSignature.args.length &&
      expectedSignature.args.every((arg, index) => arg === actualSignature.args[index]);
    if (same) return [];
    return [
      issue(
        context,
        'placeholder',
        'error',
        '占位符的类型/数量/编号与英文原文不一致（仅顺序不同不算错）',
        {
          expected: describe(expected),
          actual: describe(actual),
        },
      ),
    ];
  },
};
