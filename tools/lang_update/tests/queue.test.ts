import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext, makeLayers, type TestContext } from './helpers';
import { GlossaryService } from '../src/server/domain/glossary/service';
import { MatcherRegistry } from '../src/server/domain/glossary/matcher';
import { diffLanguages } from '../src/server/domain/diff/engine';
import { persistDiff } from '../src/server/domain/diff/persist';
import { getQueueEntry, getQueuePage } from '../src/server/domain/review/queue';
import { nowIso } from '../src/server/lib/time';
import { AppError } from '../src/server/lib/http';
import type { QueueQuery } from '../src/shared/api';

let ctx: TestContext | null = null;

afterEach(() => {
  ctx?.cleanup();
  ctx = null;
});

function query(overrides: Partial<QueueQuery> = {}): QueueQuery {
  return { sort: 'category', page: 1, pageSize: 50, ...overrides };
}

function setup() {
  ctx = createTestContext();
  const registry = new MatcherRegistry();
  const glossary = new GlossaryService(ctx.db, ctx.config, registry);
  const now = nowIso();
  ctx.db.run(
    `INSERT INTO versions (id, type, release_time, meta_url, metadata_json, fetched_at)
     VALUES ('v1', 'snapshot', '2026-12-03T12:29:10.000Z', 'u', '{}', ?)`,
    [now],
  );
  ctx.db.run(
    `INSERT INTO runs (id, version_id, status, stats_json, created_at, updated_at)
     VALUES ('r1', 'v1', 'diffed', '{}', ?, ?)`,
    [now, now],
  );

  const diff = diffLanguages({
    en: ctx.fixture.en,
    zh: ctx.fixture.zh,
    baselineEn: null,
    baselineZh: null,
    main: ctx.fixture.main,
    sfw: ctx.fixture.sfw,
    sfc: ctx.fixture.sfc,
  });
  persistDiff(ctx.db, {
    runId: 'r1',
    baselineVersionId: null,
    layers: makeLayers(ctx.fixture),
    diff,
    terms: [],
    registry,
    glossary: glossary.getMeta(),
  });
  return { ctx, registry, glossary, diff };
}

describe('只读评审队列', () => {
  it('默认只返回 queued 条目，并给出全量 counts', () => {
    const { ctx: context, glossary, registry } = setup();
    const page = getQueuePage(context.db, 'r1', query(), glossary, registry);
    expect(page.total).toBe(3);
    expect(page.counts.byCategory.new).toBe(2);
    expect(page.counts.byCategory.en_only).toBe(1);
    expect(page.items.every((item) => item.queued)).toBe(true);
    expect(page.items.some((item) => item.key === 'legacy.only')).toBe(false);
  });

  it('术语变更后惰性重算命中', () => {
    const { ctx: context, glossary, registry } = setup();
    const created = glossary.create(
      {
        en: 'Packed Ice',
        aliases: ['Packed Ice Block'],
        zhCn: '浮冰',
        zhMeme: '商 品 冰',
        sfw: null,
        sfc: null,
        notes: null,
        severity: 'error',
        matchMode: 'exact',
      },
      'tester',
    );
    glossary.approve(created.entry.id, { expectedRevision: 1 }, 'tester');

    const page = getQueuePage(context.db, 'r1', query({ term: 'hit' }), glossary, registry);
    expect(page.total).toBe(2);
    expect(page.counts.byTermStatus.hit_untranslated).toBe(2);

    const chiseled = page.items.find((item) => item.key === 'block.minecraft.chiseled_packed_ice');
    expect(chiseled?.term.status).toBe('hit_untranslated');
    expect(chiseled?.term.hits[0]?.matchedText).toBe('Packed Ice');
    expect(chiseled?.term.hits[0]?.expected.main).toBe('商 品 冰');
    expect(chiseled?.term.hits[0]?.checks.main).toBe('no_value');

    const run = context.db.get<{ glossary_hash: string }>(
      'SELECT glossary_hash FROM runs WHERE id = ?',
      ['r1'],
    );
    expect(run?.glossary_hash).toBe(glossary.getMeta().approvedHash);
  });

  it('筛选、分页与关键词', () => {
    const { ctx: context, glossary, registry } = setup();
    const byCategory = getQueuePage(context.db, 'r1', query({ category: ['new'] }), glossary, registry);
    expect(byCategory.total).toBe(2);

    const byKeyword = getQueuePage(context.db, 'r1', query({ q: 'packed_ice' }), glossary, registry);
    expect(byKeyword.total).toBe(2);

    const first = getQueuePage(context.db, 'r1', query({ pageSize: 2, page: 1 }), glossary, registry);
    const second = getQueuePage(context.db, 'r1', query({ pageSize: 2, page: 2 }), glossary, registry);
    expect(first.items).toHaveLength(2);
    expect(second.items).toHaveLength(1);
    expect(first.total).toBe(3);
    expect(second.total).toBe(3);
  });

  it('主文件有不含术语译法的值时标 violation', () => {
    const { ctx: context, glossary, registry } = setup();
    const created = glossary.create(
      {
        en: 'Packed Ice',
        aliases: [],
        zhCn: '浮冰',
        zhMeme: '商 品 冰',
        sfw: null,
        sfc: null,
        notes: null,
        severity: 'error',
        matchMode: 'exact',
      },
      'tester',
    );
    glossary.approve(created.entry.id, { expectedRevision: 1 }, 'tester');
    context.db.run(
      "UPDATE diff_entries SET main_value = '雕纹浮冰' WHERE run_id = 'r1' AND key = 'block.minecraft.chiseled_packed_ice'",
    );

    const page = getQueuePage(context.db, 'r1', query({ term: 'violation' }), glossary, registry);
    expect(page.total).toBe(1);
    expect(page.items[0]?.term.status).toBe('violation');
    expect(page.items[0]?.term.hits[0]?.checks.main).toBe('violation');
  });

  it('单条详情与不存在的键', () => {
    const { ctx: context, glossary, registry } = setup();
    const item = getQueueEntry(
      context.db,
      'r1',
      'block.minecraft.chiseled_packed_ice',
      glossary,
      registry,
    );
    expect(item.category).toBe('new');
    expect(item.zh).toBe('雕纹浮冰');

    try {
      getQueueEntry(context.db, 'r1', 'nope', glossary, registry);
      expect.unreachable('应当 404');
    } catch (error) {
      expect((error as AppError).statusCode).toBe(404);
    }
  });
});
