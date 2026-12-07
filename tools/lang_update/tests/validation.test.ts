import { describe, expect, it } from 'vitest';
import { lintEntry, skippedValidation, computeValidationInputsHash } from '../src/server/domain/validation/engine';
import type { ValidationTerm } from '../src/server/domain/validation/types';
import type { Layer } from '../src/shared/domain';

const thresholds = { maxLengthRatio: 2, minLengthRatio: 0.2, maxChars: 200 };
const base = {
  entry: { key: 'k', en: 'Hello', zh: '你好', baselineZh: null },
  thresholds,
  glossaryHash: 'sha256:g',
  safeWordsHash: 'sha256:s',
};

function lint(value: string, en = 'Hello', terms: ValidationTerm[] = [], layer: Layer = 'main') {
  return lintEntry({
    ...base,
    entry: { key: 'k', en, zh: '你好', baselineZh: null },
    values: { main: layer === 'main' ? value : null, sfw: layer === 'sfw' ? value : null, sfc: layer === 'sfc' ? value : null },
    terms,
  });
}

const packedIce: ValidationTerm = {
  glossaryId: 'g1',
  en: 'Packed Ice',
  zhMeme: '商 品 冰',
  sfw: null,
  sfc: '安 全 冰',
  severity: 'error',
};

describe('校验：占位符', () => {
  it('保留 %s / %d / %% 的组合才算通过', () => {
    const ok = lint('你好 %s，你有 %d 个苹果（100%%）', 'Hello %s, you have %d apples (100%%)');
    expect(ok.status).toBe('ok');

    const missing = lint('你好，你有 %d 个苹果（100%%）', 'Hello %s, you have %d apples (100%%)');
    expect(missing.status).toBe('error');
    expect(missing.issues.some((issue) => issue.rule === 'placeholder')).toBe(true);
  });

  it('占位符顺序可以不同，但同一参数位置的类型不能变', () => {
    // 中英文语序不同：两个 %s 换序，或改用编号重排，都不应报错。
    const swappedSameType = lint('%2$s %1$s', '%s %s');
    expect(swappedSameType.status).toBe('ok');

    const numberedSwap = lint('%2$s hit %1$s', '%1$s hit %2$s');
    expect(numberedSwap.status).toBe('ok');

    // 无编号时换序会改变参数位置上的类型（%s 的位置变成 %d），仍然报错。
    const reorderedTypes = lint('%d 个苹果，%s', 'Hello %s, you have %d apples');
    expect(reorderedTypes.issues.some((issue) => issue.rule === 'placeholder')).toBe(true);
  });

  it('类型不一致（%s ↔ %d）→ error', () => {
    const wrongType = lint('你好 %d', 'Hello %s');
    expect(wrongType.issues.some((issue) => issue.rule === 'placeholder')).toBe(true);
  });
});

describe('校验：§ 格式码', () => {
  it('数量/顺序/码值必须完全一致', () => {
    expect(lint('§aHello §bWorld', '§aHello §bWorld').status).toBe('ok');
    const removed = lint('§aHello World', '§aHello §bWorld');
    expect(removed.status).toBe('error');
    expect(removed.issues.some((issue) => issue.rule === 'format_code')).toBe(true);
    const swapped = lint('§bHello §aWorld', '§aHello §bWorld');
    expect(swapped.issues.some((issue) => issue.rule === 'format_code')).toBe(true);
  });
});

describe('校验：换行与空白', () => {
  it('换行数量变化 → error；位置变化 → warn', () => {
    const missing = lint('ab', 'a\nb');
    expect(missing.status).toBe('error');
    const moved = lint('ab\n', 'a\nb');
    expect(moved.status).toBe('warn');
    expect(moved.issues.some((issue) => issue.rule === 'newline')).toBe(true);
  });

  it('首尾空格、NBSP、连续空格变化', () => {
    const leading = lint('你好', ' Hello');
    expect(leading.issues.some((issue) => issue.rule === 'whitespace')).toBe(true);
    const nbsp = lint('你\u00a0好', '你 好');
    expect(nbsp.issues.some((issue) => issue.rule === 'whitespace')).toBe(true);
    const doubleSpace = lint('你  好', '你 好');
    expect(doubleSpace.issues.some((issue) => issue.rule === 'whitespace' && issue.severity === 'info')).toBe(true);
  });

  it('CRLF 混入 → warn', () => {
    const crlf = lint('a\r\nb', 'a\nb');
    expect(crlf.issues.some((issue) => issue.rule === 'newline' && issue.severity === 'warn')).toBe(true);
  });
});

describe('校验：长度与空值', () => {
  it('长度比超出阈值 → warn；绝对长度上限 → warn', () => {
    const ratio = lint('这'.repeat(30), 'Hi');
    expect(ratio.issues.some((issue) => issue.rule === 'length')).toBe(true);
    const tooLong = lint('字'.repeat(201), 'x');
    expect(tooLong.issues.some((issue) => issue.rule === 'length' && issue.message.includes('绝对'))).toBe(true);
  });

  it('空串：英文非空 → error；英文本身为空 → 合法', () => {
    const empty = lint('', 'Hello');
    expect(empty.status).toBe('error');
    expect(empty.issues.some((issue) => issue.rule === 'empty')).toBe(true);

    const intentional = lint('', '');
    expect(intentional.status).toBe('ok');
    expect(intentional.issues.some((issue) => issue.rule === 'empty')).toBe(false);
  });
});

describe('校验：术语逐层', () => {
  it('主文件要求 zhMeme；sfw 无变体不要求；sfc 用 sfc ?? sfw', () => {
    const main = lint('普通译法', 'Packed Ice', [packedIce], 'main');
    expect(main.issues.some((issue) => issue.rule === 'term' && issue.glossaryId === 'g1')).toBe(true);
    expect(main.status).toBe('error');

    const sfw = lint('普通安全版', 'Packed Ice', [packedIce], 'sfw');
    expect(sfw.issues.some((issue) => issue.rule === 'term')).toBe(false);

    const sfcMissing = lint('普通安全版', 'Packed Ice', [packedIce], 'sfc');
    expect(sfcMissing.issues.some((issue) => issue.rule === 'term')).toBe(true);

    const ok = lint('商 品 冰砖', 'Packed Ice Bricks', [packedIce], 'main');
    expect(ok.status).toBe('ok');
  });

  it('术语缺失层变体时跳过该术语，但仍检查其他术语', () => {
    const second: ValidationTerm = { ...packedIce, glossaryId: 'g2', en: 'Bricks', zhMeme: '砖砖', sfw: '砖砖安全', sfc: null };
    const result = lint('砖砖', 'Packed Ice Bricks', [packedIce, second], 'sfw');
    // sfw 层：packedIce 缺 sfw（跳过），second 期望“砖砖安全” → 违约
    expect(result.issues.some((issue) => issue.rule === 'term' && issue.glossaryId === 'g2')).toBe(true);
    expect(result.issues.some((issue) => issue.rule === 'term' && issue.glossaryId === 'g1')).toBe(false);
  });
});

describe('校验：聚合与哈希', () => {
  it('最高严重度聚合；skip → skipped', () => {
    const both = lint('', 'Hello %s');
    expect(both.status).toBe('error');
    const skip = skippedValidation({
      value: null,
      values: { main: null, sfw: null, sfc: null },
      thresholds,
      glossaryHash: 'sha256:g',
      safeWordsHash: 'sha256:s',
    });
    expect(skip.status).toBe('skipped');
  });

  it('阈值 / 安全词 / 术语变化会让 inputs_hash 失效', () => {
    const one = computeValidationInputsHash({
      values: { main: '你好', sfw: null, sfc: null },
      thresholds,
      glossaryHash: 'sha256:g',
      safeWordsHash: 'sha256:s',
    });
    const two = computeValidationInputsHash({
      values: { main: '你好', sfw: null, sfc: null },
      thresholds: { ...thresholds, maxChars: 100 },
      glossaryHash: 'sha256:g',
      safeWordsHash: 'sha256:s',
    });
    const three = computeValidationInputsHash({
      values: { main: '你好', sfw: null, sfc: null },
      thresholds,
      glossaryHash: 'sha256:g',
      safeWordsHash: 'sha256:other',
    });
    expect(one).not.toBe(two);
    expect(one).not.toBe(three);
  });
});
