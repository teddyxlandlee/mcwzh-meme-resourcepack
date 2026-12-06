import type { Category, CategoryStats, RunStats } from '../../../shared/domain';
import type { DiffEntry, DiffInput, DiffResult } from './types';

/**
 * 五类差异分类（纯函数）。
 *
 * 优先级见设计文档 5.3：removed → en_only → zh_without_en → new → changed_zh → changed_en。
 * 一条记录只落一个 category，其余事实写入 flags。
 * 没有基线时 changed_zh / changed_en / removed / unchanged 一律为 null（未知），不填 0。
 */
export function diffLanguages(input: DiffInput): DiffResult {
  const { en, zh, baselineEn, baselineZh, main, sfw, sfc } = input;
  const hasBaseline = baselineEn !== null;

  const keys = new Set<string>();
  for (const key of Object.keys(en)) keys.add(key);
  for (const key of Object.keys(zh)) keys.add(key);
  if (baselineEn) for (const key of Object.keys(baselineEn)) keys.add(key);

  const entries: DiffEntry[] = [];
  const counts = { new: 0, en_only: 0, changed_zh: 0, changed_en: 0, removed: 0, unchanged: 0 };

  for (const key of keys) {
    const enValue = en[key] ?? null;
    const zhValue = zh[key] ?? null;
    const baselineEnValue = baselineEn ? (baselineEn[key] ?? null) : null;
    const baselineZhValue = baselineZh ? (baselineZh[key] ?? null) : null;
    const flags: string[] = [];

    const inEn = enValue !== null;
    const inZh = zhValue !== null;
    const inBaselineEn = baselineEnValue !== null;
    const inBaselineZh = baselineZhValue !== null;
    const inMain = key in main;

    let category: Category;
    let queued = true;

    if (baselineEn && inBaselineEn && !inEn) {
      category = 'removed';
      queued = false;
      counts.removed += 1;
    } else if (inEn && !inZh) {
      category = 'en_only';
      counts.en_only += 1;
      if (!inMain) flags.push('main_missing');
    } else if (inZh && !inEn) {
      category = 'new';
      counts.new += 1;
      flags.push('zh_without_en');
      if (!inMain) flags.push('main_missing');
    } else if (inEn && !inMain) {
      category = 'new';
      counts.new += 1;
      if (baselineEn) {
        flags.push(inBaselineEn ? 'main_debt' : 'official_new');
      } else {
        flags.push('baseline_missing');
      }
      if (baselineZh && inBaselineZh && zhValue !== baselineZhValue) {
        flags.push('official_zh_changed');
      }
      if (baselineEn && inBaselineEn && enValue !== baselineEnValue) {
        flags.push('official_en_changed');
      }
    } else if (baselineZh && inBaselineZh && zhValue !== baselineZhValue) {
      category = 'changed_zh';
      counts.changed_zh += 1;
      if (baselineEn && inBaselineEn && enValue !== baselineEnValue) {
        flags.push('official_en_changed');
      }
    } else if (baselineEn && inBaselineEn && enValue !== baselineEnValue) {
      category = 'changed_en';
      counts.changed_en += 1;
    } else {
      counts.unchanged += 1;
      continue;
    }

    entries.push({
      key,
      category,
      queued,
      enValue,
      zhValue,
      baselineEnValue,
      baselineZhValue,
      mainValue: main[key] ?? null,
      sfwValue: sfw[key] ?? null,
      sfcValue: sfc[key] ?? null,
      flags,
    });
  }

  const categories: CategoryStats = {
    new: counts.new,
    en_only: counts.en_only,
    changed_zh: hasBaseline ? counts.changed_zh : null,
    changed_en: hasBaseline ? counts.changed_en : null,
    removed: hasBaseline ? counts.removed : null,
    unchanged: hasBaseline ? counts.unchanged : null,
  };

  let publishedOnlyKeys = 0;
  for (const key of Object.keys(main)) {
    if (!(key in en)) publishedOnlyKeys += 1;
  }

  const stats: RunStats = {
    categories,
    unknownCategories: hasBaseline ? [] : ['changed_zh', 'changed_en', 'removed'],
    baselineMissing: !hasBaseline,
    extras: { publishedOnlyKeys },
  };

  entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { entries, stats };
}

export const CATEGORY_ORDER: Category[] = ['new', 'en_only', 'changed_zh', 'changed_en', 'removed'];
