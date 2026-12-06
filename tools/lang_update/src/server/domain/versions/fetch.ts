import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { unzipSync } from 'fflate';
import type { AppConfig } from '../../config';
import type { Database } from '../../db/database';
import { sha1Hex } from '../../lib/hash';
import { AppError } from '../../lib/http';
import { atomicWriteFile, ensureDir, fileExists } from '../../lib/paths';
import {
  formatBytes,
  overallProgress,
  type FetchProgressUpdate,
  type ProgressReporter,
} from '../../lib/progress';
import { nowIso, toIso } from '../../lib/time';
import {
  artifactPath,
  artifactRelPath,
  hasValidArtifacts,
  readArtifact,
  recordArtifact,
  removeVersionCache,
} from './artifacts';
import type { ManifestService } from './manifest';
import type {
  AssetIndexJson,
  ManifestVersionRow,
  VersionMetaJson,
} from './types';

export type FetchLike = typeof fetch;

type PhaseReporter = (phase: string, fraction: number, message: string) => void;

function upstream(phase: string, message: string, extra: Record<string, unknown> = {}): AppError {
  return new AppError(502, 'UPSTREAM_ERROR', message, { phase, ...extra });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function validateLanguageJson(text: string, phase: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw upstream(phase, `${phase} 内容不是合法 JSON`);
  }
  const record = asRecord(parsed);
  if (!record) throw upstream(phase, `${phase} 顶层必须是对象`);
  const entries: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key.length === 0) throw upstream(phase, `${phase} 存在空键`);
    if (typeof value !== 'string') {
      throw upstream(phase, `${phase} 的值必须是字符串（键：${key}）`);
    }
    entries[key] = value;
  }
  return entries;
}

interface DownloadOptions {
  phase: string;
  timeoutMs: number;
  expectedSha1?: string;
  expectedSize?: number;
  onBytes?: (received: number, total: number) => void;
}

async function downloadToFile(
  fetchImpl: FetchLike,
  url: string,
  dest: string,
  options: DownloadOptions,
): Promise<{ sha1: string; size: number }> {
  ensureDir(dirname(dest));
  let response: Response;
  try {
    response = await fetchImpl(url, { signal: AbortSignal.timeout(options.timeoutMs) });
  } catch (error) {
    throw upstream(options.phase, `下载失败：${url}`, {
      url,
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  if (!response.ok) {
    throw upstream(options.phase, `下载失败（HTTP ${response.status}）：${url}`, {
      url,
      status: response.status,
    });
  }

  const contentLength = Number.parseInt(response.headers.get('content-length') ?? '', 10);
  const total = options.expectedSize ?? (Number.isFinite(contentLength) ? contentLength : 0);
  const hash = createHash('sha1');
  let received = 0;

  const body = response.body;
  if (!body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    writeFileSync(dest, bytes);
    received = bytes.byteLength;
    hash.update(bytes);
    options.onBytes?.(received, total || received);
  } else {
    const out = createWriteStream(dest);
    try {
      const reader = body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        hash.update(value);
        if (!out.write(value)) await once(out, 'drain');
        options.onBytes?.(received, total || received);
      }
      await new Promise<void>((resolve, reject) => {
        out.once('error', reject);
        out.end(() => resolve());
      });
    } catch (error) {
      out.destroy();
      rmSync(dest, { force: true });
      throw upstream(options.phase, `下载中断：${url}`, {
        url,
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const sha1 = hash.digest('hex');
  const size = received;
  if (options.expectedSize !== undefined && size !== options.expectedSize) {
    rmSync(dest, { force: true });
    throw upstream(options.phase, `文件大小校验失败：${url}`, {
      url,
      expectedSize: options.expectedSize,
      actualSize: size,
    });
  }
  if (options.expectedSha1 !== undefined && sha1 !== options.expectedSha1) {
    rmSync(dest, { force: true });
    throw upstream(options.phase, `sha1 校验失败：${url}`, {
      url,
      expectedSha1: options.expectedSha1,
      actualSha1: sha1,
    });
  }
  return { sha1, size };
}

function parseVersionMeta(text: string, versionId: string): VersionMetaJson {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw upstream('version_meta', '版本元数据不是合法 JSON');
  }
  const record = asRecord(parsed);
  if (!record) throw upstream('version_meta', '版本元数据格式不正确');
  if (asString(record.id) !== versionId) {
    throw upstream('version_meta', `版本元数据 id 不匹配（期望 ${versionId}）`);
  }
  const downloads = asRecord(record.downloads);
  const client = downloads ? asRecord(downloads.client) : null;
  const assetIndex = asRecord(record.assetIndex);
  if (!client || !assetIndex) throw upstream('version_meta', '版本元数据缺少 client 或 assetIndex');

  const clientUrl = asString(client.url);
  const clientSha1 = asString(client.sha1);
  const clientSize = asNumber(client.size);
  const assetIndexId = asString(assetIndex.id);
  const assetIndexUrl = asString(assetIndex.url);
  const assetIndexSha1 = asString(assetIndex.sha1);
  const assetIndexSize = asNumber(assetIndex.size);
  const releaseTime = asString(record.releaseTime);

  if (!clientUrl || !clientSha1 || clientSize === null) {
    throw upstream('version_meta', '版本元数据缺少 client 下载信息');
  }
  if (!assetIndexId || !assetIndexUrl || !assetIndexSha1 || assetIndexSize === null) {
    throw upstream('version_meta', '版本元数据缺少 assetIndex 下载信息');
  }
  if (!releaseTime) throw upstream('version_meta', '版本元数据缺少 releaseTime');

  return {
    id: versionId,
    type: asString(record.type) ?? 'unknown',
    releaseTime: toIso(releaseTime),
    downloads: {
      client: { url: clientUrl, sha1: clientSha1, size: clientSize },
    },
    assetIndex: {
      id: assetIndexId,
      url: assetIndexUrl,
      sha1: assetIndexSha1,
      size: assetIndexSize,
    },
  };
}

function parseAssetIndex(text: string): AssetIndexJson {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw upstream('asset_index', 'asset index 不是合法 JSON');
  }
  const record = asRecord(parsed);
  if (!record) throw upstream('asset_index', 'asset index 格式不正确');
  const objects = asRecord(record.objects);
  if (!objects) throw upstream('asset_index', 'asset index 缺少 objects');
  return {
    id: asString(record.id) ?? '',
    objects: objects as AssetIndexJson['objects'],
  };
}

export class VersionFetchService {
  constructor(
    private readonly db: Database,
    private readonly config: AppConfig,
    private readonly manifest: ManifestService,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  isCached(versionId: string): boolean {
    const row = this.db.get<{ id: string }>('SELECT id FROM versions WHERE id = ?', [versionId]);
    return Boolean(row) && hasValidArtifacts(this.db, this.config, versionId);
  }

  async fetchVersion(
    versionId: string,
    options: { refresh?: boolean; onProgress?: ProgressReporter } = {},
  ): Promise<{ cached: boolean }> {
    const report: PhaseReporter = (phase, fraction, message) => {
      options.onProgress?.({ phase, progress: overallProgress(phase, fraction), message });
    };

    report('manifest', 0.1, '检查 Mojang 版本清单');
    await this.manifest.ensureFresh();
    const manifestRow = await this.manifest.findExact(versionId);
    if (!manifestRow) {
      throw new AppError(404, 'VERSION_NOT_FOUND', `${versionId} 不在 Mojang 版本清单中`, {
        suggestions: await this.manifest.suggestions(versionId),
      });
    }
    report('manifest', 1, `命中版本 ${versionId}`);

    if (!options.refresh && this.isCached(versionId)) {
      report('zh_cn', 1, '本地缓存有效，跳过下载');
      return { cached: true };
    }
    if (options.refresh) removeVersionCache(this.db, this.config, versionId);
    this.ensureVersionPlaceholder(versionId, manifestRow);

    const { meta, rawText } = await this.ensureVersionMeta(versionId, manifestRow, report);
    this.upsertVersionRow(versionId, manifestRow, meta, rawText);
    await this.ensureEnUs(versionId, meta, report);
    const assetIndex = await this.ensureAssetIndex(versionId, meta, report);
    await this.ensureZhCn(versionId, assetIndex, report);
    report('zh_cn', 1, '版本数据抓取完成');
    return { cached: false };
  }

  /** version_artifacts 有外键约束：记录 artifact 前先确保 versions 行存在。 */
  private ensureVersionPlaceholder(versionId: string, manifestRow: ManifestVersionRow): void {
    this.db.run(
      `INSERT INTO versions (id, type, release_time, meta_url, metadata_json, fetched_at)
       VALUES (?, ?, ?, ?, '{}', ?)
       ON CONFLICT(id) DO NOTHING`,
      [versionId, manifestRow.type, manifestRow.release_time, manifestRow.url, nowIso()],
    );
  }

  private async ensureVersionMeta(
    versionId: string,
    manifestRow: ManifestVersionRow,
    report: PhaseReporter,
  ): Promise<{ meta: VersionMetaJson; rawText: string }> {
    const cached = readArtifact(this.db, this.config, versionId, 'version_meta');
    if (cached) {
      report('version_meta', 1, '使用缓存的版本元数据');
      return { meta: parseVersionMeta(cached.text, versionId), rawText: cached.text };
    }
    report('version_meta', 0.1, '下载版本元数据');
    const dest = artifactPath(this.config, versionId, 'version_meta');
    const result = await downloadToFile(this.fetchImpl, manifestRow.url, dest, {
      phase: 'version_meta',
      timeoutMs: this.config.fetchTimeoutMs,
      expectedSha1: manifestRow.sha1,
    });
    const text = readFileSync(dest, 'utf8');
    const meta = parseVersionMeta(text, versionId);
    recordArtifact(
      this.db,
      versionId,
      'version_meta',
      artifactRelPath(versionId, 'version_meta'),
      result.sha1,
      result.size,
      manifestRow.url,
    );
    report('version_meta', 1, '版本元数据就绪');
    return { meta, rawText: text };
  }

  private async ensureEnUs(
    versionId: string,
    meta: VersionMetaJson,
    report: PhaseReporter,
  ): Promise<Record<string, string>> {
    const cached = readArtifact(this.db, this.config, versionId, 'en_us');
    if (cached) {
      report('en_us', 1, '使用缓存的 en_us.json');
      return validateLanguageJson(cached.text, 'en_us');
    }

    const client = meta.downloads.client;
    const tmpJar = join(this.config.tmpDir, `${versionId}-${Date.now()}.jar`);
    try {
      report('client_jar', 0, `下载 client.jar（${formatBytes(client.size)}）`);
      await downloadToFile(this.fetchImpl, client.url, tmpJar, {
        phase: 'client_jar',
        timeoutMs: this.config.downloadTimeoutMs,
        expectedSha1: client.sha1,
        expectedSize: client.size,
        onBytes: (received, total) => {
          report(
            'client_jar',
            total > 0 ? received / total : 0,
            `下载 client.jar ${formatBytes(received)}/${formatBytes(total)}`,
          );
        },
      });
      report('client_jar', 1, 'client.jar 下载完成');
      report('en_us', 0.1, '解压 assets/minecraft/lang/en_us.json');

      const jarBytes = readFileSync(tmpJar);
      const extracted = unzipSync(new Uint8Array(jarBytes), {
        filter: (file) => file.name === 'assets/minecraft/lang/en_us.json',
      });
      const bytes = extracted['assets/minecraft/lang/en_us.json'];
      if (!bytes) {
        throw upstream('en_us', 'client.jar 中缺少 assets/minecraft/lang/en_us.json');
      }
      const text = Buffer.from(bytes).toString('utf8');
      const entries = validateLanguageJson(text, 'en_us');
      atomicWriteFile(artifactPath(this.config, versionId, 'en_us'), bytes);
      recordArtifact(
        this.db,
        versionId,
        'en_us',
        artifactRelPath(versionId, 'en_us'),
        sha1Hex(bytes),
        bytes.byteLength,
        client.url,
      );
      report('en_us', 1, `en_us.json 就绪（${Object.keys(entries).length} 个键）`);
      return entries;
    } finally {
      rmSync(tmpJar, { force: true });
    }
  }

  private async ensureAssetIndex(
    versionId: string,
    meta: VersionMetaJson,
    report: PhaseReporter,
  ): Promise<AssetIndexJson> {
    const cached = readArtifact(this.db, this.config, versionId, 'asset_index');
    if (cached) {
      report('asset_index', 1, '使用缓存的 asset index');
      return parseAssetIndex(cached.text);
    }
    report('asset_index', 0.1, '下载 asset index');
    const expected = meta.assetIndex;
    const dest = artifactPath(this.config, versionId, 'asset_index');
    const result = await downloadToFile(this.fetchImpl, expected.url, dest, {
      phase: 'asset_index',
      timeoutMs: this.config.fetchTimeoutMs,
      expectedSha1: expected.sha1,
      expectedSize: expected.size,
    });
    const text = readFileSync(dest, 'utf8');
    const assetIndex = parseAssetIndex(text);
    recordArtifact(
      this.db,
      versionId,
      'asset_index',
      artifactRelPath(versionId, 'asset_index'),
      result.sha1,
      result.size,
      expected.url,
    );
    report('asset_index', 1, 'asset index 就绪');
    return assetIndex;
  }

  private async ensureZhCn(
    versionId: string,
    assetIndex: AssetIndexJson,
    report: PhaseReporter,
  ): Promise<Record<string, string>> {
    const cached = readArtifact(this.db, this.config, versionId, 'zh_cn');
    if (cached) {
      report('zh_cn', 1, '使用缓存的 zh_cn.json');
      return validateLanguageJson(cached.text, 'zh_cn');
    }

    const entry = assetIndex.objects['minecraft/lang/zh_cn.json'];
    if (!entry || typeof entry.hash !== 'string' || typeof entry.size !== 'number') {
      throw upstream('zh_cn', 'asset index 中缺少 minecraft/lang/zh_cn.json');
    }
    const url = `${this.config.resourcesBaseUrl}/${entry.hash.slice(0, 2)}/${entry.hash}`;
    report('zh_cn', 0.1, `下载 zh_cn.json（${formatBytes(entry.size)}）`);
    const dest = artifactPath(this.config, versionId, 'zh_cn');
    const result = await downloadToFile(this.fetchImpl, url, dest, {
      phase: 'zh_cn',
      timeoutMs: this.config.fetchTimeoutMs,
      expectedSha1: entry.hash,
      expectedSize: entry.size,
    });
    const text = readFileSync(dest, 'utf8');
    const entries = validateLanguageJson(text, 'zh_cn');
    recordArtifact(
      this.db,
      versionId,
      'zh_cn',
      artifactRelPath(versionId, 'zh_cn'),
      result.sha1,
      result.size,
      url,
    );
    report('zh_cn', 1, `zh_cn.json 就绪（${Object.keys(entries).length} 个键）`);
    return entries;
  }

  private upsertVersionRow(
    versionId: string,
    manifestRow: ManifestVersionRow,
    meta: VersionMetaJson,
    rawText: string,
  ): void {
    const now = nowIso();
    this.db.run(
      `INSERT INTO versions (
         id, type, release_time, meta_url, client_url, client_sha1, client_size,
         asset_index_id, asset_index_url, asset_index_sha1, asset_index_size,
         metadata_json, fetched_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         type = excluded.type,
         release_time = excluded.release_time,
         meta_url = excluded.meta_url,
         client_url = excluded.client_url,
         client_sha1 = excluded.client_sha1,
         client_size = excluded.client_size,
         asset_index_id = excluded.asset_index_id,
         asset_index_url = excluded.asset_index_url,
         asset_index_sha1 = excluded.asset_index_sha1,
         asset_index_size = excluded.asset_index_size,
         metadata_json = excluded.metadata_json,
         fetched_at = excluded.fetched_at`,
      [
        versionId,
        meta.type || manifestRow.type,
        meta.releaseTime,
        manifestRow.url,
        meta.downloads.client.url,
        meta.downloads.client.sha1,
        meta.downloads.client.size,
        meta.assetIndex.id,
        meta.assetIndex.url,
        meta.assetIndex.sha1,
        meta.assetIndex.size,
        rawText,
        now,
      ],
    );
  }
}

/** 测试与外部工具用：确认缓存文件存在。 */
export function cachedArtifactExists(config: AppConfig, versionId: string): boolean {
  return fileExists(artifactPath(config, versionId, 'en_us'));
}
