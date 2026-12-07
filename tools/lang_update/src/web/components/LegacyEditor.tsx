import { useEffect, useState } from 'react';
import type { Layer } from '../../shared/domain';

export interface LegacyEditorValues {
  afterValue: string;
  note: string;
}

export function LegacyEditor({
  open,
  layer,
  keyName,
  beforeValue,
  initial,
  busy,
  onSave,
  onCancel,
}: {
  open: boolean;
  layer: Layer;
  keyName: string;
  beforeValue: string | null;
  initial: LegacyEditorValues;
  busy: boolean;
  onSave: (values: LegacyEditorValues) => void;
  onCancel: () => void;
}) {
  const [afterValue, setAfterValue] = useState(initial.afterValue);
  const [note, setNote] = useState(initial.note);

  useEffect(() => {
    if (!open) return;
    setAfterValue(initial.afterValue);
    setNote(initial.note);
  }, [open, initial.afterValue, initial.note]);

  if (!open) return null;
  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="modal modal-wide" onClick={(event) => event.stopPropagation()}>
        <h2 className="modal-title">翻旧账修正（{layer}）</h2>
        <div className="modal-body">
          <div className="mono key-cell">{keyName}</div>
          <div className="field-row">
            <span className="field-label">当前值</span>
            <span className="field-value">{beforeValue ?? '（无）'}</span>
          </div>
          <label className="form-row">
            <span>改为</span>
            <textarea
              className="textarea"
              rows={3}
              value={afterValue}
              onChange={(event) => setAfterValue(event.target.value)}
            />
          </label>
          <label className="form-row">
            <span>备注</span>
            <input
              className="input"
              value={note}
              placeholder="为什么改（可空）"
              onChange={(event) => setNote(event.target.value)}
            />
          </label>
          <p className="hint">
            修正会随本轮写回一起生效，并压过同一键的本轮裁决；只能改已存在的键，不能删键。
          </p>
        </div>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onCancel} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || afterValue.length === 0}
            onClick={() => onSave({ afterValue, note })}
          >
            {busy ? '保存中…' : '存为修正'}
          </button>
        </div>
      </div>
    </div>
  );
}
