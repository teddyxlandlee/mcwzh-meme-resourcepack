import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { loadConfig, type AppConfig } from '../src/server/config';
import { openDatabase, type Database } from '../src/server/db/database';
import { migrate } from '../src/server/db/migrate';
import { sha1Hex } from '../src/server/lib/hash';
import type { FetchLike } from '../src/server/domain/versions/fetch';
import type { PublishedLayers } from '../src/server/domain/published/layers';
import { nowIso } from '../src/server/lib/time';
import { MAIN_LAYER_PATH, SFC_LAYER_PATH, SFW_LAYER_PATH } from '../src/server/config';

export interface LanguageFixture {
  en: Record<string, string>;
  zh: Record<string, string>;
  main: Record<string, string>;
  sfw: Record<string, string>;
  sfc: Record<string, string>;
}

export interface FixtureServer {
  fetchImpl: FetchLike;
  calls: string[];
  manifestUrl: string;
  resourcesBaseUrl: string;
  versionId: string;
  tamperZhCn: boolean;
  jarRequests(): number;
}

export function buildFixtureServer(versionId = '26.4-rc-1'): {
  server: FixtureServer;
  fixture: LanguageFixture;
} {
  const en: Record<string, string> = {
    'block.minecraft.packed_ice': 'Packed Ice',
    'block.minecraft.chiseled_packed_ice': 'Chiseled Packed Ice',
    'block.minecraft.packed_ice_bricks': 'Packed Ice Bricks',
    'item.minecraft.apple': 'Apple',
    'en.only.key': 'English Only',
    'existing.key': 'Existing Value',
  };
  const zh: Record<string, string> = {
    'block.minecraft.packed_ice': '浮冰',
    'block.minecraft.chiseled_packed_ice': '雕纹浮冰',
    'block.minecraft.packed_ice_bricks': '浮冰砖',
    'item.minecraft.apple': '苹果',
    'existing.key': '现值',
  };
  const main: Record<string, string> = {
    'block.minecraft.packed_ice': '商 品 冰',
    'item.minecraft.apple': '苹果（梗）',
    'existing.key': '人民币',
    'legacy.only': '历史兼容键',
  };
  const sfw: Record<string, string> = {};
  const sfc: Record<string, string> = { 'existing.key': '安全值' };
  const fixture: LanguageFixture = { en, zh, main, sfw, sfc };

  const enUsBytes = strToU8(JSON.stringify(en, null, 2));
  const zhCnText = JSON.stringify(zh, null, 2);
  const zhCnBytes = strToU8(zhCnText);
  const zhCnSha1 = sha1Hex(zhCnBytes);

  const jarBytes = zipSync({
    'assets/minecraft/lang/en_us.json': enUsBytes,
    'assets/minecraft/lang/de_de.json': strToU8(JSON.stringify({ 'block.minecraft.packed_ice': 'Packeis' })),
    'META-INF/MANIFEST.MF': strToU8('Manifest-Version: 1.0\n'),
  });
  const jarSha1 = sha1Hex(jarBytes);

  const assetIndexJson = {
    id: '36',
    objects: {
      'minecraft/lang/zh_cn.json': { hash: zhCnSha1, size: zhCnBytes.byteLength },
    },
  };
  const assetIndexText = JSON.stringify(assetIndexJson);
  const assetIndexSha1 = sha1Hex(assetIndexText);

  const metaUrl = `https://piston-meta.mojang.com/v1/packages/${assetIndexSha1}/fixture.json`;
  const versionMeta = {
    id: versionId,
    type: 'snapshot',
    releaseTime: '2026-12-03T12:29:10+00:00',
    downloads: {
      client: {
        url: `https://piston-data.mojang.com/v1/objects/${jarSha1}/client.jar`,
        sha1: jarSha1,
        size: jarBytes.byteLength,
      },
    },
    assetIndex: {
      id: '36',
      url: `https://piston-meta.mojang.com/v1/packages/${assetIndexSha1}/36.json`,
      sha1: assetIndexSha1,
      size: assetIndexText.length,
    },
  };
  const versionMetaText = JSON.stringify(versionMeta);
  const versionMetaSha1 = sha1Hex(versionMetaText);

  const manifestUrl = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
  const manifestText = JSON.stringify({
    latest: { release: '26.3', snapshot: versionId },
    versions: [
      {
        id: versionId,
        type: 'snapshot',
        url: metaUrl,
        time: '2026-12-03T12:35:52+00:00',
        releaseTime: '2026-12-03T12:29:10+00:00',
        sha1: versionMetaSha1,
        complianceLevel: 1,
      },
      {
        id: '26.4-pre-3',
        type: 'snapshot',
        url: 'https://piston-meta.mojang.com/v1/packages/deadbeef/pre.json',
        time: '2026-11-28T10:00:00+00:00',
        releaseTime: '2026-11-28T09:55:00+00:00',
        sha1: 'deadbeef',
        complianceLevel: 1,
      },
    ],
  });

  const calls: string[] = [];
  const server = {
    versionId,
    manifestUrl,
    resourcesBaseUrl: 'https://resources.download.minecraft.net',
    tamperZhCn: false,
    calls,
    jarRequests(): number {
      return calls.filter((url) => url.endsWith('/client.jar')).length;
    },
    fetchImpl: (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      if (url === manifestUrl) {
        return new Response(manifestText, {
          status: 200,
          headers: { 'content-type': 'application/json', etag: '"fixture"' },
        });
      }
      if (url === metaUrl) {
        return new Response(versionMetaText, { status: 200 });
      }
      if (url === `https://piston-data.mojang.com/v1/objects/${jarSha1}/client.jar`) {
        return new Response(jarBytes, { status: 200 });
      }
      if (url === `https://piston-meta.mojang.com/v1/packages/${assetIndexSha1}/36.json`) {
        return new Response(assetIndexText, { status: 200 });
      }
      if (url === `https://resources.download.minecraft.net/${zhCnSha1.slice(0, 2)}/${zhCnSha1}`) {
        const body = server.tamperZhCn ? strToU8(JSON.stringify({ ...zh, extra: 'x' })) : zhCnBytes;
        return new Response(body, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as FetchLike,
  } satisfies FixtureServer;

  return { server, fixture };
}

export interface TestContext {
  dir: string;
  repoRoot: string;
  config: AppConfig;
  db: Database;
  server: FixtureServer;
  fixture: LanguageFixture;
  cleanup(): void;
}

export function createTestContext(
  languages: Partial<LanguageFixture> = {},
  options: { tamperZhCn?: boolean } = {},
): TestContext {
  const tmpRoot = join(process.cwd(), '.tmp');
  mkdirSync(tmpRoot, { recursive: true });
  const dir = mkdtempSync(join(tmpRoot, 'lu-test-'));
  const repoRoot = join(dir, 'repo');
  const dataDir = join(dir, 'data');
  const webDistDir = join(dir, 'web-dist');
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(webDistDir, { recursive: true });

  const { server, fixture } = buildFixtureServer();
  server.tamperZhCn = options.tamperZhCn === true;

  const merged: LanguageFixture = { ...fixture, ...languages };
  writeRepoLanguageFiles(repoRoot, merged);

  const config = loadConfig({
    dataDir,
    repoRoot,
    glossaryFile: join(dir, 'glossary.json'),
    webDistDir,
    logLevel: 'silent',
    openBrowser: false,
    manifestUrl: server.manifestUrl,
    resourcesBaseUrl: server.resourcesBaseUrl,
    fetchTimeoutMs: 5000,
    downloadTimeoutMs: 5000,
  });

  const db = openDatabase(join(dataDir, 'test.sqlite'));
  migrate(db);

  return {
    dir,
    repoRoot,
    config,
    db,
    server,
    fixture: merged,
    cleanup(): void {
      try {
        db.close();
      } catch {
        // ignore
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function writeRepoLanguageFiles(repoRoot: string, fixture: LanguageFixture): void {
  const writeLayer = (relPath: string, entries: Record<string, string>): void => {
    const absPath = join(repoRoot, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, JSON.stringify(entries, null, 2));
  };
  writeLayer(MAIN_LAYER_PATH, fixture.main);
  writeLayer(SFW_LAYER_PATH, fixture.sfw);
  writeLayer(SFC_LAYER_PATH, fixture.sfc);
}

/** 直接构造 PublishedLayers，避免测试里反复读文件。 */
export function makeLayers(fixture: LanguageFixture): PublishedLayers {
  const build = (
    layer: 'main' | 'sfw' | 'sfc',
    relPath: string,
    entries: Record<string, string>,
  ) => ({
    layer,
    relPath,
    absPath: relPath,
    entries,
    sha1: sha1Hex(JSON.stringify(entries)),
    entryCount: Object.keys(entries).length,
    loadedAt: nowIso(),
  });
  return {
    main: build('main', MAIN_LAYER_PATH, fixture.main),
    sfw: build('sfw', SFW_LAYER_PATH, fixture.sfw),
    sfc: build('sfc', SFC_LAYER_PATH, fixture.sfc),
  };
}

import { buildServices, type AppServices } from '../src/server/services';
import { setSetting } from '../src/server/lib/settings';

/** 用 fixture 的假 HTTP 起一套完整服务；测试不访问真实网络。 */
export function makeServices(context: TestContext): AppServices {
  return buildServices(context.db, context.config, {
    fetchImpl: context.server.fetchImpl,
  });
}

/** 创建 run 并跑完抓取 + 差异；返回 runId。 */
export async function createDiffedRun(
  services: AppServices,
  versionId = '26.4-rc-1',
): Promise<string> {
  const { run } = await services.runs.create(versionId, 'tester');
  await services.runs.fetchAndDiff(run.id, false);
  return run.id;
}

/** 写一份测试专用 safe-words.json，并把设置指向它。 */
export function writeSafeWords(
  context: TestContext,
  replacements: Array<{ from: string; to: { sfw: string | null; sfc: string | null } }>,
): string {
  const path = join(context.dir, 'safe-words.json');
  writeFileSync(
    path,
    JSON.stringify(
      { schemaVersion: 1, updatedAt: '2026-12-06T00:00:00.000Z', replacements },
      null,
      2,
    ),
  );
  setSetting(context.db, 'safeWordsFile', path);
  return path;
}

/** 读取仓库里的某一层，便于断言写回结果。 */
export function readLayer(
  context: TestContext,
  layer: 'main' | 'sfw' | 'sfc',
): Record<string, string> {
  const relPath =
    layer === 'main'
      ? MAIN_LAYER_PATH
      : layer === 'sfw'
        ? SFW_LAYER_PATH
        : SFC_LAYER_PATH;
  return JSON.parse(readFileSync(join(context.repoRoot, relPath), 'utf8')) as Record<string, string>;
}
