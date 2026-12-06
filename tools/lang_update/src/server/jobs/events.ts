import { EventEmitter } from 'node:events';
import type { JobEvent } from './types';

/** 进程内任务事件总线；SSE 路由按 jobId 订阅。 */
export class JobEventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(100);
  }

  publish(jobId: string, event: JobEvent): void {
    this.emitter.emit(jobId, event);
  }

  subscribe(jobId: string, listener: (event: JobEvent) => void): () => void {
    this.emitter.on(jobId, listener);
    return () => {
      this.emitter.off(jobId, listener);
    };
  }
}
