export type PageItem = number | 'left-gap' | 'right-gap';

/**
 * 搜索式页码：总是给出 1、2、当前页 ±1、n-1、n；
 * 超过 7 页时用省略号折叠中间段，页数少时直接全列。
 */
export function pageItems(current: number, total: number): PageItem[] {
  if (total <= 0) return [];
  const safeTotal = Math.floor(total);
  const page = Math.min(Math.max(1, Math.floor(current)), safeTotal);
  if (safeTotal <= 7) {
    return Array.from({ length: safeTotal }, (_, index) => index + 1);
  }

  const pages = [...new Set([1, 2, page - 1, page, page + 1, safeTotal - 1, safeTotal])]
    .filter((value) => value >= 1 && value <= safeTotal)
    .sort((a, b) => a - b);

  const items: PageItem[] = [];
  for (let index = 0; index < pages.length; index += 1) {
    const value = pages[index]!;
    const previous = pages[index - 1];
    if (previous !== undefined && value - previous > 1) {
      items.push(value <= page ? 'left-gap' : 'right-gap');
    }
    items.push(value);
  }
  return items;
}
