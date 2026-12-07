import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import type {
  BulkAcceptResponse,
  GenerateResultDto,
  JobAcceptedResponse,
  JobDto,
  LlmBatchesResponse,
  QueueResponse,
  ReviewEntryDto,
  RunDetailDto,
} from '../../shared/domain';
import { formatCount, formatDateTime, formatMoney } from '../../shared/money';
import { ApiRequestError, apiGet, apiPatch, apiPost, errorText } from '../api/client';
import { AttemptDrawer } from '../components/AttemptDrawer';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EntryDrawer } from '../components/EntryDrawer';
import { GlossaryForm, toCreateInput, type GlossaryFormValues } from '../components/GlossaryForm';
import { ProgressBar } from '../components/ProgressBar';
import { PublishedSearchDialog } from '../components/PublishedSearchDialog';
import { QueueTable } from '../components/QueueTable';
import { StatusBadge } from '../components/StatusBadge';
import { StepBar } from '../components/StepBar';
import { pageItems } from '../lib/pagination';
import { useApi } from '../hooks/useApi';
import { useJobStream } from '../hooks/useJobStream';

const PAGE_SIZES = [20, 50, 100] as const;
type PageSize = (typeof PAGE_SIZES)[number];
type TextField = 'all' | 'key' | 'en' | 'zh' | 'candidate' | 'decision' | 'value';

const PAGE_SIZE_KEY = 'lang_update.review.pageSize';

function initialPageSize(): PageSize {
  try {
    const saved = Number(window.localStorage.getItem(PAGE_SIZE_KEY));
    if ((PAGE_SIZES as readonly number[]).includes(saved)) return saved as PageSize;
  } catch {
    // localStorage 不可用时退回默认值。
  }
  return 50;
}

function searchPlaceholder(field: TextField): string {
  switch (field) {
    case 'key':
      return '条目名，如 packed_ice';
    case 'en':
      return '英文，如 Packed Ice';
    case 'zh':
      return '官方中文，如 浮冰';
    case 'candidate':
      return 'AI 候选值';
    case 'decision':
      return '我的裁决值 / 备注';
    case 'value':
      return '主文件 / sfw / sfc 值';
    default:
      return '条目名 / 英文 / 中文 / 候选 / 裁决 / 当前值';
  }
}

function batchErrorText(error: { code: string; message: string }): string {
  if (error.code === 'LLM_OUTPUT_TRUNCATED') return `输出被截断：${error.message}`;
  return `${error.code}：${error.message}`;
}

export function ReviewPage() {
  const { runId = '' } = useParams<{ runId: string }>();
  const detail = useApi<RunDetailDto>(runId ? `/api/runs/${runId}` : null);
  const batches = useApi<LlmBatchesResponse>(runId ? `/api/runs/${runId}/batches` : null);
  const activeJob = useApi<{ job: JobDto | null }>(
    runId ? `/api/runs/${runId}/jobs/active` : null,
  );

  const [category, setCategory] = useState('');
  const [term, setTerm] = useState('');
  const [verdict, setVerdict] = useState('');
  const [validation, setValidation] = useState('');
  const [candidate, setCandidate] = useState('');
  const [q, setQ] = useState('');
  const [qField, setQField] = useState<TextField>('all');
  const [sort, setSort] = useState<'category' | 'key' | 'term' | 'decision'>('category');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<PageSize>(initialPageSize);
  const [selected, setSelected] = useState<ReviewEntryDto | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error' | 'info'; text: string } | null>(null);

  const [jobId, setJobId] = useState<string | null>(null);
  const stream = useJobStream(jobId);
  const recoveredJobRef = useRef<string | null>(null);
  const [regenerate, setRegenerate] = useState(false);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkConfirmed, setBulkConfirmed] = useState(false);
  const [bulkNote, setBulkNote] = useState('26.4 新增方块批量沿用');
  const [bulkMax, setBulkMax] = useState(200);
  const [bulkResult, setBulkResult] = useState<BulkAcceptResponse | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [batchRetryBusy, setBatchRetryBusy] = useState<string | null>(null);
  const [quickBusyKey, setQuickBusyKey] = useState<string | null>(null);
  const [attemptBatch, setAttemptBatch] = useState<{ id: string; key: string } | null>(null);
  const [termOpen, setTermOpen] = useState(false);
  const [termPrefill, setTermPrefill] = useState<Partial<GlossaryFormValues> | null>(null);
  const [termBusy, setTermBusy] = useState(false);
  const [termError, setTermError] = useState<string | null>(null);
  const [termSaved, setTermSaved] = useState<string | null>(null);
  const [publishedOpen, setPublishedOpen] = useState(false);
  const [publishedQuery, setPublishedQuery] = useState('');

  useEffect(() => {
    setPage(1);
  }, [category, term, verdict, validation, candidate, q, qField, sort]);

  const params = new URLSearchParams();
  params.set('page', String(page));
  params.set('pageSize', String(pageSize));
  params.set('sort', sort);
  if (category) params.set('category', category);
  if (term) params.set('term', term);
  if (verdict) params.set('verdict', verdict);
  if (validation) params.set('validation', validation);
  if (candidate) params.set('candidate', candidate);
  if (q.trim()) {
    params.set('q', q.trim());
    params.set('qField', qField);
  }

  const entries = useApi<QueueResponse>(
    runId ? `/api/runs/${runId}/entries?${params.toString()}` : null,
  );

  const reload = useCallback(() => {
    entries.reload();
    detail.reload();
    batches.reload();
  }, [entries.reload, detail.reload, batches.reload]);

  // 离开评审页后任务仍在后台跑；回来时重新接上 SSE，而不是让“生成”直接 409。
  useEffect(() => {
    const job = activeJob.data?.job;
    if (!job) return;
    if (recoveredJobRef.current === job.id) return;
    recoveredJobRef.current = job.id;
    if (jobId === null) setJobId(job.id);
  }, [activeJob.data, jobId]);

  useEffect(() => {
    recoveredJobRef.current = null;
  }, [runId]);

  useEffect(() => {
    if (stream.finished) {
      setJobId(null);
      activeJob.reload();
      reload();
    }
  }, [stream.finished, reload, activeJob.reload]);

  const attachBusyJob = (error: unknown): boolean => {
    if (
      error instanceof ApiRequestError &&
      error.code === 'RUN_BUSY' &&
      typeof error.details?.jobId === 'string'
    ) {
      setJobId(error.details.jobId);
      setNotice({ tone: 'info', text: '这个 run 已有任务在后台运行，已重新接上进度。' });
      return true;
    }
    return false;
  };

  const generate = async (): Promise<void> => {
    setNotice(null);
    try {
      const result = await apiPost<JobAcceptedResponse>(`/api/runs/${runId}/generate`, {
        category: category ? [category] : undefined,
        regenerate,
      });
      setJobId(result.jobId);
    } catch (error) {
      if (attachBusyJob(error)) return;
      setNotice({ tone: 'error', text: errorText(error) });
    }
  };

  const retryFailed = async (): Promise<void> => {
    setBatchRetryBusy('all');
    setNotice(null);
    try {
      const result = await apiPost<JobAcceptedResponse>(
        `/api/runs/${runId}/batches/retry-failed`,
        { regenerate: false },
      );
      setJobId(result.jobId);
    } catch (error) {
      if (attachBusyJob(error)) return;
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setBatchRetryBusy(null);
    }
  };

  const retryBatch = async (batchId: string): Promise<void> => {
    setBatchRetryBusy(batchId);
    setNotice(null);
    try {
      const result = await apiPost<JobAcceptedResponse>(
        `/api/runs/${runId}/batches/${encodeURIComponent(batchId)}/retry`,
        { regenerate: false },
      );
      setJobId(result.jobId);
    } catch (error) {
      if (attachBusyJob(error)) return;
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setBatchRetryBusy(null);
    }
  };

  const openPublishedSearch = (query: string): void => {
    setPublishedQuery(query);
    setPublishedOpen(true);
  };

  const openTermForm = (entry: ReviewEntryDto, value: string | null): void => {
    setTermPrefill({
      en: entry.en ?? '',
      zhCn: entry.zh ?? '',
      zhMeme: value ?? entry.values.main ?? '',
    });
    setTermError(null);
    setTermSaved(null);
    setTermOpen(true);
  };

  const saveTerm = async (values: GlossaryFormValues): Promise<void> => {
    setTermBusy(true);
    setTermError(null);
    try {
      const input = toCreateInput(values);
      await apiPost('/api/glossary', input);
      setTermOpen(false);
      setTermPrefill(null);
      setTermSaved(input.en);
    } catch (error) {
      setTermError(errorText(error));
    } finally {
      setTermBusy(false);
    }
  };

  const quickAccept = async (entry: ReviewEntryDto): Promise<void> => {
    const candidate = entry.candidate;
    if (!candidate || entry.decision || candidate.verdict === 'REVIEW') return;
    if (candidate.verdict === 'MODIFY' && !(candidate.value?.trim().length ?? 0)) return;
    if (quickBusyKey !== null) return;
    const verdict =
      candidate.verdict === 'KEEP' ? 'keep' : candidate.verdict === 'MODIFY' ? 'modify' : 'skip';
    setQuickBusyKey(entry.key);
    setNotice(null);
    try {
      await apiPatch(`/api/runs/${runId}/entries/${encodeURIComponent(entry.key)}`, {
        verdict,
        value: verdict === 'modify' ? candidate.value : undefined,
      });
      setNotice({
        tone: 'ok',
        text:
          verdict === 'keep'
            ? `已采纳 AI 建议：${entry.key} 跟官方。`
            : verdict === 'skip'
              ? `已采纳 AI 建议：${entry.key} 跳过。`
              : `已采纳 AI 建议：${entry.key} 改写为「${candidate.value ?? ''}」。`,
      });
      reload();
      if (selected?.key === entry.key) {
        void apiGet<ReviewEntryDto>(
          `/api/runs/${runId}/entries/${encodeURIComponent(entry.key)}`,
        )
          .then(setSelected)
          .catch(() => undefined);
      }
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setQuickBusyKey(null);
    }
  };

  const runBulkAccept = async (): Promise<void> => {
    setBulkBusy(true);
    setNotice(null);
    try {
      const filter: Record<string, unknown> = { sort };
      if (category) filter.category = [category];
      if (q.trim()) {
        filter.q = q.trim();
        filter.qField = qField;
      }
      const result = await apiPost<BulkAcceptResponse>(`/api/runs/${runId}/entries/bulk-accept`, {
        filter,
        maxCount: bulkMax,
        note: bulkNote.trim() || null,
        confirm: true,
      });
      setBulkResult(result);
      setBulkOpen(false);
      setBulkConfirmed(false);
      setNotice({
        tone: result.accepted > 0 ? 'ok' : 'info',
        text:
          result.accepted > 0
            ? `已接受 ${result.accepted} 条 KEEP；跳过 ${result.skipped.length} 条（护栏）。`
            : `没有可接受的行；跳过 ${result.skipped.length} 条。`,
      });
      reload();
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setBulkBusy(false);
    }
  };

  const undoBulk = async (): Promise<void> => {
    if (!bulkResult) return;
    setBulkBusy(true);
    try {
      await apiPost(`/api/runs/${runId}/entries/bulk-accept/${bulkResult.batchId}/undo`, {});
      setNotice({ tone: 'ok', text: '已撤回该批批量接受。' });
      setBulkResult(null);
      reload();
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setBulkBusy(false);
    }
  };

  const total = entries.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  useEffect(() => {
    if (entries.data && page > totalPages) setPage(totalPages);
  }, [entries.data, page, totalPages]);
  const counts = entries.data?.counts;
  const batchSummary = batches.data?.summary;
  const visibleBatches = (batches.data?.items ?? []).filter((batch) => !batch.supersededBy);
  const generateResult = stream.job?.result as GenerateResultDto | null;

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>评审与裁决</h1>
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

      <StepBar
        run={detail.data}
        counts={counts ?? null}
        validation={
          counts
            ? {
                error: counts.byValidation.error ?? 0,
                warn: counts.byValidation.warn ?? 0,
                ok: counts.byValidation.ok ?? 0,
                skipped: counts.byValidation.skipped ?? 0,
                pending: counts.byValidation.pending ?? 0,
              }
            : null
        }
        writeback={null}
        lastBuild={null}
      />

      <div className="banner banner-info">
        裁决模式：写操作只对你明确点名的行/批次生效。没有裁决 = 待办；写回要求零待办 + 零 error。
      </div>

      {detail.data &&
        ['created', 'fetching', 'fetched', 'diffing'].includes(detail.data.status) && (
          <div className="banner banner-warn">
            该 run 尚未完成差异计算（当前状态 {detail.data.status}）。到总览页执行“抓取并计算差异”后再回来。
          </div>
        )}
      {detail.error && <div className="banner banner-error">{detail.error}</div>}
      {notice && <div className={`banner banner-${notice.tone}`}>{notice.text}</div>}

      <section className="card">
        <div className="card-head">
          <h2>生成建议</h2>
          <div className="row gap">
            <label className="checkbox">
              <input
                type="checkbox"
                checked={regenerate}
                onChange={(event) => setRegenerate(event.target.checked)}
              />
              重新生成（忽略缓存，会再花一笔）
            </label>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void generate()}
              disabled={stream.job?.status === 'running' || jobId !== null}
            >
              生成 AI 建议
            </button>
          </div>
        </div>
        <p className="hint">
          按 key 顶层前缀分组，先按设置里的每批条目切，再按输出预算切；可先限定某个类别试一批。没有配置模型时，纯人工评审不受影响。
        </p>
        {stream.job && (
          <div className="job-panel">
            <div className="row gap">
              <StatusBadge kind="job" value={stream.job.status} />
              <span className="mono">{stream.job.phase ?? '—'}</span>
              <span className="muted">{stream.job.message ?? ''}</span>
            </div>
            <ProgressBar value={stream.job.progress} label="生成进度" />
            {stream.job.error && (
              <div className="banner banner-error">
                {stream.job.error.message}
                <span className="muted">（{stream.job.error.code}）</span>
              </div>
            )}
            {generateResult && stream.job.status === 'succeeded' && (
              <div className="row gap">
                <span className="chip">批次 {generateResult.batches}</span>
                <span className="chip chip-danger">失败 {generateResult.failed}</span>
                <span className="chip">预算跳过 {generateResult.skippedBudget}</span>
                <span className="chip chip-ok">缓存 {generateResult.cached}</span>
                <span className="chip">
                  {generateResult.apiStyle}/{generateResult.formatMode}
                </span>
                <span className="chip">
                  tokens {formatCount(generateResult.tokens.input)} in /{' '}
                  {formatCount(generateResult.tokens.output)} out
                  {generateResult.tokens.cacheHit > 0
                    ? `（缓存命中 ${formatCount(generateResult.tokens.cacheHit)}）`
                    : ''}
                </span>
                <span className={generateResult.usd === null ? 'chip chip-warn' : 'chip'}>
                  {formatMoney(generateResult.usd, generateResult.currency)}
                </span>
              </div>
            )}
          </div>
        )}
        {batchSummary && batchSummary.batches > 0 && (
          <div className="row gap">
            <span className="chip">批次 {batchSummary.batches}</span>
            <span className="chip chip-ok">成功 {batchSummary.succeeded}</span>
            <span className="chip chip-danger">失败 {batchSummary.failed}</span>
            <span className="chip">预算跳过 {batchSummary.skippedBudget}</span>
            <span className="chip">缓存 {batchSummary.cached}</span>
            <span className="chip">
              tokens {formatCount(batchSummary.inputTokens)} in / {formatCount(batchSummary.outputTokens)} out
              {batchSummary.cacheHitTokens > 0 ? `（缓存 ${formatCount(batchSummary.cacheHitTokens)}）` : ''}
            </span>
            <span className={batchSummary.usd === null ? 'chip chip-warn' : 'chip'}>
              {formatMoney(batchSummary.usd, batchSummary.currency)}
            </span>
            {batchSummary.unknownBatches > 0 && (
              <span className="chip chip-warn">{batchSummary.unknownBatches} 批消费未知</span>
            )}
            {batchSummary.failed + batchSummary.skippedBudget > 0 && (
              <button
                type="button"
                className="btn btn-small"
                disabled={batchRetryBusy !== null || stream.job?.status === 'running' || jobId !== null}
                onClick={() => void retryFailed()}
              >
                {batchRetryBusy === 'all'
                  ? '启动中…'
                  : `重跑失败/预算跳过（${batchSummary.failed + batchSummary.skippedBudget}）`}
              </button>
            )}
            {batchSummary.skippedBudget > 0 && (
              <span className="muted small">
                预算未提高：{batchSummary.skippedBudget} 个预算跳过批可能再次跳过；建议先到设置页调高单轮预算。
              </span>
            )}
          </div>
        )}
        {visibleBatches.length > 0 && (
          <details className="diff-details">
            <summary>批次明细（失败/预算跳过批可单独重跑）</summary>
            <div className="table-wrap batch-table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>批次</th>
                    <th>状态</th>
                    <th>条目</th>
                    <th>档位</th>
                    <th>输入 tokens</th>
                    <th>输出 tokens</th>
                    <th>缓存命中</th>
                    <th>费用（估算）</th>
                    <th>错误</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {visibleBatches.map((batch) => (
                    <tr key={batch.id}>
                      <td className="mono">{batch.batchKey}</td>
                      <td>
                        <StatusBadge kind="job" value={batch.status === 'skipped_budget' ? 'canceled' : batch.status} />
                        {batch.cached && <span className="chip chip-ok">缓存</span>}
                      </td>
                      <td>{batch.entryCount}</td>
                      <td className="mono small">
                        {batch.apiStyle}/{batch.formatMode}
                      </td>
                      <td className="small">{formatCount(batch.inputTokens)}</td>
                      <td className="small">{formatCount(batch.outputTokens)}</td>
                      <td className="small">{formatCount(batch.cacheHitTokens)}</td>
                      <td className="small">
                        {formatMoney(batch.costAmount, batch.costCurrency)}
                        {batch.pricingStatus === 'unknown' && <div className="muted">消费未知</div>}
                      </td>
                      <td className="small">
                        {batch.error ? batchErrorText(batch.error) : '—'}
                        {batch.error && (batch.startedAt || batch.finishedAt) && (
                          <div className="muted">
                            {formatDateTime(batch.startedAt)} → {formatDateTime(batch.finishedAt)}
                          </div>
                        )}
                      </td>
                      <td>
                        <div className="row gap-small">
                          <button
                            type="button"
                            className="btn btn-small"
                            onClick={() => setAttemptBatch({ id: batch.id, key: batch.batchKey })}
                          >
                            调用日志
                          </button>
                          <button
                            type="button"
                            className="btn btn-small"
                            disabled={batchRetryBusy !== null || stream.job?.status === 'running' || jobId !== null}
                            onClick={() => void retryBatch(batch.id)}
                          >
                            重跑
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        )}
      </section>

      <section className="card">
        <div className="filters">
          <label className="filter">
            <span>搜索范围</span>
            <select
              className="input"
              value={qField}
              onChange={(event) => setQField(event.target.value as TextField)}
            >
              <option value="all">全部字段</option>
              <option value="key">条目名</option>
              <option value="en">英文</option>
              <option value="zh">官方中文</option>
              <option value="candidate">AI 候选</option>
              <option value="decision">我的裁决</option>
              <option value="value">当前值</option>
            </select>
          </label>
          <label className="filter grow">
            <span>关键词</span>
            <input
              className="input"
              placeholder={searchPlaceholder(qField)}
              value={q}
              onChange={(event) => setQ(event.target.value)}
            />
          </label>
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
            <span>裁决</span>
            <select className="input" value={verdict} onChange={(event) => setVerdict(event.target.value)}>
              <option value="">全部</option>
              <option value="pending">待办</option>
              <option value="keep">跟官方</option>
              <option value="modify">改写</option>
              <option value="skip">跳过</option>
            </select>
          </label>
          <label className="filter">
            <span>校验</span>
            <select className="input" value={validation} onChange={(event) => setValidation(event.target.value)}>
              <option value="">全部</option>
              <option value="error">error</option>
              <option value="warn">warn</option>
              <option value="ok">ok</option>
              <option value="skipped">跳过</option>
              <option value="pending">未校验</option>
            </select>
          </label>
          <label className="filter">
            <span>AI</span>
            <select className="input" value={candidate} onChange={(event) => setCandidate(event.target.value)}>
              <option value="">全部</option>
              <option value="KEEP">KEEP</option>
              <option value="MODIFY">MODIFY</option>
              <option value="REVIEW">REVIEW</option>
              <option value="SKIP">SKIP</option>
            </select>
          </label>
          <label className="filter">
            <span>排序</span>
            <select
              className="input"
              value={sort}
              onChange={(event) => setSort(event.target.value as 'category' | 'key' | 'term' | 'decision')}
            >
              <option value="category">类别优先</option>
              <option value="key">条目名</option>
              <option value="term">术语优先</option>
              <option value="decision">待办/error 优先</option>
            </select>
          </label>
          <button
            type="button"
            className="btn btn-small"
            onClick={() => openPublishedSearch('')}
          >
            查已发布文本
          </button>
        </div>

        <p className="hint">
          按 key 排序会把同一核心词的派生条目拆开（例如 blue_ice 在 ice 前、packed_ice 在 ice 后）。
          把搜索范围切到“官方中文”或“英文”再搜一个词，就能把这一族收拢到同一页逐条对照；
          不需要先判断谁是核心词。
        </p>

        {counts && (
          <div className="count-row">
            <span className="chip">new {counts.byCategory.new ?? 0}</span>
            <span className="chip">en_only {counts.byCategory.en_only ?? 0}</span>
            <span className="chip">待办 {counts.byDecision.pending ?? 0}</span>
            <span className="chip">跟官方 {counts.byDecision.keep ?? 0}</span>
            <span className="chip">改写 {counts.byDecision.modify ?? 0}</span>
            <span className="chip">跳过 {counts.byDecision.skip ?? 0}</span>
            <span className="chip chip-danger">error {counts.byValidation.error ?? 0}</span>
            <span className="chip chip-warn">warn {counts.byValidation.warn ?? 0}</span>
            <span className="chip chip-ok">AI KEEP {counts.byCandidate.KEEP ?? 0}</span>
          </div>
        )}

        <div className="bulk-bar">
          <span className="muted">
            批量接受只接受 AI 判 KEEP 且通过护栏（未裁决、非 error、覆盖层无值、非异常数据）的行；
            重复执行幂等。
          </span>
          <button
            type="button"
            className="btn btn-small"
            onClick={() => {
              setBulkResult(null);
              setBulkOpen(true);
            }}
            disabled={bulkBusy}
          >
            {counts && (counts.byCandidate.KEEP ?? 0) > 0
              ? `点名这一批（接受 KEEP ${counts.byCandidate.KEEP} 条）`
              : '点名这一批（纯人工：按跟官方接受）'}
          </button>
          {bulkResult && bulkResult.batchId && (
            <button type="button" className="btn btn-small" onClick={() => void undoBulk()} disabled={bulkBusy}>
              撤回这一批（{bulkResult.accepted} 条）
            </button>
          )}
        </div>
        {bulkResult && bulkResult.skipped.length > 0 && (
          <details className="diff-details">
            <summary>被护栏跳过的行（{bulkResult.skipped.length}）</summary>
            <ul className="plain-list small">
              {bulkResult.skipped.map((row) => (
                <li key={row.key}>
                  <code>{row.key}</code>：{row.reason}
                </li>
              ))}
            </ul>
          </details>
        )}

        {entries.loading && <div className="muted">加载中…</div>}
        {entries.error && <div className="banner banner-error">{entries.error}</div>}
        {entries.data && (
          <QueueTable
            items={entries.data.items}
            onSelect={(item) => {
              setSelected(item);
              setTermSaved(null);
            }}
            onQuickAccept={(item) => void quickAccept(item)}
            quickBusyKey={quickBusyKey}
          />
        )}
        {entries.data && entries.data.items.length === 0 && (
          <div className="banner banner-info">
            没有符合条件的条目。
            {counts?.byCandidate.none === counts?.byDecision.pending && (counts?.byCandidate.none ?? 0) > 0
              ? '没有候选也可以纯人工完成：清空筛选后逐条裁决，或用批量接受（纯人工模式按跟官方）。'
              : '试试清空筛选，或到总览生成建议。'}
          </div>
        )}

        <div className="pager">
          <div className="pager-pages">
            <button
              type="button"
              className="btn btn-small"
              disabled={page <= 1}
              onClick={() => setPage((value) => Math.max(1, value - 1))}
            >
              上一页
            </button>
            {pageItems(page, totalPages).map((item) =>
              typeof item === 'number' ? (
                <button
                  key={`page-${item}`}
                  type="button"
                  className={
                    item === page
                      ? 'btn btn-small pager-page btn-primary'
                      : 'btn btn-small pager-page'
                  }
                  aria-current={item === page ? 'page' : undefined}
                  onClick={() => setPage(item)}
                >
                  {item}
                </button>
              ) : (
                <span key={item} className="pager-ellipsis">
                  …
                </span>
              ),
            )}
            <button
              type="button"
              className="btn btn-small"
              disabled={page >= totalPages}
              onClick={() => setPage((value) => value + 1)}
            >
              下一页
            </button>
          </div>
          <span className="muted">
            第 {page} / {totalPages} 页 · 共 {total} 条
          </span>
          <label className="pager-size">
            <span className="muted">每页</span>
            <select
              className="input"
              value={pageSize}
              onChange={(event) => {
                const next = Number(event.target.value) as PageSize;
                setPageSize(next);
                setPage(1);
                try {
                  window.localStorage.setItem(PAGE_SIZE_KEY, String(next));
                } catch {
                  // 存不下偏好也不影响本次浏览。
                }
              }}
            >
              {PAGE_SIZES.map((size) => (
                <option key={size} value={size}>
                  {size}
                </option>
              ))}
            </select>
            <span className="muted">条</span>
          </label>
        </div>
      </section>

      <EntryDrawer
        item={selected}
        runId={runId}
        termSaved={termSaved}
        onClose={() => {
          setSelected(null);
          setTermSaved(null);
        }}
        onSaveAsTerm={openTermForm}
        onSearchPublished={openPublishedSearch}
        onChanged={() => {
          reload();
          void apiGet<QueueResponse>(`/api/runs/${runId}/entries?${params.toString()}`)
            .then((result) => {
              const next = result.items.find((item) => item.key === selected?.key);
              if (next) setSelected(next);
            })
            .catch(() => undefined);
        }}
      />

      {attemptBatch && (
        <AttemptDrawer
          runId={runId}
          batchId={attemptBatch.id}
          batchKey={attemptBatch.key}
          onClose={() => setAttemptBatch(null)}
        />
      )}

      <ConfirmDialog
        open={bulkOpen}
        title="点名这一批并接受 KEEP"
        busy={bulkBusy}
        confirmLabel={bulkConfirmed ? `确认接受（最多 ${bulkMax} 条）` : '先勾选确认'}
        onConfirm={() => {
          if (!bulkConfirmed) {
            setBulkConfirmed(true);
            return;
          }
          void runBulkAccept();
        }}
        onCancel={() => {
          setBulkOpen(false);
          setBulkConfirmed(false);
        }}
      >
        <p>
          本次会按当前筛选（{category || '全部类别'} · {q.trim() || '无关键词'}）逐条重算护栏，
          只接受 AI 判 KEEP 且未裁决的行。执行后可整批撤回。
        </p>
        <label className="form-row">
          <span>批量备注</span>
          <input className="input" value={bulkNote} onChange={(event) => setBulkNote(event.target.value)} />
        </label>
        <label className="form-row">
          <span>本批上限（≤ 500）</span>
          <input
            className="input"
            type="number"
            min={1}
            max={500}
            value={bulkMax}
            onChange={(event) => setBulkMax(Math.max(1, Math.min(500, Number(event.target.value) || 1)))}
          />
        </label>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={bulkConfirmed}
            onChange={(event) => setBulkConfirmed(event.target.checked)}
          />
          我明确点名这一批（服务端仍会逐条重算护栏）
        </label>
      </ConfirmDialog>

      <PublishedSearchDialog
        runId={runId}
        open={publishedOpen}
        initialQuery={publishedQuery}
        onClose={() => setPublishedOpen(false)}
      />

      <GlossaryForm
        open={termOpen}
        initial={null}
        prefill={termPrefill}
        busy={termBusy}
        error={termError}
        onCancel={() => {
          if (termBusy) return;
          setTermOpen(false);
          setTermPrefill(null);
          setTermError(null);
        }}
        onSubmit={(values) => void saveTerm(values)}
      />
    </div>
  );
}
