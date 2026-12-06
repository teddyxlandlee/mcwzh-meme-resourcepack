import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { BaselineDto } from '../../../shared/domain';
import type { AppConfig } from '../../config';
import type { Database } from '../../db/database';
import { writeAudit } from '../../lib/audit';
import { sha1Hex } from '../../lib/hash';
import { AppError } from '../../lib/http';
import { atomicWriteFile, safeJoin } from '../../lib/paths';
import { nowIso } from '../../lib/time';
import { readArtifact } from './artifacts';
import type { ProgressReporter } from '../../lib/progress';
import { validateLanguageJson, type VersionFetchService } from './fetch';
import type { BaselineRow } from './types';

export class BaselineService {
  constructor(
    private readonly db: Database,
    private readonly config: AppConfig,
    private readonly fetchService: VersionFetchService,
  ) {}

  list(): BaselineDto[] {
    const rows = this.db.all<BaselineRow>('SELECT * FROM baselines ORDER BY release_time DESC');
    return rows.map((row) => this.toDto(row));
  }

  get(versionId: string): BaselineRow | null {
    return (
      this.db.get<BaselineRow>('SELECT * FROM baselines WHERE version_id = ?', [versionId]) ?? null
    );
  }

  /** 只使用 release_time 严格早于目标版本的最新基线，绝不拿当前下载的版本冒充历史。 */
  getApplicable(targetReleaseTime: string): BaselineRow | null {
    return (
      this.db.get<BaselineRow>(
        `SELECT * FROM baselines WHERE release_time < ? ORDER BY release_time DESC LIMIT 1`,
        [targetReleaseTime],
      ) ?? null
    );
  }

  async archive(
    versionId: string,
    actor: string,
    note: string | null,
    onProgress?: ProgressReporter,
  ): Promise<BaselineDto> {
    await this.fetchService.fetchVersion(versionId, { onProgress });

    const version = this.db.get<{ release_time: string }>(
      'SELECT release_time FROM versions WHERE id = ?',
      [versionId],
    );
    if (!version) {
      throw new AppError(404, 'VERSION_NOT_FOUND', `版本 ${versionId} 尚未抓取`);
    }
    const enUs = readArtifact(this.db, this.config, versionId, 'en_us');
    const zhCn = readArtifact(this.db, this.config, versionId, 'zh_cn');
    if (!enUs || !zhCn) {
      throw new AppError(409, 'ARTIFACTS_MISSING', '缺少 en_us/zh_cn 缓存，无法归档基线', {
        versionId,
      });
    }

    const dir = join(this.config.baselinesDir, versionId);
    atomicWriteFile(join(dir, 'en_us.json'), enUs.bytes);
    atomicWriteFile(join(dir, 'zh_cn.json'), zhCn.bytes);

    const archivedAt = nowIso();
    this.db.run(
      `INSERT INTO baselines (
         version_id, en_us_rel_path, zh_cn_rel_path, en_us_sha1, zh_cn_sha1,
         release_time, archived_at, archived_by, note
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(version_id) DO UPDATE SET
         en_us_rel_path = excluded.en_us_rel_path,
         zh_cn_rel_path = excluded.zh_cn_rel_path,
         en_us_sha1 = excluded.en_us_sha1,
         zh_cn_sha1 = excluded.zh_cn_sha1,
         release_time = excluded.release_time,
         archived_at = excluded.archived_at,
         archived_by = excluded.archived_by,
         note = excluded.note`,
      [
        versionId,
        `baselines/${versionId}/en_us.json`,
        `baselines/${versionId}/zh_cn.json`,
        sha1Hex(enUs.bytes),
        sha1Hex(zhCn.bytes),
        version.release_time,
        archivedAt,
        actor,
        note,
      ],
    );
    writeAudit(this.db, actor, 'baseline.archived', 'baseline', versionId, {
      releaseTime: version.release_time,
      note,
    });

    const row = this.get(versionId);
    if (!row) throw new AppError(500, 'INTERNAL_ERROR', '基线归档后读取失败');
    return this.toDto(row);
  }

  remove(versionId: string, actor: string): void {
    const row = this.get(versionId);
    if (!row) {
      throw new AppError(404, 'NOT_FOUND', `基线不存在：${versionId}`);
    }
    this.db.run('DELETE FROM baselines WHERE version_id = ?', [versionId]);
    rmSync(join(this.config.baselinesDir, versionId), { recursive: true, force: true });
    writeAudit(this.db, actor, 'baseline.removed', 'baseline', versionId, {
      releaseTime: row.release_time,
    });
  }

  /** 读取基线语言文件（校验 sha1）。 */
  loadContent(row: BaselineRow): { enUs: Record<string, string>; zhCn: Record<string, string> } {
    return {
      enUs: this.readBaselineJson(row.en_us_rel_path, row.en_us_sha1, 'baseline_en_us'),
      zhCn: this.readBaselineJson(row.zh_cn_rel_path, row.zh_cn_sha1, 'baseline_zh_cn'),
    };
  }

  private readBaselineJson(
    relPath: string,
    expectedSha1: string,
    phase: string,
  ): Record<string, string> {
    let absPath: string;
    try {
      absPath = safeJoin(this.config.dataDir, relPath);
    } catch {
      throw new AppError(409, 'ARTIFACTS_MISSING', '基线路径非法', { phase, path: relPath });
    }
    let text: string;
    try {
      text = readFileSync(absPath, 'utf8');
    } catch {
      throw new AppError(409, 'ARTIFACTS_MISSING', '基线文件缺失，请重新归档', {
        phase,
        path: relPath,
      });
    }
    if (sha1Hex(text) !== expectedSha1) {
      throw new AppError(409, 'ARTIFACTS_MISSING', '基线文件 sha1 不匹配，请重新归档', {
        phase,
        path: relPath,
      });
    }
    return validateLanguageJson(text, phase);
  }

  private toDto(row: BaselineRow): BaselineDto {
    let enUsCount = 0;
    let zhCnCount = 0;
    try {
      const content = this.loadContent(row);
      enUsCount = Object.keys(content.enUs).length;
      zhCnCount = Object.keys(content.zhCn).length;
    } catch {
      // 列表不因单个基线文件损坏而失败；详情里仍会暴露错误。
    }
    return {
      versionId: row.version_id,
      releaseTime: row.release_time,
      archivedAt: row.archived_at,
      archivedBy: row.archived_by,
      note: row.note,
      enUsSha1: row.en_us_sha1,
      zhCnSha1: row.zh_cn_sha1,
      entryCounts: { enUs: enUsCount, zhCn: zhCnCount },
    };
  }
}
