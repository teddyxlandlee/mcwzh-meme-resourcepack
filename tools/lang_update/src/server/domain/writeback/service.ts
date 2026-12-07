import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  Layer,
  WritebackApplyDto,
  WritebackAudit,
  WritebackBlocker,
  WritebackDto,
  WritebackInputs,
  WritebackPreviewDto,
  WritebackStats,
} from '../../../shared/domain';
import type { AppConfig } from '../../config';
import { MAIN_LAYER_PATH, SFC_LAYER_PATH, SFW_LAYER_PATH } from '../../config';
import type { Database } from '../../db/database';
import { writeAudit } from '../../lib/audit';
import { sha1Hex } from '../../lib/hash';
import { AppError } from '../../lib/http';
import { newId } from '../../lib/ids';
import { parseJsonColumn } from '../../lib/json';
import { atomicWriteFile, ensureDir } from '../../lib/paths';
import { nowIso } from '../../lib/time';
import type { MatcherRegistry } from '../glossary/matcher';
import type { GlossaryService } from '../glossary/service';
import { markCorrectionsApplied, markCorrectionsDraft } from '../legacy/corrections';
import { runWritebackAudit } from './audit';
import { serializeLanguageFile } from './merge';
import { buildWritebackPlan, type PlanDeps, type WritebackPlan } from './plan';

const LAYER_PATHS: Record<Layer, string> = {
  main: MAIN_LAYER_PATH,
  sfw: SFW_LAYER_PATH,
  sfc: SFC_LAYER_PATH,
};

interface WritebackRow {
  id: string;
  run_id: string;
  status: WritebackDto['status'];
  stats_json: string;
  blockers_json: string;
  warnings_json: string;
  inputs_json: string;
  output_sha1_json: string | null;
  backup_dir: string | null;
  audit_json: string | null;
  created_by: string | null;
  created_at: string;
  applied_at: string | null;
  audited_at: string | null;
  rolled_back_at: string | null;
}

function toDto(row: WritebackRow): WritebackDto {
  return {
    id: row.id,
    runId: row.run_id,
    status: row.status,
    stats: parseJsonColumn<WritebackStats>(row.stats_json, {
      main: { added: 0, changed: 0, kept: 0, removed: 0 },
      sfw: { added: 0, changed: 0, kept: 0, removed: 0 },
      sfc: { added: 0, changed: 0, kept: 0, removed: 0 },
      legacy: { main: 0, sfw: 0, sfc: 0 },
      totalKeys: 0,
    }),
    blockers: parseJsonColumn(row.blockers_json, []),
    warnings: parseJsonColumn(row.warnings_json, []),
    inputs: parseJsonColumn<WritebackInputs>(row.inputs_json, {
      files: { main: '', sfw: '', sfc: '' },
      glossaryHash: '',
      safeWordsHash: '',
      decisionsDigest: '',
      correctionsDigest: '',
    }),
    audit: parseJsonColumn<WritebackAudit | null>(row.audit_json, null),
    backupDir: row.backup_dir,
    outputSha1: parseJsonColumn<Record<Layer, string> | null>(row.output_sha1_json, null),
    createdBy: row.created_by,
    createdAt: row.created_at,
    appliedAt: row.applied_at,
    auditedAt: row.audited_at,
    rolledBackAt: row.rolled_back_at,
  };
}

function inputsEqual(a: WritebackInputs, b: WritebackInputs): boolean {
  return (
    a.files.main === b.files.main &&
    a.files.sfw === b.files.sfw &&
    a.files.sfc === b.files.sfc &&
    a.glossaryHash === b.glossaryHash &&
    a.safeWordsHash === b.safeWordsHash &&
    a.decisionsDigest === b.decisionsDigest &&
    a.correctionsDigest === b.correctionsDigest
  );
}

export class WritebackService {
  private readonly deps: PlanDeps;

  constructor(
    db: Database,
    private readonly config: AppConfig,
    glossary: GlossaryService,
    registry: MatcherRegistry,
  ) {
    this.deps = { db, config, glossary, registry };
    this.db = db;
  }

  private readonly db: Database;

  preview(runId: string, actor: string): WritebackPreviewDto {
    const plan = buildWritebackPlan(this.deps, runId);
    const id = newId();
    const now = nowIso();
    this.db.run(
      `INSERT INTO writebacks (
         id, run_id, status, stats_json, blockers_json, warnings_json, inputs_json,
         created_by, created_at
       ) VALUES (?, ?, 'preview', ?, ?, ?, ?, ?, ?)`,
      [
        id,
        runId,
        JSON.stringify(plan.stats),
        JSON.stringify(plan.blockers),
        JSON.stringify(plan.warnings),
        JSON.stringify(plan.inputs),
        actor,
        now,
      ],
    );
    return {
      writebackId: id,
      stats: plan.stats,
      blockers: plan.blockers,
      warnings: plan.warnings,
      idempotent: plan.idempotent,
      inputs: plan.inputs,
      diffs: plan.diffs,
    };
  }

  apply(
    runId: string,
    params: { writebackId: string; actor: string; ignoreValidationErrors?: boolean },
  ): WritebackApplyDto {
    const { db, config } = this.deps;
    const row = db.get<WritebackRow>('SELECT * FROM writebacks WHERE id = ? AND run_id = ?', [
      params.writebackId,
      runId,
    ]);
    if (!row) {
      throw new AppError(404, 'WRITEBACK_NOT_FOUND', `写回预演不存在：${params.writebackId}`);
    }
    if (row.status !== 'preview') {
      throw new AppError(409, 'WRITEBACK_NOT_FOUND', '只有预演状态的写回可以应用', {
        status: row.status,
      });
    }

    const plan = buildWritebackPlan(this.deps, runId);
    const storedInputs = parseJsonColumn<WritebackInputs | null>(row.inputs_json, null);
    if (!storedInputs || !inputsEqual(storedInputs, plan.inputs)) {
      throw new AppError(409, 'PREVIEW_STALE', '预演之后输入已变化，请重新预演', {
        writebackId: row.id,
        stored: storedInputs,
        current: plan.inputs,
      });
    }
    // 临时逃生阀：只放行 VALIDATION_ERRORS；待办、修正冲突等仍必须处理。
    const ignoredValidationErrors = params.ignoreValidationErrors
      ? plan.blockers.find((blocker) => blocker.code === 'VALIDATION_ERRORS') ?? null
      : null;
    const blockers = ignoredValidationErrors
      ? plan.blockers.filter((blocker) => blocker.code !== 'VALIDATION_ERRORS')
      : plan.blockers;
    if (blockers.length > 0) {
      const first = blockers[0]!;
      throw new AppError(409, first.code, first.message, {
        writebackId: row.id,
        blockers,
      });
    }
    const ignoredDetails = ignoredValidationErrors?.details ?? {};
    const ignoredCount =
      typeof ignoredDetails.count === 'number' ? ignoredDetails.count : 0;
    const ignoredSample = Array.isArray(ignoredDetails.sample)
      ? ignoredDetails.sample.filter((key): key is string => typeof key === 'string')
      : [];
    const warnings: WritebackBlocker[] = ignoredValidationErrors
      ? [
          ...plan.warnings,
          {
            code: 'validation_errors_ignored',
            message: `已人工忽略 ${ignoredCount} 条校验 error 并继续写回（临时绕过，已记入审计）`,
            details: { count: ignoredCount, sample: ignoredSample },
          },
        ]
      : plan.warnings;

    const backupRelDir = `backups/${row.id}`;
    const backupAbsDir = join(config.dataDir, backupRelDir);
    ensureDir(backupAbsDir);
    const beforeTexts: Record<Layer, string> = {
      main: readFileSync(join(config.repoRoot, LAYER_PATHS.main), 'utf8'),
      sfw: readFileSync(join(config.repoRoot, LAYER_PATHS.sfw), 'utf8'),
      sfc: readFileSync(join(config.repoRoot, LAYER_PATHS.sfc), 'utf8'),
    };
    const manifest = {
      writebackId: row.id,
      runId,
      createdAt: nowIso(),
      files: (['main', 'sfw', 'sfc'] as const).map((layer) => {
        const absPath = join(config.repoRoot, LAYER_PATHS[layer]);
        return {
          layer,
          path: LAYER_PATHS[layer],
          absPath,
          sha1: sha1Hex(beforeTexts[layer]),
          size: Buffer.byteLength(beforeTexts[layer], 'utf8'),
          backup: `${backupRelDir}/${layer}.json`,
        };
      }),
    };
    for (const layer of ['main', 'sfw', 'sfc'] as const) {
      writeFileSync(join(backupAbsDir, `${layer}.json`), beforeTexts[layer]);
    }
    writeFileSync(join(backupAbsDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

    const written: Record<Layer, string> = {
      main: serializeLanguageFile(plan.merged.main, plan.styles.main),
      sfw: serializeLanguageFile(plan.merged.sfw, plan.styles.sfw),
      sfc: serializeLanguageFile(plan.merged.sfc, plan.styles.sfc),
    };
    const outputSha1: Record<Layer, string> = {
      main: sha1Hex(written.main),
      sfw: sha1Hex(written.sfw),
      sfc: sha1Hex(written.sfc),
    };
    const now = nowIso();
    for (const layer of ['main', 'sfw', 'sfc'] as const) {
      atomicWriteFile(join(config.repoRoot, LAYER_PATHS[layer]), written[layer]);
    }

    db.transaction(() => {
      db.run(
        `UPDATE writebacks SET
           status = 'applied', stats_json = ?, blockers_json = ?, warnings_json = ?,
           inputs_json = ?, output_sha1_json = ?, backup_dir = ?, applied_at = ?
         WHERE id = ?`,
        [
          JSON.stringify(plan.stats),
          JSON.stringify(blockers),
          JSON.stringify(warnings),
          JSON.stringify(plan.inputs),
          JSON.stringify(outputSha1),
          backupRelDir,
          now,
          row.id,
        ],
      );
      markCorrectionsApplied(db, runId);
      db.run('UPDATE runs SET status = ?, updated_at = ? WHERE id = ?', ['applied', now, runId]);
    });

    writeAudit(db, params.actor, 'writeback.applied', 'run', runId, {
      writebackId: row.id,
      stats: plan.stats,
      backupDir: backupRelDir,
      outputSha1,
      ignoredValidationErrors: ignoredValidationErrors !== null,
      validationErrorCount: ignoredCount,
      validationErrorSample: ignoredSample,
    });

    const audit = runWritebackAudit({
      db,
      config,
      glossary: this.deps.glossary,
      registry: this.deps.registry,
      runId,
      plan,
      appliedTexts: written,
      appliedSha1: outputSha1,
      ignoredValidationErrors: ignoredValidationErrors
        ? { count: ignoredCount, sample: ignoredSample }
        : null,
    });
    const auditNow = nowIso();
    if (audit.status === 'ok') {
      db.transaction(() => {
        db.run(
          `UPDATE writebacks SET status = 'audited', audit_json = ?, audited_at = ? WHERE id = ?`,
          [JSON.stringify(audit), auditNow, row.id],
        );
        db.run('UPDATE runs SET status = ?, updated_at = ? WHERE id = ?', ['audited', auditNow, runId]);
      });
      writeAudit(db, params.actor, 'writeback.audited', 'run', runId, {
        writebackId: row.id,
        checks: audit.checks.map((entry) => ({ id: entry.id, status: entry.status })),
      });
    } else {
      db.run(`UPDATE writebacks SET audit_json = ? WHERE id = ?`, [JSON.stringify(audit), row.id]);
      writeAudit(db, params.actor, 'writeback.audit_failed', 'run', runId, {
        writebackId: row.id,
        issues: audit.checks.filter((entry) => entry.status === 'fail').map((entry) => entry.id),
      });
    }

    const files: Record<Layer, { path: string; sha1: string; backup: string | null }> = {
      main: { path: LAYER_PATHS.main, sha1: outputSha1.main, backup: `${backupRelDir}/main.json` },
      sfw: { path: LAYER_PATHS.sfw, sha1: outputSha1.sfw, backup: `${backupRelDir}/sfw.json` },
      sfc: { path: LAYER_PATHS.sfc, sha1: outputSha1.sfc, backup: `${backupRelDir}/sfc.json` },
    };
    return {
      writeback: this.get(row.id),
      files,
      audit,
    };
  }

  rollback(runId: string, params: { writebackId: string; actor: string }): WritebackDto {
    const { db, config } = this.deps;
    const row = db.get<WritebackRow>('SELECT * FROM writebacks WHERE id = ? AND run_id = ?', [
      params.writebackId,
      runId,
    ]);
    if (!row) {
      throw new AppError(404, 'WRITEBACK_NOT_FOUND', `写回不存在：${params.writebackId}`);
    }
    if (row.status !== 'applied' && row.status !== 'audited') {
      throw new AppError(409, 'WRITEBACK_NOT_FOUND', '只有 applied/audited 的写回可以撤回', {
        status: row.status,
      });
    }
    const latest = db.get<{ id: string }>(
      `SELECT id FROM writebacks WHERE run_id = ? AND status IN ('applied','audited')
       ORDER BY applied_at DESC LIMIT 1`,
      [runId],
    );
    if (!latest || latest.id !== row.id) {
      throw new AppError(409, 'WRITEBACK_NOT_FOUND', '只允许撤回最新一次写回', {
        latest: latest?.id ?? null,
      });
    }
    const outputSha1 = parseJsonColumn<Record<Layer, string> | null>(row.output_sha1_json, null);
    if (!outputSha1 || !row.backup_dir) {
      throw new AppError(409, 'WRITEBACK_NOT_FOUND', '该写回缺少备份或输出指纹，无法撤回');
    }
    const currentTexts: Record<Layer, string> = {
      main: readFileSync(join(config.repoRoot, LAYER_PATHS.main), 'utf8'),
      sfw: readFileSync(join(config.repoRoot, LAYER_PATHS.sfw), 'utf8'),
      sfc: readFileSync(join(config.repoRoot, LAYER_PATHS.sfc), 'utf8'),
    };
    const changed = (['main', 'sfw', 'sfc'] as const).filter(
      (layer) => sha1Hex(currentTexts[layer]) !== outputSha1[layer],
    );
    if (changed.length > 0) {
      throw new AppError(409, 'FILE_CHANGED', '写回之后文件被外部改动，拒绝覆盖', {
        layers: changed,
      });
    }
    const backups: Record<Layer, string> = {
      main: readFileSync(join(config.dataDir, row.backup_dir, 'main.json'), 'utf8'),
      sfw: readFileSync(join(config.dataDir, row.backup_dir, 'sfw.json'), 'utf8'),
      sfc: readFileSync(join(config.dataDir, row.backup_dir, 'sfc.json'), 'utf8'),
    };
    for (const layer of ['main', 'sfw', 'sfc'] as const) {
      atomicWriteFile(join(config.repoRoot, LAYER_PATHS[layer]), backups[layer]);
    }
    const now = nowIso();
    db.transaction(() => {
      markCorrectionsDraft(db, runId);
      db.run(
        `UPDATE writebacks SET status = 'rolled_back', rolled_back_at = ? WHERE id = ?`,
        [now, row.id],
      );
      db.run('UPDATE runs SET status = ?, updated_at = ? WHERE id = ?', [
        'rolled_back',
        now,
        runId,
      ]);
    });
    writeAudit(db, params.actor, 'writeback.rolled_back', 'run', runId, {
      writebackId: row.id,
      restored: ['main', 'sfw', 'sfc'],
    });
    return this.get(row.id);
  }

  get(writebackId: string): WritebackDto {
    const row = this.db.get<WritebackRow>('SELECT * FROM writebacks WHERE id = ?', [writebackId]);
    if (!row) {
      throw new AppError(404, 'WRITEBACK_NOT_FOUND', `写回不存在：${writebackId}`);
    }
    return toDto(row);
  }

  latest(runId: string): WritebackDto | null {
    const row = this.db.get<WritebackRow>(
      'SELECT * FROM writebacks WHERE run_id = ? ORDER BY created_at DESC LIMIT 1',
      [runId],
    );
    return row ? toDto(row) : null;
  }

  list(runId: string): WritebackDto[] {
    return this.db
      .all<WritebackRow>('SELECT * FROM writebacks WHERE run_id = ? ORDER BY created_at DESC', [
        runId,
      ])
      .map(toDto);
  }

  latestAudited(runId: string): WritebackDto | null {
    const row = this.db.get<WritebackRow>(
      `SELECT * FROM writebacks WHERE run_id = ? AND status IN ('audited','applied')
       ORDER BY created_at DESC LIMIT 1`,
      [runId],
    );
    return row ? toDto(row) : null;
  }
}

export { LAYER_PATHS };
