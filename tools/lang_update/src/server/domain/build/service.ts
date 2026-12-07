import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  BuildDto,
  BuildOutputDto,
  BuildPrerequisiteDto,
} from '../../../shared/domain';
import type { AppConfig } from '../../config';
import type { Database } from '../../db/database';
import { writeAudit } from '../../lib/audit';
import { sha1Hex } from '../../lib/hash';
import { AppError } from '../../lib/http';
import { newId } from '../../lib/ids';
import { parseJsonColumn } from '../../lib/json';
import { nowIso } from '../../lib/time';
import type { WritebackService } from '../writeback/service';

const LOG_LIMIT = 200 * 1024;
const OUTPUT_PREFIX = 'mcwzh-meme_';

interface BuildRow {
  id: string;
  run_id: string;
  writeback_id: string | null;
  status: BuildDto['status'];
  target: string;
  command: string;
  log: string | null;
  outputs_json: string | null;
  error_json: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface ChildProcessLike {
  stdout?: { on(event: 'data', listener: (chunk: Buffer | string) => void): void } | null;
  stderr?: { on(event: 'data', listener: (chunk: Buffer | string) => void): void } | null;
  on(event: 'close', listener: (code: number | null, signal?: string) => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
}

export type SpawnLike = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
) => ChildProcessLike;

export interface BuildDeps {
  db: Database;
  config: AppConfig;
  writeback: WritebackService;
  spawnImpl?: SpawnLike;
}

function toDto(row: BuildRow): BuildDto {
  return {
    id: row.id,
    runId: row.run_id,
    writebackId: row.writeback_id,
    status: row.status,
    target: row.target,
    log: row.log,
    outputs: parseJsonColumn<BuildOutputDto[]>(row.outputs_json, []),
    error: parseJsonColumn<BuildDto['error']>(row.error_json, null),
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function appendLog(current: string, chunk: string): string {
  const next = current + chunk;
  return next.length <= LOG_LIMIT ? next : next.slice(next.length - LOG_LIMIT);
}

export class BuildService {
  constructor(private readonly deps: BuildDeps) {}

  prerequisites(): BuildPrerequisiteDto[] {
    const root = this.deps.config.repoRoot;
    const entries: Array<[string, string, string]> = [
      ['script', 'preset_build.js 脚本', 'preset_build.js'],
      ['dependency', 'memepack-builder 依赖', 'node_modules/memepack-builder'],
      ['mappings', 'mappings/all_mappings', 'mappings/all_mappings'],
      ['priority', 'modules/priority.txt', 'modules/priority.txt'],
    ];
    return entries.map(([id, label, relPath]) => ({
      id,
      label,
      path: relPath,
      ok: existsSync(join(root, relPath)),
    }));
  }

  ready(): boolean {
    return this.prerequisites().every((entry) => entry.ok);
  }

  assertPrerequisites(runId: string): void {
    const missing = this.prerequisites().filter((entry) => !entry.ok);
    if (missing.length > 0) {
      throw new AppError(409, 'BUILD_PREREQUISITE', '打包前置条件不满足', {
        missing: missing.map((entry) => entry.path),
        prerequisites: missing,
      });
    }
    const latest = this.deps.writeback.latestAudited(runId);
    if (!latest || latest.status !== 'audited' || latest.audit?.status !== 'ok') {
      throw new AppError(409, 'BUILD_PREREQUISITE', '最近一次写回尚未通过复查，不能打包', {
        writeback: latest
          ? { id: latest.id, status: latest.status, audit: latest.audit?.status ?? null }
          : null,
      });
    }
  }

  create(runId: string, actor: string): BuildDto {
    this.assertPrerequisites(runId);
    const latest = this.deps.writeback.latestAudited(runId);
    const id = newId();
    const now = nowIso();
    this.deps.db.run(
      `INSERT INTO builds (id, run_id, writeback_id, status, target, command, created_at)
       VALUES (?, ?, ?, 'queued', 'preset-all', ?, ?)`,
      [id, runId, latest?.id ?? null, 'node preset_build.js', now],
    );
    writeAudit(this.deps.db, actor, 'build.queued', 'run', runId, {
      buildId: id,
      writebackId: latest?.id ?? null,
    });
    return this.get(id);
  }

  async run(
    buildId: string,
    onLog?: (message: string) => void,
    onProgress?: (update: { phase: string; progress: number; message: string }) => void,
  ): Promise<BuildDto> {
    const { db, config } = this.deps;
    const row = db.get<BuildRow>('SELECT * FROM builds WHERE id = ?', [buildId]);
    if (!row) throw new AppError(404, 'NOT_FOUND', `打包记录不存在：${buildId}`);
    const spawnImpl = this.deps.spawnImpl ?? (nodeSpawn as unknown as SpawnLike);
    const startedAt = nowIso();
    const startMs = Date.now();
    db.run(`UPDATE builds SET status = 'running', started_at = ? WHERE id = ?`, [startedAt, buildId]);
    onProgress?.({ phase: 'build', progress: 0.05, message: '开始打包（node preset_build.js）' });

    const mappingPath = join(config.repoRoot, 'mappings', 'mapping.json');
    const mappingExisted = existsSync(mappingPath);
    const mappingOriginal = mappingExisted ? readFileSync(mappingPath) : null;

    let log = '';
    const pushLog = (chunk: string): void => {
      log = appendLog(log, chunk);
      for (const line of chunk.split(/\r?\n/)) {
        if (line.length > 0) onLog?.(line);
      }
      onProgress?.({ phase: 'build', progress: 0.5, message: '打包进行中' });
      db.run('UPDATE builds SET log = ? WHERE id = ?', [log, buildId]);
    };

    const exitCode = await new Promise<number | null>((resolve) => {
      let settled = false;
      let child: ChildProcessLike;
      try {
        child = spawnImpl('node', ['preset_build.js'], {
          cwd: config.repoRoot,
          env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
        });
      } catch (error) {
        pushLog(`启动失败：${error instanceof Error ? error.message : String(error)}\n`);
        resolve(-1);
        return;
      }
      child.stdout?.on('data', (chunk) => pushLog(chunk.toString()));
      child.stderr?.on('data', (chunk) => pushLog(chunk.toString()));
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        resolve(code);
      });
      child.on('error', (error) => {
        if (settled) return;
        settled = true;
        pushLog(`子进程错误：${error.message}\n`);
        resolve(-1);
      });
    });

    try {
      if (mappingOriginal === null) {
        rmSync(mappingPath, { force: true });
      } else {
        writeFileSync(mappingPath, mappingOriginal);
      }
    } catch (error) {
      pushLog(`恢复 mappings/mapping.json 失败：${error instanceof Error ? error.message : String(error)}\n`);
    }

    const finishedAt = nowIso();
    if (exitCode !== 0) {
      const error = { code: 'BUILD_FAILED', message: `preset_build.js 退出码 ${exitCode}` };
      db.run(
        `UPDATE builds SET status = 'failed', log = ?, error_json = ?, finished_at = ? WHERE id = ?`,
        [log, JSON.stringify(error), finishedAt, buildId],
      );
      writeAudit(db, null, 'build.failed', 'run', row.run_id, {
        buildId,
        exitCode,
        logTail: log.slice(-2000),
      });
      onProgress?.({ phase: 'build', progress: 1, message: '打包失败' });
      return this.get(buildId);
    }

    const outputs = this.scanOutputs(startMs);
    db.run(
      `UPDATE builds SET status = 'succeeded', log = ?, outputs_json = ?, error_json = NULL, finished_at = ? WHERE id = ?`,
      [log, JSON.stringify(outputs), finishedAt, buildId],
    );
    db.run('UPDATE runs SET status = ?, updated_at = ? WHERE id = ?', ['built', finishedAt, row.run_id]);
    writeAudit(db, null, 'build.succeeded', 'run', row.run_id, {
      buildId,
      outputs: outputs.map((output) => output.path),
    });
    onProgress?.({ phase: 'build', progress: 1, message: `打包完成，产出 ${outputs.length} 个 zip` });
    return this.get(buildId);
  }

  get(buildId: string): BuildDto {
    const row = this.deps.db.get<BuildRow>('SELECT * FROM builds WHERE id = ?', [buildId]);
    if (!row) throw new AppError(404, 'NOT_FOUND', `打包记录不存在：${buildId}`);
    return toDto(row);
  }

  list(limit = 50): BuildDto[] {
    return this.deps.db
      .all<BuildRow>('SELECT * FROM builds ORDER BY created_at DESC LIMIT ?', [limit])
      .map(toDto);
  }

  listForRun(runId: string, limit = 20): BuildDto[] {
    return this.deps.db
      .all<BuildRow>('SELECT * FROM builds WHERE run_id = ? ORDER BY created_at DESC LIMIT ?', [
        runId,
        limit,
      ])
      .map(toDto);
  }

  private scanOutputs(startMs: number): BuildOutputDto[] {
    const buildsDir = join(this.deps.config.repoRoot, 'builds');
    if (!existsSync(buildsDir)) return [];
    const outputs: BuildOutputDto[] = [];
    for (const name of readdirSync(buildsDir)) {
      if (!name.startsWith(OUTPUT_PREFIX) || !name.endsWith('.zip')) continue;
      const absPath = join(buildsDir, name);
      const stat = statSync(absPath);
      if (stat.mtimeMs < startMs) continue;
      outputs.push({
        path: `builds/${name}`,
        size: stat.size,
        sha1: sha1Hex(readFileSync(absPath)),
        modifiedAt: stat.mtime.toISOString(),
      });
    }
    outputs.sort((a, b) => (a.path < b.path ? -1 : 1));
    return outputs;
  }
}
