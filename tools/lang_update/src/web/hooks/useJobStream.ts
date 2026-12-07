import { useEffect, useState } from 'react';
import type { JobDto } from '../../shared/domain';
import { apiGet } from '../api/client';

export interface JobStreamState {
  job: JobDto | null;
  logs: string[];
  finished: boolean;
}

/** 订阅 /api/jobs/:id/events（SSE）；jobId 为 null 时不连接。 */
export function useJobStream(jobId: string | null): JobStreamState {
  const [job, setJob] = useState<JobDto | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [finished, setFinished] = useState(false);

  useEffect(() => {
    setJob(null);
    setLogs([]);
    setFinished(false);
    if (jobId === null) return;

    const source = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/events`);
    let poller: ReturnType<typeof setInterval> | null = null;
    const startPolling = (): void => {
      if (poller !== null) return;
      poller = setInterval(() => {
        apiGet<JobDto>(`/api/jobs/${encodeURIComponent(jobId)}`)
          .then((job) => {
            setJob(job);
            if (job.status === 'succeeded' || job.status === 'failed' || job.status === 'canceled') {
              setFinished(true);
              source.close();
              if (poller !== null) clearInterval(poller);
              poller = null;
            }
          })
          .catch(() => {
            // 继续轮询
          });
      }, 3000);
    };

    const onSnapshot = (event: MessageEvent): void => {
      try {
        setJob(JSON.parse(event.data) as JobDto);
      } catch {
        // 忽略坏消息
      }
    };
    const onProgress = (event: MessageEvent): void => {
      try {
        const data = JSON.parse(event.data) as {
          phase: string | null;
          progress: number;
          message: string | null;
        };
        setJob((previous) =>
          previous
            ? {
                ...previous,
                status: 'running',
                phase: data.phase,
                progress: data.progress,
                message: data.message,
              }
            : previous,
        );
      } catch {
        // 忽略
      }
    };
    const onLog = (event: MessageEvent): void => {
      try {
        const data = JSON.parse(event.data) as { message: string };
        setLogs((previous) => [...previous, data.message]);
      } catch {
        // 忽略
      }
    };
    const onDone = (event: MessageEvent): void => {
      try {
        const data = JSON.parse(event.data) as { result: unknown };
        setJob((previous) =>
          previous
            ? { ...previous, status: 'succeeded', progress: 1, phase: 'done', result: data.result }
            : previous,
        );
      } catch {
        // 忽略
      }
      setFinished(true);
      source.close();
    };
    const onError = (event: Event): void => {
      const message = event as MessageEvent<string | undefined>;
      if (typeof message.data === 'string') {
        try {
          const data = JSON.parse(message.data) as { error: JobDto['error'] };
          setJob((previous) =>
            previous ? { ...previous, status: 'failed', error: data.error } : previous,
          );
          setFinished(true);
        } catch {
          // 忽略
        }
        source.close();
        return;
      }
      // 真正的连接错误：SSE 不可用时每 3 秒轮询 run/job 兜底。
      startPolling();
    };

    source.addEventListener('snapshot', onSnapshot as EventListener);
    source.addEventListener('progress', onProgress as EventListener);
    source.addEventListener('log', onLog as EventListener);
    source.addEventListener('done', onDone as EventListener);
    source.addEventListener('error', onError);

    return () => {
      source.close();
      if (poller !== null) clearInterval(poller);
    };
  }, [jobId]);

  return { job, logs, finished };
}
