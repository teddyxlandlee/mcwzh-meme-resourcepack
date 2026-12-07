import type { JobDto, JobStatus, JobType } from '../../shared/domain';
import type { Database } from '../db/database';
import { AppError } from '../lib/http';
import { newId } from '../lib/ids';
import { parseJsonColumn } from '../lib/json';
import { nowIso } from '../lib/time';
import type { JobEventBus } from './events';
import type { JobContext, JobEvent, JobHandler } from './types';

interface JobRow {
  id: string;
  type: JobType;
  run_id: string | null;
  status: JobStatus;
  phase: string | null;
  progress: number;
  message: string | null;
  payload_json: string;
  result_json: string | null;
  error_json: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

function toDto(row: JobRow): JobDto {
  return {
    id: row.id,
    type: row.type,
    runId: row.run_id,
    status: row.status,
    phase: row.phase,
    progress: row.progress,
    message: row.message,
    payload: parseJsonColumn<Record<string, unknown>>(row.payload_json, {}),
    result: parseJsonColumn<unknown>(row.result_json, null),
    error: parseJsonColumn<JobDto['error']>(row.error_json, null),
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

/**
 * 后台任务：串行执行、进度入库、事件广播、崩溃恢复。
 * 抓取 / diff / 归档基线都走这里，HTTP 请求只返回 jobId。
 */
export class JobRunner {
  private readonly queue: string[] = [];
  private pumping = false;

  constructor(
    private readonly db: Database,
    private readonly handlers: Record<JobType, JobHandler>,
    private readonly bus: JobEventBus,
  ) {}

  create(type: JobType, payload: Record<string, unknown>, runId: string | null = null): JobDto {
    const id = newId();
    const now = nowIso();
    this.db.run(
      `INSERT INTO jobs (id, type, run_id, status, phase, progress, message, payload_json, created_at)
       VALUES (?, ?, ?, 'queued', NULL, 0, NULL, ?, ?)`,
      [id, type, runId, JSON.stringify(payload), now],
    );
    const row = this.getRow(id);
    if (!row) throw new AppError(500, 'INTERNAL_ERROR', '任务创建失败');
    this.bus.publish(id, { type: 'snapshot', data: toDto(row) as unknown as Record<string, unknown> });
    this.queue.push(id);
    void this.pump();
    return toDto(row);
  }

  get(id: string): JobDto {
    const row = this.getRow(id);
    if (!row) throw new AppError(404, 'JOB_NOT_FOUND', `任务不存在：${id}`);
    return toDto(row);
  }

  getRow(id: string): JobRow | undefined {
    return this.db.get<JobRow>('SELECT * FROM jobs WHERE id = ?', [id]);
  }

  activeForRun(runId: string): JobDto | null {
    const row = this.db.get<JobRow>(
      `SELECT * FROM jobs WHERE run_id = ? AND status IN ('queued','running')
       ORDER BY created_at DESC LIMIT 1`,
      [runId],
    );
    return row ? toDto(row) : null;
  }

  /** 启动时把上次进程遗留的 queued/running 任务与卡住的 run 标为失败。 */
  recoverInterrupted(): number {
    const now = nowIso();
    const error = JSON.stringify({
      code: 'INTERRUPTED',
      message: '进程中断，任务未完成',
    });
    const jobs = this.db.run(
      `UPDATE jobs SET status = 'failed', finished_at = ?, error_json = ?, message = '进程中断'
       WHERE status IN ('queued','running')`,
      [now, error],
    );
    this.db.run(
      `UPDATE runs SET status = 'failed', error_json = ?, updated_at = ?
       WHERE status IN ('fetching','diffing','generating','validating')`,
      [error, now],
    );
    // 并发预算预占在进程崩溃时必须释放；卡在 running/queued 的 LLM 批次也标失败，
    // 否则下次重跑会把旧预占算进本轮预算。
    this.db.run(
      `UPDATE llm_batches SET status = 'failed', error_json = ?, reserved_usd = 0,
         finished_at = COALESCE(finished_at, ?)
       WHERE status IN ('queued','running')`,
      [error, now],
    );
    return jobs.changes;
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (;;) {
        const jobId = this.queue.shift();
        if (jobId === undefined) break;
        await this.runJob(jobId);
      }
    } finally {
      this.pumping = false;
    }
  }

  private async runJob(jobId: string): Promise<void> {
    const row = this.getRow(jobId);
    if (!row || row.status !== 'queued') return;

    const startedAt = nowIso();
    this.db.run(
      `UPDATE jobs SET status = 'running', started_at = ?, phase = 'starting', progress = 0, message = '任务开始'
       WHERE id = ?`,
      [startedAt, jobId],
    );
    this.publishSnapshot(jobId);

    const context: JobContext = {
      jobId,
      type: row.type,
      runId: row.run_id,
      payload: parseJsonColumn<Record<string, unknown>>(row.payload_json, {}),
      progress: (update) => {
        const progress = Math.max(0, Math.min(1, update.progress));
        this.db.run('UPDATE jobs SET phase = ?, progress = ?, message = ? WHERE id = ?', [
          update.phase,
          progress,
          update.message ?? null,
          jobId,
        ]);
        this.bus.publish(jobId, {
          type: 'progress',
          data: {
            id: jobId,
            status: 'running',
            phase: update.phase,
            progress,
            message: update.message ?? null,
          },
        });
      },
      log: (message) => {
        this.bus.publish(jobId, { type: 'log', data: { id: jobId, message } });
      },
    };

    try {
      const handler = this.handlers[row.type];
      if (!handler) {
        throw new AppError(500, 'INTERNAL_ERROR', `未注册的任务类型：${row.type}`);
      }
      const result = await handler(context);
      const finishedAt = nowIso();
      this.db.run(
        `UPDATE jobs SET status = 'succeeded', progress = 1, phase = 'done', message = '任务完成',
           result_json = ?, finished_at = ? WHERE id = ?`,
        [JSON.stringify(result ?? null), finishedAt, jobId],
      );
      this.bus.publish(jobId, {
        type: 'done',
        data: { id: jobId, status: 'succeeded', result: result ?? null },
      });
    } catch (error) {
      const finishedAt = nowIso();
      const payload =
        error instanceof AppError
          ? { code: error.code, message: error.message, details: error.details ?? null }
          : {
              code: 'INTERNAL_ERROR',
              message: error instanceof Error ? error.message : String(error),
              details: null,
            };
      this.db.run(
        `UPDATE jobs SET status = 'failed', error_json = ?, finished_at = ?, message = ?
         WHERE id = ?`,
        [JSON.stringify(payload), finishedAt, payload.message, jobId],
      );
      this.bus.publish(jobId, {
        type: 'error',
        data: { id: jobId, status: 'failed', error: payload },
      });
    }
  }

  private publishSnapshot(jobId: string): void {
    const row = this.getRow(jobId);
    if (!row) return;
    const event: JobEvent = {
      type: 'snapshot',
      data: toDto(row) as unknown as Record<string, unknown>,
    };
    this.bus.publish(jobId, event);
  }
}
