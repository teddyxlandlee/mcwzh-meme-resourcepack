import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import type {
  LegacyCorrectionDto,
  LegacyHitDto,
  LegacySearchResponse,
  RunDetailDto,
} from '../../shared/domain';
import { apiDelete, apiPatch, apiPost, errorText } from '../api/client';
import { LegacyEditor, type LegacyEditorValues } from '../components/LegacyEditor';
import { StepBar } from '../components/StepBar';
import { useApi } from '../hooks/useApi';

const PAGE_SIZE = 50;

interface CorrectionListResponse {
  items: LegacyCorrectionDto[];
}

function validationTone(status: string | null): string {
  if (status === 'error') return 'badge badge-red';
  if (status === 'warn') return 'badge badge-amber';
  if (status === 'ok') return 'badge badge-green';
  return 'badge badge-neutral';
}

export function LegacyPage() {
  const { runId = '' } = useParams<{ runId: string }>();
  const detail = useApi<RunDetailDto>(runId ? `/api/runs/${runId}` : null);
  const [searchParams] = useSearchParams();
  const [q, setQ] = useState(() => searchParams.get('q') ?? '');
  const [layer, setLayer] = useState(() => {
    const value = searchParams.get('layer');
    return value === 'main' || value === 'sfw' || value === 'sfc' ? value : '';
  });
  const [page, setPage] = useState(1);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error' | 'info'; text: string } | null>(null);
  const [editor, setEditor] = useState<{
    layer: 'main' | 'sfw' | 'sfc';
    key: string;
    value: string;
    existing: LegacyCorrectionDto | null;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [editingCorrection, setEditingCorrection] = useState<string | null>(null);
  const [editValue, setEditValue] = useState('');
  const [editNote, setEditNote] = useState('');

  useEffect(() => {
    setPage(1);
  }, [q, layer]);

  const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
  if (q.trim()) params.set('q', q.trim());
  if (layer) params.set('layer', layer);

  const search = useApi<LegacySearchResponse>(
    runId ? `/api/runs/${runId}/legacy?${params.toString()}` : null,
  );
  const corrections = useApi<CorrectionListResponse>(
    runId ? `/api/runs/${runId}/legacy/corrections` : null,
  );

  const reload = (): void => {
    search.reload();
    corrections.reload();
  };

  const openEditor = (hit: LegacyHitDto): void => {
    const existing =
      corrections.data?.items.find(
        (correction) =>
          correction.layer === hit.layer && correction.key === hit.key && correction.status !== 'discarded',
      ) ?? null;
    setEditor({
      layer: hit.layer,
      key: hit.key,
      value: hit.value,
      existing,
    });
  };

  const save = async (values: LegacyEditorValues): Promise<void> => {
    if (!editor) return;
    setBusy(true);
    setNotice(null);
    try {
      await apiPost(`/api/runs/${runId}/legacy`, {
        layer: editor.layer,
        key: editor.key,
        afterValue: values.afterValue,
        note: values.note.trim() || null,
      });
      setNotice({ tone: 'ok', text: '已保存为草稿修正；它会在本轮写回时生效，并压过同一键的裁决。' });
      setEditor(null);
      reload();
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const saveCorrection = async (correction: LegacyCorrectionDto): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      await apiPatch(`/api/runs/${runId}/legacy/${correction.id}`, {
        afterValue: editValue,
        note: editNote.trim() || null,
      });
      setNotice({ tone: 'ok', text: '修正已更新，校验也刷新了。' });
      setEditingCorrection(null);
      reload();
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const discard = async (correction: LegacyCorrectionDto): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      await apiDelete(`/api/runs/${runId}/legacy/${correction.id}`);
      setNotice({ tone: 'ok', text: '已丢弃这条草稿修正。' });
      reload();
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const total = search.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const draftCorrections = corrections.data?.items.filter((correction) => correction.status === 'draft') ?? [];
  const appliedCorrections = corrections.data?.items.filter((correction) => correction.status === 'applied') ?? [];

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>翻旧账</h1>
          <p className="page-sub">
            搜索当前已发布的三层文本；改值保存为草稿修正，随本轮写回一起生效，并压过同一键的本轮裁决。
          </p>
        </div>
        <div className="head-actions">
          <Link className="btn" to={`/runs/${runId}/writeback`}>
            去写回预演
          </Link>
        </div>
      </div>

      <StepBar run={detail.data} counts={null} validation={null} writeback={null} lastBuild={null} />

      <div className="banner banner-warn">
        草稿修正会随本轮写回生效；只能改已存在的键，不能删键。写回成功后修正置为 applied，撤回写回会回到 draft。
      </div>
      {notice && <div className={`banner banner-${notice.tone}`}>{notice.text}</div>}

      <section className="card">
        <div className="card-head">
          <h2>搜索已发布文本</h2>
          <Link className="btn btn-small" to="/">总览</Link>
        </div>
        <div className="filters">
          <label className="filter grow">
            <span>关键词</span>
            <input
              className="input"
              value={q}
              onChange={(event) => setQ(event.target.value)}
              placeholder="key / 当前值（LIKE 搜索）"
            />
          </label>
          <label className="filter">
            <span>层</span>
            <select className="input" value={layer} onChange={(event) => setLayer(event.target.value)}>
              <option value="">全部</option>
              <option value="main">main</option>
              <option value="sfw">sfw</option>
              <option value="sfc">sfc</option>
            </select>
          </label>
        </div>

        {search.loading && <div className="muted">加载中…</div>}
        {search.error && <div className="banner banner-error">{search.error}</div>}
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>层</th>
                <th>键</th>
                <th>当前值</th>
                <th>本轮</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {search.data?.items.map((hit) => (
                <tr key={`${hit.layer}:${hit.key}`}>
                  <td>{hit.layer}</td>
                  <td className="mono key-cell">{hit.key}</td>
                  <td className="small">{hit.value}</td>
                  <td className="small">
                    {hit.inRun && <span className="badge badge-blue">本轮差异</span>}
                    {hit.hasDecision && <span className="badge badge-violet">已裁决</span>}
                    {hit.hasCorrection && <span className="badge badge-amber">已有修正</span>}
                  </td>
                  <td>
                    <button type="button" className="btn btn-small" onClick={() => openEditor(hit)}>
                      改值
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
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

      <section className="card">
        <div className="card-head">
          <h2>草稿修正（{draftCorrections.length}）</h2>
          <Link className="btn btn-small btn-primary" to={`/runs/${runId}/writeback`}>
            随本轮写回
          </Link>
        </div>
        {draftCorrections.length === 0 && <div className="empty">没有草稿修正。</div>}
        {draftCorrections.map((correction) => (
          <div key={correction.id} className="correction-row">
            <div className="row gap">
              <span className="badge badge-neutral">{correction.layer}</span>
              <span className="mono key-cell">{correction.key}</span>
              <span className={validationTone(correction.validation.status)}>
                校验 {correction.validation.status ?? '未校验'}
              </span>
              {correction.validation.issues.length > 0 && (
                <span className="chip chip-danger">{correction.validation.issues.length} 个问题</span>
              )}
            </div>
            {editingCorrection === correction.id ? (
              <div className="form">
                <label className="form-row">
                  <span>改为</span>
                  <textarea
                    className="textarea"
                    rows={2}
                    value={editValue}
                    onChange={(event) => setEditValue(event.target.value)}
                  />
                </label>
                <label className="form-row">
                  <span>备注</span>
                  <input className="input" value={editNote} onChange={(event) => setEditNote(event.target.value)} />
                </label>
                <div className="row gap-small">
                  <button
                    type="button"
                    className="btn btn-small btn-primary"
                    disabled={busy || editValue.length === 0}
                    onClick={() => void saveCorrection(correction)}
                  >
                    保存
                  </button>
                  <button type="button" className="btn btn-small" onClick={() => setEditingCorrection(null)}>
                    取消
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="small">
                  {correction.beforeValue ?? '（无）'} → <strong>{correction.afterValue}</strong>
                </div>
                {correction.note && <div className="muted small">备注：{correction.note}</div>}
                <div className="row gap-small">
                  <button
                    type="button"
                    className="btn btn-small"
                    onClick={() => {
                      setEditingCorrection(correction.id);
                      setEditValue(correction.afterValue);
                      setEditNote(correction.note ?? '');
                    }}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className="btn btn-small btn-danger"
                    disabled={busy}
                    onClick={() => void discard(correction)}
                  >
                    丢弃
                  </button>
                </div>
              </>
            )}
          </div>
        ))}
      </section>

      {appliedCorrections.length > 0 && (
        <section className="card">
          <h2>已随写回生效（{appliedCorrections.length}）</h2>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>层</th>
                  <th>键</th>
                  <th>旧值</th>
                  <th>新值</th>
                </tr>
              </thead>
              <tbody>
                {appliedCorrections.map((correction) => (
                  <tr key={correction.id}>
                    <td>{correction.layer}</td>
                    <td className="mono key-cell">{correction.key}</td>
                    <td className="small">{correction.beforeValue ?? '（无）'}</td>
                    <td className="small">{correction.afterValue}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <LegacyEditor
        open={editor !== null}
        layer={editor?.layer ?? 'main'}
        keyName={editor?.key ?? ''}
        beforeValue={editor?.value ?? null}
        initial={{
          afterValue: editor?.existing?.afterValue ?? editor?.value ?? '',
          note: editor?.existing?.note ?? '',
        }}
        busy={busy}
        onSave={(values) => void save(values)}
        onCancel={() => setEditor(null)}
      />
    </div>
  );
}
