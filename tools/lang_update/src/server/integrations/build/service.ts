import { AppError } from '../../lib/http';

/** 里程碑 2 契约：构建复用仓库既有打包流程。 */
export interface BuildTarget {
  id: string;
  label: string;
  description: string;
}

export interface BuildService {
  listTargets(): Promise<BuildTarget[]>;
  build(targetId: string): Promise<{ outputPath: string; log: string }>;
}

export class NotImplementedBuildService implements BuildService {
  async listTargets(): Promise<BuildTarget[]> {
    throw new AppError(501, 'NOT_IMPLEMENTED', '构建属于下一里程碑', {
      capability: 'build',
      plannedIn: 'milestone-2',
    });
  }

  async build(): Promise<{ outputPath: string; log: string }> {
    throw new AppError(501, 'NOT_IMPLEMENTED', '构建属于下一里程碑', {
      capability: 'build',
      plannedIn: 'milestone-2',
    });
  }
}
