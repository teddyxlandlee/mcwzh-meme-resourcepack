import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from './helpers';
import { createTestContext } from './helpers';
import { buildServices, type AppServices } from '../src/server/services';
import { nowIso } from '../src/server/lib/time';
import type { ChildProcessLike, SpawnLike } from '../src/server/domain/build/service';

const contexts: TestContext[] = [];

afterEach(() => {
  while (contexts.length > 0) contexts.pop()?.cleanup();
});

interface SpawnScript {
  stdout?: string[];
  stderr?: string[];
  code: number | null;
  onRun?: () => void;
}

function fakeSpawn(script: SpawnScript): SpawnLike {
  const factory: SpawnLike = () => {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const emit = (event: string, ...args: unknown[]): void => {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    };
    const stream = (): { on: (event: 'data', cb: (chunk: Buffer | string) => void) => void } => ({
      on: (event, callback) => {
        const list = listeners.get(`${event}:${Math.random()}`) ?? [];
        void list;
        // 所有 stdout/stderr 监听器统一收集到 data 事件。
        const bucket = listeners.get('data') ?? [];
        bucket.push(callback as (...args: unknown[]) => void);
        listeners.set('data', bucket);
        void event;
      },
    });
    const child: ChildProcessLike = {
      stdout: stream(),
      stderr: stream(),
      on: (event, callback) => {
        const bucket = listeners.get(event) ?? [];
        bucket.push(callback as (...args: unknown[]) => void);
        listeners.set(event, bucket);
      },
    };
    setTimeout(() => {
      script.onRun?.();
      for (const chunk of script.stdout ?? []) emit('data', `${chunk}\n`);
      for (const chunk of script.stderr ?? []) emit('data', `${chunk}\n`);
      emit('close', script.code);
    }, 0);
    return child;
  };
  return factory;
}

function seedBuildable(context: TestContext): string {
  // 打包前置文件
  writeFileSync(join(context.repoRoot, 'preset_build.js'), '// fake preset_build\n');
  mkdirSync(join(context.repoRoot, 'node_modules', 'memepack-builder'), { recursive: true });
  writeFileSync(join(context.repoRoot, 'node_modules', 'memepack-builder', 'package.json'), '{"name":"memepack-builder"}');
  mkdirSync(join(context.repoRoot, 'mappings'), { recursive: true });
  writeFileSync(join(context.repoRoot, 'mappings', 'all_mappings'), '[]');
  mkdirSync(join(context.repoRoot, 'modules'), { recursive: true });
  writeFileSync(join(context.repoRoot, 'modules', 'priority.txt'), 'meme_resourcepack\n');

  const runId = 'run-build';
  const now = nowIso();
  context.db.run(
    `INSERT INTO versions (id, type, release_time, meta_url, metadata_json, fetched_at)
     VALUES ('26.4-rc-1', 'snapshot', ?, 'fixture', '{}', ?)`,
    ['2026-12-03T12:29:10+00:00', now],
  );
  context.db.run(
    `INSERT INTO runs (id, version_id, status, stats_json, created_at, updated_at, diffed_at)
     VALUES (?, '26.4-rc-1', 'audited', '{}', ?, ?, ?)`,
    [runId, now, now, now],
  );
  context.db.run(
    `INSERT INTO writebacks (
       id, run_id, status, stats_json, inputs_json, audit_json, created_at, applied_at, audited_at
     ) VALUES ('wb-1', ?, 'audited', '{}', '{}', ?, ?, ?, ?)`,
    [runId, JSON.stringify({ status: 'ok', checks: [], completedAt: now }), now, now, now],
  );
  return runId;
}

function makeBuildServices(context: TestContext, script: SpawnScript): AppServices {
  return buildServices(context.db, context.config, {
    fetchImpl: context.server.fetchImpl,
    spawnImpl: fakeSpawn(script),
  });
}

function writeOutputs(context: TestContext, count = 8): void {
  const dir = join(context.repoRoot, 'builds');
  mkdirSync(dir, { recursive: true });
  for (let index = 0; index < count; index += 1) {
    const name = `mcwzh-meme_v1.9.0_${index}.zip`;
    writeFileSync(join(dir, name), `zip-${index}`);
  }
}

describe('打包', () => {
  it('前置条件缺失时拒绝并列出缺失项', async () => {
    const context = createTestContext();
    contexts.push(context);
    const services = makeBuildServices(context, { code: 0 });
    const runId = 'run-build';
    const now = nowIso();
    context.db.run(
      `INSERT INTO versions (id, type, release_time, meta_url, metadata_json, fetched_at)
       VALUES ('26.4-rc-1', 'snapshot', ?, 'fixture', '{}', ?)`,
      ['2026-12-03T12:29:10+00:00', now],
    );
    context.db.run(
      `INSERT INTO runs (id, version_id, status, stats_json, created_at, updated_at)
       VALUES (?, '26.4-rc-1', 'diffed', '{}', ?, ?)`,
      [runId, now, now],
    );
    expect(() => services.build.create(runId, 'tester')).toThrowError(/打包前置条件不满足/);
    const prerequisites = services.build.prerequisites();
    expect(prerequisites.filter((entry) => !entry.ok).map((entry) => entry.path)).toContain(
      'preset_build.js',
    );
  });

  it('调用脚本、捕获日志、扫描产物、恢复 mappings/mapping.json（原本不存在则删除）', async () => {
    const context = createTestContext();
    contexts.push(context);
    const runId = seedBuildable(context);
    const services = makeBuildServices(context, {
      stdout: ['[build] module loaded', '[build] wrote 8 presets'],
      stderr: ['[warn] deprecation'],
      code: 0,
      onRun: () => {
        writeFileSync(join(context.repoRoot, 'mappings', 'mapping.json'), '{"generated":true}');
        writeOutputs(context, 8);
      },
    });

    const created = services.build.create(runId, 'tester');
    const logs: string[] = [];
    const finished = await services.build.run(created.id, (line) => logs.push(line));
    expect(finished.status).toBe('succeeded');
    expect(finished.outputs).toHaveLength(8);
    expect(finished.outputs[0]!.path).toMatch(/^builds\/mcwzh-meme_/);
    expect(finished.outputs[0]!.size).toBeGreaterThan(0);
    expect(finished.outputs[0]!.sha1).toMatch(/^[0-9a-f]{40}$/);
    expect(finished.log).toContain('module loaded');
    expect(finished.log).toContain('deprecation');
    expect(logs).toContain('[build] wrote 8 presets');
    expect(existsSync(join(context.repoRoot, 'mappings', 'mapping.json'))).toBe(false);
    expect(context.db.get<{ status: string }>('SELECT status FROM runs WHERE id = ?', [runId])?.status).toBe(
      'built',
    );
    const audits = context.db.all<{ action: string }>(
      'SELECT action FROM audit_log WHERE entity_id = ? ORDER BY id',
      [runId],
    );
    expect(audits.some((row) => row.action === 'build.succeeded')).toBe(true);
  });

  it('脚本失败保留日志末尾，且不冒充成功；mapping.json 仍恢复原状', async () => {
    const context = createTestContext();
    contexts.push(context);
    const runId = seedBuildable(context);
    writeFileSync(join(context.repoRoot, 'mappings', 'mapping.json'), '{"original":true}');
    const services = makeBuildServices(context, {
      stdout: ['[build] start'],
      stderr: ['[error] boom'],
      code: 1,
      onRun: () => {
        writeFileSync(join(context.repoRoot, 'mappings', 'mapping.json'), '{"generated":true}');
      },
    });
    const created = services.build.create(runId, 'tester');
    const finished = await services.build.run(created.id);
    expect(finished.status).toBe('failed');
    expect(finished.error?.code).toBe('BUILD_FAILED');
    expect(finished.log).toContain('boom');
    expect(finished.outputs).toEqual([]);
    expect(readFileSync(join(context.repoRoot, 'mappings', 'mapping.json'), 'utf8')).toBe(
      '{"original":true}',
    );
    expect(context.db.get<{ status: string }>('SELECT status FROM runs WHERE id = ?', [runId])?.status).toBe(
      'audited',
    );
    const audits = context.db.all<{ action: string }>(
      'SELECT action FROM audit_log WHERE entity_id = ? ORDER BY id',
      [runId],
    );
    expect(audits.some((row) => row.action === 'build.failed')).toBe(true);
  });

  it('最近一次写回未 audited 时不能打包', async () => {
    const context = createTestContext();
    contexts.push(context);
    const runId = seedBuildable(context);
    context.db.run("UPDATE writebacks SET status = 'applied', audit_json = NULL WHERE id = 'wb-1'");
    const services = makeBuildServices(context, { code: 0 });
    expect(() => services.build.create(runId, 'tester')).toThrowError(/尚未通过复查/);
  });
});
