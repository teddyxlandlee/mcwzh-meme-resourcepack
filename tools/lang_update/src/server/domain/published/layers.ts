import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Layer } from '../../../shared/domain';
import { SFC_LAYER_PATH, SFW_LAYER_PATH, MAIN_LAYER_PATH } from '../../config';
import { sha1Hex } from '../../lib/hash';
import { AppError } from '../../lib/http';
import { fileExists } from '../../lib/paths';
import { nowIso } from '../../lib/time';

export interface LoadedLayer {
  layer: Layer;
  relPath: string;
  absPath: string;
  entries: Record<string, string>;
  sha1: string;
  entryCount: number;
  loadedAt: string;
}

export interface PublishedLayers {
  main: LoadedLayer;
  sfw: LoadedLayer;
  sfc: LoadedLayer;
}

interface LayerSpec {
  layer: Layer;
  relPath: string;
}

const LAYER_SPECS: LayerSpec[] = [
  { layer: 'main', relPath: MAIN_LAYER_PATH },
  { layer: 'sfw', relPath: SFW_LAYER_PATH },
  { layer: 'sfc', relPath: SFC_LAYER_PATH },
];

export function parseLanguageFile(text: string, relPath: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new AppError(409, 'REPO_FILES_INVALID', `语言文件不是合法 JSON：${relPath}`, {
      path: relPath,
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AppError(409, 'REPO_FILES_INVALID', `语言文件顶层必须是对象：${relPath}`, {
      path: relPath,
    });
  }
  const entries: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== 'string') {
      throw new AppError(409, 'REPO_FILES_INVALID', `语言文件的值必须是字符串：${relPath}#${key}`, {
        path: relPath,
        key,
      });
    }
    entries[key] = value;
  }
  return entries;
}

export function loadPublishedLayers(repoRoot: string): PublishedLayers {
  const missing = LAYER_SPECS.filter((spec) => !fileExists(join(repoRoot, spec.relPath))).map(
    (spec) => spec.relPath,
  );
  if (missing.length > 0) {
    throw new AppError(
      409,
      'REPO_FILES_MISSING',
      '找不到已发布的语言文件，请从仓库目录启动（或用 REPO_ROOT 指定仓库根）',
      { repoRoot, missing },
    );
  }

  const loaded: Partial<Record<Layer, LoadedLayer>> = {};
  for (const spec of LAYER_SPECS) {
    const absPath = join(repoRoot, spec.relPath);
    const text = readFileSync(absPath, 'utf8');
    const entries = parseLanguageFile(text, spec.relPath);
    loaded[spec.layer] = {
      layer: spec.layer,
      relPath: spec.relPath,
      absPath,
      entries,
      sha1: sha1Hex(text),
      entryCount: Object.keys(entries).length,
      loadedAt: nowIso(),
    };
  }

  return { main: loaded.main!, sfw: loaded.sfw!, sfc: loaded.sfc! };
}

export interface PublishedValue {
  key: string;
  main: string | null;
  sfw: string | null;
  sfc: string | null;
}

/** 按精确 key 查当前已发布三层值；缺失记 null，不回退、不模糊匹配。 */
export function lookupPublishedValues(repoRoot: string, keys: string[]): PublishedValue[] {
  const layers = loadPublishedLayers(repoRoot);
  return keys.map((key) => ({
    key,
    main: layers.main.entries[key] ?? null,
    sfw: layers.sfw.entries[key] ?? null,
    sfc: layers.sfc.entries[key] ?? null,
  }));
}
