import type { QueueQuery } from '../../../shared/api';
import { escapeLike } from '../../lib/sql';

export type QueueTextField = NonNullable<QueueQuery['qField']>;

/**
 * 评审队列的文本筛选。旧静态评审页按“条目本身”（key / 英文 / 官方中文 / 候选 /
 * 当前值）搜索；这里保留同一语义，并允许把搜索收窄到单个字段，方便按核心词
 * 把被 key 字母序打散的派生词收拢到一页。
 *
 * 调用方的 SQL 必须已经 JOIN 了 candidates AS c 与 review_decisions AS d。
 */
export function buildQueueTextFilter(
  q: string | undefined,
  field: QueueTextField | undefined,
): { sql: string; params: string[] } | null {
  const needle = q?.trim();
  if (!needle) return null;
  const pattern = `%${escapeLike(needle.toLowerCase())}%`;

  const columns: string[] = [];
  switch (field ?? 'all') {
    case 'key':
      columns.push('e.key');
      break;
    case 'en':
      columns.push("COALESCE(e.en_value,'')");
      break;
    case 'zh':
      columns.push("COALESCE(e.zh_value,'')");
      break;
    case 'candidate':
      columns.push("COALESCE(c.value,'')");
      break;
    case 'decision':
      columns.push("COALESCE(d.final_value,'')", "COALESCE(d.note,'')");
      break;
    case 'value':
      columns.push(
        "COALESCE(e.main_value,'')",
        "COALESCE(e.sfw_value,'')",
        "COALESCE(e.sfc_value,'')",
      );
      break;
    case 'all':
    default:
      columns.push(
        'e.key',
        "COALESCE(e.en_value,'')",
        "COALESCE(e.zh_value,'')",
        "COALESCE(e.main_value,'')",
        "COALESCE(e.sfw_value,'')",
        "COALESCE(e.sfc_value,'')",
        "COALESCE(c.value,'')",
        "COALESCE(d.final_value,'')",
        "COALESCE(d.note,'')",
      );
      break;
  }

  const sql = `(${columns
    .map((column) => `lower(${column}) LIKE ? ESCAPE '\\'`)
    .join(' OR ')})`;
  return { sql, params: columns.map(() => pattern) };
}
