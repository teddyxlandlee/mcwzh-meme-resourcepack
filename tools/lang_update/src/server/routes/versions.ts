import type { FastifyInstance } from 'fastify';
import type { VersionDetailDto } from '../../shared/domain';
import { listVersionsQuerySchema } from '../../shared/api';
import { AppError, parseInput } from '../lib/http';
import type { AppServices } from '../services';
import type { VersionArtifactRow, VersionRow } from '../domain/versions/types';

export async function registerVersionRoutes(
  app: FastifyInstance,
  services: AppServices,
): Promise<void> {
  const { db, manifest, baselines } = services;

  app.get('/api/versions', async (request) => {
    const query = parseInput(listVersionsQuerySchema, request.query);
    const result = await manifest.list(query.query, query.limit);
    return result;
  });

  app.post('/api/manifest/refresh', async () => {
    try {
      await manifest.refresh();
    } catch (error) {
      throw new AppError(502, 'UPSTREAM_ERROR', '刷新 Mojang 版本清单失败', {
        phase: 'manifest',
        url: services.config.manifestUrl,
        cause: error instanceof Error ? error.message : String(error),
      });
    }
    const cache = manifest.getCacheInfo();
    return { refreshedAt: cache.fetchedAt, latest: cache.latest };
  });

  app.get('/api/versions/:id', async (request) => {
    const versionId = (request.params as { id: string }).id;
    await manifest.ensureFresh();
    const manifestRow = await manifest.findExact(versionId);
    if (!manifestRow) {
      throw new AppError(404, 'VERSION_NOT_FOUND', `${versionId} 不在 Mojang 版本清单中`, {
        suggestions: await manifest.suggestions(versionId),
      });
    }

    const version = db.get<VersionRow>('SELECT * FROM versions WHERE id = ?', [versionId]);
    const artifacts = db.all<VersionArtifactRow>(
      'SELECT * FROM version_artifacts WHERE version_id = ?',
      [versionId],
    );
    const detail: VersionDetailDto = {
      id: manifestRow.id,
      type: manifestRow.type,
      releaseTime: manifestRow.release_time,
      time: manifestRow.time,
      manifestSha1: manifestRow.sha1,
      fetched: artifacts.length >= 4,
      client:
        version?.client_sha1 && version.client_size !== null
          ? { sha1: version.client_sha1, size: version.client_size }
          : null,
      assetIndex:
        version?.asset_index_sha1 && version.asset_index_size !== null
          ? {
              id: version.asset_index_id ?? '',
              sha1: version.asset_index_sha1,
              size: version.asset_index_size,
            }
          : null,
      artifacts: artifacts.map((artifact) => ({
        kind: artifact.kind,
        sha1: artifact.sha1,
        size: artifact.size,
        fetchedAt: artifact.fetched_at,
      })),
      isBaseline: baselines.get(versionId) !== null,
    };
    return detail;
  });
}
