import { writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext, type TestContext } from './helpers';
import { GlossaryService } from '../src/server/domain/glossary/service';
import { MatcherRegistry } from '../src/server/domain/glossary/matcher';
import { AppError } from '../src/server/lib/http';
import {
  emptyApprovedHash,
  serializeSnapshot,
} from '../src/server/domain/glossary/snapshot';
import { openDatabase } from '../src/server/db/database';
import { migrate } from '../src/server/db/migrate';
import { mkdirSync } from 'node:fs';

let ctx: TestContext | null = null;
let extraContexts: TestContext[] = [];

afterEach(() => {
  ctx?.cleanup();
  ctx = null;
  for (const extra of extraContexts) extra.cleanup();
  extraContexts = [];
});

function setup(): { ctx: TestContext; service: GlossaryService; registry: MatcherRegistry } {
  ctx = createTestContext();
  const registry = new MatcherRegistry();
  const service = new GlossaryService(ctx.db, ctx.config, registry);
  return { ctx, service, registry };
}

function packedIce() {
  return {
    en: 'Packed Ice',
    aliases: ['Packed Ice Block'],
    zhCn: '浮冰',
    zhMeme: '商 品 冰',
    sfw: null,
    sfc: null,
    notes: '复合词写作 商 品 冰砖',
    severity: 'error' as const,
    matchMode: 'exact',
  };
}

describe('术语表服务', () => {
  it('新建强制 draft，且不影响 approved_hash', () => {
    const { service } = setup();
    const result = service.create(packedIce(), 'tester');
    expect(result.entry.status).toBe('draft');
    expect(result.entry.revision).toBe(1);
    expect(result.glossary.revision).toBe(1);
    expect(result.glossary.approvedHash).toBe(emptyApprovedHash());
  });

  it('批准后 approved_hash 变化；重复批准幂等', () => {
    const { service } = setup();
    const created = service.create(packedIce(), 'tester');
    const approved = service.approve(created.entry.id, { expectedRevision: 1 }, 'tester');
    expect(approved.entry.status).toBe('approved');
    expect(approved.entry.approvedBy).toBe('tester');
    expect(approved.glossary.approvedHash).not.toBe(emptyApprovedHash());

    const again = service.approve(created.entry.id, { expectedRevision: 1 }, 'tester');
    expect(again.entry.revision).toBe(approved.entry.revision);
    expect(again.glossary.revision).toBe(approved.glossary.revision);
  });

  it('编辑已批准术语改变 hash；编辑草案不改变', () => {
    const { service } = setup();
    const created = service.create(packedIce(), 'tester');
    const approved = service.approve(created.entry.id, { expectedRevision: 1 }, 'tester');
    const hashApproved = approved.glossary.approvedHash;

    const edited = service.update(
      created.entry.id,
      { zhMeme: '商 品 冰砖', expectedRevision: approved.entry.revision },
      'tester',
    );
    expect(edited.entry.status).toBe('approved');
    expect(edited.glossary.approvedHash).not.toBe(hashApproved);

    const draft = service.create({ ...packedIce(), en: 'Blue Ice', aliases: [] }, 'tester');
    const hashBefore = service.getMeta().approvedHash;
    service.update(draft.entry.id, { zhMeme: '蓝 冰', expectedRevision: draft.entry.revision }, 'tester');
    expect(service.getMeta().approvedHash).toBe(hashBefore);
  });

  it('乐观锁冲突返回 409 REVISION_CONFLICT', () => {
    const { service } = setup();
    const created = service.create(packedIce(), 'tester');
    expect(() =>
      service.update(created.entry.id, { zhMeme: '别的', expectedRevision: 99 }, 'tester'),
    ).toThrowError(/刷新/);
    try {
      service.update(created.entry.id, { zhMeme: '别的', expectedRevision: 99 }, 'tester');
    } catch (error) {
      const appError = error as AppError;
      expect(appError.statusCode).toBe(409);
      expect(appError.code).toBe('REVISION_CONFLICT');
      expect(appError.details?.currentRevision).toBe(1);
    }
  });

  it('英文 / 别名冲突返回 409 GLOSSARY_CONFLICT', () => {
    const { service } = setup();
    service.create(packedIce(), 'tester');

    try {
      service.create({ ...packedIce(), aliases: [] }, 'tester');
      expect.unreachable('应当冲突');
    } catch (error) {
      expect((error as AppError).code).toBe('GLOSSARY_CONFLICT');
    }

    try {
      service.create(
        { ...packedIce(), en: 'Chiseled Packed Ice', aliases: ['Packed Ice'] },
        'tester',
      );
      expect.unreachable('别名应当冲突');
    } catch (error) {
      expect((error as AppError).code).toBe('GLOSSARY_CONFLICT');
      expect((error as AppError).details?.field).toBe('aliases');
    }
  });

  it('未注册的匹配模式返回 422', () => {
    const { service } = setup();
    try {
      service.create({ ...packedIce(), matchMode: 'regex' }, 'tester');
      expect.unreachable('应当拒绝');
    } catch (error) {
      const appError = error as AppError;
      expect(appError.statusCode).toBe(422);
      expect(appError.code).toBe('UNKNOWN_MATCH_MODE');
    }
  });

  it('批准 / 弃用 / 删除规则与修订史', () => {
    const { service } = setup();
    const created = service.create(packedIce(), 'tester');
    const approved = service.approve(created.entry.id, { expectedRevision: 1 }, 'tester');

    try {
      service.remove(created.entry.id, 'tester');
      expect.unreachable('已批准术语不能直接删除');
    } catch (error) {
      expect((error as AppError).code).toBe('APPROVED_MUST_DEPRECATE');
    }

    const deprecated = service.deprecate(
      created.entry.id,
      { expectedRevision: approved.entry.revision },
      'tester',
    );
    expect(deprecated.entry.status).toBe('deprecated');
    expect(deprecated.glossary.approvedHash).toBe(emptyApprovedHash());

    const removed = service.remove(created.entry.id, 'tester');
    expect(removed.id).toBe(created.entry.id);

    const revisions = service.revisions(created.entry.id);
    expect(revisions.map((revision) => revision.action)).toEqual([
      'deleted',
      'deprecated',
      'approved',
      'created',
    ]);
  });

  it('列出时按状态筛选，并包含别名', () => {
    const { service } = setup();
    const created = service.create(packedIce(), 'tester');
    service.create({ ...packedIce(), en: 'Blue Ice', aliases: [] }, 'tester');

    const active = service.list({ status: 'active', page: 1, pageSize: 50 });
    expect(active.total).toBe(2);
    expect(active.items.find((entry) => entry.id === created.entry.id)?.aliases).toEqual([
      'Packed Ice Block',
    ]);

    const drafts = service.list({ status: 'draft', page: 1, pageSize: 50 });
    expect(drafts.total).toBe(2);
    const approved = service.list({ status: 'approved', page: 1, pageSize: 50 });
    expect(approved.total).toBe(0);
  });

  it('glossary.json 导出后，空库首启导入保留状态', () => {
    const { ctx: firstCtx, service } = setup();
    const created = service.create(packedIce(), 'tester');
    service.approve(created.entry.id, { expectedRevision: 1 }, 'tester');
    const snapshot = service.exportSnapshot();

    const secondCtx = createTestContext();
    extraContexts.push(secondCtx);
    mkdirSync(dirname(secondCtx.config.glossaryFile), { recursive: true });
    writeFileSync(secondCtx.config.glossaryFile, serializeSnapshot(snapshot));

    const db2 = openDatabase(secondCtx.config.dbPath.replace('test.sqlite', 'second.sqlite'));
    migrate(db2);
    const service2 = new GlossaryService(db2, secondCtx.config, new MatcherRegistry());
    expect(service2.syncSnapshotOnStartup()).toBe(true);
    const imported = service2.list({ status: 'all', page: 1, pageSize: 50 });
    expect(imported.total).toBe(1);
    expect(imported.items[0]?.status).toBe('approved');
    expect(imported.items[0]?.approvedBy).toBe('tester');
    expect(service2.getMeta().approvedHash).toBe(snapshot.approvedHash);
    db2.close();

    // 第一次上下文仍可用（避免 lint 报未使用）
    expect(firstCtx.config.glossaryFile.length).toBeGreaterThan(0);
  });
});
