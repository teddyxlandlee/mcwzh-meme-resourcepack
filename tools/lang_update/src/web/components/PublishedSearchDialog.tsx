import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { LegacySearchResponse } from '../../shared/domain';
import { useApi } from '../hooks/useApi';

const PAGE_SIZE = 20;

export function PublishedSearchDialog({
  runId,
  open,
  initialQuery,
  onClose,
}: {
  runId: string;
  open: boolean;
  initialQuery: string;
  onClose: () => void;
}) {
  const [q, setQ] = useState(initialQuery);
  const [debounced, setDebounced] = useState(initialQuery.trim());
  const [layer, setLayer] = useState('');
  const [page, setPage] = useState(1);

  useEffect(() => {
    if (!open) return;
    setQ(initialQuery);
    setDebounced(initialQuery.trim());
    setLayer('');
    setPage(1);
  }, [open, initialQuery]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(q.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [q]);

  useEffect(() => {
    setPage(1);
  }, [debounced, layer]);

  const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
  if (debounced) params.set('q', debounced);
  if (layer) params.set('layer', layer);
  const search = useApi<LegacySearchResponse>(
    open ? `/api/runs/${runId}/legacy?${params.toString()}` : null,
  );

  if (!open) return null;

  const total = search.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal modal-wide published-search"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="row-between">
          <h2 className="modal-title">查已发布文本</h2>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            关闭
          </button>
        </div>
        <p className="muted small">
          搜索当前已发布的 main / sfw / sfc，不是本轮 diff 队列。要改值请到翻旧账页保存草稿修正。
        </p>
        <div className="filters">
          <label className="filter grow">
            <span>关键词</span>
            <input
              className="input"
              autoFocus
              placeholder="key 或中文值，如 packed_ice / 浮冰 / 商 品 冰"
              value={q}
              onChange={(event) => setQ(event.target.value)}
            />
          </label>
          <label className="filter">
            <span>层</span>
            <select
              className="input"
              value={layer}
              onChange={(event) => setLayer(event.target.value)}
            >
              <option value="">全部</option>
              <option value="main">main 主文件</option>
              <option value="sfw">sfw</option>
              <option value="sfc">sfc</option>
            </select>
          </label>
        </div>

        {search.loading && <div className="muted">搜索中…</div>}
        {search.error && <div className="banner banner-error">{search.error}</div>}
        {search.data && (
          <>
            <div className="muted small">
              共 {total} 条{debounced ? `（关键词：${debounced}）` : ''}
            </div>
            <div className="table-wrap published-results">
              <table className="table">
                <thead>
                  <tr>
                    <th>层</th>
                    <th>key</th>
                    <th>当前值</th>
                  </tr>
                </thead>
                <tbody>
                  {search.data.items.map((hit) => (
                    <tr key={`${hit.layer}:${hit.key}`}>
                      <td>
                        <span className="badge badge-neutral">{hit.layer}</span>
                        {hit.inRun && <span className="badge badge-blue">本轮</span>}
                      </td>
                      <td className="mono small">{hit.key}</td>
                      <td className="small">{hit.value}</td>
                    </tr>
                  ))}
                  {search.data.items.length === 0 && (
                    <tr>
                      <td colSpan={3} className="muted">
                        没有匹配的已发布文本。
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            <div className="pager">
              <button
                type="button"
                className="btn btn-small"
                disabled={page <= 1}
                onClick={() => setPage((value) => Math.max(1, value - 1))}
              >
                上一页
              </button>
              <span className="muted">
                第 {page} / {totalPages} 页
              </span>
              <button
                type="button"
                className="btn btn-small"
                disabled={page >= totalPages}
                onClick={() => setPage((value) => value + 1)}
              >
                下一页
              </button>
            </div>
            <div className="modal-actions">
              <Link
                className="btn btn-small"
                to={`/runs/${runId}/legacy?q=${encodeURIComponent(debounced)}${
                  layer ? `&layer=${layer}` : ''
                }`}
                onClick={onClose}
              >
                去翻旧账页编辑
              </Link>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
