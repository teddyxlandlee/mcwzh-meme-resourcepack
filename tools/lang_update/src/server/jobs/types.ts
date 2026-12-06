import type { JobType } from '../../shared/domain';

export interface JobProgressUpdate {
  phase: string;
  progress: number;
  message?: string;
}

export interface JobContext {
  jobId: string;
  type: JobType;
  runId: string | null;
  payload: Record<string, unknown>;
  progress(update: JobProgressUpdate): void;
  log(message: string): void;
}

export type JobHandler = (context: JobContext) => Promise<unknown>;

export interface JobEvent {
  type: 'snapshot' | 'progress' | 'log' | 'done' | 'error';
  data: Record<string, unknown>;
}
