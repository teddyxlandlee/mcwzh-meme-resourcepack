import type { Category, RunStats } from '../../../shared/domain';

export interface DiffInput {
  en: Record<string, string>;
  zh: Record<string, string>;
  baselineEn: Record<string, string> | null;
  baselineZh: Record<string, string> | null;
  main: Record<string, string>;
  sfw: Record<string, string>;
  sfc: Record<string, string>;
}

export interface DiffEntry {
  key: string;
  category: Category;
  queued: boolean;
  enValue: string | null;
  zhValue: string | null;
  baselineEnValue: string | null;
  baselineZhValue: string | null;
  mainValue: string | null;
  sfwValue: string | null;
  sfcValue: string | null;
  flags: string[];
}

export interface DiffResult {
  entries: DiffEntry[];
  stats: RunStats;
}
