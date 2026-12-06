import { useEffect, useState } from 'react';
import type { VersionSummaryDto } from '../../shared/domain';
import { apiGet } from '../api/client';

interface VersionPickerProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
}

/**
 * 精确版本输入：只给建议，不提供“最新版”按钮，也不自动回退。
 */
export function VersionPicker({ value, onChange, placeholder, disabled }: VersionPickerProps) {
  const [query, setQuery] = useState(value);
  const [items, setItems] = useState<VersionSummaryDto[]>([]);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setQuery(value);
  }, [value]);

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setItems([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      apiGet<{ items: VersionSummaryDto[] }>(
        `/api/versions?query=${encodeURIComponent(trimmed)}&limit=8`,
      )
        .then((result) => {
          if (!cancelled) {
            setItems(result.items);
            setError(null);
          }
        })
        .catch((err: unknown) => {
          if (!cancelled) {
            setItems([]);
            setError(err instanceof Error ? err.message : String(err));
          }
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query]);

  return (
    <div className="version-picker">
      <input
        className="input"
        value={query}
        disabled={disabled}
        placeholder={placeholder ?? '输入精确版本号，例如 26.4-rc-1'}
        onChange={(event) => {
          setQuery(event.target.value);
          setOpen(true);
          onChange(event.target.value.trim());
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => {
          // 延迟关闭，让点击建议项先触发
          setTimeout(() => setOpen(false), 150);
        }}
        autoComplete="off"
      />
      {open && (items.length > 0 || error) && (
        <ul className="suggestions">
          {error && <li className="suggestion muted">{error}</li>}
          {items.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                className="suggestion"
                onMouseDown={(event) => {
                  event.preventDefault();
                  onChange(item.id);
                  setQuery(item.id);
                  setOpen(false);
                }}
              >
                <span className="mono">{item.id}</span>
                <span className="muted">
                  {item.type} · {item.releaseTime.slice(0, 10)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
