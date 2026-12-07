import { describe, expect, it } from 'vitest';
import { formatCount, formatMoney } from '../src/shared/money';

describe('M2.1 展示格式', () => {
  it('token 使用逗号分隔', () => {
    expect(formatCount(1234567)).toBe('1,234,567');
    expect(formatCount(0)).toBe('0');
    expect(formatCount(null)).toBe('—');
  });

  it('金额一律标估算，未知不写 0', () => {
    expect(formatMoney(0.4321, 'CNY')).toBe('估算 ¥0.4321');
    expect(formatMoney(null, null)).toBe('消费未知');
    expect(formatMoney(undefined, 'USD')).toBe('消费未知');
  });
});
