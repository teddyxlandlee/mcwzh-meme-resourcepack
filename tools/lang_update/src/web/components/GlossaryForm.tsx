import { useEffect, useState } from 'react';
import type { GlossaryEntryDto, Severity } from '../../shared/domain';
import type { GlossaryCreateInput } from '../../shared/glossary';

export interface GlossaryFormValues {
  en: string;
  aliasesText: string;
  zhCn: string;
  zhMeme: string;
  sfw: string;
  sfc: string;
  notes: string;
  severity: Severity;
  matchMode: string;
}

interface GlossaryFormProps {
  open: boolean;
  initial: GlossaryEntryDto | null;
  /** “存为术语”预填；只在新建时使用。 */
  prefill?: Partial<GlossaryFormValues> | null;
  busy: boolean;
  /** 保存失败时在弹窗内提示，避免错误被弹窗挡住。 */
  error?: string | null;
  onCancel: () => void;
  onSubmit: (values: GlossaryFormValues) => void;
}

const EMPTY: GlossaryFormValues = {
  en: '',
  aliasesText: '',
  zhCn: '',
  zhMeme: '',
  sfw: '',
  sfc: '',
  notes: '',
  severity: 'warn',
  matchMode: 'exact',
};

export function toCreateInput(values: GlossaryFormValues): GlossaryCreateInput {
  const aliases = values.aliasesText
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return {
    en: values.en.trim(),
    aliases,
    zhCn: values.zhCn.trim().length > 0 ? values.zhCn.trim() : null,
    zhMeme: values.zhMeme.trim(),
    sfw: values.sfw.trim().length > 0 ? values.sfw.trim() : null,
    sfc: values.sfc.trim().length > 0 ? values.sfc.trim() : null,
    notes: values.notes.trim().length > 0 ? values.notes.trim() : null,
    severity: values.severity,
    matchMode: values.matchMode,
  };
}

export function GlossaryForm({
  open,
  initial,
  prefill,
  busy,
  error,
  onCancel,
  onSubmit,
}: GlossaryFormProps) {
  const [values, setValues] = useState<GlossaryFormValues>(EMPTY);

  useEffect(() => {
    if (!open) return;
    if (initial) {
      setValues({
        en: initial.en,
        aliasesText: initial.aliases.join('\n'),
        zhCn: initial.zhCn ?? '',
        zhMeme: initial.zhMeme,
        sfw: initial.sfw ?? '',
        sfc: initial.sfc ?? '',
        notes: initial.notes ?? '',
        severity: initial.severity,
        matchMode: initial.matchMode,
      });
    } else {
      setValues({ ...EMPTY, ...(prefill ?? {}) });
    }
  }, [open, initial, prefill]);

  if (!open) return null;

  const update = <K extends keyof GlossaryFormValues>(key: K, value: GlossaryFormValues[K]): void => {
    setValues((previous) => ({ ...previous, [key]: value }));
  };

  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="modal modal-wide" onClick={(event) => event.stopPropagation()}>
        <h2 className="modal-title">{initial ? '编辑术语' : '新建术语（保存为草案）'}</h2>
        <div className="modal-body form">
          <label className="form-row">
            <span>英文 *</span>
            <input
              className="input"
              value={values.en}
              onChange={(event) => update('en', event.target.value)}
            />
          </label>
          <label className="form-row">
            <span>别名（每行一个）</span>
            <textarea
              className="input textarea"
              rows={2}
              value={values.aliasesText}
              onChange={(event) => update('aliasesText', event.target.value)}
            />
          </label>
          <div className="form-grid">
            <label className="form-row">
              <span>官方中文 zh_cn</span>
              <input
                className="input"
                value={values.zhCn}
                onChange={(event) => update('zhCn', event.target.value)}
              />
            </label>
            <label className="form-row">
              <span>梗体中文 zh_meme *</span>
              <input
                className="input"
                value={values.zhMeme}
                onChange={(event) => update('zhMeme', event.target.value)}
              />
            </label>
            <label className="form-row">
              <span>sfw 变体</span>
              <input
                className="input"
                value={values.sfw}
                onChange={(event) => update('sfw', event.target.value)}
              />
            </label>
            <label className="form-row">
              <span>sfc 变体（缺省回退 sfw）</span>
              <input
                className="input"
                value={values.sfc}
                onChange={(event) => update('sfc', event.target.value)}
              />
            </label>
            <label className="form-row">
              <span>严重度</span>
              <select
                className="input"
                value={values.severity}
                onChange={(event) => update('severity', event.target.value as Severity)}
              >
                <option value="error">error（严重）</option>
                <option value="warn">warn（警告）</option>
                <option value="info">info（提示）</option>
              </select>
            </label>
            <label className="form-row">
              <span>匹配模式</span>
              <select
                className="input"
                value={values.matchMode}
                onChange={(event) => update('matchMode', event.target.value)}
              >
                <option value="exact">exact（精确 + 词边界）</option>
              </select>
            </label>
          </div>
          <label className="form-row">
            <span>说明</span>
            <textarea
              className="input textarea"
              rows={2}
              value={values.notes}
              onChange={(event) => update('notes', event.target.value)}
            />
          </label>
          {initial?.status === 'approved' && (
            <p className="warn-note">
              这是已批准术语。保存会让本轮术语命中失效，并写入修订史——确认即视为你的签字。
            </p>
          )}
        </div>
        {error && <div className="banner banner-error">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onCancel} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || values.en.trim() === '' || values.zhMeme.trim() === ''}
            onClick={() => onSubmit(values)}
          >
            {busy ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>
  );
}
