import { useState } from 'react';
import type {
  CandidateEvidenceRefDto,
  PublishedLookupResponse,
  PublishedValueDto,
} from '../../shared/domain';
import { apiGet, errorText } from '../api/client';

interface EvidenceItem {
  key: string;
  value: string | null;
  reasons: string[];
  cited: boolean;
}

function buildItems(
  refs: CandidateEvidenceRefDto[],
  citedKeys: string[],
): EvidenceItem[] {
  if (refs.length > 0) {
    return refs.map((ref) => ({
      key: ref.key,
      value: ref.value.length > 0 ? ref.value : null,
      reasons: ref.reasons,
      cited: ref.cited,
    }));
  }
  // 旧候选只存了被引用的 key，没有生成时快照。
  return citedKeys.map((key) => ({ key, value: null, reasons: [], cited: true }));
}

function layerText(value: string | null): string {
  return value === null || value.length === 0 ? '无值' : value;
}

export function EvidenceList({
  runId,
  citedKeys,
  refs,
}: {
  runId: string;
  citedKeys: string[];
  refs: CandidateEvidenceRefDto[];
}) {
  const items = buildItems(refs, citedKeys);
  const citedCount = items.filter((item) => item.cited).length;
  const [current, setCurrent] = useState<Record<string, PublishedValueDto> | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (items.length === 0) {
    return (
      <div className="field-row">
        <span className="field-label">旁证</span>
        <span className="field-value muted">没有引用旁证</span>
      </div>
    );
  }

  const loadCurrent = async (): Promise<void> => {
    if (busy || current) return;
    setBusy(true);
    setError(null);
    try {
      const keys = items.map((item) => item.key).join(',');
      const response = await apiGet<PublishedLookupResponse>(
        `/api/runs/${runId}/published?keys=${encodeURIComponent(keys)}`,
      );
      setCurrent(Object.fromEntries(response.items.map((item) => [item.key, item])));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (key: string): void => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
    if (!current) void loadCurrent();
  };

  return (
    <div className="evidence-block">
      <div className="evidence-head">
        <span className="field-label">旁证</span>
        <span className="muted small">
          {refs.length > 0
            ? `生成时提供 ${items.length} 条 · 模型引用 ${citedCount} 条 · 点 key 查当前已发布值`
            : `模型引用 ${citedCount} 条（旧候选只存 key）· 点 key 查当前已发布值`}
        </span>
      </div>
      <div className="evidence-list">
        {items.map((item) => {
          const open = expanded.has(item.key);
          const found = current?.[item.key];
          return (
            <div className="evidence-item" key={item.key}>
              <div className="row gap-small">
                <button
                  type="button"
                  className="evidence-key mono"
                  onClick={() => toggle(item.key)}
                  title="查看这条旁证在当前 main / sfw / sfc 中的值"
                >
                  {item.key}
                </button>
                {!item.cited && <span className="badge badge-neutral">未引用</span>}
              </div>
              {item.value !== null && <div className="small">生成时：{item.value}</div>}
              {open && found && (
                <div className="small evidence-current">
                  当前 main：{layerText(found.main)} · sfw：{layerText(found.sfw)} · sfc：
                  {layerText(found.sfc)}
                </div>
              )}
              {open && !found && busy && <div className="muted small">查询当前值…</div>}
            </div>
          );
        })}
      </div>
      {error && <div className="banner banner-error small">{error}</div>}
      {items.some((item) => item.reasons.length > 0) && (
        <details className="evidence-why">
          <summary>为什么是这几条</summary>
          <ul className="plain-list small muted">
            {items.map((item) => (
              <li key={item.key}>
                <code>{item.key}</code>：{item.reasons.join('；') || '旧批次未记录依据'}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
