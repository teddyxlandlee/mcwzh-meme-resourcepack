import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import type {
  JobAcceptedResponse,
  RunDetailDto,
  ValidationIssue,
  ValidationReportResponse,
} from '../../shared/domain';
import { apiPost, errorText } from '../api/client';
import { ProgressBar } from '../components/ProgressBar';
import { StatusBadge } from '../components/StatusBadge';
import { StepBar } from '../components/StepBar';
import { useApi } from '../hooks/useApi';
import { useJobStream } from '../hooks/useJobStream';

const PAGE_SIZE = 50;

const SEVERITY_LABEL: Record<string, string> = { error: '严重', warn: '警告', info: '提示' };

export function ValidationPage() {
  const { runId = '' } = useParams<{ runId: string }>();
  const detail = useApi<RunDetailDto>(runId ? `/api/runs/${runId}` : null);
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [jobId, setJobId] = useState<string | null>(null);
  const stream = useJobStream(jobId);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setPage(1);
  }, [status, q]);

  const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
  if (status) params.set('status', status);
  if (q.trim()) params.set('q', q.trim());

  const validations = useApi<ValidationReportResponse>(
    runId ? `/api/runs/${runId}/validations?${params.toString()}` : null,
  );

  useEffect(() => {
    if (stream.finished) {
      setJobId(null);
      validations.reload();
      detail.reload();
    }
  }, [stream.finished, validations.reload, detail.reload]);

  const revalidate = async (): Promise<void> => {
    setNotice(null);
    try {
      const result = await apiPost<JobAcceptedResponse>(`/api/runs/${runId}/validate`, {});
      setJobId(result.jobId);
    } catch (error) {
      setNotice(errorText(error));
    }
  };

  const summary = validations.data?.summary;
  const total = validations.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>确定性校验</h1>
          <p className="page-sub">
            占位符、§ 格式码、换行、空白、长度、术语六类死规矩；error 默认阻断写回，可在写回页显式忽略并留痕。
          </p>
        </div>
        <div className="head-actions">
          <button type="button" className="btn" disabled={stream.job?.status === 'running'} onClick={() => void revalidate()}>
            全量重算校验
          </button>
          <Link className="btn" to={`/runs/${runId}/review`}>
            回到评审
          </Link>
        </div>
      </div>

      <StepBar run={detail.data} counts={null} validation={summary ?? null} writeback={null} lastBuild={null} />

      {notice && <div className="banner banner-error">{notice}</div>}
      {validations.error && <div className="banner banner-error">{validations.error}</div>}
      {summary && summary.error > 0 && (
        <div className="banner banner-warn">
          有 {summary.error} 条 error 默认阻断写回。若已逐条确认不致命，可去
          <Link to={`/runs/${runId}/writeback`}>写回页</Link>
          预演后显式勾选忽略（会写进报告与审计日志）；否则按下方问题逐条修正。
        </div>
      )}
      {stream.job && (
        <div className="job-panel">
          <div className="row gap">
            <StatusBadge kind="job" value={stream.job.status} />
            <span className="muted">{stream.job.message ?? ''}</span>
          </div>
          <ProgressBar value={stream.job.progress} label="校验进度" />
        </div>
      )}

      {summary && (
        <section className="stat-grid">
          <div className="stat-card stat-unknown">
            <div className="stat-label">严重 error</div>
            <div className="stat-value">{summary.error}</div>
            <div className="stat-hint">默认阻断，可显式忽略</div>
          </div>
          <div className="stat-card">
            <div className="stat-label">警告 warn</div>
            <div className="stat-value">{summary.warn}</div>
            <div className="stat-hint">可解释后可写回</div>
          </div>
          <div className="stat-card">
            <div className="stat-label">通过 ok</div>
            <div className="stat-value">{summary.ok}</div>
            <div className="stat-hint">六类规则通过</div>
          </div>
          <div className="stat-card">
            <div className="stat-label">跳过 skipped</div>
            <div className="stat-value">{summary.skipped}</div>
            <div className="stat-hint">本轮不动</div>
          </div>
          <div className="stat-card">
            <div className="stat-label">待办 pending</div>
            <div className="stat-value">{summary.pending}</div>
            <div className="stat-hint">未裁决 / 未校验</div>
          </div>
        </section>
      )}

      <section className="card">
        <div className="filters">
          <label className="filter">
            <span>状态</span>
            <select className="input" value={status} onChange={(event) => setStatus(event.target.value)}>
              <option value="">全部</option>
              <option value="error">error</option>
              <option value="warn">warn</option>
              <option value="ok">ok</option>
              <option value="skipped">跳过</option>
              <option value="pending">未校验 / 待办</option>
            </select>
          </label>
          <label className="filter grow">
            <span>关键词</span>
            <input
              className="input"
              value={q}
              onChange={(event) => setQ(event.target.value)}
              placeholder="条目名 / 英文 / 官方中文"
            />
          </label>
        </div>

        {validations.loading && <div className="muted">加载中…</div>}
        {validations.data && validations.data.items.length === 0 && (
          <div className="empty">没有符合条件的校验记录。</div>
        )}
        <div className="validation-cards">
          {validations.data?.items.map((item) => (
            <div key={item.key} className={`validation-card status-${item.status}`}>
              <div className="row gap">
                <span className="mono key-cell">{item.key}</span>
                <StatusBadge kind="category" value={item.category} />
                <span
                  className={
                    item.status === 'error'
                      ? 'badge badge-red'
                      : item.status === 'warn'
                        ? 'badge badge-amber'
                        : item.status === 'ok'
                          ? 'badge badge-green'
                          : 'badge badge-neutral'
                  }
                >
                  {item.status}
                </span>
                <Link className="btn btn-small" to={`/runs/${runId}/review?q=${encodeURIComponent(item.key)}`}>
                  去裁决
                </Link>
              </div>
              <div className="small">
                英文：{item.en ?? '—'} · 官方中文：{item.zh ?? '—'} · 最终值：
                {item.value ?? '（不写）'}
              </div>
              {item.issues.length > 0 && (
                <ul className="validation-list">
                  {item.issues.map((issue: ValidationIssue, index: number) => (
                    <li
                      key={`${issue.rule}-${issue.layer}-${index}`}
                      className={`validation-item severity-${issue.severity}`}
                    >
                      <div className="row gap">
                        <span className="badge badge-amber">{SEVERITY_LABEL[issue.severity] ?? issue.severity}</span>
                        <span className="mono">{issue.layer}</span>
                        <span className="mono">{issue.rule}</span>
                        <span>{issue.message}</span>
                      </div>
                      {(issue.expected !== undefined || issue.actual !== undefined) && (
                        <div className="muted small">
                          期望：{issue.expected ?? '—'} · 实际：{issue.actual ?? '—'}
                        </div>
                      )}
                      {issue.rule === 'term' && (
                        <div className="muted small">术语类问题：回评审页点“套用术语”即可修正。</div>
                      )}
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
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </div>

        <div className="pager">
          <button type="button" className="btn btn-small" disabled={page <= 1} onClick={() => setPage((v) => Math.max(1, v - 1))}>
            上一页
          </button>
          <span className="muted">
            第 {page} / {totalPages} 页 · 共 {total} 条
          </span>
          <button
            type="button"
            className="btn btn-small"
            disabled={page >= totalPages}
            onClick={() => setPage((v) => v + 1)}
          >
            下一页
          </button>
        </div>
      </section>
    </div>
  );
}
