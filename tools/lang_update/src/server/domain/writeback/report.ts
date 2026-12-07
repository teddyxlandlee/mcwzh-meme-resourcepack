import type {
  DecisionDto,
  ReportFormat,
  RunDetailDto,
  ValidationSummary,
  WritebackDto,
} from '../../../shared/domain';
import type { Database } from '../../db/database';
import { AppError } from '../../lib/http';
import { parseJsonColumn } from '../../lib/json';
import { formatCount, formatMoney } from '../../../shared/money';
import type { GlossaryService } from '../glossary/service';
import type { RunService } from '../runs/service';
import { listCorrections } from '../legacy/corrections';
import { queueCounts } from '../review/queue';
import { validationSummary } from '../validation/recompute';
import type { WritebackService } from './service';

export interface ReportOutput {
  content: string;
  contentType: string;
  filename: string;
}

function fmt(value: string | null | undefined): string {
  return value === null || value === undefined ? '—' : value;
}

function table(headers: string[], rows: string[][]): string {
  const head = `| ${headers.join(' | ')} |`;
  const sep = `| ${headers.map(() => '---').join(' | ')} |`;
  return [head, sep, ...rows.map((row) => `| ${row.join(' | ')} |`)].join('\n');
}

function layerStats(
  label: string,
  stats: { added: number; changed: number; kept: number; removed: number },
): string[] {
  return [label, String(stats.added), String(stats.changed), String(stats.kept), String(stats.removed)];
}

export class ReportService {
  constructor(
    private readonly db: Database,
    private readonly runs: RunService,
    private readonly glossary: GlossaryService,
    private readonly writeback: WritebackService,
  ) {}

  runReport(runId: string, format: ReportFormat): ReportOutput {
    const run = this.runs.get(runId);
    const counts = queueCounts(this.db, runId);
    const validation = validationSummary(this.db, runId);
    const batches = this.batchSummary(runId);
    const writeback = this.writeback.latest(runId);
    const corrections = listCorrections(this.db, runId);
    const decisions = this.decisions(runId);

    const payload = {
      run,
      counts,
      validation,
      batches,
      writeback,
      corrections,
      decisions,
      generatedAt: new Date().toISOString(),
    };
    if (format === 'json') {
      return {
        content: `${JSON.stringify(payload, null, 2)}\n`,
        contentType: 'application/json; charset=utf-8',
        filename: `run-${run.version.id}-report.json`,
      };
    }

    const lines: string[] = [];
    lines.push(`# 本轮汇总：${run.version.id}`, '');
    lines.push(`- run：\`${run.id}\``);
    lines.push(`- 状态：${run.status}`);
    lines.push(`- 基线：${run.baseline?.versionId ?? '未归档'}`);
    lines.push(`- 生成时间：${payload.generatedAt}`);
    lines.push(`- 术语哈希：\`${this.glossary.getMeta().approvedHash.slice(0, 19)}…\``);
    lines.push('');
    lines.push('## 五类变化', '');
    lines.push(
      table(
        ['类别', '数量'],
        [
          ['new', String(run.stats?.categories.new ?? '未知')],
          ['en_only', String(run.stats?.categories.en_only ?? '未知')],
          ['changed_zh', String(run.stats?.categories.changed_zh ?? '未知')],
          ['changed_en', String(run.stats?.categories.changed_en ?? '未知')],
          ['removed', String(run.stats?.categories.removed ?? '未知')],
        ],
      ),
    );
    lines.push('', '## 裁决', '');
    lines.push(
      table(
        ['keep', 'modify', 'skip', '待办'],
        [[
          String(counts.byDecision.keep ?? 0),
          String(counts.byDecision.modify ?? 0),
          String(counts.byDecision.skip ?? 0),
          String(counts.byDecision.pending ?? 0),
        ]],
      ),
    );
    lines.push('', '## 校验', '');
    lines.push(
      table(
        ['error', 'warn', 'ok', 'skipped', 'pending'],
        [[
          String(validation.error),
          String(validation.warn),
          String(validation.ok),
          String(validation.skipped),
          String(validation.pending),
        ]],
      ),
    );
    lines.push('', '## AI 批次与成本', '');
    lines.push(
      table(
        ['批次', '成功', '失败', '预算跳过', '缓存', '输入 tokens', '输出 tokens', '估算费用'],
        [[
          String(batches.batches),
          String(batches.succeeded),
          String(batches.failed),
          String(batches.skippedBudget),
          String(batches.cached),
          formatCount(batches.inputTokens),
          formatCount(batches.outputTokens),
          formatMoney(batches.usd, batches.currency),
        ]],
      ),
    );
    lines.push('', '## 写回', '');
    if (!writeback) {
      lines.push('还没有写回记录。');
    } else {
      lines.push(`- 最近写回：\`${writeback.id}\` · ${writeback.status}`);
      lines.push(`- 备份目录：\`${fmt(writeback.backupDir)}\``);
      lines.push(
        table(
          ['层', '新增', '修改', '保持', '删除'],
          [
            layerStats('main', writeback.stats.main),
            layerStats('sfw', writeback.stats.sfw),
            layerStats('sfc', writeback.stats.sfc),
          ],
        ),
      );
      if (writeback.audit) {
        lines.push('', `复查：${writeback.audit.status}`);
        lines.push(
          table(
            ['检查', '结果', '说明'],
            writeback.audit.checks.map((check) => [check.id, check.status, check.detail]),
          ),
        );
      }
    }
    lines.push('', '## 翻旧账修正', '');
    if (corrections.length === 0) {
      lines.push('没有翻旧账修正。');
    } else {
      lines.push(
        table(
          ['层', '键', '旧值', '新值', '状态', '校验'],
          corrections.map((correction) => [
            correction.layer,
            correction.key,
            fmt(correction.beforeValue),
            correction.afterValue,
            correction.status,
            correction.validation.status ?? '—',
          ]),
        ),
      );
    }
    lines.push('');
    return {
      content: `${lines.join('\n')}\n`,
      contentType: 'text/markdown; charset=utf-8',
      filename: `run-${run.version.id}-report.md`,
    };
  }

  writebackReport(runId: string, writebackId: string, format: ReportFormat): ReportOutput {
    const run = this.runs.get(runId);
    const writeback = this.writeback.get(writebackId);
    if (writeback.runId !== runId) {
      throw new AppError(404, 'WRITEBACK_NOT_FOUND', '写回不属于该 run');
    }
    const corrections = listCorrections(this.db, runId).filter(
      (correction) => correction.status === 'applied',
    );
    const decisions = this.decisions(runId);
    const payload = { run, writeback, corrections, decisions, generatedAt: new Date().toISOString() };
    if (format === 'json') {
      return {
        content: `${JSON.stringify(payload, null, 2)}\n`,
        contentType: 'application/json; charset=utf-8',
        filename: `writeback-${writebackId}.json`,
      };
    }
    const lines: string[] = [];
    lines.push(`# 写回报告：${run.version.id}`, '');
    lines.push(`- 写回：\`${writeback.id}\` · ${writeback.status}`);
    lines.push(`- run：\`${run.id}\` · ${run.status}`);
    lines.push(`- 备份：\`${fmt(writeback.backupDir)}\``);
    lines.push(`- 创建：${writeback.createdAt} · 应用：${fmt(writeback.appliedAt)} · 复查：${fmt(writeback.auditedAt)}`);
    lines.push(`- 生成时间：${payload.generatedAt}`);
    lines.push('');
    lines.push('## 统计', '');
    lines.push(
      table(
        ['层', '新增', '修改', '保持', '删除'],
        [
          layerStats('main', writeback.stats.main),
          layerStats('sfw', writeback.stats.sfw),
          layerStats('sfc', writeback.stats.sfc),
        ],
      ),
    );
    lines.push('', '## 阻断', '');
    if (writeback.blockers.length === 0) lines.push('无。');
    for (const blocker of writeback.blockers) lines.push(`- \`${blocker.code}\`：${blocker.message}`);
    lines.push('', '## 警告', '');
    if (writeback.warnings.length === 0) lines.push('无。');
    for (const warning of writeback.warnings) lines.push(`- \`${warning.code}\`：${warning.message}`);
    lines.push('', '## 复查', '');
    if (!writeback.audit) {
      lines.push('尚未复查。');
    } else {
      lines.push(`状态：${writeback.audit.status}`);
      lines.push(
        table(
          ['检查', '结果', '说明'],
          writeback.audit.checks.map((check) => [check.id, check.status, check.detail]),
        ),
      );
    }
    lines.push('', '## 翻旧账修正（applied）', '');
    if (corrections.length === 0) lines.push('无。');
    else {
      lines.push(
        table(
          ['层', '键', '旧值', '新值'],
          corrections.map((correction) => [
            correction.layer,
            correction.key,
            fmt(correction.beforeValue),
            correction.afterValue,
          ]),
        ),
      );
    }
    lines.push('');
    return {
      content: `${lines.join('\n')}\n`,
      contentType: 'text/markdown; charset=utf-8',
      filename: `writeback-${writebackId}.md`,
    };
  }

  private decisions(runId: string): DecisionDto[] {
    return this.db
      .all<{
        verdict: DecisionDto['verdict'];
        final_value: string | null;
        sfw_value: string | null;
        sfc_value: string | null;
        note: string | null;
        actor: string;
        revision: number;
        updated_at: string;
        batch_id: string | null;
      }>('SELECT * FROM review_decisions WHERE run_id = ? ORDER BY key', [runId])
      .map((row) => ({
        verdict: row.verdict,
        finalValue: row.final_value,
        sfwValue: row.sfw_value,
        sfcValue: row.sfc_value,
        note: row.note,
        actor: row.actor,
        revision: row.revision,
        decidedAt: row.updated_at,
        batchId: row.batch_id,
      }));
  }

  private batchSummary(runId: string) {
    const rows = this.db.all<{
      status: string;
      cached: number;
      input_tokens: number | null;
      output_tokens: number | null;
      usd: number | null;
      currency: string | null;
    }>(
      'SELECT status, cached, input_tokens, output_tokens, usd, currency FROM llm_batches WHERE run_id = ?',
      [runId],
    );
    const withCost = rows.filter((row) => row.usd !== null);
    return {
      batches: rows.length,
      succeeded: rows.filter((row) => row.status === 'succeeded').length,
      failed: rows.filter((row) => row.status === 'failed').length,
      skippedBudget: rows.filter((row) => row.status === 'skipped_budget').length,
      cached: rows.filter((row) => row.cached === 1).length,
      inputTokens: rows.reduce((sum, row) => sum + (row.input_tokens ?? 0), 0),
      outputTokens: rows.reduce((sum, row) => sum + (row.output_tokens ?? 0), 0),
      usd: withCost.length > 0 ? withCost.reduce((sum, row) => sum + (row.usd ?? 0), 0) : null,
      currency: withCost.find((row) => row.currency !== null)?.currency ?? null,
    };
  }
}

export { parseJsonColumn };
