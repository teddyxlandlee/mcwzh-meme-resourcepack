import { AppError } from '../../lib/http';
import type { MatchSpan, TermMatch, TermMatcher, TermPhrase } from './types';
import { expectedValues } from './term-check';

/**
 * v1 只实现 exact：大小写不敏感、整词/整短语边界。
 * 边界要求前后不紧邻 Unicode 字母、数字或下划线。
 */
export class ExactMatcher implements TermMatcher {
  readonly id = 'exact';

  match(text: string, phrase: string): MatchSpan[] {
    const needle = phrase.trim();
    if (needle.length === 0) return [];
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(
      `(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`,
      'giu',
    );
    const spans: MatchSpan[] = [];
    for (const match of text.matchAll(pattern)) {
      if (match[0].length === 0) continue;
      const start = match.index ?? 0;
      spans.push({ start, end: start + match[0].length });
    }
    return spans;
  }
}

export class MatcherRegistry {
  private readonly matchers = new Map<string, TermMatcher>();

  constructor() {
    this.register(new ExactMatcher());
  }

  register(matcher: TermMatcher): void {
    this.matchers.set(matcher.id, matcher);
  }

  get(id: string): TermMatcher {
    const matcher = this.matchers.get(id);
    if (!matcher) {
      throw new AppError(422, 'UNKNOWN_MATCH_MODE', `未注册的匹配模式：${id}`, {
        matchMode: id,
        available: this.list(),
      });
    }
    return matcher;
  }

  list(): string[] {
    return [...this.matchers.keys()].sort();
  }

  /**
   * 对一段文本跑全部术语短语，返回全部命中。
   * 排序：位置升序 → 同位置长词优先 → glossaryId。完全相同的区间只保留一条
   * （规范英文优先于别名）。
   */
  matchAll(text: string, phrases: TermPhrase[]): TermMatch[] {
    if (text.length === 0) return [];
    const hits: TermMatch[] = [];
    for (const phrase of phrases) {
      const matcher = this.get(phrase.matchMode);
      for (const span of matcher.match(text, phrase.phrase)) {
        hits.push({
          glossaryId: phrase.glossaryId,
          en: phrase.en,
          matchedText: text.slice(span.start, span.end),
          source: phrase.source,
          start: span.start,
          end: span.end,
          severity: phrase.severity,
          expected: expectedValues(phrase),
        });
      }
    }

    hits.sort((a, b) => {
      if (a.start !== b.start) return a.start - b.start;
      const lengthDiff = b.end - b.start - (a.end - a.start);
      if (lengthDiff !== 0) return lengthDiff;
      if (a.glossaryId !== b.glossaryId) return a.glossaryId < b.glossaryId ? -1 : 1;
      return a.source === b.source ? 0 : a.source === 'en' ? -1 : 1;
    });

    const deduped: TermMatch[] = [];
    const seen = new Set<string>();
    for (const hit of hits) {
      const key = `${hit.glossaryId}:${hit.start}:${hit.end}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(hit);
    }
    return deduped;
  }
}
