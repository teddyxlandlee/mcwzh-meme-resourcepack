import type { EntryValidationDto, ValidationIssue } from '../../shared/domain';

const SEVERITY_ORDER: Record<string, number> = { error: 0, warn: 1, info: 2 };
const SEVERITY_LABEL: Record<string, string> = {
  error: '严重',
  warn: '警告',
  info: '提示',
};

function sortIssues(issues: ValidationIssue[]): ValidationIssue[] {
  return [...issues].sort((a, b) => {
    const severity = (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9);
    if (severity !== 0) return severity;
    return a.layer.localeCompare(b.layer);
  });
}

export function ValidationBadge({ validation }: { validation: EntryValidationDto | null }) {
  if (!validation) return <span className="badge badge-neutral">未校验</span>;
  if (validation.status === 'skipped') return <span className="badge badge-neutral">跳过</span>;
  const tone =
    validation.status === 'error'
      ? 'red'
      : validation.status === 'warn'
        ? 'amber'
        : 'green';
  const label =
    validation.status === 'error'
      ? `error ${validation.issues.length}`
      : validation.status === 'warn'
        ? `warn ${validation.issues.length}`
        : 'ok';
  return (
    <span className={`badge badge-${tone}`} title={validation.issues.map((issue) => issue.message).join('\n')}>
      {label}
    </span>
  );
}

export function ValidationList({
  validation,
  onJump,
}: {
  validation: EntryValidationDto | null;
  onJump?: (issue: ValidationIssue) => void;
}) {
  if (!validation) return <p className="muted">尚未校验。</p>;
  if (validation.status === 'skipped') return <p className="muted">该条目本轮跳过，不参与校验。</p>;
  if (validation.issues.length === 0) return <p className="muted">六类规则全部通过。</p>;
  return (
    <ul className="validation-list">
      {sortIssues(validation.issues).map((issue, index) => (
        <li key={`${issue.rule}-${issue.layer}-${index}`} className={`validation-item severity-${issue.severity}`}>
          <div className="row gap">
            <span className={`badge badge-${issue.severity === 'error' ? 'red' : issue.severity === 'warn' ? 'amber' : 'blue'}`}>
              {SEVERITY_LABEL[issue.severity] ?? issue.severity}
            </span>
            <span className="mono">{issue.layer}</span>
            <span className="mono">{issue.rule}</span>
            {issue.rule === 'placeholder' && issue.expected !== undefined && (
              <button
                type="button"
                className="btn btn-small"
                onClick={() => {
                  void navigator.clipboard?.writeText(issue.expected ?? '');
                }}
              >
                复制期望值
              </button>
            )}
            {onJump && (
              <button type="button" className="btn btn-small" onClick={() => onJump(issue)}>
                查看
              </button>
            )}
          </div>
          <div>{issue.message}</div>
          {(issue.expected !== undefined || issue.actual !== undefined) && (
            <div className="muted small">
              期望：{issue.expected ?? '—'} · 实际：{issue.actual ?? '—'}
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}
