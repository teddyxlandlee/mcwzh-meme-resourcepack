import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import type {
  GlossaryDeleteResponse,
  GlossaryEntryDto,
  GlossaryImpactDto,
  GlossaryListResponse,
  GlossaryMutationResponse,
  GlossaryRevisionDto,
  PreviewHit,
  TermMatchPreviewResponse,
} from '../../shared/domain';
import { apiDelete, apiPatch, apiPost, errorText } from '../api/client';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { GlossaryForm, toCreateInput, type GlossaryFormValues } from '../components/GlossaryForm';
import { StatusBadge } from '../components/StatusBadge';
import { useApi } from '../hooks/useApi';

const PAGE_SIZE = 50;

type PendingKind = 'approve' | 'deprecate' | 'delete' | 'save-approved';

interface Pending {
  kind: PendingKind;
  entry: GlossaryEntryDto;
  values?: GlossaryFormValues;
}

function formatTime(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('zh-CN', { hour12: false });
}

export function GlossaryPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [status, setStatus] = useState('active');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error' | 'info'; text: string } | null>(null);

  useEffect(() => {
    setPage(1);
  }, [status, q]);

  const listPath = `/api/glossary?status=${encodeURIComponent(status)}&q=${encodeURIComponent(
    q.trim(),
  )}&page=${page}&pageSize=${PAGE_SIZE}`;
  const list = useApi<GlossaryListResponse>(listPath);

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<GlossaryEntryDto | null>(null);
  const [prefill, setPrefill] = useState<Partial<GlossaryFormValues> | null>(null);
  const [impactFor, setImpactFor] = useState<GlossaryEntryDto | null>(null);
  const impact = useApi<GlossaryImpactDto>(
    impactFor ? `/api/glossary/${impactFor.id}/impact` : null,
  );

  // 从评审页“存为术语”跳转：预填英文 / 官方中文 / 最终值。
  useEffect(() => {
    if (searchParams.get('prefill') !== '1') return;
    setPrefill({
      en: searchParams.get('en') ?? '',
      zhCn: searchParams.get('zhCn') ?? '',
      zhMeme: searchParams.get('zhMeme') ?? '',
    });
    setEditing(null);
    setFormOpen(true);
    const next = new URLSearchParams(searchParams);
    for (const key of ['prefill', 'en', 'zhCn', 'zhMeme']) next.delete(key);
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);

  const [revisionsFor, setRevisionsFor] = useState<GlossaryEntryDto | null>(null);
  const revisions = useApi<{ items: GlossaryRevisionDto[] }>(
    revisionsFor ? `/api/glossary/${revisionsFor.id}/revisions` : null,
  );

  const [previewText, setPreviewText] = useState('Packed Ice Bricks');
  const [includeDraft, setIncludeDraft] = useState(true);
  const [previewHits, setPreviewHits] = useState<PreviewHit[] | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);

  const refresh = (): void => {
    list.reload();
  };

  const doSave = async (values: GlossaryFormValues, target: GlossaryEntryDto | null): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      const input = toCreateInput(values);
      if (target) {
        await apiPatch<GlossaryMutationResponse>(`/api/glossary/${target.id}`, {
          ...input,
          expectedRevision: target.revision,
        });
        setNotice({ tone: 'ok', text: `已更新术语「${input.en}」，本轮命中已失效。` });
      } else {
        await apiPost<GlossaryMutationResponse>('/api/glossary', input);
        setNotice({ tone: 'ok', text: `已新建草案「${input.en}」，批准后才参与匹配。` });
      }
      setFormOpen(false);
      setEditing(null);
      refresh();
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const submitForm = (values: GlossaryFormValues): void => {
    if (editing && editing.status === 'approved') {
      setPending({ kind: 'save-approved', entry: editing, values });
      return;
    }
    void doSave(values, editing);
  };

  const runPending = async (): Promise<void> => {
    if (!pending) return;
    setBusy(true);
    setNotice(null);
    try {
      if (pending.kind === 'save-approved' && pending.values) {
        await doSave(pending.values, pending.entry);
        setPending(null);
        return;
      }
      if (pending.kind === 'approve') {
        await apiPost<GlossaryMutationResponse>(`/api/glossary/${pending.entry.id}/approve`, {
          expectedRevision: pending.entry.revision,
        });
        setNotice({
          tone: 'ok',
          text: `已批准「${pending.entry.en}」；打开评审队列时会按新术语重算命中。`,
        });
      } else if (pending.kind === 'deprecate') {
        await apiPost<GlossaryMutationResponse>(`/api/glossary/${pending.entry.id}/deprecate`, {
          expectedRevision: pending.entry.revision,
        });
        setNotice({ tone: 'ok', text: `已弃用「${pending.entry.en}」。` });
      } else if (pending.kind === 'delete') {
        await apiDelete<GlossaryDeleteResponse>(`/api/glossary/${pending.entry.id}`);
        setNotice({ tone: 'ok', text: `已删除「${pending.entry.en}」，修订史保留。` });
      }
      setPending(null);
      refresh();
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const runPreview = async (): Promise<void> => {
    if (previewText.trim() === '') return;
    setPreviewBusy(true);
    try {
      const result = await apiPost<TermMatchPreviewResponse>('/api/term-match/preview', {
        text: previewText,
        includeDraft,
      });
      setPreviewHits(result.hits);
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) });
      setPreviewHits(null);
    } finally {
      setPreviewBusy(false);
    }
  };

  const meta = list.data?.glossary;
  const total = list.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>术语表</h1>
          <p className="page-sub">
            新建即草案；批准后才作为硬约束参与术语命中。术语变更会让本轮命中缓存失效。
          </p>
        </div>
        <div className="head-actions">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              setEditing(null);
              setPrefill(null);
              setFormOpen(true);
            }}
          >
            新建术语
          </button>
        </div>
      </div>

      {meta && (
        <div className="meta-row">
          <span className="chip">revision {meta.revision}</span>
          <span className="chip mono">{meta.approvedHash.slice(0, 20)}…</span>
          <span className="muted">批准集合哈希变化时，评审队列会自动重算术语命中。</span>
        </div>
      )}

      {notice && <div className={`banner banner-${notice.tone}`}>{notice.text}</div>}

      <section className="card">
        <div className="filters">
          <label className="filter">
            <span>状态</span>
            <select className="input" value={status} onChange={(event) => setStatus(event.target.value)}>
              <option value="active">草案 + 已批准</option>
              <option value="all">全部</option>
              <option value="draft">草案</option>
              <option value="approved">已批准</option>
              <option value="deprecated">已弃用</option>
            </select>
          </label>
          <label className="filter grow">
            <span>关键词</span>
            <input
              className="input"
              placeholder="英文 / 中文 / 别名 / 说明"
              value={q}
              onChange={(event) => setQ(event.target.value)}
            />
          </label>
        </div>

        {list.loading && <div className="muted">加载中…</div>}
        {list.error && <div className="banner banner-error">{list.error}</div>}

        <div className="table-wrap">
          <table className="table glossary-table">
            <thead>
              <tr>
                <th>英文 / 别名</th>
                <th>梗体中文</th>
                <th>状态</th>
                <th>严重度</th>
                <th>修订</th>
                <th>批准</th>
                <th>更新时间</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {(list.data?.items.length ?? 0) === 0 && (
                <tr>
                  <td colSpan={8} className="muted">
                    没有符合条件的术语。先新建一条 `Packed Ice → 商 品 冰` 试试。
                  </td>
                </tr>
              )}
              {list.data?.items.map((entry) => (
                <tr key={entry.id}>
                  <td>
                    <div className="mono">{entry.en}</div>
                    {entry.aliases.length > 0 && (
                      <div className="muted small">别名：{entry.aliases.join('、')}</div>
                    )}
                  </td>
                  <td>{entry.zhMeme}</td>
                  <td>
                    <StatusBadge kind="glossary" value={entry.status} />
                  </td>
                  <td>
                    <StatusBadge kind="severity" value={entry.severity} />
                  </td>
                  <td>{entry.revision}</td>
                  <td className="small">
                    {entry.approvedAt ? (
                      <>
                        {formatTime(entry.approvedAt)}
                        <div className="muted">{entry.approvedBy ?? '—'}</div>
                      </>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                  <td className="small">{formatTime(entry.updatedAt)}</td>
                  <td>
                    <div className="row gap-small">
                      <button
                        type="button"
                        className="btn btn-small"
                        onClick={() => {
                          setEditing(entry);
                          setFormOpen(true);
                        }}
                      >
                        编辑
                      </button>
                      {entry.status === 'draft' && (
                        <button
                          type="button"
                          className="btn btn-small btn-primary"
                          onClick={() => setPending({ kind: 'approve', entry })}
                        >
                          批准
                        </button>
                      )}
                      {entry.status !== 'deprecated' && (
                        <button
                          type="button"
                          className="btn btn-small"
                          onClick={() => setPending({ kind: 'deprecate', entry })}
                        >
                          弃用
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-small btn-danger"
                        disabled={entry.status === 'approved'}
                        title={
                          entry.status === 'approved' ? '已批准的术语必须先弃用，才能删除' : undefined
                        }
                        onClick={() => setPending({ kind: 'delete', entry })}
                      >
                        删除
                      </button>
                      <button
                        type="button"
                        className="btn btn-small"
                        onClick={() => setRevisionsFor(entry)}
                      >
                        修订史
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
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
            第 {page} / {totalPages} 页 · 共 {total} 条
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

      <section className="card">
        <h2>试匹配</h2>
        <p className="hint">
          用已批准（可选含草案）术语对任意英文文本跑一次匹配，确认词边界与别名是否符合预期。
        </p>
        <div className="row gap">
          <input
            className="input grow"
            value={previewText}
            onChange={(event) => setPreviewText(event.target.value)}
            placeholder="例如：Chiseled Packed Ice"
          />
          <label className="checkbox">
            <input
              type="checkbox"
              checked={includeDraft}
              onChange={(event) => setIncludeDraft(event.target.checked)}
            />
            包含草案
          </label>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void runPreview()}
            disabled={previewBusy || previewText.trim() === ''}
          >
            {previewBusy ? '匹配中…' : '试匹配'}
          </button>
        </div>
        {previewHits && (
          <div className="preview-hits">
            {previewHits.length === 0 && <p className="muted">没有命中。</p>}
            {previewHits.map((hit) => (
              <div className="hit-card" key={`${hit.glossaryId}-${hit.start}-${hit.end}`}>
                <div className="hit-head">
                  <span className="mono">{hit.matchedText}</span>
                  <span className="muted">
                    {hit.source === 'en' ? '英文' : '别名'} · {hit.en} · [{hit.start}, {hit.end})
                  </span>
                  <StatusBadge kind="severity" value={hit.severity} />
                </div>
                <div className="hit-expected">
                  期望：main {hit.expected.main} · sfw {hit.expected.sfw} · sfc {hit.expected.sfc}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <GlossaryForm
        open={formOpen}
        initial={editing}
        busy={busy}
        onCancel={() => {
          setFormOpen(false);
          setEditing(null);
        }}
        onSubmit={submitForm}
      />

      <ConfirmDialog
        open={pending !== null}
        title={
          pending?.kind === 'approve'
            ? '批准术语'
            : pending?.kind === 'deprecate'
              ? '弃用术语'
              : pending?.kind === 'delete'
                ? '删除术语'
                : '修改已批准术语'
        }
        danger={pending?.kind === 'delete' || pending?.kind === 'deprecate'}
        busy={busy}
        confirmLabel={pending?.kind === 'delete' ? '删除' : '确认'}
        onConfirm={() => void runPending()}
        onCancel={() => setPending(null)}
      >
        {pending?.kind === 'save-approved' && (
          <p>
            你正在修改已批准术语「{pending.entry.en}」。保存会让本轮术语命中与生成缓存失效，
            并写入修订史。确认即视为你的签字。
          </p>
        )}
        {pending?.kind === 'approve' && (
          <p>
            批准「{pending.entry.en}」后，它会作为硬约束参与术语匹配。已有队列会按新术语重算命中。
          </p>
        )}
        {pending?.kind === 'deprecate' && (
          <p>弃用「{pending.entry.en}」后它不再参与匹配；历史修订记录保留。</p>
        )}
        {pending?.kind === 'delete' && (
          <p>删除「{pending.entry.en}」（{pending.entry.status}）。修订史保留，不影响已发布文件。</p>
        )}
      </ConfirmDialog>

      {impactFor && (
        <div className="drawer-backdrop" onClick={() => setImpactFor(null)}>
          <aside className="drawer" onClick={(event) => event.stopPropagation()}>
            <div className="drawer-header">
              <div>
                <div className="mono drawer-key">{impactFor.en}</div>
                <div className="muted">术语影响面</div>
              </div>
              <button type="button" className="btn btn-ghost" onClick={() => setImpactFor(null)}>
                关闭
              </button>
            </div>
            <p className="hint">
              改这个术语会牵动：主文件 / sfw / sfc 里包含它的值，以及本轮候选与已裁决。
            </p>
            {impact.loading && <div className="muted">统计中…</div>}
            {impact.error && <div className="banner banner-error">{impact.error}</div>}
            {impact.data && (
              <table className="table">
                <tbody>
                  <tr>
                    <td>主文件</td>
                    <td>{impact.data.main} 条</td>
                  </tr>
                  <tr>
                    <td>sfw</td>
                    <td>{impact.data.sfw} 条</td>
                  </tr>
                  <tr>
                    <td>sfc</td>
                    <td>{impact.data.sfc} 条</td>
                  </tr>
                  <tr>
                    <td>本轮候选</td>
                    <td>{impact.data.candidates} 条</td>
                  </tr>
                  <tr>
                    <td>已裁决</td>
                    <td>{impact.data.decisions} 条</td>
                  </tr>
                </tbody>
              </table>
            )}
            {impact.data?.runId && <p className="muted small">统计 run：{impact.data.runId}</p>}
            {impact.data && !impact.data.runId && (
              <p className="muted small">还没有 run：只统计已发布三层。</p>
            )}
          </aside>
        </div>
      )}

      {revisionsFor && (
        <div className="drawer-backdrop" onClick={() => setRevisionsFor(null)}>
          <aside className="drawer" onClick={(event) => event.stopPropagation()}>
            <div className="drawer-header">
              <div>
                <div className="mono drawer-key">{revisionsFor.en}</div>
                <div className="muted">修订史</div>
              </div>
              <button type="button" className="btn btn-ghost" onClick={() => setRevisionsFor(null)}>
                关闭
              </button>
            </div>
            {revisions.loading && <div className="muted">加载中…</div>}
            {revisions.error && <div className="banner banner-error">{revisions.error}</div>}
            <ul className="revision-list">
              {revisions.data?.items.map((revision) => (
                <li key={revision.id}>
                  <div className="row gap">
                    <span className="mono">{revision.action}</span>
                    <span className="muted">r{revision.revision}</span>
                    <span className="muted">{formatTime(revision.createdAt)}</span>
                    <span className="muted">{revision.actor ?? '—'}</span>
                  </div>
                  {revision.note && <div className="small">{revision.note}</div>}
                </li>
              ))}
            </ul>
          </aside>
        </div>
      )}
    </div>
  );
}
