import type { Layer, Severity, ValidationIssue, ValidationRule } from '../../../shared/domain';

export interface LintEntryRef {
  key: string;
  en: string | null;
  zh: string | null;
  baselineZh: string | null;
}

export interface ValidationTerm {
  glossaryId: string;
  en: string;
  zhMeme: string;
  sfw: string | null;
  sfc: string | null;
  severity: Severity;
}

export interface LintThresholds {
  maxLengthRatio: number;
  minLengthRatio: number;
  maxChars: number;
}

export interface LintContext {
  entry: LintEntryRef;
  layer: Layer;
  value: string;
  terms: ValidationTerm[];
  thresholds: LintThresholds;
}

export interface LintRule {
  readonly id: ValidationRule;
  check(context: LintContext): ValidationIssue[];
}

export function issue(
  context: LintContext,
  rule: ValidationRule,
  severity: Severity,
  message: string,
  extra: { expected?: string; actual?: string; glossaryId?: string } = {},
): ValidationIssue {
  return {
    rule,
    severity,
    layer: context.layer,
    message,
    ...(extra.expected !== undefined ? { expected: extra.expected } : {}),
    ...(extra.actual !== undefined ? { actual: extra.actual } : {}),
    ...(extra.glossaryId !== undefined ? { glossaryId: extra.glossaryId } : {}),
  };
}

/** 规则严重度聚合：error > warn > info > ok。 */
export function highestSeverity(issues: ValidationIssue[]): 'ok' | Severity {
  let status: 'ok' | Severity = 'ok';
  for (const item of issues) {
    if (item.severity === 'error') return 'error';
    if (item.severity === 'warn') status = 'warn';
    else if (item.severity === 'info' && status === 'ok') status = 'info';
  }
  return status;
}

export const LAYER_ORDER: Layer[] = ['main', 'sfw', 'sfc'];
