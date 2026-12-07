import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import type {
  BuildDto,
  RunDetailDto,
  SettingsDto,
  WritebackDto,
} from '../../shared/domain';
import { apiPost, errorText } from '../api/client';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ProgressBar } from '../components/ProgressBar';
import { StatusBadge } from '../components/StatusBadge';
import { StepBar } from '../components/StepBar';
import { useApi } from '../hooks/useApi';
import { useJobStream } from '../hooks/useJobStream';

interface BuildListResponse {
  items: BuildDto[];
}

interface WritebackResponse {
  latest: WritebackDto | null;
}

const LAYER_PATHS = [
  'modules/meme_resourcepack/assets/minecraft/lang/zh_meme.json',
  'modules/lang_sfw/add.json',
  'modules/lang_sfc/add.json',
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function BuildPage() {
  const { runId = '' } = useParams<{ runId: string }>();
  const detail = useApi<RunDetailDto>(runId ? `/api/runs/${runId}` : null);
  const settings = useApi<SettingsDto>('/api/settings');
  const builds = useApi<BuildListResponse>(runId ? `/api/runs/${runId}/builds` : null);
  const writeback = useApi<WritebackResponse>(runId ? `/api/runs/${runId}/writeback` : null);

  const [jobId, setJobId] = useState<string | null>(null);
  const stream = useJobStream(jobId);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error' | 'info'; text: string } | null>(null);
  const [finishedBuild, setFinishedBuild] = useState<BuildDto | null>(null);

  useEffect(() => {
    if (!stream.finished) return;
    setJobId(null);
    builds.reload();
    detail.reload();
    writeback.reload();
  }, [stream.finished, builds.reload, detail.reload, writeback.reload]);

  useEffect(() => {
    const result = stream.job?.result as BuildDto | null;
    if (result && typeof result === 'object' && 'outputs' in result) {
      setFinishedBuild(result);
    }
  }, [stream.job?.result]);

  const start = async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      const result = await apiPost<{ jobId: string; buildId: string }>(`/api/runs/${runId}/build`, {
        target: 'preset-all',
        confirm: true,
      });
      setJobId(result.jobId);
      setFinishedBuild(null);
      setConfirmOpen(false);
      setNotice({ tone: 'info', text: '打包已开始：调用仓库现有 preset_build.js，一次产出全部 8 个 zip。' });
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const latestWriteback = writeback.data?.latest ?? null;
  const audited = latestWriteback?.status === 'audited' && latestWriteback.audit?.status === 'ok';
  const prereqs = settings.data?.build.prerequisites ?? [];
  const ready = settings.data?.build.ready ?? false;
  const latestBuild = finishedBuild ?? builds.data?.items[0] ?? null;
  const logs = stream.logs;

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>打包</h1>
          <p className="page-sub">
            调用仓库现有 `preset_build.js`，一次产出 8 个 zip；跑完恢复被脚本改写的 `mappings/mapping.json`。
          </p>
        </div>
        <div className="head-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={!ready || !audited || busy || stream.job?.status === 'running'}
            onClick={() => setConfirmOpen(true)}
          >
            开始打包
          </button>
          <Link className="btn" to={`/runs/${runId}/writeback`}>
            去写回
          </Link>
        </div>
      </div>

      <StepBar run={detail.data} counts={null} validation={null} writeback={latestWriteback} lastBuild={latestBuild} />

      {notice && <div className={`banner banner-${notice.tone}`}>{notice.text}</div>}
      {!audited && (
        <div className="banner banner-warn">
          最近一次写回必须是 audited 且复查通过，才能打包。当前：
          {latestWriteback ? `${latestWriteback.status} / 复查 ${latestWriteback.audit?.status ?? '无'}` : '还没有写回'}
          。
        </div>
      )}
      {settings.error && <div className="banner banner-error">{settings.error}</div>}

      <section className="card">
        <h2>前置条件</h2>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>项</th>
                <th>路径</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {prereqs.map((entry) => (
                <tr key={entry.id}>
                  <td>{entry.label}</td>
                  <td className="mono small">{settings.data?.repoRoot}/{entry.path}</td>
                  <td>
                    {entry.ok ? <span className="badge badge-green">就绪</span> : <span className="badge badge-red">缺失</span>}
                  </td>
                </tr>
              ))}
              <tr>
                <td>写回复查</td>
                <td className="mono small">{latestWriteback?.id ?? '—'}</td>
                <td>
                  {audited ? <span className="badge badge-green">通过</span> : <span className="badge badge-red">未通过</span>}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p className="hint">
          脚本：<code>{settings.data?.build.scriptPath ?? '…'}</code>；打包会改写 <code>mappings/mapping.json</code>，
          无论成功失败都会恢复原状。M2 不修改脚本本身。
        </p>
      </section>

      {stream.job && (
        <section className="card">
          <div className="row gap">
            <StatusBadge kind="job" value={stream.job.status} />
            <span className="muted">{stream.job.message ?? ''}</span>
          </div>
          <ProgressBar value={stream.job.progress} label="打包进度" />
          {stream.job.error && <div className="banner banner-error">{stream.job.error.message}</div>}
          <pre className="log-view">{logs.join('\n') || '（等待日志）'}</pre>
        </section>
      )}

      {latestBuild && (
        <section className="card">
          <div className="card-head">
            <h2>产物</h2>
            <span className="badge badge-neutral">{latestBuild.status}</span>
          </div>
          <p className="small muted">
            开始：{latestBuild.startedAt ?? '—'} · 结束：{latestBuild.finishedAt ?? '—'}
            {latestBuild.error ? ` · 错误：${latestBuild.error.code} ${latestBuild.error.message}` : ''}
          </p>
          {latestBuild.outputs.length === 0 && latestBuild.status === 'succeeded' && (
            <div className="empty">本次没有识别到新的 zip（检查 builds/ 与脚本输出）。</div>
          )}
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>路径</th>
                  <th>大小</th>
                  <th>sha1</th>
                  <th>修改时间</th>
                </tr>
              </thead>
              <tbody>
                {latestBuild.outputs.map((output) => (
                  <tr key={output.path}>
                    <td className="mono small">{output.path}</td>
                    <td>{formatBytes(output.size)}</td>
                    <td className="mono small">{output.sha1.slice(0, 12)}…</td>
                    <td className="small">{new Date(output.modifiedAt).toLocaleString('zh-CN')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {latestBuild.log && (
            <details className="diff-details">
              <summary>保存的日志末尾</summary>
              <pre className="log-view">{latestBuild.log.slice(-20000)}</pre>
            </details>
          )}
        </section>
      )}

      {(builds.data?.items.length ?? 0) > 1 && (
        <section className="card">
          <h2>打包历史</h2>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>ID</th>
                  <th>状态</th>
                  <th>产物</th>
                  <th>开始</th>
                  <th>结束</th>
                </tr>
              </thead>
              <tbody>
                {builds.data?.items.map((build) => (
                  <tr key={build.id}>
                    <td className="mono small">{build.id}</td>
                    <td>{build.status}</td>
                    <td>{build.outputs.length}</td>
                    <td className="small">{build.startedAt ?? '—'}</td>
                    <td className="small">{build.finishedAt ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section className="card">
        <h2>打包会写入的三个文件</h2>
        <ul className="plain-list mono small">
          {LAYER_PATHS.map((path) => (
            <li key={path}>{path}</li>
          ))}
        </ul>
      </section>

      <ConfirmDialog
        open={confirmOpen}
        title="确认打包"
        busy={busy}
        confirmLabel="开始打包"
        onConfirm={() => void start()}
        onCancel={() => setConfirmOpen(false)}
      >
        <p>会执行 <code>node preset_build.js</code>，产物写入 <code>builds/</code>（仓库 .gitignore 已忽略）。</p>
        <p className="muted">脚本会临时生成 mappings/mapping.json；完成后恢复原状（原本不存在则删除）。</p>
        <p className="muted">不提供只选单个 zip：脚本一次固定产出 8 个。</p>
      </ConfirmDialog>
    </div>
  );
}
