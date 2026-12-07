import type {
  Layer,
  WritebackAudit,
  WritebackAuditCheck,
} from '../../../shared/domain';
import type { AppConfig } from '../../config';
import type { Database } from '../../db/database';
import { sha1Hex } from '../../lib/hash';
import { parseJsonColumn } from '../../lib/json';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { loadPublishedLayers } from '../published/layers';
import { buildWritebackPlan, type WritebackPlan } from './plan';
import { serializeLanguageFile } from './merge';

const LAYERS: Layer[] = ['main', 'sfw', 'sfc'];

/** 对原始文本做轻量扫描：找出顶层对象的重复键（JSON.parse 会静默丢重）。 */
export function findDuplicateKeys(text: string): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  const stack: string[] = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === '"') {
      let end = index + 1;
      let escaped = false;
      let value = '';
      while (end < text.length) {
        const current = text[end] ?? '';
        if (escaped) {
          value += current;
          escaped = false;
        } else if (current === '\\') {
          escaped = true;
        } else if (current === '"') {
          break;
        } else {
          value += current;
        }
        end += 1;
      }
      let after = end + 1;
      while (after < text.length && /\s/.test(text[after] ?? '')) after += 1;
      if (text[after] === ':' && stack.length === 1 && stack[0] === '{') {
        if (seen.has(value)) duplicates.add(value);
        seen.add(value);
      }
      index = end + 1;
      continue;
    }
    if (char === '{') stack.push('{');
    else if (char === '[') stack.push('[');
    else if (char === '}' || char === ']') stack.pop();
    index += 1;
  }
  return [...duplicates];
}

export interface AuditContext {
  db: Database;
  config: AppConfig;
  glossary: import('../glossary/service').GlossaryService;
  registry: import('../glossary/matcher').MatcherRegistry;
  runId: string;
  plan: WritebackPlan;
  appliedTexts: Record<Layer, string>;
  appliedSha1: Record<Layer, string>;
  /** 写回时人工勾选忽略的校验 error 数量；有值时 term_checks 不再因此判 fail。 */
  ignoredValidationErrors?: { count: number; sample: string[] } | null;
}

function check(id: string, ok: boolean, detail: string): WritebackAuditCheck {
  return { id, status: ok ? 'ok' : 'fail', detail };
}

function parseLayer(text: string, layer: Layer): Record<string, string> {
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${layer} 顶层不是对象`);
  }
  const entries: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== 'string') throw new Error(`${layer}#${key} 的值不是字符串`);
    entries[key] = value;
  }
  return entries;
}

/**
 * 写后复查：解析、格式、重复键、键数、期望值、覆盖层、幂等、术语、无关键未被改动。
 * 任一 fail → status issues；写回本身保留，但阻止打包。
 */
export function runWritebackAudit(context: AuditContext): WritebackAudit {
  const checks: WritebackAuditCheck[] = [];
  const rawAfter: Partial<Record<Layer, string>> = {};
  const parsedAfter: Partial<Record<Layer, Record<string, string>>> = {};

  let parseOk = true;
  let parseDetail = '三个文件均可解析，顶层对象，值全为字符串';
  for (const layer of LAYERS) {
    const text = context.appliedTexts[layer];
    rawAfter[layer] = text;
    try {
      parsedAfter[layer] = parseLayer(text, layer);
    } catch (error) {
      parseOk = false;
      parseDetail = error instanceof Error ? error.message : String(error);
    }
  }
  checks.push(check('parseable', parseOk, parseDetail));
  if (!parseOk) {
    return {
      status: 'issues',
      checks,
      completedAt: new Date().toISOString(),
    };
  }

  let styleOk = true;
  const styleDetails: string[] = [];
  for (const layer of LAYERS) {
    const text = rawAfter[layer] ?? '';
    const parsed = parsedAfter[layer] ?? {};
    const expected = serializeLanguageFile(parsed, context.plan.styles[layer]);
    if (text !== expected) {
      styleOk = false;
      styleDetails.push(`${layer} 缩进/末尾换行/CRLF 与写前风格不一致`);
    }
    if (text.includes('\r')) {
      styleOk = false;
      styleDetails.push(`${layer} 含 CRLF`);
    }
  }
  checks.push(check('file_style', styleOk, styleOk ? '缩进与末尾换行符合写前风格，无 CRLF' : styleDetails.join('；')));

  const duplicateDetails: string[] = [];
  for (const layer of LAYERS) {
    const duplicates = findDuplicateKeys(rawAfter[layer] ?? '');
    if (duplicates.length > 0) duplicateDetails.push(`${layer}: ${duplicates.join(', ')}`);
  }
  checks.push(
    check(
      'duplicate_keys',
      duplicateDetails.length === 0,
      duplicateDetails.length === 0 ? '无重复键' : duplicateDetails.join('；'),
    ),
  );

  const beforeMainCount = Object.keys(context.plan.before.main).length;
  const afterMainCount = Object.keys(parsedAfter.main ?? {}).length;
  const expectedMainCount = beforeMainCount + context.plan.newKeys.main.length;
  checks.push(
    check(
      'main_key_count',
      afterMainCount === expectedMainCount,
      `主文件键数 ${afterMainCount}（写前 ${beforeMainCount}，新增 ${context.plan.newKeys.main.length}）`,
    ),
  );

  const mainExpected: string[] = [];
  const overlayExpected: string[] = [];
  for (const layer of LAYERS) {
    const actual = parsedAfter[layer] ?? {};
    const merged = context.plan.merged[layer];
    for (const [key, value] of Object.entries(merged)) {
      if (actual[key] !== value) {
        if (layer === 'main') mainExpected.push(`${layer}#${key}`);
        else overlayExpected.push(`${layer}#${key}`);
      }
    }
  }
  checks.push(
    check(
      'expected_values',
      mainExpected.length === 0,
      mainExpected.length === 0 ? '主文件本轮写出的值与计划一致' : mainExpected.slice(0, 20).join(', '),
    ),
  );
  checks.push(
    check(
      'overlay_values',
      overlayExpected.length === 0,
      overlayExpected.length === 0
        ? '覆盖层值符合保留或派生结果'
        : overlayExpected.slice(0, 20).join(', '),
    ),
  );

  const untouchedDetails: string[] = [];
  for (const layer of LAYERS) {
    const actual = parsedAfter[layer] ?? {};
    const before = context.plan.before[layer];
    const planned = context.plan.merged[layer];
    for (const [key, value] of Object.entries(before)) {
      if (actual[key] !== value && planned[key] === value) untouchedDetails.push(`${layer}#${key}`);
    }
    if (Object.keys(actual).length !== Object.keys(planned).length) {
      untouchedDetails.push(`${layer} 键数变化异常`);
    }
  }
  checks.push(
    check(
      'untouched_keys',
      untouchedDetails.length === 0,
      untouchedDetails.length === 0 ? '无关键未被改动' : untouchedDetails.slice(0, 20).join(', '),
    ),
  );

  let idempotentOk = false;
  let idempotentDetail = '';
  try {
    const next = buildWritebackPlan(
      {
        db: context.db,
        config: context.config,
        glossary: context.glossary,
        registry: context.registry,
      },
      context.runId,
    );
    idempotentOk = next.idempotent && next.stats.main.added + next.stats.main.changed +
      next.stats.sfw.added + next.stats.sfw.changed +
      next.stats.sfc.added + next.stats.sfc.changed === 0;
    idempotentDetail = idempotentOk
      ? '再算一遍预演零变化'
      : `再预演仍有变更：main +${next.stats.main.added}/~${next.stats.main.changed}，sfw +${next.stats.sfw.added}/~${next.stats.sfw.changed}，sfc +${next.stats.sfc.added}/~${next.stats.sfc.changed}`;
  } catch (error) {
    idempotentDetail = error instanceof Error ? error.message : String(error);
  }
  checks.push(check('idempotent', idempotentOk, idempotentDetail));

  const termErrors = context.db.all<{ key: string }>(
    `SELECT v.key FROM entry_validations v
     WHERE v.run_id = ? AND v.status = 'error'`,
    [context.runId],
  );
  const correctionErrors = context.db.all<{ key: string }>(
    `SELECT key FROM legacy_corrections WHERE run_id = ? AND status = 'applied' AND validation_status = 'error'`,
    [context.runId],
  );
  const termErrorCount = termErrors.length + correctionErrors.length;
  const ignoredValidationCount = context.ignoredValidationErrors?.count ?? 0;
  const termCheckOk = termErrorCount === 0 || ignoredValidationCount > 0;
  checks.push(
    check(
      'term_checks',
      termCheckOk,
      termErrorCount === 0
        ? '本轮触达键无术语/校验 error'
        : ignoredValidationCount > 0
          ? `${termErrorCount} 条校验 error 已由人工显式忽略并继续写回：${[
              ...termErrors,
              ...correctionErrors,
            ]
              .slice(0, 20)
              .map((row) => row.key)
              .join(', ')}`
          : [...termErrors, ...correctionErrors].slice(0, 20).map((row) => row.key).join(', '),
    ),
  );

  const status = checks.every((entry) => entry.status === 'ok') ? 'ok' : 'issues';
  return { status, checks, completedAt: new Date().toISOString() };
}

export function loadBackupText(config: AppConfig, backupDir: string | null): Record<Layer, string> | null {
  if (!backupDir) return null;
  const result: Partial<Record<Layer, string>> = {};
  for (const layer of LAYERS) {
    try {
      result[layer] = readFileSync(join(config.dataDir, backupDir, `${layer}.json`), 'utf8');
    } catch {
      return null;
    }
  }
  return result as Record<Layer, string>;
}

export function sha1OfText(text: string): string {
  return sha1Hex(text);
}

export function readWritebackRow(db: Database, id: string): {
  id: string;
  run_id: string;
  status: string;
  stats_json: string;
  inputs_json: string;
  output_sha1_json: string | null;
  backup_dir: string | null;
  audit_json: string | null;
} | undefined {
  return db.get('SELECT * FROM writebacks WHERE id = ?', [id]);
}

export function parseSha1Json(raw: string | null): Record<Layer, string> | null {
  return parseJsonColumn<Record<Layer, string> | null>(raw, null);
}
