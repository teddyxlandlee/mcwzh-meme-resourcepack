import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import type {
  RunDetailDto,
  WritebackApplyDto,
  WritebackDto,
  WritebackPreviewDto,
} from '../../shared/domain';
import { apiGet, apiPost, errorText } from '../api/client';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { StepBar } from '../components/StepBar';
import { WritebackReport } from '../components/WritebackReport';
import { useApi } from '../hooks/useApi';

interface WritebackListResponse {
  latest: WritebackDto | null;
  items: WritebackDto[];
}

function formatTime(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('zh-CN', { hour12: false });
}

function AuditPanel({ writeback }: { writeback: WritebackDto }) {
  if (!writeback.audit) return <p className="muted">写回后会自动复查。</p>;
  return (
    <div className={`banner ${writeback.audit.status === 'ok' ? 'banner-ok' : 'banner-error'}`}>
      <strong>复查 {writeback.audit.status === 'ok' ? '通过' : '有问题'}</strong>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>检查</th>
              <th>结果</th>
              <th>说明</th>
            </tr>
          </thead>
          <tbody>
            {writeback.audit.checks.map((check) => (
              <tr key={check.id}>
                <td className="mono">{check.id}</td>
                <td>{check.status}</td>
                <td className="small">{check.detail}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function WritebackPage() {
  const { runId = '' } = useParams<{ runId: string }>();
  const detail = useApi<RunDetailDto>(runId ? `/api/runs/${runId}` : null);
  const list = useApi<WritebackListResponse>(runId ? `/api/runs/${runId}/writeback` : null);

  const [preview, setPreview] = useState<WritebackPreviewDto | null>(null);
  const [applyOpen, setApplyOpen] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [ignoreValidationErrors, setIgnoreValidationErrors] = useState(false);
  const [rollbackOpen, setRollbackOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error' | 'info'; text: string } | null>(null);
  const [applied, setApplied] = useState<WritebackApplyDto | null>(null);

  const latest = list.data?.latest ?? null;
  const validationBlocker = preview?.blockers.find((blocker) => blocker.code === 'VALIDATION_ERRORS') ?? null;
  const validationErrorCount =
    typeof validationBlocker?.details?.count === 'number' ? validationBlocker.details.count : 0;
  const otherBlockers = preview?.blockers.filter((blocker) => blocker.code !== 'VALIDATION_ERRORS') ?? [];
  const canApply =
    preview !== null &&
    otherBlockers.length === 0 &&
    (validationBlocker === null || ignoreValidationErrors);

  useEffect(() => {
    if (latest && latest.status !== 'preview') setPreview(null);
  }, [latest?.id, latest?.status]);

  const reload = (): void => {
    list.reload();
    detail.reload();
  };

  const runPreview = async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    setApplied(null);
    setIgnoreValidationErrors(false);
    try {
      const result = await apiPost<WritebackPreviewDto>(`/api/runs/${runId}/writeback/preview`, {});
      setPreview(result);
      setNotice({
        tone: result.blockers.length > 0 ? 'error' : result.idempotent ? 'info' : 'ok',
        text:
          result.blockers.length > 0
            ? '预演完成，但有阻断项，不能写回。'
            : result.idempotent
              ? '预演完成：再算一遍是零变化（幂等）。'
              : '预演完成，可以确认写回。',
      });
      reload();
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const apply = async (): Promise<void> => {
    if (!preview) return;
    setBusy(true);
    setNotice(null);
    try {
      const result = await apiPost<WritebackApplyDto>(`/api/runs/${runId}/writeback/apply`, {
        writebackId: preview.writebackId,
        confirm: true,
        ignoreValidationErrors,
      });
      setApplied(result);
      setApplyOpen(false);
      setConfirmed(false);
      setIgnoreValidationErrors(false);
      setPreview(null);
      setNotice({
        tone: result.audit.status === 'ok' ? 'ok' : 'error',
        text:
          result.audit.status === 'ok'
            ? '写回完成，复查通过。可以导出报告或去打包。'
            : '文件已写入，但复查有问题：请查看检查项，必要时撤回。',
      });
      reload();
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const rollback = async (): Promise<void> => {
    if (!latest) return;
    setBusy(true);
    setNotice(null);
    try {
      await apiPost(`/api/runs/${runId}/writeback/rollback`, {
        writebackId: latest.id,
        confirm: true,
      });
      setRollbackOpen(false);
      setApplied(null);
      setNotice({ tone: 'ok', text: '已撤回写回：三个文件恢复备份，翻旧账修正回到草稿。' });
      reload();
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const blockerLink = (code: string): string => {
    if (code === 'PENDING_ENTRIES') return `/runs/${runId}/review?verdict=pending`;
    if (code === 'VALIDATION_ERRORS') return `/runs/${runId}/validation?status=error`;
    if (code === 'CORRECTION_CONFLICT') return `/runs/${runId}/legacy`;
    return `/runs/${runId}/review`;
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>写回</h1>
          <p className="page-sub">
            预演只出报告；确认后备份三文件 → 合并主文件 + 重搭覆盖层 → 原子写 → 自动复查。
          </p>
        </div>
        <div className="head-actions">
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void runPreview()}>
            {busy ? '处理中…' : '写回预演'}
          </button>
          <Link className="btn" to={`/runs/${runId}/legacy`}>
            翻旧账
          </Link>
        </div>
      </div>

      <StepBar
        run={detail.data}
        counts={null}
        validation={null}
        writeback={latest}
        lastBuild={null}
      />

      {notice && <div className={`banner banner-${notice.tone}`}>{notice.text}</div>}
      {list.error && <div className="banner banner-error">{list.error}</div>}

      {preview && (
        <section className="card">
          <div className="card-head">
            <h2>预演报告</h2>
            <span className="mono small">{preview.writebackId}</span>
          </div>
          <WritebackReport preview={preview} />
          {preview.blockers.length > 0 && (
            <div className="row gap">
              {preview.blockers.map((blocker) => (
                <Link key={blocker.code} className="btn btn-small" to={blockerLink(blocker.code)}>
                  去处理 {blocker.code}
                </Link>
              ))}
            </div>
          )}
          {validationBlocker && (
            <div className="banner banner-warn">
              <p>
                校验 error 默认阻断写回。如果已逐条确认这些 error 不致命（例如占位符只是顺序不同），
                可以显式忽略后继续；忽略会写进写回警告、报告与审计日志。
              </p>
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={ignoreValidationErrors}
                  onChange={(event) => setIgnoreValidationErrors(event.target.checked)}
                />
                我确认忽略 {validationErrorCount} 条校验 error 并继续写回
              </label>
            </div>
          )}
          {otherBlockers.length > 0 && (
            <p className="muted small">待办、翻旧账冲突等其他阻断项必须处理，不能忽略。</p>
          )}
          <div className="row gap">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || !canApply}
              onClick={() => {
                setConfirmed(false);
                setApplyOpen(true);
              }}
            >
              确认写回
            </button>
            <Link className="btn" to={`/api/runs/${runId}/report?format=md`} target="_blank">
              导出本轮汇总（Markdown）
            </Link>
          </div>
        </section>
      )}

      {applied && (
        <section className="card">
          <h2>写回结果</h2>
          {applied.writeback.warnings.some((warning) => warning.code === 'validation_errors_ignored') && (
            <div className="banner banner-warn">
              本次写回人工忽略了校验 error；绕过记录已写入写回警告、报告与审计日志。
            </div>
          )}
          <AuditPanel writeback={applied.writeback} />
          <div className="row gap">
            <Link
              className="btn"
              to={`/api/runs/${runId}/writeback/${applied.writeback.id}/report?format=md`}
              target="_blank"
            >
              写回 + 复查报告（Markdown）
            </Link>
            <Link
              className="btn"
              to={`/api/runs/${runId}/writeback/${applied.writeback.id}/report?format=json`}
              target="_blank"
            >
              JSON
            </Link>
            {(applied.writeback.status === 'applied' || applied.writeback.status === 'audited') && (
              <button type="button" className="btn btn-danger" disabled={busy} onClick={() => setRollbackOpen(true)}>
                撤回这次写回
              </button>
            )}
            {applied.writeback.status === 'audited' && (
              <Link className="btn btn-primary" to={`/runs/${runId}/build`}>
                去打包
              </Link>
            )}
          </div>
        </section>
      )}

      {latest && !applied && (
        <section className="card">
          <div className="card-head">
            <h2>最近一次写回</h2>
            <span className="badge badge-neutral">{latest.status}</span>
          </div>
          <dl className="kv">
            <dt>写回 ID</dt>
            <dd className="mono">{latest.id}</dd>
            <dt>备份目录</dt>
            <dd className="mono">{latest.backupDir ?? '—'}</dd>
            <dt>创建</dt>
            <dd>{formatTime(latest.createdAt)}</dd>
            <dt>应用</dt>
            <dd>{formatTime(latest.appliedAt)}</dd>
            <dt>复查</dt>
            <dd>{formatTime(latest.auditedAt)}</dd>
            <dt>撤回</dt>
            <dd>{formatTime(latest.rolledBackAt)}</dd>
          </dl>
          <AuditPanel writeback={latest} />
          <div className="row gap">
            {(latest.status === 'applied' || latest.status === 'audited') && (
              <button type="button" className="btn btn-danger" disabled={busy} onClick={() => setRollbackOpen(true)}>
                撤回这次写回
              </button>
            )}
            <Link
              className="btn"
              to={`/api/runs/${runId}/writeback/${latest.id}/report?format=md`}
              target="_blank"
            >
              写回报告
            </Link>
            <Link className="btn" to={`/api/runs/${runId}/report?format=json`} target="_blank">
              汇总 JSON
            </Link>
          </div>
        </section>
      )}

      {(list.data?.items.length ?? 0) > 1 && (
        <section className="card">
          <h2>历史写回</h2>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>ID</th>
                  <th>状态</th>
                  <th>创建</th>
                  <th>应用</th>
                  <th>main +/~</th>
                  <th>sfw +/~</th>
                  <th>sfc +/~</th>
                </tr>
              </thead>
              <tbody>
                {list.data?.items.map((item) => (
                  <tr key={item.id}>
                    <td className="mono small">{item.id}</td>
                    <td>{item.status}</td>
                    <td className="small">{formatTime(item.createdAt)}</td>
                    <td className="small">{formatTime(item.appliedAt)}</td>
                    <td>
                      {item.stats.main.added}/{item.stats.main.changed}
                    </td>
                    <td>
                      {item.stats.sfw.added}/{item.stats.sfw.changed}
                    </td>
                    <td>
                      {item.stats.sfc.added}/{item.stats.sfc.changed}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <ConfirmDialog
        open={applyOpen}
        title="确认写回三个语言文件"
        danger
        busy={busy}
        confirmLabel={confirmed ? '确认写回' : '先勾选确认'}
        onConfirm={() => {
          if (!confirmed) {
            setConfirmed(true);
            return;
          }
          void apply();
        }}
        onCancel={() => {
          setApplyOpen(false);
          setConfirmed(false);
        }}
      >
        {preview && (
          <>
            <p>会写入：</p>
            <ul className="plain-list mono small">
              <li>modules/meme_resourcepack/assets/minecraft/lang/zh_meme.json</li>
              <li>modules/lang_sfw/add.json</li>
              <li>modules/lang_sfc/add.json</li>
            </ul>
            <p>
              影响：main +{preview.stats.main.added}/~{preview.stats.main.changed}，sfw +
              {preview.stats.sfw.added}/~{preview.stats.sfw.changed}，sfc +{preview.stats.sfc.added}/~
              {preview.stats.sfc.changed}；翻旧账 {preview.stats.legacy.main}/{preview.stats.legacy.sfw}/
              {preview.stats.legacy.sfc}。
            </p>
            <p className="muted">
              写前会备份到 <code>data/backups/{preview.writebackId}/</code>；写后可撤回（仅最新一次、
              且文件未被外部改动）。
            </p>
            {ignoreValidationErrors && validationBlocker && (
              <p className="banner banner-warn">
                已勾选忽略 {validationErrorCount} 条校验 error。写回会继续，但复查与报告会标注这次绕过。
              </p>
            )}
            <label className="checkbox">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)}
              />
              我已核对预演报告，确认写入
            </label>
          </>
        )}
      </ConfirmDialog>

      <ConfirmDialog
        open={rollbackOpen}
        title="撤回写回"
        danger
        busy={busy}
        confirmLabel="确认撤回"
        onConfirm={() => void rollback()}
        onCancel={() => setRollbackOpen(false)}
      >
        <p>会恢复三个文件到写前备份；翻旧账修正回到草稿；写回记录标记为 rolled_back。</p>
        <p className="muted">如果写回后有人手工改过文件，服务端会用 FILE_CHANGED 拒绝覆盖。</p>
      </ConfirmDialog>
    </div>
  );
}
