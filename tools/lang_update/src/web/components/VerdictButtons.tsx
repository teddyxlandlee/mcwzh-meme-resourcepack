import type { DecisionVerdict } from '../../shared/domain';

const OPTIONS: Array<{ value: DecisionVerdict; label: string; hint: string }> = [
  { value: 'keep', label: '跟官方', hint: '主文件用官方 zh_cn（缺失时用 en_us）' },
  { value: 'modify', label: '改写', hint: '手写最终值，必须非空' },
  { value: 'skip', label: '跳过', hint: '本轮不动这个键' },
];

export function VerdictButtons({
  value,
  onChange,
  disabled = false,
}: {
  value: DecisionVerdict | null;
  onChange: (verdict: DecisionVerdict) => void;
  disabled?: boolean;
}) {
  return (
    <div className="verdict-buttons">
      {OPTIONS.map((option) => (
        <button
          key={option.value}
          type="button"
          title={option.hint}
          className={value === option.value ? 'btn btn-small btn-primary' : 'btn btn-small'}
          disabled={disabled}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
