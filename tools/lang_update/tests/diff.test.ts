import { describe, expect, it } from 'vitest';
import { diffLanguages } from '../src/server/domain/diff/engine';
import type { DiffInput } from '../src/server/domain/diff/types';

const empty: DiffInput = {
  en: {},
  zh: {},
  baselineEn: null,
  baselineZh: null,
  main: {},
  sfw: {},
  sfc: {},
};

describe('diffLanguages（无基线）', () => {
  it('changed_zh / changed_en / removed / unchanged 返回 null，不填 0', () => {
    const result = diffLanguages({
      ...empty,
      en: { a: 'A', b: 'B', c: 'C' },
      zh: { a: '甲', b: '乙' },
      main: { a: '主甲', legacy: '旧' },
    });

    expect(result.stats.categories).toEqual({
      new: 1,
      en_only: 1,
      changed_zh: null,
      changed_en: null,
      removed: null,
      unchanged: null,
    });
    expect(result.stats.baselineMissing).toBe(true);
    expect(result.stats.unknownCategories).toEqual(['changed_zh', 'changed_en', 'removed']);
    expect(result.stats.extras.publishedOnlyKeys).toBe(1);
  });

  it('new 的语义是“官方有、主文件没有”，并带 baseline_missing', () => {
    const result = diffLanguages({
      ...empty,
      en: { 'block.new': 'New Block' },
      zh: { 'block.new': '新方块' },
      main: {},
    });
    const entry = result.entries.find((item) => item.key === 'block.new');
    expect(entry?.category).toBe('new');
    expect(entry?.queued).toBe(true);
    expect(entry?.flags).toEqual(['baseline_missing']);
  });

  it('en_only 优先于 new，并在主文件也缺失时加 main_missing', () => {
    const result = diffLanguages({
      ...empty,
      en: { 'en.only': 'Only' },
      zh: {},
      main: {},
    });
    const entry = result.entries.find((item) => item.key === 'en.only');
    expect(entry?.category).toBe('en_only');
    expect(entry?.flags).toContain('main_missing');
    expect(result.stats.categories.en_only).toBe(1);
    expect(result.stats.categories.new).toBe(0);
  });

  it('中文有、英文无：归为 new 并标 zh_without_en', () => {
    const result = diffLanguages({
      ...empty,
      en: {},
      zh: { 'zh.only': '只有中文' },
      main: { 'zh.only': '主文件值' },
    });
    const entry = result.entries.find((item) => item.key === 'zh.only');
    expect(entry?.category).toBe('new');
    expect(entry?.flags).toEqual(['zh_without_en']);
  });

  it('主文件存在但值为空串时仍算存在', () => {
    const result = diffLanguages({
      ...empty,
      en: { 'empty.value': 'Empty' },
      zh: { 'empty.value': '' },
      main: { 'empty.value': '' },
    });
    const entry = result.entries.find((item) => item.key === 'empty.value');
    expect(entry).toBeUndefined();
    expect(result.stats.categories.new).toBe(0);
  });
});

describe('diffLanguages（有基线）', () => {
  const input: DiffInput = {
    en: {
      cz: 'CZ',
      ce: 'CE2',
      u: 'U',
      md: 'MD',
      nw2: 'NW2',
      officialNew: 'ON',
    },
    zh: {
      cz: '新CZ',
      ce: 'CE',
      u: 'U',
      md: 'MD2',
      officialNew: '官新',
    },
    baselineEn: {
      r: 'R',
      cz: 'CZ',
      ce: 'CE',
      u: 'U',
      md: 'MD',
    },
    baselineZh: {
      r: '旧R',
      cz: '旧CZ',
      ce: 'CE',
      u: 'U',
      md: '旧MD',
    },
    main: { cz: '主', ce: '主', u: '主', r: '旧键保留', other: 'legacy' },
    sfw: {},
    sfc: {},
  };

  it('五类分类与优先级正确', () => {
    const result = diffLanguages(input);
    const byKey = new Map(result.entries.map((entry) => [entry.key, entry]));

    expect(byKey.get('r')?.category).toBe('removed');
    expect(byKey.get('r')?.queued).toBe(false);
    expect(byKey.get('cz')?.category).toBe('changed_zh');
    expect(byKey.get('ce')?.category).toBe('changed_en');
    expect(byKey.get('u')).toBeUndefined();
    expect(byKey.get('md')?.category).toBe('new');
    expect(byKey.get('md')?.flags).toContain('main_debt');
    expect(byKey.get('md')?.flags).toContain('official_zh_changed');
    expect(byKey.get('officialNew')?.category).toBe('new');
    expect(byKey.get('officialNew')?.flags).toContain('official_new');
    expect(byKey.get('nw2')?.category).toBe('en_only');
    expect(byKey.get('nw2')?.flags).toContain('main_missing');

    expect(result.stats.categories).toEqual({
      new: 2,
      en_only: 1,
      changed_zh: 1,
      changed_en: 1,
      removed: 1,
      unchanged: 1,
    });
    expect(result.stats.unknownCategories).toEqual([]);
    expect(result.stats.baselineMissing).toBe(false);
    expect(result.stats.extras.publishedOnlyKeys).toBe(2);
  });

  it('removed 不入队，其余入队', () => {
    const result = diffLanguages(input);
    for (const entry of result.entries) {
      expect(entry.queued).toBe(entry.category !== 'removed');
    }
  });

  it('changed_zh 同时英文变化时追加 official_en_changed', () => {
    const changed = diffLanguages({
      ...input,
      en: { ...input.en, cz: 'CZ-new' },
    });
    const cz = changed.entries.find((entry) => entry.key === 'cz');
    expect(cz?.category).toBe('changed_zh');
    expect(cz?.flags).toContain('official_en_changed');
  });
});
