import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_MARKER = 'modules/meme_resourcepack/assets/minecraft/lang/zh_meme.json';

export const MAIN_LAYER_PATH = 'modules/meme_resourcepack/assets/minecraft/lang/zh_meme.json';
export const SFW_LAYER_PATH = 'modules/lang_sfw/add.json';
export const SFC_LAYER_PATH = 'modules/lang_sfc/add.json';

export interface AppConfig {
  host: string;
  port: number;
  pkgRoot: string;
  dataDir: string;
  repoRoot: string;
  dbPath: string;
  cacheDir: string;
  baselinesDir: string;
  tmpDir: string;
  glossaryFile: string;
  webDistDir: string;
  allowedOrigins: string[];
  manifestUrl: string;
  resourcesBaseUrl: string;
  manifestTtlMs: number;
  fetchTimeoutMs: number;
  downloadTimeoutMs: number;
  logLevel: string;
  openBrowser: boolean;
}

/** 包根目录：src/server/config.ts 与 dist/server/index.js 都会解析到 tools/lang_update/。 */
export const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));

export function findRepoRoot(start: string): string | null {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, REPO_MARKER))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function intFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? value : fallback;
}

function splitEnv(name: string): string[] {
  const raw = process.env[name];
  if (!raw) return [];
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const pkgRoot = overrides.pkgRoot ?? PACKAGE_ROOT;
  const port = overrides.port ?? intFromEnv('PORT', 43779);
  const host = overrides.host ?? (process.env.HOST || '127.0.0.1');
  const dataDir =
    overrides.dataDir ??
    (process.env.DATA_DIR ? resolve(process.env.DATA_DIR) : join(pkgRoot, 'data'));
  const repoRoot =
    overrides.repoRoot ??
    (process.env.REPO_ROOT
      ? resolve(process.env.REPO_ROOT)
      : (findRepoRoot(process.cwd()) ?? findRepoRoot(pkgRoot) ?? process.cwd()));

  const allowedOrigins = [
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    'http://127.0.0.1:38204',
    'http://localhost:38204',
    ...splitEnv('LANG_UPDATE_ORIGINS'),
  ];

  return {
    host,
    port,
    pkgRoot,
    dataDir,
    repoRoot,
    dbPath: overrides.dbPath ?? join(dataDir, 'workbench.sqlite'),
    cacheDir: overrides.cacheDir ?? join(dataDir, 'cache'),
    baselinesDir: overrides.baselinesDir ?? join(dataDir, 'baselines'),
    tmpDir: overrides.tmpDir ?? join(dataDir, 'tmp'),
    glossaryFile: overrides.glossaryFile ?? join(pkgRoot, 'glossary.json'),
    webDistDir: overrides.webDistDir ?? join(pkgRoot, 'dist/web'),
    allowedOrigins: overrides.allowedOrigins ?? allowedOrigins,
    manifestUrl:
      overrides.manifestUrl ??
      (process.env.MANIFEST_URL || 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json'),
    resourcesBaseUrl:
      overrides.resourcesBaseUrl ??
      (process.env.RESOURCES_BASE_URL || 'https://resources.download.minecraft.net'),
    manifestTtlMs: overrides.manifestTtlMs ?? 60 * 60 * 1000,
    fetchTimeoutMs: overrides.fetchTimeoutMs ?? intFromEnv('FETCH_TIMEOUT_MS', 60_000),
    downloadTimeoutMs:
      overrides.downloadTimeoutMs ?? intFromEnv('DOWNLOAD_TIMEOUT_MS', 10 * 60_000),
    logLevel: overrides.logLevel ?? (process.env.LOG_LEVEL || 'info'),
    openBrowser: overrides.openBrowser ?? process.env.OPEN_BROWSER !== '0',
  };
}

export function apiOrigin(port: number): string {
  return `http://127.0.0.1:${port}`;
}

export function webUrl(port: number): string {
  return `http://127.0.0.1:${port}`;
}
