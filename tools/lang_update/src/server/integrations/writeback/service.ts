import { AppError } from '../../lib/http';

/** 里程碑 2 契约：写回必须先预演、人工确认、可回滚。 */
export interface WritebackPreview {
  runId: string;
  main: { added: number; changed: number; kept: number; removed: number };
  sfw: { added: number; changed: number; kept: number };
  sfc: { added: number; changed: number; kept: number };
  termViolations: number;
  idempotent: boolean;
  blockers: Array<{ code: string; message: string; key?: string }>;
}

export interface WritebackService {
  preview(runId: string): Promise<WritebackPreview>;
  apply(runId: string, options: { actor: string; confirm: true }): Promise<{ applyId: string }>;
  rollback(applyId: string): Promise<void>;
}

export class NotImplementedWritebackService implements WritebackService {
  async preview(): Promise<WritebackPreview> {
    throw new AppError(501, 'NOT_IMPLEMENTED', '写回预演属于下一里程碑', {
      capability: 'writeback',
      plannedIn: 'milestone-2',
    });
  }

  async apply(): Promise<{ applyId: string }> {
    throw new AppError(501, 'NOT_IMPLEMENTED', '写回属于下一里程碑', {
      capability: 'writeback',
      plannedIn: 'milestone-2',
    });
  }

  async rollback(): Promise<void> {
    throw new AppError(501, 'NOT_IMPLEMENTED', '写回撤回属于下一里程碑', {
      capability: 'writeback',
      plannedIn: 'milestone-2',
    });
  }
}
