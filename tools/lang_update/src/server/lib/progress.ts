/** 抓取阶段 → 全局进度区间（0..1），供 SSE 与进度条使用。 */
export const PHASE_RANGES: Record<string, [number, number]> = {  manifest: [0.0, 0.02],
  version_meta: [0.02, 0.06],
  client_jar: [0.06, 0.58],
  en_us: [0.58, 0.64],
  asset_index: [0.64, 0.72],
  zh_cn: [0.72, 0.8],
  published_layers: [0.8, 0.9],
  diff: [0.9, 1.0],
};

export function overallProgress(phase: string, fraction: number): number {
  const range = PHASE_RANGES[phase] ?? [0, 1];
  const clamped = Math.max(0, Math.min(1, fraction));
  return range[0] + (range[1] - range[0]) * clamped;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export interface FetchProgressUpdate {
  phase: string;
  progress: number;
  message: string;
}

export type ProgressReporter = (update: FetchProgressUpdate) => void;
