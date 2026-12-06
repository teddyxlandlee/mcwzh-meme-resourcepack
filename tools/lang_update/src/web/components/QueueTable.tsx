import type { QueueItem } from '../../shared/domain';
import { CategoryBadge, StatusBadge } from './StatusBadge';

function valueCell(value: string | null) {
  if (value === null) return <span className="muted">—</span>;
  if (value === '') return <span className="muted">（空串）</span>;
  return <span className="cell-value">{value}</span>;
}

export function QueueTable({
  items,
  onSelect,
}: {
  items: QueueItem[];
  onSelect: (item: QueueItem) => void;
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
            <th>sfw</th>
            <th>sfc</th>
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
              <td>{valueCell(item.values.sfw)}</td>
              <td>{valueCell(item.values.sfc)}</td>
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
