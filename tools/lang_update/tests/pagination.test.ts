import { describe, expect, it } from 'vitest';
import { pageItems } from '../src/web/lib/pagination';

describe('搜索式页码', () => {
  it('页数少时全部列出', () => {
    expect(pageItems(3, 5)).toEqual([1, 2, 3, 4, 5]);
    expect(pageItems(1, 1)).toEqual([1]);
    expect(pageItems(99, 7)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('中间页列出 1/2/前后一页/n-1/n 并用省略号折叠', () => {
    expect(pageItems(10, 20)).toEqual([1, 2, 'left-gap', 9, 10, 11, 'right-gap', 19, 20]);
  });

  it('靠近首页/末页时只保留需要的省略号', () => {
    expect(pageItems(1, 20)).toEqual([1, 2, 'right-gap', 19, 20]);
    expect(pageItems(20, 20)).toEqual([1, 2, 'left-gap', 19, 20]);
    expect(pageItems(3, 20)).toEqual([1, 2, 3, 4, 'right-gap', 19, 20]);
  });

  it('当前页越界时夹到合法范围', () => {
    expect(pageItems(-5, 20)).toEqual([1, 2, 'right-gap', 19, 20]);
    expect(pageItems(999, 20)).toEqual([1, 2, 'left-gap', 19, 20]);
  });
});
