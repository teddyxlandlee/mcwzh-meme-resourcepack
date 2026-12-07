import { afterEach, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from './helpers';
import { createTestContext, makeServices, readLayer } from './helpers';
import { nowIso } from '../src/server/lib/time';
import type { AppServices } from '../src/server/services';
import { searchLegacy } from '../src/server/domain/legacy/search';
import {
  discardCorrection,
  listCorrections,
  upsertCorrection,
  type CorrectionDeps,
} from '../src/server/domain/legacy/corrections';
import { decide } from '../src/server/domain/review/decisions';
import { MAIN_LAYER_PATH } from '../src/server/config';

const contexts: TestContext[] = [];

afterEach(() => {
  while (contexts.length > 0) contexts.pop()?.cleanup();
});

function seed(context: TestContext): string {
  const runId = 'run-legacy';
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
  return runId;
}

function correctionDeps(context: TestContext, services: AppServices): CorrectionDeps {
  return { db: context.db, config: context.config, glossary: services.glossary, registry: services.matchers };
}

describe('翻旧账', () => {
  it('搜索当前三层，按 key/值 LIKE，支持层筛选与分页', () => {
    const context = createTestContext({
      main: { 'block.minecraft.packed_ice': '浮冰', 'item.minecraft.apple': '苹果' },
      sfw: { 'block.minecraft.packed_ice': '浮冰（安全）' },
      sfc: { 'block.minecraft.packed_ice': '浮冰（更安全）' },
    });
    contexts.push(context);
    const runId = seed(context);

    const all = searchLegacy(context.db, context.config, runId, { q: '浮冰', page: 1, pageSize: 50 });
    expect(all.total).toBe(3);
    expect(all.items.map((item) => item.layer).sort()).toEqual(['main', 'sfc', 'sfw']);

    const onlySfw = searchLegacy(context.db, context.config, runId, {
      q: '浮冰',
      layer: 'sfw',
      page: 1,
      pageSize: 50,
    });
    expect(onlySfw.total).toBe(1);
    expect(onlySfw.items[0]).toMatchObject({ layer: 'sfw', key: 'block.minecraft.packed_ice' });

    const byKey = searchLegacy(context.db, context.config, runId, {
      q: 'apple',
      page: 1,
      pageSize: 50,
    });
    expect(byKey.items.some((item) => item.key === 'item.minecraft.apple')).toBe(true);

    const paged = searchLegacy(context.db, context.config, runId, { page: 2, pageSize: 2 });
    expect(paged.items).toHaveLength(2);
  });

  it('创建修正：自动记录旧值、即时校验；只能改已存在的键', () => {
    const context = createTestContext({
      main: { 'block.minecraft.packed_ice': '浮冰' },
    });
    contexts.push(context);
    const services = makeServices(context);
    const runId = seed(context);
    const deps = correctionDeps(context, services);

    const created = upsertCorrection(deps, {
      runId,
      layer: 'main',
      key: 'block.minecraft.packed_ice',
      afterValue: '商 品 冰',
      note: '历史旧文本',
      actor: 'tester',
    });
    expect(created.beforeValue).toBe('浮冰');
    expect(created.status).toBe('draft');
    expect(created.validation.status).toBe('ok');

    expect(() =>
      upsertCorrection(deps, {
        runId,
        layer: 'main',
        key: 'not.existing',
        afterValue: '不能新增',
        note: null,
        actor: 'tester',
      }),
    ).toThrowError(/只能修改已存在的键/);

    expect(() =>
      upsertCorrection(deps, {
        runId,
        layer: 'main',
        key: 'block.minecraft.packed_ice',
        afterValue: '',
        note: null,
        actor: 'tester',
      }),
    ).toThrowError(/不能改成空串/);
  });

  it('丢弃后可重新创建；写回成功后 applied，撤回后回到 draft', async () => {
    const context = createTestContext({
      main: { 'block.minecraft.packed_ice': '浮冰' },
    });
    contexts.push(context);
    const services = makeServices(context);
    const runId = seed(context);
    const deps = correctionDeps(context, services);

    const first = upsertCorrection(deps, {
      runId,
      layer: 'main',
      key: 'block.minecraft.packed_ice',
      afterValue: '商 品 冰',
      note: null,
      actor: 'tester',
    });
    expect(discardCorrection(deps, { runId, id: first.id, actor: 'tester' }).discarded).toBe(true);
    expect(() => discardCorrection(deps, { runId, id: first.id, actor: 'tester' })).toThrowError(
      /只有草稿修正可以丢弃/,
    );
    expect(listCorrections(context.db, runId, 'draft')).toHaveLength(0);

    const again = upsertCorrection(deps, {
      runId,
      layer: 'main',
      key: 'block.minecraft.packed_ice',
      afterValue: '商 品 冰',
      note: '重来',
      actor: 'tester',
    });
    expect(again.id).toBe(first.id);
    expect(again.status).toBe('draft');

    // 让写回有内容：插入一条差异并裁决。
    const now = nowIso();
    context.db.run(
      `INSERT INTO diff_entries (
         run_id, key, category, queued, en_value, zh_value, main_value,
         flags_json, term_status, term_hits_json
       ) VALUES (?, 'block.minecraft.packed_ice', 'changed_zh', 1, 'Packed Ice', '浮冰', '浮冰', '[]', 'none', '[]')`,
      [runId],
    );
    decide({ db: context.db, config: context.config, glossary: services.glossary }, {
      runId,
      key: 'block.minecraft.packed_ice',
      verdict: 'modify',
      value: '商 品 冰',
      actor: 'tester',
    });

    const preview = services.writeback.preview(runId, 'tester');
    expect(preview.blockers).toEqual([]);
    const applied = services.writeback.apply(runId, { writebackId: preview.writebackId, actor: 'tester' });
    expect(applied.audit.status).toBe('ok');
    expect(readLayer(context, 'main')['block.minecraft.packed_ice']).toBe('商 品 冰');
    expect(listCorrections(context.db, runId, 'applied')).toHaveLength(1);

    services.writeback.rollback(runId, { writebackId: preview.writebackId, actor: 'tester' });
    expect(listCorrections(context.db, runId, 'draft')).toHaveLength(1);
    expect(readLayer(context, 'main')['block.minecraft.packed_ice']).toBe('浮冰');
  });

  it('同层同键唯一；修正被外部改动时预演报 CORRECTION_CONFLICT', () => {
    const context = createTestContext({
      main: { 'block.minecraft.packed_ice': '浮冰' },
    });
    contexts.push(context);
    const services = makeServices(context);
    const runId = seed(context);
    const deps = correctionDeps(context, services);

    upsertCorrection(deps, {
      runId,
      layer: 'main',
      key: 'block.minecraft.packed_ice',
      afterValue: '商 品 冰',
      note: null,
      actor: 'tester',
    });
    const updated = upsertCorrection(deps, {
      runId,
      layer: 'main',
      key: 'block.minecraft.packed_ice',
      afterValue: '商 品 冰 2',
      note: '改名',
      actor: 'tester',
    });
    expect(updated.afterValue).toBe('商 品 冰 2');
    expect(listCorrections(context.db, runId, 'draft')).toHaveLength(1);

    const mainPath = join(context.repoRoot, MAIN_LAYER_PATH);
    writeFileSync(mainPath, JSON.stringify({ 'block.minecraft.packed_ice': '外部改动' }, null, 4));
    const plan = services.writeback.preview(runId, 'tester');
    expect(plan.blockers.map((blocker) => blocker.code)).toContain('CORRECTION_CONFLICT');
  });
});
