import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from './helpers';
import {
  createTestContext,
  makeServices,
  readLayer,
  writeRepoLanguageFiles,
  writeSafeWords,
} from './helpers';
import { sha1Hex } from '../src/server/lib/hash';
import { nowIso } from '../src/server/lib/time';
import type { AppServices } from '../src/server/services';
import { decide } from '../src/server/domain/review/decisions';
import { buildWritebackPlan } from '../src/server/domain/writeback/plan';
import {
  MAIN_LAYER_PATH,
  SFC_LAYER_PATH,
  SFW_LAYER_PATH,
} from '../src/server/config';
import { upsertCorrection } from '../src/server/domain/legacy/corrections';
import { setSetting } from '../src/server/lib/settings';

const contexts: TestContext[] = [];

afterEach(() => {
  while (contexts.length > 0) contexts.pop()?.cleanup();
});

interface SeedEntry {
  key: string;
  category: 'new' | 'en_only' | 'changed_zh' | 'changed_en' | 'removed';
  en: string | null;
  zh: string | null;
  main?: string | null;
  sfw?: string | null;
  sfc?: string | null;
  termHits?: unknown[];
}

interface SetupOptions {
  main: Record<string, string>;
  sfw?: Record<string, string>;
  sfc?: Record<string, string>;
  entries: SeedEntry[];
  safeWords?: Array<{ from: string; to: { sfw: string | null; sfc: string | null } }>;
}

function seedRun(context: TestContext, options: SetupOptions): string {
  writeRepoLanguageFiles(context.repoRoot, {
    en: {},
    zh: {},
    main: options.main,
    sfw: options.sfw ?? {},
    sfc: options.sfc ?? {},
  });
  const runId = 'run-writeback';
  const now = nowIso();
  context.db.run(
    `INSERT INTO versions (
       id, type, release_time, meta_url, metadata_json, fetched_at
     ) VALUES ('26.4-rc-1', 'snapshot', ?, 'fixture', '{}', ?)`,
    ['2026-12-03T12:29:10+00:00', now],
  );
  context.db.run(
    `INSERT INTO runs (
       id, version_id, status, stats_json, glossary_hash, created_at, updated_at, diffed_at
     ) VALUES (?, '26.4-rc-1', 'diffed', '{}', ?, ?, ?, ?)`,
    [runId, '', now, now, now],
  );
  const layerSpecs = [
    ['main', MAIN_LAYER_PATH],
    ['sfw', SFW_LAYER_PATH],
    ['sfc', SFC_LAYER_PATH],
  ] as const;
  for (const [layer, relPath] of layerSpecs) {
    const text = readFileSync(join(context.repoRoot, relPath), 'utf8');
    context.db.run(
      `INSERT INTO run_layers (run_id, layer, rel_path, sha1, entry_count, loaded_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [runId, layer, relPath, sha1Hex(text), Object.keys(JSON.parse(text)).length, now],
    );
  }
  for (const entry of options.entries) {
    context.db.run(
      `INSERT INTO diff_entries (
         run_id, key, category, queued, en_value, zh_value, main_value, sfw_value, sfc_value,
         flags_json, term_status, term_hits_json
       ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, '[]', 'none', ?)`,
      [
        runId,
        entry.key,
        entry.category,
        entry.en,
        entry.zh,
        entry.main ?? options.main[entry.key] ?? null,
        entry.sfw ?? options.sfw?.[entry.key] ?? null,
        entry.sfc ?? options.sfc?.[entry.key] ?? null,
        JSON.stringify(entry.termHits ?? []),
      ],
    );
  }
  if (options.safeWords) writeSafeWords(context as TestContext, options.safeWords);
  return runId;
}

function depsOf(context: TestContext, services: AppServices) {
  return { db: context.db, config: context.config, glossary: services.glossary };
}

function addGlossary(
  services: AppServices,
  entry: {
    en: string;
    zhCn: string | null;
    zhMeme: string;
    sfw: string | null;
    sfc: string | null;
  },
): string {
  const created = services.glossary.create(
    {
      en: entry.en,
      aliases: [],
      zhCn: entry.zhCn,
      zhMeme: entry.zhMeme,
      sfw: entry.sfw,
      sfc: entry.sfc,
      notes: null,
      severity: 'error',
      matchMode: 'exact',
    },
    'tester',
  );
  services.glossary.approve(created.entry.id, { expectedRevision: 1 }, 'tester');
  return created.entry.id;
}

function termHit(glossaryId: string, en: string, zhMeme: string): Record<string, unknown> {
  return {
    glossaryId,
    en,
    matchedText: en,
    source: 'en',
    start: 0,
    end: en.length,
    severity: 'error',
    expected: { main: zhMeme, sfw: zhMeme, sfc: zhMeme },
    checks: { main: 'no_value', sfw: 'no_value', sfc: 'no_value' },
  };
}

describe('写回预演与合并', () => {
  it('裁决级 sfw/sfc 覆盖：新键直接写覆盖层，留空保留已有值', async () => {
    const context = createTestContext();
    contexts.push(context);
    const services = makeServices(context);
    const runId = seedRun(context, {
      main: { 'block.minecraft.ice': '冰' },
      sfw: { 'subtitles.entity.ice.break': '旧安全值' },
      entries: [
        {
          key: 'subtitles.entity.zombie.converted_to_frostbite',
          category: 'new',
          en: 'Zombie converts to Frostbite',
          zh: '僵尸：转化为冻尸',
        },
        {
          key: 'subtitles.entity.ice.break',
          category: 'new',
          en: 'Ice breaks',
          zh: '冰：碎裂',
          sfw: '旧安全值',
        },
      ],
    });
    const deps = depsOf(context, services);
    decide(deps, {
      runId,
      key: 'subtitles.entity.zombie.converted_to_frostbite',
      verdict: 'modify',
      value: '姜丝：你跑不过我你信吗',
      sfwValue: '姜丝：转变为冻尸',
      sfcValue: '姜丝：安全版',
      actor: 'tester',
    });
    decide(deps, {
      runId,
      key: 'subtitles.entity.ice.break',
      verdict: 'keep',
      actor: 'tester',
    });

    const plan = buildWritebackPlan(
      { db: context.db, config: context.config, glossary: services.glossary, registry: services.matchers },
      runId,
    );
    expect(plan.merged.sfw['subtitles.entity.zombie.converted_to_frostbite']).toBe(
      '姜丝：转变为冻尸',
    );
    expect(plan.merged.sfc['subtitles.entity.zombie.converted_to_frostbite']).toBe(
      '姜丝：安全版',
    );
    // 留空 = 保留已发布覆盖值，不覆盖成派生值。
    expect(plan.merged.sfw['subtitles.entity.ice.break']).toBe('旧安全值');
  });

  it('裁决覆盖与翻旧账修正冲突：warning 里点名，写回采用翻旧账值', async () => {
    const context = createTestContext();
    contexts.push(context);
    const services = makeServices(context);
    const runId = seedRun(context, {
      main: { 'block.minecraft.ice': '冰' },
      sfw: { 'block.minecraft.ice': '已发布安全值' },
      entries: [
        {
          key: 'block.minecraft.ice',
          category: 'new',
          en: 'Ice',
          zh: '冰',
          sfw: '已发布安全值',
        },
      ],
    });
    const deps = depsOf(context, services);
    decide(deps, {
      runId,
      key: 'block.minecraft.ice',
      verdict: 'keep',
      sfwValue: '裁决安全值',
      actor: 'tester',
    });
    upsertCorrection(
      { db: context.db, config: context.config, glossary: services.glossary, registry: services.matchers },
      {
        runId,
        layer: 'sfw',
        key: 'block.minecraft.ice',
        afterValue: '翻旧账安全值',
        note: null,
        actor: 'tester',
      },
    );

    const plan = buildWritebackPlan(
      { db: context.db, config: context.config, glossary: services.glossary, registry: services.matchers },
      runId,
    );
    expect(plan.merged.sfw['block.minecraft.ice']).toBe('翻旧账安全值');
    expect(plan.warnings.some((warning) => warning.code === 'decision_overlay_conflict')).toBe(
      true,
    );
  });

  it('主文件保序、新键插到同前缀之后、不删除历史键', async () => {
    const context = createTestContext();
    contexts.push(context);
    const services = makeServices(context);
    const runId = seedRun(context, {
      main: {
        'block.minecraft.packed_ice': '商 品 冰',
        'legacy.only': '历史兼容键',
        'item.minecraft.apple': '苹果（梗）',
      },
      entries: [
        { key: 'block.minecraft.packed_ice_bricks', category: 'new', en: 'Packed Ice Bricks', zh: '浮冰砖' },
        { key: 'item.minecraft.apple', category: 'changed_zh', en: 'Apple', zh: '苹果', main: '苹果（梗）' },
      ],
    });
    const deps = depsOf(context, services);
    decide(deps, { runId, key: 'block.minecraft.packed_ice_bricks', verdict: 'modify', value: '商 品 冰砖', actor: 'tester' });
    decide(deps, { runId, key: 'item.minecraft.apple', verdict: 'modify', value: '苹果（新）', actor: 'tester' });

    const plan = buildWritebackPlan(
      { db: context.db, config: context.config, glossary: services.glossary, registry: services.matchers },
      runId,
    );
    expect(Object.keys(plan.merged.main)).toEqual([
      'block.minecraft.packed_ice',
      'block.minecraft.packed_ice_bricks',
      'legacy.only',
      'item.minecraft.apple',
    ]);
    expect(plan.merged.main['block.minecraft.packed_ice_bricks']).toBe('商 品 冰砖');
    expect(plan.merged.main['legacy.only']).toBe('历史兼容键');
    expect(plan.stats.main).toMatchObject({ added: 1, changed: 1, kept: 0, removed: 0 });
    expect(plan.blockers).toEqual([]);
    expect(plan.idempotent).toBe(false);
  });

  it('覆盖层已有值一律保留；主文件变了时给 overlay_kept 警告', async () => {
    const context = createTestContext();
    contexts.push(context);
    const services = makeServices(context);
    const runId = seedRun(context, {
      main: { 'item.minecraft.apple': '苹果（梗）' },
      sfc: { 'item.minecraft.apple': '安全苹果（人工定稿）' },
      entries: [
        { key: 'item.minecraft.apple', category: 'changed_zh', en: 'Apple', zh: '苹果', main: '苹果（梗）' },
      ],
    });
    decide(depsOf(context, services), {
      runId,
      key: 'item.minecraft.apple',
      verdict: 'modify',
      value: '苹果（新）',
      actor: 'tester',
    });
    const plan = buildWritebackPlan(
      { db: context.db, config: context.config, glossary: services.glossary, registry: services.matchers },
      runId,
    );
    expect(plan.merged.sfc['item.minecraft.apple']).toBe('安全苹果（人工定稿）');
    expect(plan.stats.sfc).toMatchObject({ added: 0, changed: 0, kept: 0 });
    expect(plan.warnings.some((warning) => warning.code === 'overlay_kept')).toBe(true);
  });

  it('覆盖层派生：术语安全版 → 通用安全词 → 等于主值则不建条目', async () => {
    const context = createTestContext();
    contexts.push(context);
    const services = makeServices(context);
    const glossaryId = addGlossary(services, {
      en: 'Packed Ice',
      zhCn: '浮冰',
      zhMeme: '商 品 冰',
      sfw: '安 全 冰',
      sfc: null,
    });
    const runId = seedRun(context, {
      main: {},
      entries: [
        {
          key: 'block.minecraft.packed_ice_bricks',
          category: 'new',
          en: 'Packed Ice Bricks',
          zh: '浮冰砖',
          termHits: [termHit(glossaryId, 'Packed Ice', '商 品 冰')],
        },
        {
          key: 'item.minecraft.apple',
          category: 'new',
          en: 'Apple',
          zh: '苹果',
        },
      ],
      safeWords: [{ from: '砖', to: { sfw: '块', sfc: '块块' } }],
    });
    const deps = depsOf(context, services);
    decide(deps, { runId, key: 'block.minecraft.packed_ice_bricks', verdict: 'keep', actor: 'tester' });
    decide(deps, { runId, key: 'item.minecraft.apple', verdict: 'keep', actor: 'tester' });

    const plan = buildWritebackPlan(
      { db: context.db, config: context.config, glossary: services.glossary, registry: services.matchers },
      runId,
    );
    // sfw：浮冰→安 全 冰，再把“砖”换成“块”
    expect(plan.merged.sfw['block.minecraft.packed_ice_bricks']).toBe('安 全 冰块');
    // sfc：term.sfc 缺失 → 用 sfw 变体；安全词换成“块块”
    expect(plan.merged.sfc['block.minecraft.packed_ice_bricks']).toBe('安 全 冰块块');
    // apple 没有任何术语/安全词变化 → 不建覆盖条目
    expect(plan.merged.sfw['item.minecraft.apple']).toBeUndefined();
    expect(plan.merged.sfc['item.minecraft.apple']).toBeUndefined();
  });

  it('术语缺层变体时跳过该术语，继续通用安全词', async () => {
    const context = createTestContext();
    contexts.push(context);
    const services = makeServices(context);
    const glossaryId = addGlossary(services, {
      en: 'Packed Ice',
      zhCn: '浮冰',
      zhMeme: '商 品 冰',
      sfw: null,
      sfc: null,
    });
    const runId = seedRun(context, {
      main: {},
      entries: [
        {
          key: 'block.minecraft.packed_ice_bricks',
          category: 'new',
          en: 'Packed Ice Bricks',
          zh: '浮冰砖',
          termHits: [termHit(glossaryId, 'Packed Ice', '商 品 冰')],
        },
      ],
      safeWords: [{ from: '浮冰', to: { sfw: '寒冰', sfc: '寒冰' } }],
    });
    decide(depsOf(context, services), {
      runId,
      key: 'block.minecraft.packed_ice_bricks',
      verdict: 'keep',
      actor: 'tester',
    });
    const plan = buildWritebackPlan(
      { db: context.db, config: context.config, glossary: services.glossary, registry: services.matchers },
      runId,
    );
    expect(plan.merged.sfw['block.minecraft.packed_ice_bricks']).toBe('寒冰砖');
    expect(plan.merged.sfc['block.minecraft.packed_ice_bricks']).toBe('寒冰砖');
  });
});

describe('写回阻断与安全', () => {
  it('待办、校验 error、无内容分别阻断', async () => {
    const context = createTestContext();
    contexts.push(context);
    const services = makeServices(context);
    const runId = seedRun(context, {
      main: {},
      entries: [
        { key: 'block.minecraft.packed_ice_bricks', category: 'new', en: 'Packed Ice Bricks', zh: '浮冰砖' },
      ],
    });
    const planDeps = { db: context.db, config: context.config, glossary: services.glossary, registry: services.matchers };

    const nothing = buildWritebackPlan(planDeps, runId);
    expect(nothing.blockers.map((blocker) => blocker.code)).toContain('NOTHING_TO_WRITEBACK');

    const deps = depsOf(context, services);
    decide(deps, { runId, key: 'block.minecraft.packed_ice_bricks', verdict: 'modify', value: '浮冰砖 %s', actor: 'tester' });
    // 占位符 %s 不在英文里 → placeholder error
    const withError = buildWritebackPlan(planDeps, runId);
    expect(withError.blockers.map((blocker) => blocker.code)).toContain('VALIDATION_ERRORS');
  });

  it('校验 error 可在人工确认后显式忽略：留警告、写审计、复查仍通过', async () => {
    const context = createTestContext();
    contexts.push(context);
    const services = makeServices(context);
    const runId = seedRun(context, {
      main: {},
      entries: [
        { key: 'block.minecraft.packed_ice_bricks', category: 'new', en: 'Packed Ice Bricks', zh: '浮冰砖' },
      ],
    });
    const deps = depsOf(context, services);
    decide(deps, {
      runId,
      key: 'block.minecraft.packed_ice_bricks',
      verdict: 'modify',
      value: '浮冰砖 %s',
      actor: 'tester',
    });
    const preview = services.writeback.preview(runId, 'tester');
    expect(preview.blockers.map((blocker) => blocker.code)).toContain('VALIDATION_ERRORS');

    expect(() =>
      services.writeback.apply(runId, { writebackId: preview.writebackId, actor: 'tester' }),
    ).toThrowError(/严重校验问题/);

    const applied = services.writeback.apply(runId, {
      writebackId: preview.writebackId,
      actor: 'tester',
      ignoreValidationErrors: true,
    });
    expect(applied.writeback.status).toBe('audited');
    expect(applied.audit.status).toBe('ok');
    expect(applied.writeback.blockers).toEqual([]);
    const warning = applied.writeback.warnings.find(
      (item) => item.code === 'validation_errors_ignored',
    );
    expect(warning?.message).toContain('1 条校验 error');
    const termCheck = applied.audit.checks.find((check) => check.id === 'term_checks');
    expect(termCheck?.status).toBe('ok');
    expect(termCheck?.detail).toContain('已由人工显式忽略');

    const auditRow = context.db.get<{ detail_json: string }>(
      `SELECT detail_json FROM audit_log WHERE action = 'writeback.applied' ORDER BY id DESC LIMIT 1`,
    );
    const detail = JSON.parse(auditRow?.detail_json ?? '{}') as {
      ignoredValidationErrors?: boolean;
      validationErrorCount?: number;
    };
    expect(detail.ignoredValidationErrors).toBe(true);
    expect(detail.validationErrorCount).toBe(1);
  });

  it('应用：备份、审计通过、再预演幂等、撤回恢复文件', async () => {
    const context = createTestContext();
    contexts.push(context);
    const services = makeServices(context);
    const runId = seedRun(context, {
      main: { 'item.minecraft.apple': '苹果（梗）' },
      entries: [
        { key: 'item.minecraft.apple', category: 'changed_zh', en: 'Apple', zh: '苹果', main: '苹果（梗）' },
        { key: 'block.minecraft.packed_ice_bricks', category: 'new', en: 'Packed Ice Bricks', zh: '浮冰砖' },
      ],
    });
    const deps = depsOf(context, services);
    decide(deps, { runId, key: 'item.minecraft.apple', verdict: 'modify', value: '苹果（新）', actor: 'tester' });
    decide(deps, { runId, key: 'block.minecraft.packed_ice_bricks', verdict: 'keep', actor: 'tester' });

    const preview = services.writeback.preview(runId, 'tester');
    expect(preview.blockers).toEqual([]);
    const applied = services.writeback.apply(runId, { writebackId: preview.writebackId, actor: 'tester' });
    expect(applied.audit.status).toBe('ok');
    expect(applied.writeback.status).toBe('audited');
    expect(applied.writeback.backupDir).not.toBeNull();

    const main = readLayer(context, 'main');
    expect(main['item.minecraft.apple']).toBe('苹果（新）');
    expect(main['block.minecraft.packed_ice_bricks']).toBe('浮冰砖');
    // 备份存在
    const backup = readFileSync(
      join(context.config.dataDir, applied.writeback.backupDir!, 'main.json'),
      'utf8',
    );
    expect(JSON.parse(backup)['item.minecraft.apple']).toBe('苹果（梗）');

    const second = services.writeback.preview(runId, 'tester');
    expect(second.idempotent).toBe(true);
    expect(second.stats.main.added).toBe(0);
    expect(second.stats.main.changed).toBe(0);

    const rolled = services.writeback.rollback(runId, {
      writebackId: preview.writebackId,
      actor: 'tester',
    });
    expect(rolled.status).toBe('rolled_back');
    expect(readLayer(context, 'main')['item.minecraft.apple']).toBe('苹果（梗）');
  });

  it('预演后输入变化 → PREVIEW_STALE；写回后外部改文件 → FILE_CHANGED', async () => {
    const context = createTestContext();
    contexts.push(context);
    const services = makeServices(context);
    const runId = seedRun(context, {
      main: { 'item.minecraft.apple': '苹果（梗）' },
      entries: [
        { key: 'item.minecraft.apple', category: 'changed_zh', en: 'Apple', zh: '苹果', main: '苹果（梗）' },
      ],
    });
    const deps = depsOf(context, services);
    decide(deps, { runId, key: 'item.minecraft.apple', verdict: 'modify', value: '苹果（新）', actor: 'tester' });
    const preview = services.writeback.preview(runId, 'tester');
    decide(deps, { runId, key: 'item.minecraft.apple', verdict: 'modify', value: '苹果（更新）', actor: 'tester' });
    expect(() => services.writeback.apply(runId, { writebackId: preview.writebackId, actor: 'tester' })).toThrowError(
      /预演之后输入已变化/,
    );

    const preview2 = services.writeback.preview(runId, 'tester');
    const applied = services.writeback.apply(runId, { writebackId: preview2.writebackId, actor: 'tester' });
    expect(applied.audit.status).toBe('ok');
    const mainPath = join(context.repoRoot, MAIN_LAYER_PATH);
    const { writeFileSync } = await import('node:fs');
    writeFileSync(mainPath, `${readFileSync(mainPath, 'utf8')} `);
    expect(() =>
      services.writeback.rollback(runId, { writebackId: preview2.writebackId, actor: 'tester' }),
    ).toThrowError(/文件被外部改动/);
  });

  it('翻旧账修正压过裁决；旧值冲突会阻断', async () => {
    const context = createTestContext();
    contexts.push(context);
    const services = makeServices(context);
    const runId = seedRun(context, {
      main: { 'block.minecraft.packed_ice': '浮冰', 'item.minecraft.apple': '苹果（梗）' },
      entries: [
        { key: 'block.minecraft.packed_ice', category: 'changed_zh', en: 'Packed Ice', zh: '浮冰', main: '浮冰' },
        { key: 'item.minecraft.apple', category: 'changed_zh', en: 'Apple', zh: '苹果', main: '苹果（梗）' },
      ],
    });
    const deps = depsOf(context, services);
    decide(deps, { runId, key: 'block.minecraft.packed_ice', verdict: 'modify', value: '商 品 冰', actor: 'tester' });
    const correction = upsertCorrection(
      { db: context.db, config: context.config, glossary: services.glossary, registry: services.matchers },
      {
        runId,
        layer: 'main',
        key: 'block.minecraft.packed_ice',
        afterValue: '商 品 冰（翻旧账）',
        note: '历史旧文本',
        actor: 'tester',
      },
    );
    expect(correction.status).toBe('draft');
    const planDeps = { db: context.db, config: context.config, glossary: services.glossary, registry: services.matchers };
    const plan = buildWritebackPlan(planDeps, runId);
    expect(plan.merged.main['block.minecraft.packed_ice']).toBe('商 品 冰（翻旧账）');
    expect(plan.stats.legacy.main).toBe(1);

    // 手工改文件后再预演 → CORRECTION_CONFLICT
    const mainPath = join(context.repoRoot, MAIN_LAYER_PATH);
    const { writeFileSync } = await import('node:fs');
    const current = JSON.parse(readFileSync(mainPath, 'utf8')) as Record<string, string>;
    current['block.minecraft.packed_ice'] = '外部改过';
    writeFileSync(mainPath, JSON.stringify(current, null, 4));
    const conflicted = buildWritebackPlan(planDeps, runId);
    expect(conflicted.blockers.map((blocker) => blocker.code)).toContain('CORRECTION_CONFLICT');
  });

  it('修正的即时校验把 error 直接暴露', async () => {
    const context = createTestContext();
    contexts.push(context);
    const services = makeServices(context);
    const runId = seedRun(context, {
      main: { 'block.minecraft.packed_ice_bricks': '浮冰砖' },
      entries: [
        {
          key: 'block.minecraft.packed_ice_bricks',
          category: 'changed_zh',
          en: 'Packed Ice Bricks',
          zh: '浮冰砖',
          main: '浮冰砖',
        },
      ],
    });
    setSetting(context.db, 'validation.maxChars', '200');
    const correction = upsertCorrection(
      { db: context.db, config: context.config, glossary: services.glossary, registry: services.matchers },
      {
        runId,
        layer: 'main',
        key: 'block.minecraft.packed_ice_bricks',
        afterValue: '浮冰砖 %s',
        note: null,
        actor: 'tester',
      },
    );
    expect(correction.validation.status).toBe('error');
    expect(correction.validation.issues.some((issue) => issue.rule === 'placeholder')).toBe(true);
  });
});
