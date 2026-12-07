import { describe, expect, it } from 'vitest';
import {
  autoPriceFor,
  isOfficialDeepSeekEndpoint,
  isPeakTime,
} from '../src/server/domain/llm/pricing';

describe('M2.1 官方端点计价', () => {
  it('只认 https://api.deepseek.com 与 /v1', () => {
    expect(isOfficialDeepSeekEndpoint('https://api.deepseek.com')).toBe(true);
    expect(isOfficialDeepSeekEndpoint('https://api.deepseek.com/')).toBe(true);
    expect(isOfficialDeepSeekEndpoint('https://api.deepseek.com/v1')).toBe(true);
    expect(isOfficialDeepSeekEndpoint('https://api.deepseek.com/v1/')).toBe(true);
    expect(isOfficialDeepSeekEndpoint('http://api.deepseek.com/v1')).toBe(false);
    expect(isOfficialDeepSeekEndpoint('https://proxy.example.com/v1')).toBe(false);
    expect(isOfficialDeepSeekEndpoint('https://api.deepseek.com/beta')).toBe(false);
  });

  it('非官方端点即使模型同名也不自动计价', () => {
    expect(autoPriceFor('deepseek-flash', new Date('2026-12-07T03:00:00Z'), 'https://api.deepseek.com/v1')).not.toBeNull();
    expect(autoPriceFor('deepseek-flash', new Date('2026-12-07T03:00:00Z'), 'https://proxy.example.com/v1')).toBeNull();
    expect(autoPriceFor('deepseek/deepseek-flash', new Date('2026-12-07T03:00:00Z'), 'https://api.deepseek.com/v1')).toBeNull();
  });

  it('峰谷时间按北京时间工作日近似', () => {
    expect(isPeakTime(new Date('2026-12-07T02:00:00Z'))).toBe(true);
    expect(isPeakTime(new Date('2026-12-07T04:00:00Z'))).toBe(false);
    expect(isPeakTime(new Date('2026-12-05T02:00:00Z'))).toBe(false);
  });
});
