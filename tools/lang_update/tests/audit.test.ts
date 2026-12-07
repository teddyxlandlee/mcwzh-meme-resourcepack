import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from './helpers';
import { createTestContext, makeServices, writeRepoLanguageFiles } from './helpers';
import { nowIso } from '../src/server/lib/time';
import { sha1Hex } from '../src/server/lib/hash';
import type { AppServices } from '../src/server/services';
import { decide } from '../src/server/domain/review/decisions';
import { buildWritebackPlan } from '../src/server/domain/writeback/plan';
import { findDuplicateKeys, runWritebackAudit, type AuditContext } from '../src/server/domain/writeback/audit';
import { detectFileStyle, serializeLanguageFile } from '../src/server/domain/writeback/merge';
import {
  MAIN_LAYER_PATH,
  SFC_LAYER_PATH,
  SFW_LAYER_PATH,
} from '../src/server/config';

const contexts: TestContext[] = [];

afterEach(() => {
  while (contexts.length > 0) contexts.pop()?.cleanup();
});

function seed(context: TestContext): string {
  const runId = 'run-audit';
  const now = nowIso();
  context.db.run(
    `INSERT INTO versions (id, type, release_time, meta_url, metadata_json, fetched_at)
     VALUES ('26.4-rc-1', 'snapshot', ?, 'fixture', '{}', ?)`,
    ['2026-12-03T12:29:10+00:00', now],
  );
  context.db.run(
    `INSERT INTO runs (id, version_id, status, stats_json, created_at, updated_at, diffed_at)
     VALUES (?, '26.4-rc-1', 'diffed', '{}', ?, ?, ?)`,
    [runId, now, now, now],
  );
  for (const [layer, relPath] of [
    ['main', MAIN_LAYER_PATH],
    ['sfw', SFW_LAYER_PATH],
    ['sfc', SFC_LAYER_PATH],
  ] as const) {
    const text = readFileSync(join(context.repoRoot, relPath), 'utf8');
    context.db.run(
      `INSERT INTO run_layers (run_id, layer, rel_path, sha1, entry_count, loaded_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [runId, layer, relPath, sha1Hex(text), Object.keys(JSON.parse(text)).length, now],
    );
  }
  for (const entry of [
    { key: 'item.minecraft.apple', en: 'Apple', zh: '苹果', main: '苹果（梗）' },
    { key: 'block.minecraft.packed_ice_bricks', en: 'Packed Ice Bricks', zh: '浮冰砖', main: null },
  ]) {
    context.db.run(
      `INSERT INTO diff_entries (
         run_id, key, category, queued, en_value, zh_value, main_value,
         flags_json, term_status, term_hits_json
       ) VALUES (?, ?, ?, 1, ?, ?, ?, '[]', 'none', '[]')`,
      [runId, entry.key, entry.key.startsWith('item') ? 'changed_zh' : 'new', entry.en, entry.zh, entry.main],
    );
  }
  return runId;
}

async function prepare(context: TestContext, services: AppServices, runId: string) {
  const deps = { db: context.db, config: context.config, glossary: services.glossary };
  decide(deps, { runId, key: 'item.minecraft.apple', verdict: 'modify', value: '苹果（审计）', actor: 'tester' });
  decide(deps, {
    runId,
    key: 'block.minecraft.packed_ice_bricks',
    verdict: 'keep',
    actor: 'tester',
  });
  const planDeps = { db: context.db, config: context.config, glossary: services.glossary, registry: services.matchers };
  const plan = buildWritebackPlan(planDeps, runId);
  const preview = services.writeback.preview(runId, 'tester');
  const applied = services.writeback.apply(runId, { writebackId: preview.writebackId, actor: 'tester' });
  expect(applied.audit.status).toBe('ok');
  const texts = {
    main: readFileSync(join(context.repoRoot, MAIN_LAYER_PATH), 'utf8'),
    sfw: readFileSync(join(context.repoRoot, SFW_LAYER_PATH), 'utf8'),
    sfc: readFileSync(join(context.repoRoot, SFC_LAYER_PATH), 'utf8'),
  };
  const auditContext: AuditContext = {
    db: context.db,
    config: context.config,
    glossary: services.glossary,
    registry: services.matchers,
    runId,
    plan,
    appliedTexts: texts,
    appliedSha1: {
      main: sha1Hex(texts.main),
      sfw: sha1Hex(texts.sfw),
      sfc: sha1Hex(texts.sfc),
    },
  };
  return { plan, texts, auditContext, preview };
}

describe('写后复查', () => {
  it('findDuplicateKeys 能识别顶层重复键', () => {
    const duplicated = `{"a":"1","b":"2","a":"3"}`;
    expect(findDuplicateKeys(duplicated)).toEqual(['a']);
    expect(findDuplicateKeys('{"a":"1","nested":{"a":"2"}}')).toEqual([]);
    expect(findDuplicateKeys('{"a":"has \\" quote","b":"2"}')).toEqual([]);
  });

  it('正常写回后复查九项全部通过', async () => {
    const context = createTestContext();
    contexts.push(context);
    const services = makeServices(context);
    const runId = seed(context);
    const { auditContext } = await prepare(context, services, runId);
    const audit = runWritebackAudit(auditContext);
    expect(audit.status).toBe('ok');
    expect(audit.checks.map((check) => check.id)).toEqual([
      'parseable',
      'file_style',
      'duplicate_keys',
      'main_key_count',
      'expected_values',
      'overlay_values',
      'untouched_keys',
      'idempotent',
      'term_checks',
    ]);
    expect(audit.checks.every((check) => check.status === 'ok')).toBe(true);
  });

  it('非法 JSON → parseable fail', async () => {
    const context = createTestContext();
    contexts.push(context);
    const services = makeServices(context);
    const runId = seed(context);
    const { auditContext } = await prepare(context, services, runId);
    const audit = runWritebackAudit({
      ...auditContext,
      appliedTexts: { ...auditContext.appliedTexts, main: '{"broken": ' },
    });
    expect(audit.status).toBe('issues');
    expect(audit.checks[0]).toMatchObject({ id: 'parseable', status: 'fail' });
  });

  it('重复键 / CRLF / 键数减少 / 无关键被改 都能被抓到', async () => {
    const context = createTestContext();
    contexts.push(context);
    const services = makeServices(context);
    const runId = seed(context);
    const { auditContext, texts } = await prepare(context, services, runId);

    const duplicated = texts.main.replace(/\n}$/, ',\n    "item.minecraft.apple": "重复"\n}');
    const duplicateAudit = runWritebackAudit({
      ...auditContext,
      appliedTexts: { ...texts, main: duplicated },
    });
    expect(
      duplicateAudit.checks.find((check) => check.id === 'duplicate_keys')?.status,
    ).toBe('fail');

    const crlfAudit = runWritebackAudit({
      ...auditContext,
      appliedTexts: { ...texts, main: texts.main.replace(/\n/g, '\r\n') },
    });
    expect(crlfAudit.checks.find((check) => check.id === 'file_style')?.status).toBe('fail');

    const main = JSON.parse(texts.main) as Record<string, string>;
    delete main['block.minecraft.packed_ice_bricks'];
    const style = detectFileStyle(texts.main);
    const missingAudit = runWritebackAudit({
      ...auditContext,
      appliedTexts: { ...texts, main: serializeLanguageFile(main, style) },
    });
    expect(missingAudit.checks.find((check) => check.id === 'main_key_count')?.status).toBe('fail');

    const touched: Record<string, string> = { ...main, 'legacy.only': '被外部改了' };
    touched['block.minecraft.packed_ice_bricks'] = '浮冰砖';
    const untouchedAudit = runWritebackAudit({
      ...auditContext,
      appliedTexts: { ...texts, main: serializeLanguageFile(touched, style) },
    });
    expect(untouchedAudit.checks.find((check) => check.id === 'untouched_keys')?.status).toBe('fail');
  });
});
