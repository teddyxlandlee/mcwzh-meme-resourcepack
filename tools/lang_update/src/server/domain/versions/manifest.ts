import type { VersionSummaryDto } from '../../../shared/domain';
import type { AppConfig } from '../../config';
import type { Database } from '../../db/database';
import { sha1Hex } from '../../lib/hash';
import { AppError } from '../../lib/http';
import { escapeLike } from '../../lib/sql';
import { isOlderThan, nowIso, toIso } from '../../lib/time';
import type { ManifestMetaRow, ManifestVersionRow } from './types';

export type FetchLike = typeof fetch;

interface ManifestJsonVersion {
  id?: unknown;
  type?: unknown;
  url?: unknown;
  time?: unknown;
  releaseTime?: unknown;
  sha1?: unknown;
  complianceLevel?: unknown;
}

interface ManifestJson {
  latest?: { release?: unknown; snapshot?: unknown };
  versions?: unknown;
}

export interface ManifestFreshness {
  stale: boolean;
  fetchedAt: string | null;
}

export interface ManifestListResult extends ManifestFreshness {
  items: VersionSummaryDto[];
  total: number;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const prev = previous[j] ?? 0;
      const left = current[j - 1] ?? 0;
      const diag = previous[j - 1] ?? 0;
      current[j] = Math.min(prev + 1, left + 1, diag + cost);
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}

function tokenize(value: string): Set<string> {
  return new Set(
    value
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length > 0),
  );
}

function similarity(query: string, candidate: string): number {
  const q = query.toLowerCase();
  const c = candidate.toLowerCase();
  if (q === c) return 10_000;
  let score = 0;
  if (c.startsWith(q)) score += 300;
  else if (c.includes(q)) score += 180;
  else if (q.includes(c)) score += 120;
  score += Math.max(0, 160 - editDistance(q, c) * 20);
  const qTokens = tokenize(q);
  const cTokens = tokenize(c);
  let overlap = 0;
  for (const token of qTokens) if (cTokens.has(token)) overlap += 1;
  score += overlap * 40;
  return score;
}

export class ManifestService {
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly db: Database,
    private readonly config: AppConfig,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  getCacheInfo(): ManifestFreshness & {
    latest: { release: string | null; snapshot: string | null };
  } {
    const meta = this.readMeta();
    if (!meta) {
      return { stale: false, fetchedAt: null, latest: { release: null, snapshot: null } };
    }
    return {
      stale: isOlderThan(meta.fetched_at, this.config.manifestTtlMs),
      fetchedAt: meta.fetched_at,
      latest: { release: meta.latest_release, snapshot: meta.latest_snapshot },
    };
  }

  /** 缓存 1 小时；刷新失败但有本地缓存时标记 stale 继续用，无缓存则 502。 */
  async ensureFresh(force = false): Promise<ManifestFreshness> {
    const meta = this.readMeta();
    if (!force && meta && !isOlderThan(meta.fetched_at, this.config.manifestTtlMs)) {
      return { stale: false, fetchedAt: meta.fetched_at };
    }
    try {
      await this.refresh();
      const fresh = this.readMeta();
      return { stale: false, fetchedAt: fresh?.fetched_at ?? null };
    } catch (error) {
      if (meta) {
        console.warn(
          `[manifest] 刷新失败，继续使用本地缓存：${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return { stale: true, fetchedAt: meta.fetched_at };
      }
      throw new AppError(502, 'UPSTREAM_ERROR', '获取 Mojang 版本清单失败', {
        phase: 'manifest',
        url: this.config.manifestUrl,
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async refresh(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.doRefresh().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async doRefresh(): Promise<void> {
    const meta = this.readMeta();
    const headers: Record<string, string> = {};
    if (meta?.etag) headers['if-none-match'] = meta.etag;

    let response: Response;
    try {
      response = await this.fetchImpl(this.config.manifestUrl, {
        headers,
        signal: AbortSignal.timeout(this.config.fetchTimeoutMs),
      });
    } catch (error) {
      throw new Error(
        `请求版本清单失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (response.status === 304 && meta) {
      this.db.run('UPDATE manifest_meta SET fetched_at = ? WHERE id = 1', [nowIso()]);
      return;
    }
    if (!response.ok) {
      throw new Error(`版本清单返回 HTTP ${response.status}`);
    }

    const text = await response.text();
    let parsed: ManifestJson;
    try {
      parsed = JSON.parse(text) as ManifestJson;
    } catch {
      throw new Error('版本清单不是合法 JSON');
    }

    const versionsRaw = parsed.versions;
    if (!Array.isArray(versionsRaw)) throw new Error('版本清单缺少 versions 数组');

    const rows: ManifestVersionRow[] = [];
    for (const item of versionsRaw as ManifestJsonVersion[]) {
      const id = asString(item.id);
      const type = asString(item.type);
      const url = asString(item.url);
      const time = asString(item.time);
      const releaseTime = asString(item.releaseTime);
      const sha1 = asString(item.sha1);
      if (!id || !type || !url || !time || !releaseTime || !sha1) continue;
      rows.push({
        id,
        type,
        url,
        time: toIso(time),
        release_time: toIso(releaseTime),
        sha1,
        compliance_level: asNumber(item.complianceLevel),
      });
    }
    if (rows.length === 0) throw new Error('版本清单没有可用的版本条目');

    const latestRelease = asString(parsed.latest?.release);
    const latestSnapshot = asString(parsed.latest?.snapshot);
    const fetchedAt = nowIso();
    const etag = response.headers.get('etag');
    const rawSha1 = sha1Hex(text);

    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO manifest_meta
           (id, source_url, fetched_at, latest_release, latest_snapshot, etag, raw_sha1)
         VALUES (1, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           source_url = excluded.source_url,
           fetched_at = excluded.fetched_at,
           latest_release = excluded.latest_release,
           latest_snapshot = excluded.latest_snapshot,
           etag = excluded.etag,
           raw_sha1 = excluded.raw_sha1`,
        [this.config.manifestUrl, fetchedAt, latestRelease, latestSnapshot, etag, rawSha1],
      );
      this.db.run('DELETE FROM manifest_versions');
      const insert = this.db.prepare(
        `INSERT INTO manifest_versions
           (id, type, url, time, release_time, sha1, compliance_level)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const row of rows) {
        insert.run(
          row.id,
          row.type,
          row.url,
          row.time,
          row.release_time,
          row.sha1,
          row.compliance_level,
        );
      }
    });
  }

  async list(query: string | undefined, limit: number): Promise<ManifestListResult> {
    const freshness = await this.ensureFresh();
    if (query !== undefined && query.trim().length > 0) {
      const escaped = escapeLike(query.trim().toLowerCase());
      const contains = `%${escaped}%`;
      const prefix = `${escaped}%`;
      const total =
        this.db.get<{ total: number }>(
          `SELECT COUNT(*) AS total FROM manifest_versions WHERE lower(id) LIKE ? ESCAPE '\\'`,
          [contains],
        )?.total ?? 0;
      const rows = this.db.all<ManifestVersionRow>(
        `SELECT * FROM manifest_versions
         WHERE lower(id) LIKE ? ESCAPE '\\'
         ORDER BY
           CASE WHEN id = ? THEN 0 WHEN lower(id) LIKE ? ESCAPE '\\' THEN 1 ELSE 2 END,
           release_time DESC
         LIMIT ?`,
        [contains, query.trim(), prefix, limit],
      );
      return { ...freshness, items: rows.map(toSummary), total };
    }

    const total =
      this.db.get<{ total: number }>('SELECT COUNT(*) AS total FROM manifest_versions')?.total ?? 0;
    const rows = this.db.all<ManifestVersionRow>(
      'SELECT * FROM manifest_versions ORDER BY release_time DESC LIMIT ?',
      [limit],
    );
    return { ...freshness, items: rows.map(toSummary), total };
  }

  async findExact(id: string): Promise<ManifestVersionRow | null> {
    return (
      this.db.get<ManifestVersionRow>('SELECT * FROM manifest_versions WHERE id = ?', [id]) ?? null
    );
  }

  /** 相近版本：前缀 / 编辑距离 / 分词重叠，最多 10 个；绝不回退到 latest。 */
  async suggestions(id: string): Promise<string[]> {
    const rows = this.db.all<{ id: string; release_time: string }>(
      'SELECT id, release_time FROM manifest_versions',
    );
    return rows
      .map((row) => ({ id: row.id, releaseTime: row.release_time, score: similarity(id, row.id) }))
      .filter((row) => row.score > 0)
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return a.releaseTime < b.releaseTime ? 1 : a.releaseTime > b.releaseTime ? -1 : 0;
      })
      .slice(0, 10)
      .map((row) => row.id);
  }

  getLatest(): { release: string | null; snapshot: string | null } {
    const meta = this.readMeta();
    return { release: meta?.latest_release ?? null, snapshot: meta?.latest_snapshot ?? null };
  }

  private readMeta(): ManifestMetaRow | undefined {
    return this.db.get<ManifestMetaRow>('SELECT * FROM manifest_meta WHERE id = 1');
  }
}

function toSummary(row: ManifestVersionRow): VersionSummaryDto {
  return {
    id: row.id,
    type: row.type,
    releaseTime: row.release_time,
    time: row.time,
    sha1: row.sha1,
  };
}
