import { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type {
  BaselineListResponse,
  CreateRunResponse,
  HealthDto,
  JobAcceptedResponse,
  RunDetailDto,
  RunListResponse,
} from '../../shared/domain';
import { apiDelete, apiPost, errorText } from '../api/client';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ProgressBar } from '../components/ProgressBar';
import { StatusBadge } from '../components/StatusBadge';
import { VersionPicker } from '../components/VersionPicker';
import { useApi } from '../hooks/useApi';
import { useJobStream } from '../hooks/useJobStream';

interface Notice {
  tone: 'info' | 'ok' | 'error';
  text: string;
}

function formatTime(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('zh-CN', { hour12: false });
}

function StatCard({
  label,
  value,
  hint,
}: {
  label: string;
  value: number | null;
  hint?: string;
}) {
  const unknown = value === null;
  return (
    <div className={unknown ? 'stat-card stat-unknown' : 'stat-card'}>
      <div className="stat-label">{label}</div>
      <div className="stat-value">{unknown ? '未知' : value}</div>
      <div className="stat-hint">{unknown ? '未归档基线，无法判定' : (hint ?? '')}</div>
    </div>
  );
}

export function OverviewPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const runId = searchParams.get('run');

  const health = useApi<HealthDto>('/api/health');
  const runs = useApi<RunListResponse>('/api/runs?limit=20');
  const detail = useApi<RunDetailDto>(runId ? `/api/runs/${runId}` : null);
  const baselines = useApi<BaselineListResponse>('/api/baselines');

  const [version, setVersion] = useState('');
  const [starting, setStarting] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  const [jobId, setJobId] = useState<string | null>(null);
  const stream = useJobStream(jobId);

  const [refresh, setRefresh] = useState(false);
  const [baselineVersion, setBaselineVersion] = useState('');
  const [baselineNote, setBaselineNote] = useState('');
  const [baselineJobId, setBaselineJobId] = useState<string | null>(null);
  const baselineStream = useJobStream(baselineJobId);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);

  const reloadAll = useCallback(() => {
    detail.reload();
    runs.reload();
    baselines.reload();
  }, [detail.reload, runs.reload, baselines.reload]);

  useEffect(() => {
    const first = runs.data?.items[0];
    if (!runId && first) {
      setSearchParams({ run: first.id }, { replace: true });
    }
  }, [runId, runs.data, setSearchParams]);

  useEffect(() => {
    if (stream.finished) {
      reloadAll();
      setStarting(null);
    }
  }, [stream.finished, reloadAll]);

  useEffect(() => {
    if (baselineStream.finished) {
      reloadAll();
      setStarting(null);
    }
  }, [baselineStream.finished, reloadAll]);

  const createRun = async (): Promise<void> => {
    if (version.trim() === '') {
      setNotice({ tone: 'error', text: '请先输入精确版本号（不接受“最新版”）。' });
      return;
    }
    setStarting('create');
    setNotice(null);
    try {
      const result = await apiPost<CreateRunResponse>('/api/runs', { versionId: version.trim() });
      setSearchParams({ run: result.run.id });
      runs.reload();
      setNotice({
        tone: 'ok',
        text: result.created ? '已创建新的 run。' : '该版本已有 run，已直接复用。',
      });
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setStarting(null);
    }
  };

  const startFetch = async (): Promise<void> => {
    if (!runId) return;
    setStarting('fetch');
    setNotice(null);
    try {
      const result = await apiPost<JobAcceptedResponse>(`/api/runs/${runId}/fetch`, { refresh });
      setJobId(result.jobId);
    } catch (error) {
      setStarting(null);
      setNotice({ tone: 'error', text: errorText(error) });
    }
  };

  const startDiff = async (): Promise<void> => {
    if (!runId) return;
    setStarting('diff');
    setNotice(null);
    try {
      const result = await apiPost<JobAcceptedResponse>(`/api/runs/${runId}/diff`, {});
      setJobId(result.jobId);
    } catch (error) {
      setStarting(null);
      setNotice({ tone: 'error', text: errorText(error) });
    }
  };

  const archiveBaseline = async (): Promise<void> => {
    if (baselineVersion.trim() === '') {
      setNotice({ tone: 'error', text: '请填写要归档为基线的精确版本号。' });
      return;
    }
    setStarting('baseline');
    setNotice(null);
    try {
      const result = await apiPost<JobAcceptedResponse>('/api/baselines', {
        versionId: baselineVersion.trim(),
        note: baselineNote.trim().length > 0 ? baselineNote.trim() : null,
      });
      setBaselineJobId(result.jobId);
    } catch (error) {
      setStarting(null);
      setNotice({ tone: 'error', text: errorText(error) });
    }
  };

  const confirmDeleteBaseline = async (): Promise<void> => {
    if (!pendingDelete) return;
    setStarting('baseline-delete');
    try {
      await apiDelete(`/api/baselines/${encodeURIComponent(pendingDelete)}`);
      setPendingDelete(null);
      setNotice({ tone: 'ok', text: `已删除基线 ${pendingDelete}。` });
      reloadAll();
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setStarting(null);
    }
  };

  const run = detail.data;
  const stats = run?.stats ?? null;

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>总览</h1>
          <p className="page-sub">
            取官方 <code>en_us</code> / <code>zh_cn</code>，算出五类差异，再把术语约束摆到评审前。
          </p>
        </div>
        <div className="head-actions">
          {runId && (
            <Link className="btn btn-primary" to={`/runs/${runId}/review`}>
              进入只读评审队列
            </Link>
          )}
        </div>
      </div>

      {health.data && !health.data.ok && (
        <div className="banner banner-error">
          <strong>仓库文件不完整。</strong> 缺失：
          {health.data.repo.missing.join('、') || '（数据库异常）'}。请从仓库根目录启动，或用
          <code>REPO_ROOT</code> 指定仓库根。
        </div>
      )}
      {notice && <div className={`banner banner-${notice.tone}`}>{notice.text}</div>}

      <section className="card">
        <h2>1. 选择精确版本</h2>
        <div className="row gap">
          <VersionPicker value={version} onChange={setVersion} disabled={starting !== null} />
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void createRun()}
            disabled={starting !== null}
          >
            {starting === 'create' ? '创建中…' : '创建 / 打开 run'}
          </button>
        </div>
        <p className="hint">版本号逐字匹配 Mojang 清单；不存在时只给相近版本，绝不回退到 latest。</p>
      </section>

      {runId && (
        <section className="card">
          <div className="card-head">
            <h2>2. 抓取并计算差异</h2>
            <div className="row gap">
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={refresh}
                  onChange={(event) => setRefresh(event.target.checked)}
                />
                强制重新下载
              </label>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void startFetch()}
                disabled={starting !== null || stream.job?.status === 'running'}
              >
                {starting === 'fetch' ? '启动中…' : '抓取并计算差异'}
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => void startDiff()}
                disabled={starting !== null || stream.job?.status === 'running'}
              >
                只用缓存重算差异
              </button>
            </div>
          </div>

          {stream.job && (
            <div className="job-panel">
              <div className="row gap">
                <StatusBadge kind="job" value={stream.job.status} />
                <span className="mono">{stream.job.phase ?? '—'}</span>
                <span className="muted">{stream.job.message ?? ''}</span>
              </div>
              <ProgressBar value={stream.job.progress} label="任务进度" />
              {stream.job.error && (
                <div className="banner banner-error">
                  {stream.job.error.message}
                  {stream.job.error.details !== undefined && (
                    <span className="muted">
                      {' '}
                      ({JSON.stringify(stream.job.error.details)})
                    </span>
                  )}
                </div>
              )}
            </div>
          )}

          {run?.error && !stream.job && (
            <div className="banner banner-error">
              上次抓取失败：{run.error.message}
              {run.error.phase && <span className="muted">（阶段：{run.error.phase}）</span>}
            </div>
          )}

          {run && (
            <div className="run-meta">
              <span>
                状态：<StatusBadge kind="run" value={run.status} />
              </span>
              <span>
                版本：<span className="mono">{run.version.id}</span> · {run.version.type}
              </span>
              <span>发布时间：{formatTime(run.version.releaseTime)}</span>
              <span>抓取：{formatTime(run.fetchedAt)}</span>
              <span>差异：{formatTime(run.diffedAt)}</span>
            </div>
          )}
        </section>
      )}

      {run && stats && (
        <>
          <section className="card">
            <div className="card-head">
              <h2>五类变化</h2>
              {stats.baselineMissing ? (
                <span className="chip chip-warn">未归档基线：后三类未知</span>
              ) : (
                <span className="chip">基线：{run.baseline?.versionId ?? '—'}</span>
              )}
            </div>
            <div className="stat-grid">
              <StatCard label="new 新增" value={stats.categories.new} hint="官方有、主文件没有" />
              <StatCard label="en_only 仅英文" value={stats.categories.en_only} hint="官方没有中文" />
              <StatCard label="changed_zh 官方中文改动" value={stats.categories.changed_zh} />
              <StatCard label="changed_en 英文改动" value={stats.categories.changed_en} />
              <StatCard label="removed 官方删除" value={stats.categories.removed} />
            </div>
            <p className="hint">
              主文件里还有 {stats.extras.publishedOnlyKeys} 个历史兼容键不在当前官方清单中；
              它们保留，不会被当作本版本删除。
            </p>
          </section>

          <section className="card">
            <div className="card-head">
              <h2>已发布三层</h2>
              <span className="muted">本轮读取到的快照（sha1 前 8 位）</span>
            </div>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>层</th>
                    <th>路径</th>
                    <th>条目数</th>
                    <th>sha1</th>
                    <th>读取时间</th>
                  </tr>
                </thead>
                <tbody>
                  {run.layers.length === 0 && (
                    <tr>
                      <td colSpan={5} className="muted">
                        尚未计算差异。
                      </td>
                    </tr>
                  )}
                  {run.layers.map((layer) => (
                    <tr key={layer.layer}>
                      <td>{layer.layer}</td>
                      <td className="mono">{layer.path}</td>
                      <td>{layer.entryCount}</td>
                      <td className="mono">{layer.sha1.slice(0, 8)}</td>
                      <td>{formatTime(layer.loadedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="card">
            <div className="card-head">
              <h2>基线</h2>
              <span className="muted">
                只有显式归档的版本才算历史基线；{run.baseline ? `当前使用 ${run.baseline.versionId}` : '当前无基线'}
              </span>
            </div>
            <div className="row gap">
              <VersionPicker
                value={baselineVersion}
                onChange={setBaselineVersion}
                placeholder="要归档为基线的精确版本，例如 26.4-pre-3"
                disabled={starting !== null}
              />
              <input
                className="input"
                placeholder="备注（可选）"
                value={baselineNote}
                onChange={(event) => setBaselineNote(event.target.value)}
              />
              <button
                type="button"
                className="btn"
                onClick={() => void archiveBaseline()}
                disabled={starting !== null}
              >
                抓取并归档为基线
              </button>
            </div>
            {baselineStream.job && (
              <div className="job-panel">
                <div className="row gap">
                  <StatusBadge kind="job" value={baselineStream.job.status} />
                  <span className="muted">{baselineStream.job.message ?? ''}</span>
                </div>
                <ProgressBar value={baselineStream.job.progress} label="基线归档" />
              </div>
            )}
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>版本</th>
                    <th>发布时间</th>
                    <th>归档时间</th>
                    <th>条目数（en / zh）</th>
                    <th>备注</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {(baselines.data?.items.length ?? 0) === 0 && (
                    <tr>
                      <td colSpan={6} className="muted">
                        还没有归档任何基线。
                      </td>
                    </tr>
                  )}
                  {baselines.data?.items.map((baseline) => (
                    <tr key={baseline.versionId}>
                      <td className="mono">{baseline.versionId}</td>
                      <td>{formatTime(baseline.releaseTime)}</td>
                      <td>{formatTime(baseline.archivedAt)}</td>
                      <td>
                        {baseline.entryCounts.enUs} / {baseline.entryCounts.zhCn}
                      </td>
                      <td>{baseline.note ?? '—'}</td>
                      <td>
                        <button
                          type="button"
                          className="btn btn-small"
                          onClick={() => setPendingDelete(baseline.versionId)}
                          disabled={starting !== null}
                        >
                          删除
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}

      <section className="card">
        <h2>最近的 run</h2>
        <div className="run-list">
          {(runs.data?.items.length ?? 0) === 0 && <div className="muted">还没有 run。</div>}
          {runs.data?.items.map((item) => (
            <button
              key={item.id}
              type="button"
              className={item.id === runId ? 'run-item active' : 'run-item'}
              onClick={() => setSearchParams({ run: item.id })}
            >
              <span className="mono">{item.versionId}</span>
              <StatusBadge kind="run" value={item.status} />
              <span className="muted">
                {item.stats
                  ? `new ${item.stats.categories.new} · en_only ${item.stats.categories.en_only}`
                  : '尚无统计'}
              </span>
              <span className="muted">{formatTime(item.createdAt)}</span>
            </button>
          ))}
        </div>
      </section>

      <ConfirmDialog
        open={pendingDelete !== null}
        title="删除基线"
        danger
        busy={starting === 'baseline-delete'}
        confirmLabel="删除"
        onConfirm={() => void confirmDeleteBaseline()}
        onCancel={() => setPendingDelete(null)}
      >
        删除基线 {pendingDelete} 后，依赖它的 changed_zh / changed_en / removed 会重新变成未知。
      </ConfirmDialog>
    </div>
  );
}
