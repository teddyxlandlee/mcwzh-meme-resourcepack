import type { ReviewEntryDto } from '../../shared/domain';
import { CategoryBadge, StatusBadge } from './StatusBadge';
import { ValidationBadge } from './ValidationList';

function valueCell(value: string | null) {
  if (value === null) return <span className="muted">—</span>;
  if (value === '') return <span className="muted">（空串）</span>;
  return <span className="cell-value">{value}</span>;
}

const CANDIDATE_LABEL: Record<string, string> = {
  KEEP: '跟官方',
  MODIFY: '改写',
  REVIEW: '待复核',
  SKIP: '跳过',
};

const DECISION_LABEL: Record<string, string> = {
  keep: '跟官方',
  modify: '改写',
  skip: '跳过',
};

function quickAcceptHint(item: ReviewEntryDto): string {
  const candidate = item.candidate;
  if (!candidate) return '';
  const suffix = '（点击即保存裁决；之后可在抽屉里修改或打回）';
  if (candidate.verdict === 'KEEP') return `采纳 AI 建议：跟官方${suffix}`;
  if (candidate.verdict === 'SKIP') return `采纳 AI 建议：跳过该条${suffix}`;
  return `采纳 AI 建议：改写为「${candidate.value ?? ''}」${suffix}`;
}

function canQuickAccept(item: ReviewEntryDto): boolean {
  const candidate = item.candidate;
  if (!candidate || item.decision) return false;
  if (candidate.verdict === 'REVIEW') return false;
  if (candidate.verdict === 'MODIFY') return (candidate.value?.trim().length ?? 0) > 0;
  return true;
}

function candidateCell(
  item: ReviewEntryDto,
  onQuickAccept: (item: ReviewEntryDto) => void,
  quickBusyKey: string | null,
) {
  if (!item.candidate) return <span className="muted">—</span>;
  const acceptable = canQuickAccept(item);
  return (
    <div className="small">
      <div className="candidate-line">
        <span className="badge badge-blue">
          {CANDIDATE_LABEL[item.candidate.verdict] ?? item.candidate.verdict}
        </span>
        {item.candidate.value !== null && (
          <span className="cell-value">{item.candidate.value}</span>
        )}
        {acceptable && (
          <button
            type="button"
            className="quick-accept"
            title={quickAcceptHint(item)}
            aria-label={quickAcceptHint(item)}
            disabled={quickBusyKey !== null}
            onClick={(event) => {
              event.stopPropagation();
              onQuickAccept(item);
            }}
          >
            {quickBusyKey === item.key ? '…' : '✓'}
          </button>
        )}
      </div>
      {item.candidate.cached && <div className="muted">（旧结果）</div>}
    </div>
  );
}

function decisionCell(item: ReviewEntryDto) {
  if (!item.decision) return <span className="badge badge-neutral">待办</span>;
  return (
    <div className="small">
      <span
        className={
          item.decision.verdict === 'keep'
            ? 'badge badge-green'
            : item.decision.verdict === 'modify'
              ? 'badge badge-violet'
              : 'badge badge-neutral'
        }
      >
        {DECISION_LABEL[item.decision.verdict] ?? item.decision.verdict}
      </span>
      {item.decision.finalValue !== null && <div className="cell-value">{item.decision.finalValue}</div>}
    </div>
  );
}

export function QueueTable({
  items,
  onSelect,
  onQuickAccept,
  quickBusyKey,
}: {
  items: ReviewEntryDto[];
  onSelect: (item: ReviewEntryDto) => void;
  onQuickAccept: (item: ReviewEntryDto) => void;
  quickBusyKey: string | null;
}) {
  if (items.length === 0) {
    return <div className="empty">没有符合条件的条目。</div>;
  }
  return (
    <div className="table-wrap">
      <table className="table queue-table">
        <thead>
          <tr>
            <th>条目</th>
            <th>类别</th>
            <th>英文</th>
            <th>官方中文</th>
            <th>主文件</th>
            <th>AI 建议</th>
            <th>裁决</th>
            <th>校验</th>
            <th>术语</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <tr key={item.key} onClick={() => onSelect(item)} className="clickable">
              <td className="mono key-cell">{item.key}</td>
              <td>
                <CategoryBadge value={item.category} />
              </td>
              <td>{valueCell(item.en)}</td>
              <td>{valueCell(item.zh)}</td>
              <td>{valueCell(item.values.main)}</td>
              <td>{candidateCell(item, onQuickAccept, quickBusyKey)}</td>
              <td>{decisionCell(item)}</td>
              <td>
                <ValidationBadge validation={item.validation} />
              </td>
              <td>
                <StatusBadge kind="term" value={item.term.status} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
