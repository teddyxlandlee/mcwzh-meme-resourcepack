import { afterEach, describe, expect, it } from 'vitest';
import type { TestContext } from './helpers';
import { createDiffedRun, createTestContext, makeServices } from './helpers';
import type { AppServices } from '../src/server/services';
import {
  computeApplyTerm,
  decide,
  listDecisionRevisions,
  rework,
  type DecisionDeps,
} from '../src/server/domain/review/decisions';
import { bulkAcceptKeep, bulkUndo } from '../src/server/domain/review/bulk';

const contexts: TestContext[] = [];

async function setup(withGlossary = false): Promise<{
  context: TestContext;
  services: AppServices;
  deps: DecisionDeps;
  runId: string;
}> {
  const context = createTestContext();
  contexts.push(context);
  const services = makeServices(context);
  if (withGlossary) {
    const created = services.glossary.create(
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
    services.glossary.approve(created.entry.id, { expectedRevision: 1 }, 'tester');
  }
  const runId = await createDiffedRun(services);
  const deps: DecisionDeps = { db: context.db, config: context.config, glossary: services.glossary };
  return { context, services, deps, runId };
}

afterEach(() => {
  while (contexts.length > 0) contexts.pop()?.cleanup();
});

describe('人工裁决', () => {
  it('keep 解析官方 zh ?? en；modify 必须非空；skip 清空最终值', async () => {
    const { deps, runId } = await setup();

    const keep = decide(deps, {
      runId,
      key: 'block.minecraft.packed_ice_bricks',
      verdict: 'keep',
      actor: 'tester',
    });
    expect(keep.finalValue).toBe('浮冰砖');

    const enOnly = decide(deps, {
      runId,
      key: 'en.only.key',
      verdict: 'keep',
      actor: 'tester',
    });
    expect(enOnly.finalValue).toBe('English Only');

    expect(() =>
      decide(deps, {
        runId,
        key: 'block.minecraft.chiseled_packed_ice',
        verdict: 'modify',
        value: '   ',
        actor: 'tester',
      }),
    ).toThrowError(/modify 必须带非空 value/);

    const modify = decide(deps, {
      runId,
      key: 'block.minecraft.chiseled_packed_ice',
      verdict: 'modify',
      value: '苹果（测试）',
      note: '手工改写',
      actor: 'tester',
    });
    expect(modify.finalValue).toBe('苹果（测试）');
    expect(modify.revision).toBe(1);

    const skip = decide(deps, {
      runId,
      key: 'en.only.key',
      verdict: 'skip',
      actor: 'tester',
    });
    expect(skip.finalValue).toBeNull();
    const validation = deps.db.get<{ status: string; value: string | null }>(
      'SELECT status, value FROM entry_validations WHERE run_id = ? AND key = ?',
      [runId, 'en.only.key'],
    );
    expect(validation?.status).toBe('skipped');
    expect(validation?.value).toBeNull();
  });

  it('单键覆盖层：sfw/sfc 随裁决保存、去空白，skip 清空', async () => {
    const { deps, runId } = await setup();
    const decided = decide(deps, {
      runId,
      key: 'block.minecraft.chiseled_packed_ice',
      verdict: 'modify',
      value: '姜丝：你跑不过我你信吗',
      sfwValue: '  姜丝：转变为冻尸  ',
      sfcValue: '姜丝：安全版',
      actor: 'tester',
    });
    expect(decided.finalValue).toBe('姜丝：你跑不过我你信吗');
    expect(decided.sfwValue).toBe('姜丝：转变为冻尸');
    expect(decided.sfcValue).toBe('姜丝：安全版');

    const stored = deps.db.get<{ sfw_value: string | null; sfc_value: string | null }>(
      'SELECT sfw_value, sfc_value FROM review_decisions WHERE run_id = ? AND key = ?',
      [runId, 'block.minecraft.chiseled_packed_ice'],
    );
    expect(stored?.sfw_value).toBe('姜丝：转变为冻尸');
    expect(stored?.sfc_value).toBe('姜丝：安全版');

    const revisions = listDecisionRevisions(deps.db, runId, 'block.minecraft.chiseled_packed_ice', 10);
    expect(revisions[0]?.after?.sfwValue).toBe('姜丝：转变为冻尸');
    expect(revisions[0]?.after?.sfcValue).toBe('姜丝：安全版');

    const skip = decide(deps, {
      runId,
      key: 'block.minecraft.chiseled_packed_ice',
      verdict: 'skip',
      actor: 'tester',
    });
    expect(skip.sfwValue).toBeNull();
    expect(skip.sfcValue).toBeNull();
    const cleared = deps.db.get<{ sfw_value: string | null; sfc_value: string | null }>(
      'SELECT sfw_value, sfc_value FROM review_decisions WHERE run_id = ? AND key = ?',
      [runId, 'block.minecraft.chiseled_packed_ice'],
    );
    expect(cleared?.sfw_value).toBeNull();
    expect(cleared?.sfc_value).toBeNull();
  });

  it('更新裁决要求 expectedRevision 匹配；打回删除裁决与校验并留修订史', async () => {
    const { deps, runId } = await setup();
    decide(deps, { runId, key: 'block.minecraft.chiseled_packed_ice', verdict: 'keep', actor: 'tester' });

    expect(() =>
      decide(deps, {
        runId,
        key: 'block.minecraft.chiseled_packed_ice',
        verdict: 'modify',
        value: '新值',
        actor: 'tester',
        expectedRevision: 9,
      }),
    ).toThrowError(/裁决已被其他人修改/);

    const updated = decide(deps, {
      runId,
      key: 'block.minecraft.chiseled_packed_ice',
      verdict: 'modify',
      value: '新值',
      actor: 'tester',
      expectedRevision: 1,
    });
    expect(updated.revision).toBe(2);

    const removed = rework(deps, { runId, key: 'block.minecraft.chiseled_packed_ice', actor: 'tester', note: '重来' });
    expect(removed.removed).toBe(true);
    expect(deps.db.get('SELECT 1 FROM review_decisions WHERE run_id = ? AND key = ?', [runId, 'block.minecraft.chiseled_packed_ice'])).toBeUndefined();
    expect(deps.db.get('SELECT 1 FROM entry_validations WHERE run_id = ? AND key = ?', [runId, 'block.minecraft.chiseled_packed_ice'])).toBeUndefined();

    const revisions = listDecisionRevisions(deps.db, runId, 'block.minecraft.chiseled_packed_ice', 10);
    expect(revisions.map((revision) => revision.action)).toEqual(['reworked', 'decided', 'decided']);
    expect(revisions[0]!.before?.verdict).toBe('modify');
    expect(revisions[0]!.note).toBe('重来');
  });

  it('套用术语把“浮冰”替换成“商 品 冰”（Packed Ice 场景）', async () => {
    const { deps, runId } = await setup(true);
    const result = computeApplyTerm(deps, {
      runId,
      key: 'block.minecraft.packed_ice_bricks',
    });
    expect(result.value).toBe('商 品 冰砖');
    expect(result.replacements).toHaveLength(1);
    expect(result.replacements[0]).toMatchObject({ from: '浮冰', to: '商 品 冰' });

    const decided = decide(deps, {
      runId,
      key: 'block.minecraft.packed_ice_bricks',
      verdict: 'modify',
      value: result.value,
      actor: 'tester',
    });
    expect(decided.finalValue).toBe('商 品 冰砖');
    const validation = deps.db.get<{ status: string }>(
      'SELECT status FROM entry_validations WHERE run_id = ? AND key = ?',
      [runId, 'block.minecraft.packed_ice_bricks'],
    );
    expect(validation?.status).toBe('ok');
  });

  it('裁决修订史保留 before / after / 候选快照', async () => {
    const { context, deps, runId } = await setup();
    context.db.run(
      `INSERT INTO candidates (
         run_id, key, verdict, value, evidence_json, confidence, risks_json,
         batch_id, model, prompt_version, cached, created_at
       ) VALUES (?, ?, 'MODIFY', '苹果（AI）', '["block.minecraft.chiseled_packed_ice"]', 0.8, '[]', NULL, 'm', 'memify-v1', 0, ?)`,
      [runId, 'block.minecraft.chiseled_packed_ice', new Date().toISOString()],
    );
    decide(deps, { runId, key: 'block.minecraft.chiseled_packed_ice', verdict: 'keep', actor: 'tester' });
    decide(deps, { runId, key: 'block.minecraft.chiseled_packed_ice', verdict: 'modify', value: '苹果（人）', actor: 'tester' });

    const revisions = listDecisionRevisions(context.db, runId, 'block.minecraft.chiseled_packed_ice', 10);
    expect(revisions[0]!.before?.verdict).toBe('keep');
    expect(revisions[0]!.after?.verdict).toBe('modify');
    expect(revisions[0]!.candidate?.value).toBe('苹果（AI）');
    expect(revisions[0]!.candidate?.evidenceKeys).toEqual(['block.minecraft.chiseled_packed_ice']);
    expect(revisions[0]!.evidenceKeys).toEqual(['block.minecraft.chiseled_packed_ice']);
  });
});

describe('批量接受 KEEP', () => {
  it('只接受 KEEP 且通过护栏的行；重复执行幂等；可整批撤回', async () => {
    const { context, deps, runId } = await setup();
    const now = new Date().toISOString();
    for (const key of ['block.minecraft.chiseled_packed_ice', 'block.minecraft.packed_ice_bricks', 'en.only.key']) {
      context.db.run(
        `INSERT INTO candidates (
           run_id, key, verdict, value, evidence_json, confidence, risks_json,
           batch_id, model, prompt_version, cached, created_at
         ) VALUES (?, ?, 'KEEP', NULL, '[]', 0.9, '[]', NULL, 'm', 'memify-v1', 0, ?)`,
        [runId, key, now],
      );
    }
    // 已裁决的行必须跳过。
    decide(deps, { runId, key: 'block.minecraft.chiseled_packed_ice', verdict: 'skip', actor: 'tester' });

    const first = bulkAcceptKeep(deps, {
      runId,
      filter: { sort: 'category' },
      maxCount: 200,
      note: '批量测试',
      actor: 'tester',
    });
    expect(first.accepted).toBe(2);
    expect(first.skipped.some((row) => row.key === 'block.minecraft.chiseled_packed_ice' && row.reason === 'decided')).toBe(true);
    const accepted = context.db.get<{ verdict: string; final_value: string; batch_id: string }>(
      'SELECT verdict, final_value, batch_id FROM review_decisions WHERE run_id = ? AND key = ?',
      [runId, 'block.minecraft.packed_ice_bricks'],
    );
    expect(accepted?.verdict).toBe('keep');
    expect(accepted?.final_value).toBe('浮冰砖');
    expect(accepted?.batch_id).toBe(first.batchId);

    const again = bulkAcceptKeep(deps, {
      runId,
      filter: { sort: 'category' },
      maxCount: 200,
      note: null,
      actor: 'tester',
    });
    expect(again.accepted).toBe(0);

    const undone = bulkUndo(deps, { runId, batchId: first.batchId, actor: 'tester' });
    expect(undone.removed).toBe(2);
    expect(() => bulkUndo(deps, { runId, batchId: first.batchId, actor: 'tester' })).toThrowError(
      /已经撤回过了/,
    );
  });

  it('纯人工模式（整轮没有候选）允许按“跟官方”接受未裁决行；已有覆盖值的键被护栏跳过', async () => {
    const context = createTestContext({ sfw: { 'block.minecraft.packed_ice_bricks': '浮冰砖（安全）' } });
    contexts.push(context);
    const services = makeServices(context);
    const runId = await createDiffedRun(services);
    const deps: DecisionDeps = { db: context.db, config: context.config, glossary: services.glossary };

    const result = bulkAcceptKeep(deps, {
      runId,
      filter: { sort: 'category' },
      maxCount: 200,
      note: null,
      actor: 'tester',
    });
    expect(result.accepted).toBe(2);
    const decisions = context.db.all<{ verdict: string }>(
      'SELECT verdict FROM review_decisions WHERE run_id = ?',
      [runId],
    );
    expect(decisions.every((row) => row.verdict === 'keep')).toBe(true);
    expect(
      result.skipped.some(
        (row) => row.key === 'block.minecraft.packed_ice_bricks' && row.reason === 'overlay_exists',
      ),
    ).toBe(true);
  });
});
