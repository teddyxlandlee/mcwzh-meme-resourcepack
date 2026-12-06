import type { GlossaryEntryDto } from '../../../shared/domain';
import { AppError } from '../../lib/http';

/** 里程碑 2 契约：LLM 只提案，人签字；M1 不调用任何模型。 */
export interface LlmBatchInput {
  runId: string;
  batchId: string;
  model: string;
  promptVersion: string;
  glossaryHash: string;
  entries: Array<{ key: string; en: string; zh: string | null; main: string | null }>;
  approvedTerms: GlossaryEntryDto[];
}

export interface LlmSuggestion {
  key: string;
  verdict: 'KEEP' | 'MODIFY' | 'REVIEW' | 'SKIP';
  value: string | null;
  evidenceKeys: string[];
  confidence: number | null;
  risks: string[];
}

export interface LlmBatchResult {
  model: string;
  promptVersion: string;
  usage: { inputTokens: number; outputTokens: number; usd: number | null };
  suggestions: LlmSuggestion[];
}

export interface LlmProvider {
  readonly id: string;
  estimate(input: LlmBatchInput): Promise<{ usd: number | null; inputTokens: number }>;
  generate(input: LlmBatchInput, signal: AbortSignal): Promise<LlmBatchResult>;
}

export class NotImplementedLlmProvider implements LlmProvider {
  readonly id = 'not-implemented';

  async estimate(): Promise<{ usd: number | null; inputTokens: number }> {
    throw new AppError(501, 'NOT_IMPLEMENTED', 'LLM 生成属于下一里程碑', {
      capability: 'llm',
      plannedIn: 'milestone-2',
    });
  }

  async generate(): Promise<LlmBatchResult> {
    throw new AppError(501, 'NOT_IMPLEMENTED', 'LLM 生成属于下一里程碑', {
      capability: 'llm',
      plannedIn: 'milestone-2',
    });
  }
}
