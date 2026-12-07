import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext, writeSafeWords, type TestContext } from './helpers';
import {
  applySafeWords,
  createSafeWord,
  deleteSafeWord,
  listSafeWordOrderRevisions,
  listSafeWordRevisions,
  listSafeWords,
  loadSafeWords,
  reorderSafeWords,
  setSafeWordsOrderMode,
  updateSafeWord,
  type SafeWordMutationDeps,
} from '../src/server/domain/safe-words/service';

const contexts: TestContext[] = [];

afterEach(() => {
  while (contexts.length > 0) contexts.pop()?.cleanup();
});

function setup(): { context: TestContext; deps: SafeWordMutationDeps; path: string } {
  const context = createTestContext();
  contexts.push(context);
  const path = writeSafeWords(context, []);
  return { context, deps: { db: context.db, config: context.config }, path };
}

describe('安全词编辑与追溯', () => {
  it('新增写入文件、按长词优先排序并记录 revision', () => {
    const { context, deps, path } = setup();
    createSafeWord(deps, { from: '死', sfc: '失败' }, 'tester');
    const revision = createSafeWord(deps, { from: '啊我死了', sfc: '失败了', note: '优先长词' }, 'tester');

    expect(revision.action).toBe('create');
    expect(revision.after).toEqual({ from: '啊我死了', sfw: null, sfc: '失败了' });
    expect(revision.note).toBe('优先长词');

    const list = listSafeWords(context.config, context.db);
    expect(list.replacements.map((word) => word.from)).toEqual(['啊我死了', '死']);

    const file = JSON.parse(readFileSync(path, 'utf8')) as {
      replacements: Array<{ from: string; to: { sfw: string | null; sfc: string | null } }>;
    };
    expect(file.replacements[0]?.from).toBe('啊我死了');

    const applied = applySafeWords('啊我死了', 'sfc', loadSafeWords(context.config, context.db).replacements);
    expect(applied.value).toBe('失败了');
  });

  it('修改可重命名，历史保留旧名与新名', () => {
    const { context, deps } = setup();
    createSafeWord(deps, { from: '死', sfw: '失败', sfc: '失败' }, 'tester');
    const updated = updateSafeWord(
      deps,
      { originalFrom: '死', from: '死亡', sfw: '结束', sfc: '结束' },
      'tester',
    );
    expect(updated.action).toBe('update');
    expect(updated.before?.from).toBe('死');
    expect(updated.after?.from).toBe('死亡');

    const list = listSafeWords(context.config, context.db);
    expect(list.replacements).toEqual([{ from: '死亡', sfw: '结束', sfc: '结束' }]);

    const history = listSafeWordRevisions(context.db, { from: '死亡', limit: 10 });
    expect(history.map((item) => item.action)).toEqual(['update', 'create']);
    expect(history[0]?.from).toBe('死');
    expect(history[0]?.to).toBe('死亡');
  });

  it('自动默认长词优先；切手动后可重排，切回自动恢复', () => {
    const { context, deps } = setup();
    createSafeWord(deps, { from: '死', sfc: '失败' }, 'tester');
    createSafeWord(deps, { from: '啊我死了', sfc: '失败了' }, 'tester');

    let bundle = loadSafeWords(context.config, context.db);
    expect(bundle.orderMode).toBe('auto');
    expect(bundle.replacements.map((word) => word.from)).toEqual(['啊我死了', '死']);
    expect(applySafeWords('啊我死了', 'sfc', bundle.replacements).value).toBe('失败了');

    setSafeWordsOrderMode(deps, { orderMode: 'manual' }, 'tester');
    reorderSafeWords(deps, { froms: ['死', '啊我死了'] }, 'tester');
    bundle = loadSafeWords(context.config, context.db);
    expect(bundle.orderMode).toBe('manual');
    expect(bundle.replacements.map((word) => word.from)).toEqual(['死', '啊我死了']);
    expect(applySafeWords('啊我死了', 'sfc', bundle.replacements).value).toBe('啊我失败了');

    setSafeWordsOrderMode(deps, { orderMode: 'auto' }, 'tester');
    bundle = loadSafeWords(context.config, context.db);
    expect(bundle.orderMode).toBe('auto');
    expect(bundle.replacements.map((word) => word.from)).toEqual(['啊我死了', '死']);
    expect(applySafeWords('啊我死了', 'sfc', bundle.replacements).value).toBe('失败了');

    const orders = listSafeWordOrderRevisions(context.db, 10);
    expect(orders.map((item) => item.mode)).toEqual(['auto', 'manual', 'manual']);
    expect(orders[0]?.beforeMode).toBe('manual');
  });

  it('顺序清单必须与当前安全词一一对应', () => {
    const { deps } = setup();
    createSafeWord(deps, { from: '死', sfc: '失败' }, 'tester');
    expect(() =>
      reorderSafeWords(deps, { froms: ['死'] }, 'tester'),
    ).toThrowError(/先切换到手动排序/);

    setSafeWordsOrderMode(deps, { orderMode: 'manual' }, 'tester');
    expect(() => reorderSafeWords(deps, { froms: [] }, 'tester')).toThrowError(
      /一一对应|全部/,
    );
  });

  it('空串目标表示删除原文，null 表示该层不替换', () => {
    const { context, deps, path } = setup();
    createSafeWord(deps, { from: '♂', sfw: '', sfc: '' }, 'tester');
    let bundle = loadSafeWords(context.config, context.db);
    expect(bundle.replacements[0]?.to).toEqual({ sfw: '', sfc: '' });
    expect(applySafeWords('♂', 'sfw', bundle.replacements).value).toBe('');
    expect(applySafeWords('x♂y', 'sfc', bundle.replacements).value).toBe('xy');

    const file = JSON.parse(readFileSync(path, 'utf8')) as {
      replacements: Array<{ from: string; to: { sfw: string | null; sfc: string | null } }>;
    };
    expect(file.replacements[0]?.to.sfw).toBe('');
    expect(file.replacements[0]?.to.sfc).toBe('');

    createSafeWord(deps, { from: '死', sfw: null, sfc: '' }, 'tester');
    bundle = loadSafeWords(context.config, context.db);
    expect(applySafeWords('死', 'sfw', bundle.replacements).value).toBe('死');
    expect(applySafeWords('死', 'sfc', bundle.replacements).value).toBe('');
  });

  it('重复/空目标被拒绝，删除也记历史', () => {
    const { context, deps } = setup();
    expect(() => createSafeWord(deps, { from: '死', sfw: null, sfc: null }, 'tester')).toThrowError(
      /至少需要 sfw 或 sfc/,
    );
    createSafeWord(deps, { from: '死', sfc: '失败' }, 'tester');
    expect(() => createSafeWord(deps, { from: '死', sfc: '失败' }, 'tester')).toThrowError(
      /已存在/,
    );

    const removed = deleteSafeWord(deps, { from: '死', note: '清理' }, 'tester');
    expect(removed.action).toBe('delete');
    expect(removed.after).toBeNull();
    expect(listSafeWords(context.config, context.db).replacements).toEqual([]);
    const history = listSafeWordRevisions(context.db, { limit: 10 });
    expect(history[0]?.action).toBe('delete');
    expect(history[0]?.before?.from).toBe('死');
  });
});
