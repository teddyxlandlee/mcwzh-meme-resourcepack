import type { Layer, TermStatus } from '../../../shared/domain';
import type { TermHit } from '../../../shared/domain';
import type { LayerValues, TermMatch, TermPhrase } from './types';
import type { MatcherRegistry } from './matcher';

export function expectedValues(phrase: Pick<TermPhrase, 'zhMeme' | 'sfw' | 'sfc'>): Record<Layer, string> {
  const main = phrase.zhMeme;
  const sfw = phrase.sfw ?? main;
  const sfc = phrase.sfc ?? sfw;
  return { main, sfw, sfc };
}

function checkLayer(value: string | null | undefined, expected: string): 'ok' | 'violation' | 'no_value' {
  if (value === null || value === undefined || value.length === 0) return 'no_value';
  return value.includes(expected) ? 'ok' : 'violation';
}

/**
 * 对英文值跑术语匹配，并对主文件 / sfw / sfc 三层现值做合规检查。
 * 只看已提供的短语（调用方负责过滤 approved）。
 */
export function evaluateTerms(
  enValue: string | null,
  values: LayerValues,
  phrases: TermPhrase[],
  registry: MatcherRegistry,
): { status: TermStatus; hits: TermHit[] } {
  const en = enValue ?? '';
  if (en.length === 0 || phrases.length === 0) {
    return { status: 'none', hits: [] };
  }

  const matches: TermMatch[] = registry.matchAll(en, phrases);
  if (matches.length === 0) return { status: 'none', hits: [] };

  const hits: TermHit[] = matches.map((match) => {
    const checks = {
      main: checkLayer(values.main, match.expected.main),
      sfw: checkLayer(values.sfw, match.expected.sfw),
      sfc: checkLayer(values.sfc, match.expected.sfc),
    };
    return { ...match, checks };
  });

  const anyViolation = hits.some((hit) =>
    Object.values(hit.checks).some((check) => check === 'violation'),
  );
  const allEmpty = hits.every((hit) =>
    Object.values(hit.checks).every((check) => check === 'no_value'),
  );

  const status: TermStatus = anyViolation ? 'violation' : allEmpty ? 'hit_untranslated' : 'ok';
  return { status, hits };
}

/** 术语命中的一层级解释：M1 只用于 UI 展示。 */
export function describeLayerCheck(check: 'ok' | 'violation' | 'no_value'): string {
  switch (check) {
    case 'ok':
      return '已包含术语译法';
    case 'violation':
      return '未包含术语译法';
    case 'no_value':
      return '该层尚无值';
  }
}
