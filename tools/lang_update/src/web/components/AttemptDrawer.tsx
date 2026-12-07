import { useState } from 'react';
import type { LlmAttemptDto } from '../../shared/domain';
import { formatCount, formatDateTime, formatMoney } from '../../shared/money';
import { useApi } from '../hooks/useApi';

function statusTone(status: LlmAttemptDto['status']): string {
  if (status === 'ok') return 'badge badge-green';
  if (status === 'schema_error' || status === 'parse_error') return 'badge badge-amber';
  return 'badge badge-red';
}

export function AttemptDrawer({
  runId,
  batchId,
  batchKey,
  onClose,
}: {
  runId: string;
  batchId: string;
  batchKey: string;
  onClose: () => void;
}) {
  const attempts = useApi<{ items: LlmAttemptDto[] }>(
    `/api/runs/${runId}/batches/${encodeURIComponent(batchId)}/attempts`,
  );
  const [openId, setOpenId] = useState<string | null>(null);

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside className="drawer drawer-wide" onClick={(event) => event.stopPropagation()}>
        <div className="drawer-header">
          <div>
            <div className="mono drawer-key">{batchKey}</div>
            <div className="muted">调用日志（每次 HTTP 调用一行，含重试与降级）</div>
          </div>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            关闭
          </button>
        </div>
        {attempts.loading && <div className="muted">加载中…</div>}
        {attempts.error && <div className="banner banner-error">{attempts.error}</div>}
        {attempts.data?.items.length === 0 && (
          <div className="empty">这个批次没有调用日志（可能是缓存命中或旧版本创建的批次）。</div>
        )}
        {attempts.data?.items.map((attempt) => (
          <section key={attempt.id} className="attempt-card">
            <div className="row gap">
              <span className="mono">#{attempt.attemptNo}</span>
              <span className={statusTone(attempt.status)}>
                {attempt.truncated ? '输出截断' : attempt.status}
              </span>
              <span className="mono small">
                {attempt.apiStyle}/{attempt.formatMode}
              </span>
              <span className="muted small">HTTP {attempt.httpStatus ?? '—'}</span>
              <span className="muted small">{formatCount(attempt.durationMs)} ms</span>
              <span className="small">
                tokens {formatCount(attempt.inputTokens)} in（缓存 {formatCount(attempt.cacheHitTokens)}）/
                {formatCount(attempt.outputTokens)} out
              </span>
              <span className="small">{formatMoney(attempt.cost, attempt.currency)}</span>
              <button
                type="button"
                className="btn btn-small"
                onClick={() => setOpenId(openId === attempt.id ? null : attempt.id)}
              >
                {openId === attempt.id ? '收起' : '查看请求/响应'}
              </button>
            </div>
            {attempt.error && (
              <div className="banner banner-error small">
                {attempt.error.code}：{attempt.error.message}
              </div>
            )}
            {(attempt.finishReason || attempt.incompleteReason) && (
              <div className="muted small">
                finish_reason={attempt.finishReason ?? '—'} · incomplete={attempt.incompleteReason ?? '—'}
              </div>
            )}
            <div className="muted small">
              {formatDateTime(attempt.startedAt)} → {formatDateTime(attempt.finishedAt)}
            </div>
            {openId === attempt.id && (
              <div className="attempt-payload">
                <div className="field-label">请求体</div>
                <pre className="log-view">{JSON.stringify(attempt.request, null, 2)}</pre>
                <div className="field-label">原始响应</div>
                <pre className="log-view">{attempt.responseText ?? '（无响应文本）'}</pre>
              </div>
            )}
          </section>
        ))}
      </aside>
    </div>
  );
}
