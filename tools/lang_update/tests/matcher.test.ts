import { describe, expect, it } from 'vitest';
import { MatcherRegistry } from '../src/server/domain/glossary/matcher';
import { AppError } from '../src/server/lib/http';
import type { TermPhrase } from '../src/server/domain/glossary/types';

function phrase(overrides: Partial<TermPhrase> = {}): TermPhrase {
  return {
    glossaryId: 'g1',
    en: 'Packed Ice',
    phrase: 'Packed Ice',
    source: 'en',
    matchMode: 'exact',
    severity: 'error',
    zhMeme: '商 品 冰',
    sfw: null,
    sfc: null,
    ...overrides,
  };
}

describe('MatcherRegistry（exact）', () => {
  it('大小写不敏感', () => {
    const registry = new MatcherRegistry();
    const hits = registry.matchAll('packed ICE Bricks', [phrase()]);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.matchedText).toBe('packed ICE');
    expect(hits[0]?.start).toBe(0);
    expect(hits[0]?.end).toBe(10);
  });

  it('词边界：Ice 不命中 Nice，命中 Ice Bricks', () => {
    const registry = new MatcherRegistry();
    expect(registry.matchAll('Nice', [phrase({ phrase: 'Ice' })])).toHaveLength(0);
    expect(registry.matchAll('Ice Bricks', [phrase({ phrase: 'Ice' })])).toHaveLength(1);
    expect(registry.matchAll('ice.', [phrase({ phrase: 'Ice' })])).toHaveLength(1);
  });

  it('下划线与数字也算词内字符', () => {
    const registry = new MatcherRegistry();
    expect(registry.matchAll('Ice_Block', [phrase({ phrase: 'Ice' })])).toHaveLength(0);
    expect(registry.matchAll('Ice2', [phrase({ phrase: 'Ice' })])).toHaveLength(0);
  });

  it('多词短语与别名来源', () => {
    const registry = new MatcherRegistry();
    const hits = registry.matchAll('Chiseled Packed Ice', [
      phrase(),
      phrase({ glossaryId: 'g2', phrase: 'Chiseled Packed Ice', source: 'alias', en: 'Chiseled Packed Ice' }),
    ]);
    expect(hits).toHaveLength(2);
    expect(hits.map((hit) => hit.matchedText)).toEqual(['Chiseled Packed Ice', 'Packed Ice']);
    expect(hits[0]?.source).toBe('alias');
  });

  it('同位置长词优先，并按位置排序', () => {
    const registry = new MatcherRegistry();
    const hits = registry.matchAll('Packed Ice Bricks', [
      phrase(),
      phrase({ glossaryId: 'g2', phrase: 'Packed Ice Bricks', en: 'Packed Ice Bricks' }),
    ]);
    expect(hits.map((hit) => hit.matchedText)).toEqual(['Packed Ice Bricks', 'Packed Ice']);
    expect(hits[0]?.end).toBe(17);
    expect(hits[1]?.end).toBe(10);
  });

  it('完全相同的区间只保留一条（规范英文优先）', () => {
    const registry = new MatcherRegistry();
    const hits = registry.matchAll('Packed Ice', [
      phrase(),
      phrase({ source: 'alias' }),
    ]);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.source).toBe('en');
  });

  it('未注册的匹配模式抛 422 UNKNOWN_MATCH_MODE', () => {
    const registry = new MatcherRegistry();
    try {
      registry.matchAll('Packed Ice', [phrase({ matchMode: 'regex' })]);
      expect.unreachable('应当抛出错误');
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      const appError = error as AppError;
      expect(appError.statusCode).toBe(422);
      expect(appError.code).toBe('UNKNOWN_MATCH_MODE');
    }
  });

  it('期望译法按 sfw / sfc 回退规则计算', () => {
    const registry = new MatcherRegistry();
    const hits = registry.matchAll('Packed Ice', [
      phrase({ zhMeme: '商 品 冰', sfw: '商品冰（安全）', sfc: null }),
    ]);
    expect(hits[0]?.expected).toEqual({
      main: '商 品 冰',
      sfw: '商品冰（安全）',
      sfc: '商品冰（安全）',
    });
  });
});
