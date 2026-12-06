import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve, sep } from 'node:path';

export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

export function fileExists(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function readJsonFile<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

/** 原子写：先写同目录临时文件，再 rename 覆盖。 */
export function atomicWriteFile(path: string, data: string | Uint8Array): void {
  ensureDir(dirname(path));
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, path);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // 忽略清理失败
    }
    throw error;
  }
}

export function atomicWriteJson(path: string, value: unknown): void {
  atomicWriteFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** 把相对路径解析到 root 下；越界直接报错。 */
export function safeJoin(root: string, relPath: string): string {
  const absRoot = resolve(root);
  const abs = resolve(absRoot, relPath);
  if (abs !== absRoot && !abs.startsWith(absRoot + sep)) {
    throw new Error(`路径越界：${relPath}`);
  }
  return abs;
}

export function relativeTo(root: string, absPath: string): string {
  const absRoot = resolve(root);
  const abs = resolve(absPath);
  if (abs === absRoot) return '.';
  if (!abs.startsWith(absRoot + sep)) {
    throw new Error(`路径不在 root 下：${absPath}`);
  }
  return abs.slice(absRoot.length + 1).split(sep).join('/');
}

export function resetDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
  ensureDir(dir);
}

export function fileSize(path: string): number {
  return statSync(path).size;
}

export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function exists(path: string): boolean {
  return existsSync(path);
}
