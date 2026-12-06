import { writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext, type TestContext } from './helpers';
import { ManifestService } from '../src/server/domain/versions/manifest';
import { VersionFetchService } from '../src/server/domain/versions/fetch';
import {
  ARTIFACT_KINDS,
  artifactPath,
  readArtifact,
} from '../src/server/domain/versions/artifacts';
import { AppError } from '../src/server/lib/http';
import { validateLanguageJson } from '../src/server/domain/versions/fetch';

const contexts: TestContext[] = [];

function setup(options: { tamperZhCn?: boolean } = {}): TestContext {
  const ctx = createTestContext({}, options);
  contexts.push(ctx);
  return ctx;
}

afterEach(() => {
  while (contexts.length > 0) contexts.pop()?.cleanup();
});

describe('版本抓取与缓存', () => {
  it('下载 client.jar 后只解压 en_us.json，并记录四种 artifact', async () => {
    const ctx = setup();
    const manifest = new ManifestService(ctx.db, ctx.config, ctx.server.fetchImpl);
    const fetcher = new VersionFetchService(ctx.db, ctx.config, manifest, ctx.server.fetchImpl);

    const result = await fetcher.fetchVersion('26.4-rc-1', {
      onProgress: () => {
        // 进度回调只验证不抛错
      },
    });
    expect(result.cached).toBe(false);
    expect(ctx.server.jarRequests()).toBe(1);

    for (const kind of ARTIFACT_KINDS) {
      expect(readArtifact(ctx.db, ctx.config, '26.4-rc-1', kind)).not.toBeNull();
    }

    const enUs = readArtifact(ctx.db, ctx.config, '26.4-rc-1', 'en_us');
    expect(enUs?.text).toContain('block.minecraft.packed_ice');
    expect(enUs?.text).not.toContain('Packeis');

    const zhCn = readArtifact(ctx.db, ctx.config, '26.4-rc-1', 'zh_cn');
    expect(zhCn?.text).toContain('浮冰');

    const version = ctx.db.get<{ client_size: number }>(
      'SELECT client_size FROM versions WHERE id = ?',
      ['26.4-rc-1'],
    );
    expect(version?.client_size).toBeGreaterThan(0);
  });

  it('缓存有效时跳过下载；refresh 强制重下', async () => {
    const ctx = setup();
    const manifest = new ManifestService(ctx.db, ctx.config, ctx.server.fetchImpl);
    const fetcher = new VersionFetchService(ctx.db, ctx.config, manifest, ctx.server.fetchImpl);

    await fetcher.fetchVersion('26.4-rc-1');
    expect(ctx.server.jarRequests()).toBe(1);

    const cached = await fetcher.fetchVersion('26.4-rc-1');
    expect(cached.cached).toBe(true);
    expect(ctx.server.jarRequests()).toBe(1);

    const refreshed = await fetcher.fetchVersion('26.4-rc-1', { refresh: true });
    expect(refreshed.cached).toBe(false);
    expect(ctx.server.jarRequests()).toBe(2);
  });

  it('缓存文件被破坏后视为无效并重新下载', async () => {
    const ctx = setup();
    const manifest = new ManifestService(ctx.db, ctx.config, ctx.server.fetchImpl);
    const fetcher = new VersionFetchService(ctx.db, ctx.config, manifest, ctx.server.fetchImpl);

    await fetcher.fetchVersion('26.4-rc-1');
    writeFileSync(artifactPath(ctx.config, '26.4-rc-1', 'en_us'), '{"broken":true}');
    expect(fetcher.isCached('26.4-rc-1')).toBe(false);

    const again = await fetcher.fetchVersion('26.4-rc-1');
    expect(again.cached).toBe(false);
    expect(ctx.server.jarRequests()).toBe(2);
  });

  it('zh_cn sha1/大小校验失败时报 502 并带阶段', async () => {
    const ctx = setup({ tamperZhCn: true });
    const manifest = new ManifestService(ctx.db, ctx.config, ctx.server.fetchImpl);
    const fetcher = new VersionFetchService(ctx.db, ctx.config, manifest, ctx.server.fetchImpl);

    try {
      await fetcher.fetchVersion('26.4-rc-1');
      expect.unreachable('应当校验失败');
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      const appError = error as AppError;
      expect(appError.statusCode).toBe(502);
      expect(appError.code).toBe('UPSTREAM_ERROR');
      expect(appError.details?.phase).toBe('zh_cn');
    }
    expect(fetcher.isCached('26.4-rc-1')).toBe(false);
  });

  it('清单查询与相近版本建议', async () => {
    const ctx = setup();
    const manifest = new ManifestService(ctx.db, ctx.config, ctx.server.fetchImpl);
    const list = await manifest.list('26.4', 10);
    expect(list.items.map((item) => item.id)).toContain('26.4-rc-1');
    expect(list.stale).toBe(false);

    const suggestions = await manifest.suggestions('26.4-rc-2');
    expect(suggestions[0]).toBe('26.4-rc-1');

    const missing = await manifest.findExact('26.4-rc-2');
    expect(missing).toBeNull();
  });

  it('语言 JSON 校验拒绝非字符串值', () => {
    expect(() => validateLanguageJson('{"a":"ok","b":1}', 'en_us')).toThrowError(/字符串/);
    expect(() => validateLanguageJson('[]', 'en_us')).toThrowError(/对象/);
    expect(() => validateLanguageJson('not json', 'en_us')).toThrowError(/JSON/);
    expect(Object.keys(validateLanguageJson('{"a":"ok"}', 'en_us'))).toEqual(['a']);
  });
});
