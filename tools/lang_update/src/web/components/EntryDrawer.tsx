import type { QueueItem } from '../../shared/domain';
import { FLAG_LABELS, StatusBadge } from './StatusBadge';

function Field({ label, value }: { label: string; value: string | null }) {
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
      </span>
    </div>
  );
}

const CHECK_LABELS: Record<string, { label: string; tone: string }> = {
  ok: { label: '合规', tone: 'green' },
  violation: { label: '违约', tone: 'red' },
  no_value: { label: '无值', tone: 'neutral' },
};

export function EntryDrawer({ item, onClose }: { item: QueueItem | null; onClose: () => void }) {
  if (!item) return null;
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
          <h3>类别解释</h3>
          {item.flags.length === 0 ? (
            <p className="muted">无附加标记。</p>
          ) : (
            <ul className="flag-list">
              {item.flags.map((flag) => (
                <li key={flag}>
                  <code>{flag}</code>
                  <span>{FLAG_LABELS[flag] ?? '（未解释的标记）'}</span>
                </li>
              ))}
            </ul>
          )}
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

        <p className="readonly-note">第一里程碑只读：裁决、批量接受、搜索替换将在下一里程碑开放。</p>
      </aside>
    </div>
  );
}
