import { Link } from 'react-router-dom';
import type {
  BuildDto,
  QueueCounts,
  RunDetailDto,
  ValidationSummary,
  WritebackDto,
} from '../../shared/domain';

type StepState = 'done' | 'active' | 'todo' | 'blocked';

interface Step {
  id: string;
  label: string;
  detail: string;
  state: StepState;
  to: string;
}

function stateClass(state: StepState): string {
  return `step step-${state}`;
}

export function StepBar({
  run,
  counts,
  validation,
  writeback,
  lastBuild,
}: {
  run: RunDetailDto | null;
  counts: QueueCounts | null;
  validation: ValidationSummary | null;
  writeback: WritebackDto | null;
  lastBuild: BuildDto | null;
}) {
  if (!run) {
    return (
      <div className="stepbar">
        <span className="muted">还没有打开的 run：先在上面创建或选择一个版本。</span>
      </div>
    );
  }
  const runPath = (suffix: string): string => `/runs/${run.id}/${suffix}`;
  const pending = counts?.byDecision.pending ?? null;
  const total = counts
    ? Object.values(counts.byDecision).reduce((sum, value) => sum + value, 0)
    : 0;
  const candidates =
    counts && counts.byCandidate
      ? Object.entries(counts.byCandidate)
          .filter(([key]) => key !== 'none')
          .reduce((sum, [, value]) => sum + value, 0)
      : 0;
  const errors = validation?.error ?? null;
  const reviewed = total > 0 && pending === 0;
  const audited = writeback?.status === 'audited';
  const auditIssues =
    writeback !== null &&
    (writeback.status === 'applied' || writeback.status === 'audited') &&
    writeback.audit?.status === 'issues';

  const steps: Step[] = [
    {
      id: 'fetch',
      label: '抓取',
      detail: run.diffedAt ? `${total} 条待评审` : run.status,
      state: run.diffedAt ? 'done' : run.status === 'fetching' || run.status === 'diffing' ? 'active' : 'todo',
      to: '/',
    },
    {
      id: 'generate',
      label: '生成',
      detail: candidates > 0 ? `${candidates} 条 AI 候选` : '可选 / 纯人工',
      state:
        candidates > 0
          ? 'done'
          : run.status === 'generating'
            ? 'active'
            : run.diffedAt
              ? 'todo'
              : 'todo',
      to: runPath('review'),
    },
    {
      id: 'review',
      label: '评审',
      detail: pending === null ? '—' : pending === 0 ? '待办已清零' : `剩 ${pending} 条`,
      state: reviewed ? 'done' : run.diffedAt ? 'active' : 'todo',
      to: runPath('review'),
    },
    {
      id: 'validate',
      label: '校验',
      detail:
        errors === null
          ? '—'
          : errors === 0
            ? `0 error${validation?.warn ? ` / ${validation.warn} warn` : ''}`
            : `${errors} 个 error`,
      state: errors === null ? 'todo' : errors > 0 ? 'blocked' : reviewed ? 'done' : 'todo',
      to: runPath('validation'),
    },
    {
      id: 'writeback',
      label: '写回',
      detail:
        writeback === null
          ? '未预演'
          : writeback.status === 'audited'
            ? '已写回并复查通过'
            : writeback.status === 'applied'
              ? '已写回，复查有问题'
              : writeback.status === 'rolled_back'
                ? '已撤回'
                : writeback.status,
      state:
        writeback?.status === 'audited'
          ? 'done'
          : writeback?.status === 'applied'
            ? 'active'
            : reviewed && errors === 0
              ? 'active'
              : 'todo',
      to: runPath('writeback'),
    },
    {
      id: 'audit',
      label: '复查',
      detail: auditIssues ? '有未通过检查' : audited ? '通过' : '待写回后自动执行',
      state: auditIssues ? 'blocked' : audited ? 'done' : 'todo',
      to: runPath('writeback'),
    },
    {
      id: 'build',
      label: '打包',
      detail: lastBuild
        ? lastBuild.status === 'succeeded'
          ? `${lastBuild.outputs.length} 个 zip`
          : lastBuild.status
        : audited
          ? '可打包'
          : '需先通过复查',
      state:
        lastBuild?.status === 'succeeded'
          ? 'done'
          : lastBuild?.status === 'failed'
            ? 'blocked'
            : audited
              ? 'active'
              : 'todo',
      to: runPath('build'),
    },
  ];

  let next: { label: string; to: string } = { label: '抓取并计算差异', to: '/' };
  if (run.diffedAt) {
    if (total === 0) {
      next = { label: '抓取并计算差异', to: '/' };
    } else if (candidates === 0 && pending === total) {
      next = { label: '生成建议（可选）', to: runPath('review') };
    } else if (pending !== null && pending > 0) {
      next = { label: `继续评审（剩 ${pending} 条）`, to: runPath('review') };
    } else if (errors !== null && errors > 0) {
      next = { label: '修复校验错误', to: runPath('validation') };
    } else if (writeback === null || writeback.status === 'preview' || writeback.status === 'rolled_back') {
      next = { label: '写回预演', to: runPath('writeback') };
    } else if (auditIssues) {
      next = { label: '查看复查问题', to: runPath('writeback') };
    } else if (audited && lastBuild?.status !== 'succeeded') {
      next = { label: '打包', to: runPath('build') };
    } else if (lastBuild?.status === 'succeeded') {
      next = { label: '本轮已完成', to: runPath('build') };
    }
  }

  return (
    <div className="stepbar">
      <div className="stepbar-steps">
        {steps.map((step) => (
          <Link key={step.id} className={stateClass(step.state)} to={step.to}>
            <span className="step-label">{step.label}</span>
            <span className="step-detail">{step.detail}</span>
          </Link>
        ))}
      </div>
      <Link className="btn btn-primary" to={next.to}>
        {next.label}
      </Link>
    </div>
  );
}
