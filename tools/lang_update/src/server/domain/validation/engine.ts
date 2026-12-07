import type { EntryValidationDto, Layer, ValidationIssue } from '../../../shared/domain';
import { sha256Tagged } from '../../lib/hash';
import { emptyRule } from './empty';
import { formatCodeRule } from './format-codes';
import { lengthRule } from './length';
import { newlineRule } from './newline';
import { placeholderRule } from './placeholders';
import { termTemplateRule } from './term-template';
import { whitespaceRule } from './whitespace';
import {
  highestSeverity,
  LAYER_ORDER,
  type LintEntryRef,
  type LintRule,
  type LintThresholds,
  type ValidationTerm,
} from './types';

/** 规则语义变化时递增，让已缓存的校验结果自动失效。 */
export const VALIDATION_RULES_VERSION = 2;

export const VALIDATION_RULES: LintRule[] = [
  emptyRule,
  placeholderRule,
  formatCodeRule,
  newlineRule,
  whitespaceRule,
  lengthRule,
  termTemplateRule,
];

export interface LintEntryInput {
  entry: LintEntryRef;
  /** 本轮实际会写出的值；null 表示该层不写、不校验。 */
  values: Record<Layer, string | null>;
  terms: ValidationTerm[];
  thresholds: LintThresholds;
  glossaryHash: string;
  safeWordsHash: string;
  checkedAt?: string;
}

/**
 * 逐层跑六类规则（placeholder / format_code / newline / whitespace / length / term）
 * 外加 empty；聚合状态取最高严重度。
 */
export function lintEntry(input: LintEntryInput): EntryValidationDto {
  const issues: ValidationIssue[] = [];
  for (const layer of LAYER_ORDER) {
    const value = input.values[layer];
    if (value === null) continue;
    for (const rule of VALIDATION_RULES) {
      issues.push(
        ...rule.check({
          entry: input.entry,
          layer,
          value,
          terms: input.terms,
          thresholds: input.thresholds,
        }),
      );
    }
  }
  return {
    status: issues.length === 0 ? 'ok' : aggregateStatus(issues),
    issues,
    inputsHash: computeValidationInputsHash(input),
    checkedAt: input.checkedAt ?? new Date().toISOString(),
  };
}

/** skip 的行：状态 skipped，不参与阻断。 */
export function skippedValidation(input: {
  value: null;
  values: Record<Layer, string | null>;
  thresholds: LintThresholds;
  glossaryHash: string;
  safeWordsHash: string;
}): EntryValidationDto {
  return {
    status: 'skipped',
    issues: [],
    inputsHash: computeValidationInputsHash({
      values: input.values,
      thresholds: input.thresholds,
      glossaryHash: input.glossaryHash,
      safeWordsHash: input.safeWordsHash,
    }),
    checkedAt: new Date().toISOString(),
  };
}

/** DB/DTO 只允许 ok/warn/error/skipped；info 级问题归入 warn，但仍保留原始 issue。 */
function aggregateStatus(issues: ValidationIssue[]): 'ok' | 'warn' | 'error' {
  const severity = highestSeverity(issues);
  if (severity === 'error') return 'error';
  if (severity === 'warn' || severity === 'info') return 'warn';
  return 'ok';
}

export function computeValidationInputsHash(input: {
  values: Record<Layer, string | null>;
  thresholds: LintThresholds;
  glossaryHash: string;
  safeWordsHash: string;
}): string {
  return sha256Tagged(
    JSON.stringify({
      rulesVersion: VALIDATION_RULES_VERSION,
      glossaryHash: input.glossaryHash,
      safeWordsHash: input.safeWordsHash,
      thresholds: {
        maxLengthRatio: input.thresholds.maxLengthRatio,
        minLengthRatio: input.thresholds.minLengthRatio,
        maxChars: input.thresholds.maxChars,
      },
      values: {
        main: input.values.main,
        sfw: input.values.sfw,
        sfc: input.values.sfc,
      },
    }),
  );
}

/** 术语/阈值/安全词/规则版本变化会让旧校验整体失效；按 run 缓存在 settings 里。 */
export function computeValidationContextHash(input: {
  glossaryHash: string;
  thresholds: LintThresholds;
  safeWordsHash: string;
}): string {
  return sha256Tagged(
    JSON.stringify({
      rulesVersion: VALIDATION_RULES_VERSION,
      glossaryHash: input.glossaryHash,
      safeWordsHash: input.safeWordsHash,
      thresholds: {
        maxLengthRatio: input.thresholds.maxLengthRatio,
        minLengthRatio: input.thresholds.minLengthRatio,
        maxChars: input.thresholds.maxChars,
      },
    }),
  );
}

export type { LintEntryRef, ValidationTerm };
