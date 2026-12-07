import type { LlmBatchInput } from './provider';

export const DEFAULT_PROMPT_VERSION = 'memify-v1';

export const OUTPUT_SCHEMA_NAME = 'm2_batch';

/** Responses / Chat Completions 两套 API 共用的 strict JSON Schema。 */
export function buildOutputSchema(): Record<string, unknown> {
  const stringOrNull = { type: ['string', 'null'] };
  const numberOrNull = { type: ['number', 'null'] };
  return {
    type: 'object',
    additionalProperties: false,
    required: ['suggestions'],
    properties: {
      suggestions: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['key', 'verdict', 'value', 'evidenceKeys', 'confidence', 'risks'],
          properties: {
            key: { type: 'string' },
            verdict: { type: 'string', enum: ['KEEP', 'MODIFY', 'REVIEW', 'SKIP'] },
            value: stringOrNull,
            evidenceKeys: { type: 'array', items: { type: 'string' } },
            confidence: numberOrNull,
            risks: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    },
  };
}

/** 退回 json_object / 无格式时，结构必须写进提示词；json_schema 时只说“按 schema 输出”。 */
const STRUCTURE_HINT = `严格输出一个 JSON 对象，形状如下（不要输出代码围栏、解释或多余文本）：
{"suggestions":[{"key":"条目 key","verdict":"KEEP|MODIFY|REVIEW|SKIP","value":"改写值或 null","evidenceKeys":["引用旁证 key"],"confidence":0.0,"risks":["placeholder|format|term|uncertain|no_evidence"]}]}
覆盖本批每一个条目，key 必须逐字一致；KEEP/SKIP 的 value 必须为 null；MODIFY 必须给非空 value 且至少引用一条给定的旁证 key。`;

export interface PromptMessages {
  system: string;
  user: string;
}

export function buildMessages(
  input: LlmBatchInput,
  options: { schemaStrict: boolean },
): PromptMessages {
  const system = [
    '你是《mcwzh-meme-resourcepack》的梗体中文翻译顾问。这个资源包把 Minecraft 官方简体中文改写为梗体中文：保留梗与幽默，但绝不破坏游戏功能。',
    '死规矩（任何情况下不得违反）：',
    '1. 保留原文中的占位符：%s、%d、%1$s、%% 的数量与类型必须与英文一致；可以按中文语序移动占位符，但不能改变对应参数的类型（必要时用 %1$s 这类编号重排）。',
    '2. 保留原文中的 § 格式码序列（数量、顺序、码值完全一致）。',
    '3. 保留换行数量与首尾空格。',
    '4. 英文命中已批准术语时，译文必须包含该术语的 zhMeme 译法；不得自创术语译法。',
    '5. 只输出 JSON；不要输出解释、代码围栏或多余文本。',
    '四种结论：',
    '- KEEP：官方中文可直接使用（官方中文缺失时，若英文本身无需改写也用 KEEP）。',
    '- MODIFY：需要改写，必须给出真实旁证 key（只能引用本批提供的 evidence 列表里的 key），value 为非空字符串。',
    '- REVIEW：拿不准，留给人工判断。',
    '- SKIP：纯技术性/不宜梗化的键。',
    options.schemaStrict
      ? '严格按本次请求提供的 JSON schema 输出。'
      : STRUCTURE_HINT,
  ].join('\n');

  const payload = {
    batchId: input.batchId,
    promptVersion: input.promptVersion,
    glossaryHash: input.glossaryHash,
    terms: input.terms.map((term) => ({
      en: term.en,
      zhCn: term.zhCn,
      zhMeme: term.zhMeme,
      sfw: term.sfw,
      sfc: term.sfc,
      severity: term.severity,
    })),
    entries: input.entries.map((entry) => ({
      key: entry.key,
      en: entry.en,
      zh: entry.zh,
      main: entry.main,
      termHits: entry.termHits,
      evidence: entry.evidence,
    })),
  };

  return { system, user: JSON.stringify(payload) };
}

export function userPromptChars(input: LlmBatchInput): number {
  return JSON.stringify({
    batchId: input.batchId,
    promptVersion: input.promptVersion,
    glossaryHash: input.glossaryHash,
    terms: input.terms,
    entries: input.entries,
  }).length;
}
