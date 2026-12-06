import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import type { QueueItem, QueueResponse, RunDetailDto } from '../../shared/domain';
import { EntryDrawer } from '../components/EntryDrawer';
import { QueueTable } from '../components/QueueTable';
import { StatusBadge } from '../components/StatusBadge';
import { useApi } from '../hooks/useApi';

const PAGE_SIZE = 50;

export function ReviewPage() {
  const { runId = '' } = useParams<{ runId: string }>();
  const detail = useApi<RunDetailDto>(runId ? `/api/runs/${runId}` : null);

  const [category, setCategory] = useState('');
  const [term, setTerm] = useState('');
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<'category' | 'key' | 'term'>('category');
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<QueueItem | null>(null);

  useEffect(() => {
    setPage(1);
  }, [category, term, q, sort]);

  const params = new URLSearchParams();
  params.set('page', String(page));
  params.set('pageSize', String(PAGE_SIZE));
  params.set('sort', sort);
  if (category) params.set('category', category);
  if (term) params.set('term', term);
  if (q.trim()) params.set('q', q.trim());

  const entries = useApi<QueueResponse>(
    runId ? `/api/runs/${runId}/entries?${params.toString()}` : null,
  );

  const total = entries.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const counts = entries.data?.counts;

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>只读评审队列</h1>
          <p className="page-sub">
            {detail.data ? (
              <>
                <span className="mono">{detail.data.version.id}</span>
                <StatusBadge kind="run" value={detail.data.status} />
                {detail.data.baseline ? (
                  <span className="muted">基线：{detail.data.baseline.versionId}</span>
                ) : (
                  <span className="muted">无基线</span>
                )}
              </>
            ) : (
              <span className="muted">加载中…</span>
            )}
          </p>
        </div>
        <div className="head-actions">
          <Link className="btn" to={`/?run=${encodeURIComponent(runId)}`}>
            返回总览
          </Link>
        </div>
      </div>

      <div className="banner banner-info">
        第一里程碑只读：裁决、批量接受、搜索替换与“存为术语”将在下一里程碑开放。这里仅展示差异、取值与术语命中。
      </div>

      {detail.data && detail.data.status !== 'diffed' && (
        <div className="banner banner-warn">
          该 run 尚未完成差异计算（当前状态 {detail.data.status}）。
          到总览页执行“抓取并计算差异”后再回来。
        </div>
      )}
      {detail.error && <div className="banner banner-error">{detail.error}</div>}

      <section className="card">
        <div className="filters">
          <label className="filter">
            <span>类别</span>
            <select className="input" value={category} onChange={(event) => setCategory(event.target.value)}>
              <option value="">全部</option>
              <option value="new">new 新增</option>
              <option value="en_only">en_only 仅英文</option>
              <option value="changed_zh">changed_zh 官方中文改动</option>
              <option value="changed_en">changed_en 英文改动</option>
            </select>
          </label>
          <label className="filter">
            <span>术语</span>
            <select className="input" value={term} onChange={(event) => setTerm(event.target.value)}>
              <option value="">全部</option>
              <option value="hit">有命中</option>
              <option value="violation">违约</option>
              <option value="untranslated">命中未译</option>
              <option value="none">无命中</option>
            </select>
          </label>
          <label className="filter">
            <span>排序</span>
            <select
              className="input"
              value={sort}
              onChange={(event) => setSort(event.target.value as 'category' | 'key' | 'term')}
            >
              <option value="category">类别优先</option>
              <option value="key">条目名</option>
              <option value="term">术语优先</option>
            </select>
          </label>
          <label className="filter grow">
            <span>关键词</span>
            <input
              className="input"
              placeholder="条目名 / 英文 / 官方中文 / 主文件值"
              value={q}
              onChange={(event) => setQ(event.target.value)}
            />
          </label>
        </div>

        {counts && (
          <div className="count-row">
            <span className="chip">new {counts.byCategory.new ?? 0}</span>
            <span className="chip">en_only {counts.byCategory.en_only ?? 0}</span>
            <span className="chip">changed_zh {counts.byCategory.changed_zh ?? 0}</span>
            <span className="chip">changed_en {counts.byCategory.changed_en ?? 0}</span>
            <span className="chip">无命中 {counts.byTermStatus.none ?? 0}</span>
            <span className="chip chip-warn">命中未译 {counts.byTermStatus.hit_untranslated ?? 0}</span>
            <span className="chip chip-ok">合规 {counts.byTermStatus.ok ?? 0}</span>
            <span className="chip chip-danger">违约 {counts.byTermStatus.violation ?? 0}</span>
          </div>
        )}

        {entries.loading && <div className="muted">加载中…</div>}
        {entries.error && <div className="banner banner-error">{entries.error}</div>}
        {entries.data && <QueueTable items={entries.data.items} onSelect={setSelected} />}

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
            第 {page} / {totalPages} 页 · 共 {total} 条（每页 {PAGE_SIZE}）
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
      </section>

      <EntryDrawer item={selected} onClose={() => setSelected(null)} />
    </div>
  );
}
