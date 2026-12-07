import { useState } from 'react';
import { Link } from 'react-router-dom';
import type {
  SafeWordDto,
  SafeWordRevisionDto,
  SafeWordsListDto,
  SafeWordsOrderMode,
  SafeWordsOrderRevisionDto,
} from '../../shared/domain';
import { formatDateTime } from '../../shared/money';
import { apiPost, errorText } from '../api/client';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { useApi } from '../hooks/useApi';

interface FormState {
  from: string;
  sfw: string;
  sfc: string;
  sfwEmpty: boolean;
  sfcEmpty: boolean;
  note: string;
}

const EMPTY_FORM: FormState = {
  from: '',
  sfw: '',
  sfc: '',
  sfwEmpty: false,
  sfcEmpty: false,
  note: '',
};

const ACTION_LABEL: Record<SafeWordRevisionDto['action'], string> = {
  create: '新增',
  update: '修改',
  delete: '删除',
};

function targetLabel(value: string | null): string {
  if (value === null) return '—';
  if (value === '') return '（删除原文）';
  return value;
}

function wordText(word: SafeWordDto | null): string {
  if (!word) return '—';
  return `sfw：${targetLabel(word.sfw)} · sfc：${targetLabel(word.sfc)}`;
}

export function SafeWordsPage() {
  const list = useApi<SafeWordsListDto>('/api/safe-words');
  const recent = useApi<{ items: SafeWordRevisionDto[] }>('/api/safe-words/revisions?limit=20');
  const orderRevisions = useApi<{ items: SafeWordsOrderRevisionDto[] }>(
    '/api/safe-words/order-revisions?limit=20',
  );

  const [notice, setNotice] = useState<{ tone: 'ok' | 'error' | 'info'; text: string } | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<SafeWordDto | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [formBusy, setFormBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<SafeWordDto | null>(null);
  const [deleteNote, setDeleteNote] = useState('');
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const [modeBusy, setModeBusy] = useState(false);
  const [orderBusy, setOrderBusy] = useState(false);

  const [historyFor, setHistoryFor] = useState<SafeWordDto | null>(null);
  const history = useApi<{ items: SafeWordRevisionDto[] }>(
    historyFor
      ? `/api/safe-words/revisions?from=${encodeURIComponent(historyFor.from)}&limit=100`
      : null,
  );

  const reload = (): void => {
    list.reload();
    recent.reload();
    orderRevisions.reload();
  };

  const changeMode = async (orderMode: SafeWordsOrderMode): Promise<void> => {
    setModeBusy(true);
    setNotice(null);
    try {
      await apiPost('/api/safe-words/mode', { orderMode });
      setNotice({
        tone: 'info',
        text:
          orderMode === 'auto'
            ? '已切回自动排序：应用时按原文长度从长到短。'
            : '已切到手动排序：按列表顺序应用，可用 ↑ / ↓ 调整。',
      });
      reload();
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setModeBusy(false);
    }
  };

  const move = async (index: number, delta: -1 | 1): Promise<void> => {
    const target = index + delta;
    if (target < 0 || target >= words.length) return;
    const froms = words.map((word) => word.from);
    const current = froms[index]!;
    froms[index] = froms[target]!;
    froms[target] = current;
    setOrderBusy(true);
    setNotice(null);
    try {
      await apiPost('/api/safe-words/reorder', { froms });
      reload();
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setOrderBusy(false);
    }
  };

  const openCreate = (): void => {
    setEditing(null);
    setForm(EMPTY_FORM);
    setFormError(null);
    setFormOpen(true);
  };

  const openEdit = (word: SafeWordDto): void => {
    setEditing(word);
    setForm({
      from: word.from,
      sfw: word.sfw ?? '',
      sfc: word.sfc ?? '',
      sfwEmpty: word.sfw === '',
      sfcEmpty: word.sfc === '',
      note: '',
    });
    setFormError(null);
    setFormOpen(true);
  };

  const save = async (): Promise<void> => {
    const from = form.from.trim();
    if (from.length === 0) {
      setFormError('原文不能为空。');
      return;
    }
    // null = 该层不替换；'' = 显式替换为空串（删除命中的原文）。
    const sfw = form.sfwEmpty ? '' : form.sfw.trim() || null;
    const sfc = form.sfcEmpty ? '' : form.sfc.trim() || null;
    if (sfw === null && sfc === null) {
      setFormError('sfw 和 sfc 至少填一个，或勾选“替换为空”。');
      return;
    }
    setFormBusy(true);
    setFormError(null);
    try {
      if (editing) {
        await apiPost('/api/safe-words/update', {
          originalFrom: editing.from,
          from,
          sfw,
          sfc,
          note: form.note.trim() || null,
        });
        setNotice({ tone: 'ok', text: `已修改安全词「${from}」，变更已记入历史。` });
      } else {
        await apiPost('/api/safe-words', {
          from,
          sfw,
          sfc,
          note: form.note.trim() || null,
        });
        setNotice({ tone: 'ok', text: `已新增安全词「${from}」，变更已记入历史。` });
      }
      setFormOpen(false);
      setEditing(null);
      setForm(EMPTY_FORM);
      reload();
    } catch (error) {
      setFormError(errorText(error));
    } finally {
      setFormBusy(false);
    }
  };

  const remove = async (): Promise<void> => {
    if (!deleteTarget) return;
    setDeleteBusy(true);
    setNotice(null);
    setDeleteError(null);
    try {
      await apiPost('/api/safe-words/delete', {
        from: deleteTarget.from,
        note: deleteNote.trim() || null,
      });
      setNotice({ tone: 'ok', text: `已删除安全词「${deleteTarget.from}」，变更已记入历史。` });
      setDeleteTarget(null);
      setDeleteNote('');
      reload();
    } catch (error) {
      setDeleteError(errorText(error));
    } finally {
      setDeleteBusy(false);
    }
  };

  const words = list.data?.replacements ?? [];
  const orderMode = list.data?.orderMode ?? 'auto';
  const manual = orderMode === 'manual';

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>安全词</h1>
          <p className="page-sub">
            只作用于 sfw / sfc 派生，不改主文件；按原文长度从长到短替换。
          </p>
        </div>
        <div className="head-actions">
          <Link className="btn" to="/settings">
            文件路径设置
          </Link>
          <button type="button" className="btn btn-primary" onClick={openCreate}>
            新增安全词
          </button>
        </div>
      </div>

      <div className="banner banner-info">
        安全词只影响“自动派生”的覆盖层：已发布的 sfw/sfc、裁决里显式填的覆盖值都不会被重新替换。
        同一个原文只保留一条；修改原文等于重命名，历史里仍可查到旧名。
      </div>
      {notice && <div className={`banner banner-${notice.tone}`}>{notice.text}</div>}
      {list.error && <div className="banner banner-error">{list.error}</div>}
      {list.data?.error && <div className="banner banner-error">{list.data.error}</div>}

      <section className="card">
        <div className="card-head">
          <h2>词条（{words.length}）</h2>
          <div className="row gap-small">
            <span className="muted small">顺序</span>
            <select
              className="input order-mode"
              value={orderMode}
              disabled={modeBusy || orderBusy || list.loading}
              onChange={(event) =>
                void changeMode(event.target.value as SafeWordsOrderMode)
              }
            >
              <option value="auto">自动（长词优先）</option>
              <option value="manual">手动</option>
            </select>
          </div>
        </div>
        <p className="hint">
          {manual
            ? '手动模式：按列表顺序应用；用 ↑ / ↓ 调整。短词排在长词前可能出现「啊我失败了」这类结果。'
            : '自动模式：按原文长度从长到短应用，不依赖文件顺序。'}
        </p>
        {list.loading && <div className="muted">加载中…</div>}
        {!list.loading && words.length === 0 && (
          <div className="empty">还没有安全词。新增后只影响之后派生出的 sfw/sfc。</div>
        )}
        {words.length > 0 && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>原文</th>
                  <th>sfw</th>
                  <th>sfc</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {words.map((word, index) => (
                  <tr key={word.from}>
                    <td className="muted small">{index + 1}</td>
                    <td>{word.from}</td>
                    <td>{targetLabel(word.sfw)}</td>
                    <td>{targetLabel(word.sfc)}</td>
                    <td>
                      <div className="row gap-small">
                        {manual && (
                          <>
                            <button
                              type="button"
                              className="btn btn-small"
                              title="上移"
                              disabled={orderBusy || index === 0}
                              onClick={() => void move(index, -1)}
                            >
                              ↑
                            </button>
                            <button
                              type="button"
                              className="btn btn-small"
                              title="下移"
                              disabled={orderBusy || index === words.length - 1}
                              onClick={() => void move(index, 1)}
                            >
                              ↓
                            </button>
                          </>
                        )}
                        <button type="button" className="btn btn-small" onClick={() => openEdit(word)}>
                          编辑
                        </button>
                        <button
                          type="button"
                          className="btn btn-small"
                          onClick={() => setHistoryFor(word)}
                        >
                          历史
                        </button>
                        <button
                          type="button"
                          className="btn btn-small"
                          onClick={() => {
                            setDeleteTarget(word);
                            setDeleteNote('');
                            setDeleteError(null);
                          }}
                        >
                          删除
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="hint">
          当前顺序就是应用顺序。自动模式固定长词优先；手动模式按列表从上到下应用。
        </p>
      </section>

      <section className="card">
        <div className="card-head">
          <h2>最近变更</h2>
          <span className="muted small">通过工作台发生的增删改</span>
        </div>
        {recent.loading && <div className="muted">加载中…</div>}
        {recent.data && recent.data.items.length === 0 && (
          <div className="muted">还没有通过工作台修改过安全词。</div>
        )}
        {recent.data && recent.data.items.length > 0 && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>动作</th>
                  <th>原文</th>
                  <th>变更后</th>
                  <th>经手人</th>
                  <th>备注</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {recent.data.items.map((revision) => (
                  <tr key={revision.id}>
                    <td className="small">{formatDateTime(revision.createdAt)}</td>
                    <td className="small">{ACTION_LABEL[revision.action]}</td>
                    <td className="mono small">
                      {revision.from}
                      {revision.to !== null && revision.to !== revision.from
                        ? ` → ${revision.to}`
                        : ''}
                    </td>
                    <td className="small">{wordText(revision.after)}</td>
                    <td className="small">{revision.actor}</td>
                    <td className="small">{revision.note ?? '—'}</td>
                    <td>
                      <button
                        type="button"
                        className="btn btn-small"
                        onClick={() =>
                          setHistoryFor({
                            from: revision.to ?? revision.from,
                            sfw: null,
                            sfc: null,
                          })
                        }
                      >
                        历史
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card">
        <div className="card-head">
          <h2>顺序 / 模式变更</h2>
          <span className="muted small">只记录通过工作台发生的变化</span>
        </div>
        {orderRevisions.loading && <div className="muted">加载中…</div>}
        {orderRevisions.data && orderRevisions.data.items.length === 0 && (
          <div className="muted">还没有切换过顺序模式或手动排序。</div>
        )}
        {orderRevisions.data && orderRevisions.data.items.length > 0 && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>模式</th>
                  <th>顺序</th>
                  <th>经手人</th>
                  <th>备注</th>
                </tr>
              </thead>
              <tbody>
                {orderRevisions.data.items.map((revision) => (
                  <tr key={revision.id}>
                    <td className="small">{formatDateTime(revision.createdAt)}</td>
                    <td className="small">
                      {revision.mode === 'auto' ? '自动' : '手动'}
                      {revision.beforeMode !== null && revision.beforeMode !== revision.mode
                        ? `（原 ${revision.beforeMode === 'auto' ? '自动' : '手动'}）`
                        : ''}
                    </td>
                    <td className="small">
                      <div>{revision.order.join(' → ') || '—'}</div>
                      {revision.beforeOrder && (
                        <div className="muted small">
                          原：{revision.beforeOrder.join(' → ') || '—'}
                        </div>
                      )}
                    </td>
                    <td className="small">{revision.actor}</td>
                    <td className="small">{revision.note ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <ConfirmDialog
        open={formOpen}
        title={editing ? '编辑安全词' : '新增安全词'}
        busy={formBusy}
        confirmLabel="保存"
        onConfirm={() => void save()}
        onCancel={() => {
          if (formBusy) return;
          setFormOpen(false);
          setEditing(null);
          setFormError(null);
        }}
      >
        <div className="form">
          <label className="form-row">
            <span>原文 *（从长到短应用）</span>
            <input
              className="input"
              value={form.from}
              placeholder="例如：啊我死了"
              onChange={(event) => setForm({ ...form, from: event.target.value })}
            />
          </label>
          <div className="form-grid">
            <div className="form-row">
              <span>sfw 替换为</span>
              <input
                className="input"
                value={form.sfw}
                disabled={form.sfwEmpty}
                placeholder={form.sfwEmpty ? '（替换为空串）' : '留空 = 该层不替换'}
                onChange={(event) => setForm({ ...form, sfw: event.target.value })}
              />
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={form.sfwEmpty}
                  onChange={(event) =>
                    setForm({
                      ...form,
                      sfwEmpty: event.target.checked,
                      sfw: event.target.checked ? '' : form.sfw,
                    })
                  }
                />
                替换为空（删除原文）
              </label>
            </div>
            <div className="form-row">
              <span>sfc 替换为</span>
              <input
                className="input"
                value={form.sfc}
                disabled={form.sfcEmpty}
                placeholder={form.sfcEmpty ? '（替换为空串）' : '留空 = 该层不替换'}
                onChange={(event) => setForm({ ...form, sfc: event.target.value })}
              />
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={form.sfcEmpty}
                  onChange={(event) =>
                    setForm({
                      ...form,
                      sfcEmpty: event.target.checked,
                      sfc: event.target.checked ? '' : form.sfc,
                    })
                  }
                />
                替换为空（删除原文）
              </label>
            </div>
          </div>
          <p className="muted small">
            留空且不勾选 = 该层不替换（null）；勾选 = 替换成空串（删除命中的原文）。
          </p>
          <label className="form-row">
            <span>本次变更备注（只进历史）</span>
            <input
              className="input"
              value={form.note}
              placeholder="例如：26.4 字幕统一"
              onChange={(event) => setForm({ ...form, note: event.target.value })}
            />
          </label>
          {formError && <div className="banner banner-error">{formError}</div>}
        </div>
      </ConfirmDialog>

      <ConfirmDialog
        open={deleteTarget !== null}
        title={`删除安全词「${deleteTarget?.from ?? ''}」`}
        busy={deleteBusy}
        danger
        confirmLabel="确认删除"
        onConfirm={() => void remove()}
        onCancel={() => {
          if (deleteBusy) return;
          setDeleteTarget(null);
          setDeleteNote('');
          setDeleteError(null);
        }}
      >
        <p>删除只影响之后派生出的 sfw/sfc；已发布的覆盖值不会回滚。</p>
        {deleteError && <div className="banner banner-error">{deleteError}</div>}
        <label className="form-row">
          <span>删除备注（只进历史）</span>
          <input
            className="input"
            value={deleteNote}
            onChange={(event) => setDeleteNote(event.target.value)}
          />
        </label>
      </ConfirmDialog>

      {historyFor && (
        <div className="modal-backdrop" onClick={() => setHistoryFor(null)}>
          <div
            className="modal modal-wide safe-word-history"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="row-between">
              <h2 className="modal-title">「{historyFor.from}」变更历史</h2>
              <button type="button" className="btn btn-ghost" onClick={() => setHistoryFor(null)}>
                关闭
              </button>
            </div>
            {history.loading && <div className="muted">加载中…</div>}
            {history.error && <div className="banner banner-error">{history.error}</div>}
            {history.data && history.data.items.length === 0 && (
              <div className="muted">这个安全词还没有工作台变更记录。</div>
            )}
            {history.data && history.data.items.length > 0 && (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>动作</th>
                      <th>变更前</th>
                      <th>变更后</th>
                      <th>经手人</th>
                      <th>备注</th>
                    </tr>
                  </thead>
                  <tbody>
                    {history.data.items.map((revision) => (
                      <tr key={revision.id}>
                        <td className="small">{formatDateTime(revision.createdAt)}</td>
                        <td className="small">{ACTION_LABEL[revision.action]}</td>
                        <td className="small">
                          {revision.before ? `${revision.before.from}：${wordText(revision.before)}` : '—'}
                        </td>
                        <td className="small">
                          {revision.after ? `${revision.after.from}：${wordText(revision.after)}` : '—'}
                        </td>
                        <td className="small">{revision.actor}</td>
                        <td className="small">{revision.note ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
