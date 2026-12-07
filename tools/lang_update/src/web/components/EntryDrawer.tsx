import { useEffect, useState, type ReactNode } from 'react';
import type {
  ApplyTermResponse,
  DecisionRevisionDto,
  DecisionVerdict,
  ReviewEntryDto,
} from '../../shared/domain';
import { apiGet, apiPatch, apiPost, errorText } from '../api/client';
import { EvidenceList } from './EvidenceList';
import { FLAG_LABELS, StatusBadge } from './StatusBadge';
import { ValidationList } from './ValidationList';
import { VerdictButtons } from './VerdictButtons';

function Field({
  label,
  value,
  action,
}: {
  label: string;
  value: string | null;
  action?: ReactNode;
}) {
  return (
    <div className="field-row">
      <span className="field-label">{label}</span>
      <span className="field-value">
        {value === null ? (
          <span className="muted">不清楚 / 无值</span>
        ) : value === '' ? (
          <span className="muted">（空串）</span>
        ) : (
          value
        )}
        {action && <span className="field-action">{action}</span>}
      </span>
    </div>
  );
}

const CHECK_LABELS: Record<string, { label: string; tone: string }> = {
  ok: { label: '合规', tone: 'green' },
  violation: { label: '违约', tone: 'red' },
  no_value: { label: '无值', tone: 'neutral' },
};

const REVISION_ACTION: Record<string, string> = {
  decided: '裁决',
  reworked: '打回',
  bulk_accepted: '批量接受',
  bulk_undone: '批量撤回',
};

export function EntryDrawer({
  item,
  runId,
  termSaved,
  onClose,
  onChanged,
  onSaveAsTerm,
  onSearchPublished,
}: {
  item: ReviewEntryDto | null;
  runId: string;
  /** 刚在评审页内保存的术语草案名；用于就地反馈，不跳转。 */
  termSaved?: string | null;
  onClose: () => void;
  onChanged: () => void;
  /** 在评审页内打开“新建术语”弹窗，不离开当前筛选与分页。 */
  onSaveAsTerm: (item: ReviewEntryDto, value: string | null) => void;
  /** 在评审页内打开已发布文本搜索，默认带一个查询词。 */
  onSearchPublished: (query: string) => void;
}) {
  const [verdict, setVerdict] = useState<DecisionVerdict | null>(null);
  const [value, setValue] = useState('');
  const [valueTouched, setValueTouched] = useState(false);
  const [sfwValue, setSfwValue] = useState('');
  const [sfcValue, setSfcValue] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [revisions, setRevisions] = useState<DecisionRevisionDto[] | null>(null);
  const [termReplacements, setTermReplacements] = useState<ApplyTermResponse['replacements'] | null>(
    null,
  );

  useEffect(() => {
    if (!item) return;
    setVerdict(item.decision?.verdict ?? null);
    setValue(item.decision?.finalValue ?? item.values.main ?? item.zh ?? item.en ?? '');
    setValueTouched(false);
    setSfwValue(item.decision?.sfwValue ?? '');
    setSfcValue(item.decision?.sfcValue ?? '');
    setNote(item.decision?.note ?? '');
    setError(null);
    setNotice(null);
    setRevisions(null);
    setTermReplacements(null);
  }, [item?.key, item?.decision?.revision, item?.decision?.verdict]);

  if (!item) return null;

  const aiValue =
    item.candidate?.value !== null &&
    item.candidate?.value !== undefined &&
    item.candidate.value.trim().length > 0
      ? item.candidate.value
      : null;

  const adoptAiSuggestion = (): void => {
    if (aiValue === null) return;
    setVerdict('modify');
    setValue(aiValue);
    setValueTouched(true);
    setError(null);
    setNotice('已填入 AI 建议；可继续修改，保存裁决后生效。');
  };

  const changeVerdict = (next: DecisionVerdict): void => {
    if (next === 'modify' && item.decision === null && !valueTouched && aiValue !== null) {
      setValue(aiValue);
      setNotice('已填入 AI 建议；可直接保存，或继续修改。');
    }
    setVerdict(next);
  };

  const previewValue =
    verdict === 'keep'
      ? (item.zh ?? item.en ?? '')
      : verdict === 'modify'
        ? value
        : verdict === 'skip'
          ? null
          : null;

  const save = async (): Promise<void> => {
    if (verdict === null) {
      setError('请先选择一种裁决。');
      return;
    }
    if (verdict === 'modify' && value.trim().length === 0) {
      setError('改写必须给出非空值。');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await apiPatch(`/api/runs/${runId}/entries/${encodeURIComponent(item.key)}`, {
        verdict,
        value: verdict === 'modify' ? value : undefined,
        sfwValue: verdict === 'skip' ? null : sfwValue.trim() || null,
        sfcValue: verdict === 'skip' ? null : sfcValue.trim() || null,
        note: note.trim().length > 0 ? note.trim() : null,
        expectedRevision: item.decision?.revision,
      });
      setNotice('裁决已保存，并已完成该条校验。');
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const rework = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await apiPost(`/api/runs/${runId}/entries/${encodeURIComponent(item.key)}/rework`, {
        note: note.trim().length > 0 ? note.trim() : null,
      });
      setNotice('已打回待办。');
      onChanged();
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const applyTerm = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await apiPost<ApplyTermResponse>(
        `/api/runs/${runId}/entries/${encodeURIComponent(item.key)}/apply-term`,
        {},
      );
      setVerdict('modify');
      setValue(result.value);
      setValueTouched(true);
      setTermReplacements(result.replacements);
      setNotice('已套用术语，确认后再保存为裁决。');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const loadRevisions = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const result = await apiGet<{ items: DecisionRevisionDto[] }>(
        `/api/runs/${runId}/entries/${encodeURIComponent(item.key)}/revisions?limit=50`,
      );
      setRevisions(result.items);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside className="drawer" onClick={(event) => event.stopPropagation()}>
        <div className="drawer-header">
          <div>
            <div className="mono drawer-key">{item.key}</div>
            <div className="drawer-sub">
              <StatusBadge kind="category" value={item.category} />
              <StatusBadge kind="term" value={item.term.status} />
            </div>
          </div>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            关闭
          </button>
        </div>

        {error && <div className="banner banner-error">{error}</div>}
        {notice && <div className="banner banner-ok">{notice}</div>}
        {termSaved && (
          <div className="banner banner-ok">
            已存为术语草案「{termSaved}」；到术语页批准后才参与匹配。
          </div>
        )}

        <section className="drawer-section">
          <h3>AI 建议</h3>
          {item.candidate ? (
            <>
              <Field label="结论" value={item.candidate.verdict} />
              <Field
                label="建议值"
                value={item.candidate.value}
                action={
                  aiValue !== null ? (
                    <button
                      type="button"
                      className="btn btn-small"
                      disabled={busy}
                      onClick={adoptAiSuggestion}
                      title="把这条建议填进“改写”的最终值"
                    >
                      用这条改写
                    </button>
                  ) : undefined
                }
              />
              <Field
                label="自评分"
                value={item.candidate.confidence === null ? null : item.candidate.confidence.toFixed(2)}
              />
              <EvidenceList
                key={item.key}
                runId={runId}
                citedKeys={item.candidate.evidenceKeys}
                refs={item.candidate.evidenceRefs ?? []}
              />
              <Field label="风险" value={item.candidate.risks.join('、') || null} />
              <Field
                label="来源"
                value={`${item.candidate.model} · ${item.candidate.promptVersion}${item.candidate.cached ? ' · 旧结果' : ''}`}
              />
            </>
          ) : (
            <p className="muted">还没有 AI 候选（纯人工模式也能完成评审）。</p>
          )}
          <button
            type="button"
            className="btn btn-small"
            onClick={() => onSearchPublished(item.key)}
          >
            在已发布文本中搜索
          </button>
        </section>

        <section className="drawer-section">
          <h3>本轮取值</h3>
          <Field label="英文" value={item.en} />
          <Field label="官方中文" value={item.zh} />
          <Field label="基线英文" value={item.baselineEn} />
          <Field label="基线中文" value={item.baselineZh} />
          <Field label="主文件" value={item.values.main} />
          <Field label="sfw" value={item.values.sfw} />
          <Field label="sfc" value={item.values.sfc} />
        </section>

        <section className="drawer-section">
          <h3>裁决</h3>
          <VerdictButtons value={verdict} onChange={changeVerdict} disabled={busy} />
          {verdict === 'modify' && (
            <label className="form-row">
              <span>最终值（会写入主文件）</span>
              <textarea
                className="textarea"
                rows={3}
                value={value}
                onChange={(event) => {
                  setValue(event.target.value);
                  setValueTouched(true);
                }}
              />
            </label>
          )}
          <label className="form-row">
            <span>备注</span>
            <input
              className="input"
              value={note}
              placeholder="例如：术语统一 / 纯技术键"
              onChange={(event) => setNote(event.target.value)}
            />
          </label>
          {verdict !== null && verdict !== 'skip' && (
            <div className="overlay-fields">
              <div className="muted small">
                覆盖层（可选）：留空时保留已发布值；没有旧值才从主值派生。sfc 默认不跟随 sfw。
              </div>
              <div className="form-grid">
                <label className="form-row">
                  <span>sfw 覆盖</span>
                  <input
                    className="input"
                    value={sfwValue}
                    placeholder="留空 = 保留 / 派生"
                    onChange={(event) => setSfwValue(event.target.value)}
                  />
                </label>
                <div className="form-row">
                  <div className="overlay-label">
                    <span>sfc 覆盖</span>
                    <button
                      type="button"
                      className="overlay-copy"
                      disabled={busy || sfwValue.trim().length === 0}
                      title="把当前 sfw 值复制到 sfc（只复制一次）"
                      onClick={() => setSfcValue(sfwValue.trim())}
                    >
                      同 sfw
                    </button>
                  </div>
                  <input
                    className="input"
                    value={sfcValue}
                    placeholder="留空 = 保留 / 派生，不复制 sfw"
                    onChange={(event) => setSfcValue(event.target.value)}
                  />
                </div>
              </div>
            </div>
          )}
          <div className="field-row">
            <span className="field-label">将写入主文件</span>
            <span className="field-value">
              {previewValue === null ? <span className="muted">（本轮不写）</span> : previewValue}
            </span>
          </div>
          <div className="row gap-small">
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void save()}>
              {busy ? '处理中…' : '保存裁决'}
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => void applyTerm()}>
              套用术语
            </button>
            <button type="button" className="btn" disabled={busy || !item.decision} onClick={() => void rework()}>
              打回待办
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => onSaveAsTerm(item, previewValue)}
            >
              存为术语
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => void loadRevisions()}>
              裁决修订史
            </button>
          </div>
          {termReplacements && termReplacements.length > 0 && (
            <ul className="plain-list small">
              {termReplacements.map((replacement) => (
                <li key={`${replacement.glossaryId}-${replacement.from}`}>
                  <code>{replacement.from}</code> → <code>{replacement.to}</code>
                </li>
              ))}
            </ul>
          )}
          {item.decision && (
            <p className="muted small">
              当前裁决：{item.decision.verdict} · r{item.decision.revision} · {item.decision.actor}
              {item.decision.batchId ? ' · 批量接受' : ''}
            </p>
          )}
        </section>

        <section className="drawer-section">
          <h3>校验</h3>
          <ValidationList validation={item.validation} />
        </section>

        <section className="drawer-section">
          <h3>术语命中（{item.term.hits.length}）</h3>
          {item.term.hits.length === 0 ? (
            <p className="muted">没有命中已批准术语。</p>
          ) : (
            item.term.hits.map((hit) => (
              <div className="hit-card" key={`${hit.glossaryId}-${hit.start}-${hit.end}`}>
                <div className="hit-head">
                  <span className="mono">{hit.matchedText}</span>
                  <span className="muted">
                    来自 {hit.source === 'en' ? '英文' : '别名'} · 术语「{hit.en}」
                  </span>
                  <StatusBadge kind="severity" value={hit.severity} />
                </div>
                <div className="hit-grid">
                  {(['main', 'sfw', 'sfc'] as const).map((layer) => {
                    const check = hit.checks[layer];
                    const info = CHECK_LABELS[check] ?? { label: check, tone: 'neutral' };
                    return (
                      <div key={layer} className="hit-layer">
                        <span className="field-label">{layer}</span>
                        <span className={`badge badge-${info.tone}`}>{info.label}</span>
                        <span className="hit-expected">期望：{hit.expected[layer]}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))
          )}
        </section>

        {item.flags.length > 0 && (
          <section className="drawer-section">
            <h3>类别标记</h3>
            <ul className="flag-list">
              {item.flags.map((flag) => (
                <li key={flag}>
                  <code>{flag}</code>
                  <span>{FLAG_LABELS[flag] ?? '（未解释的标记）'}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        {revisions && (
          <section className="drawer-section">
            <h3>裁决修订史</h3>
            {revisions.length === 0 && <p className="muted">还没有修订记录。</p>}
            <ul className="revision-list">
              {revisions.map((revision) => (
                <li key={revision.id}>
                  <div className="row gap">
                    <span className="mono">{REVISION_ACTION[revision.action] ?? revision.action}</span>
                    <span className="muted">r{revision.revision}</span>
                    <span className="muted">{new Date(revision.createdAt).toLocaleString('zh-CN')}</span>
                    <span className="muted">{revision.actor ?? '—'}</span>
                  </div>
                  {revision.before && revision.after && (
                    <div className="small">
                      {revision.before.verdict} → {revision.after.verdict} · 值：
                      {revision.after.finalValue ?? '（不写）'}
                    </div>
                  )}
                  {revision.note && <div className="small">{revision.note}</div>}
                </li>
              ))}
            </ul>
          </section>
        )}
      </aside>
    </div>
  );
}
