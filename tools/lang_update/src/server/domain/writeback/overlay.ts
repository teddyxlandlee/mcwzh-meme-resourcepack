import type { Layer } from '../../../shared/domain';
import type { SafeWordReplacement } from '../safe-words/service';
import { applySafeWords } from '../safe-words/service';

export interface OverlayTerm {
  glossaryId: string;
  zhCn: string | null;
  zhMeme: string;
  sfw: string | null;
  sfc: string | null;
}

export type OverlaySource = 'existing' | 'correction' | 'term' | 'safe_word' | 'fallback';

export interface OverlayLayerPlan {
  value: string | null;
  /** 本轮是否会写这个覆盖层值；false 表示保留旧值或不建条目。 */
  written: boolean;
  source: OverlaySource;
}

function variantsFor(term: OverlayTerm, layer: Layer): string | null {
  if (layer === 'sfw') return term.sfw !== null && term.sfw.length > 0 ? term.sfw : null;
  const sfc = term.sfc !== null && term.sfc.length > 0 ? term.sfc : null;
  const sfw = term.sfw !== null && term.sfw.length > 0 ? term.sfw : null;
  return sfc ?? sfw;
}

/**
 * 术语安全版：把基值里出现的 zhCn / zhMeme 替换成该层变体。
 * 缺层变体的术语直接跳过（继续走通用安全词）；按被替换串长度降序，避免短词抢先。
 */
export function applyTermVariants(
  value: string,
  layer: Layer,
  terms: OverlayTerm[],
): { value: string; applied: number } {
  const pairs: Array<{ from: string; to: string }> = [];
  for (const term of terms) {
    const target = variantsFor(term, layer);
    if (target === null) continue;
    for (const source of [term.zhCn, term.zhMeme]) {
      if (source !== null && source.length > 0 && source !== target) {
        pairs.push({ from: source, to: target });
      }
    }
  }
  pairs.sort((a, b) => {
    if (b.from.length !== a.from.length) return b.from.length - a.from.length;
    return a.from < b.from ? -1 : a.from > b.from ? 1 : 0;
  });

  let result = value;
  let applied = 0;
  for (const pair of pairs) {
    if (!result.includes(pair.from)) continue;
    result = result.split(pair.from).join(pair.to);
    applied += 1;
  }
  return { value: result, applied };
}

/**
 * 覆盖层派生顺序：术语安全版 → 通用安全词 → 等于主值则不建条目。
 * 已有值一律保留（调用方负责先判断）。
 */
export function deriveOverlayValue(input: {
  baseValue: string;
  layer: Exclude<Layer, 'main'>;
  terms: OverlayTerm[];
  safeWords: SafeWordReplacement[];
}): { value: string; usedTerm: boolean; usedSafeWord: boolean } {
  const termResult = applyTermVariants(input.baseValue, input.layer, input.terms);
  const safeResult = applySafeWords(termResult.value, input.layer, input.safeWords);
  return {
    value: safeResult.value,
    usedTerm: termResult.applied > 0,
    usedSafeWord: safeResult.applied > 0,
  };
}

/**
 * 为一个键算出三层计划：主值用本轮最终值；覆盖层已有值保留，只给没值的键派生。
 * `corrections` 显式修正压过裁决与已有值。
 */
export function planOverlayLayers(input: {
  mainValue: string;
  existing: { sfw: string | null; sfc: string | null };
  terms: OverlayTerm[];
  safeWords: SafeWordReplacement[];
  corrections?: Partial<Record<Layer, string | null>>;
}): Record<Layer, OverlayLayerPlan> {
  const mainCorrection = input.corrections?.main;
  const mainValue =
    mainCorrection !== undefined && mainCorrection !== null ? mainCorrection : input.mainValue;

  const plan: Record<Layer, OverlayLayerPlan> = {
    main: {
      value: mainValue,
      written: mainCorrection !== undefined && mainCorrection !== null,
      source: mainCorrection !== undefined && mainCorrection !== null ? 'correction' : 'fallback',
    },
    sfw: { value: null, written: false, source: 'fallback' },
    sfc: { value: null, written: false, source: 'fallback' },
  };

  for (const layer of ['sfw', 'sfc'] as const) {
    const correction = input.corrections?.[layer];
    if (correction !== undefined && correction !== null) {
      plan[layer] = { value: correction, written: true, source: 'correction' };
      continue;
    }
    const existing = input.existing[layer];
    if (existing !== null && existing !== undefined) {
      plan[layer] = { value: existing, written: false, source: 'existing' };
      continue;
    }
    const derived = deriveOverlayValue({
      baseValue: mainValue,
      layer,
      terms: input.terms,
      safeWords: input.safeWords,
    });
    if (derived.value === mainValue) {
      plan[layer] = { value: null, written: false, source: 'fallback' };
    } else {
      plan[layer] = {
        value: derived.value,
        written: true,
        source: derived.usedTerm ? 'term' : derived.usedSafeWord ? 'safe_word' : 'fallback',
      };
    }
  }
  return plan;
}
