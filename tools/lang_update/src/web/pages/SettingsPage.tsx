import { useEffect, useState } from 'react';
import type { CapabilitiesDto, SettingsDto } from '../../shared/domain';
import { apiPatch, errorText } from '../api/client';
import { useApi } from '../hooks/useApi';

const FEATURE_LABELS: Record<string, string> = {
  manifest: '版本清单',
  fetch: '版本抓取 / 缓存',
  diff: '五类差异',
  baselines: '基线归档',
  glossary: '术语表',
  reviewQueue: '只读评审队列',
  llm: 'LLM 生成',
  writeback: '写回主文件 / 覆盖层',
  validation: '确定性校验',
  build: '构建资源包',
};

function featureState(value: string): string {
  if (value === 'ok') return '可用（里程碑 1）';
  if (value === 'read_only') return '只读（里程碑 1）';
  if (value === 'milestone-2') return '下一里程碑';
  return value;
}

export function SettingsPage() {
  const settings = useApi<SettingsDto>('/api/settings');
  const capabilities = useApi<CapabilitiesDto>('/api/capabilities');
  const [actorName, setActorName] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  useEffect(() => {
    if (settings.data) setActorName(settings.data.actorName);
  }, [settings.data]);

  const save = async (): Promise<void> => {
    if (actorName.trim() === '') {
      setNotice({ tone: 'error', text: '署名不能为空。' });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      await apiPatch<SettingsDto>('/api/settings', { actorName: actorName.trim() });
      settings.reload();
      setNotice({ tone: 'ok', text: '署名已保存，会写进 created_by / approved_by / 审计日志。' });
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>设置</h1>
          <p className="page-sub">本里程碑只有署名可写；路径只读；模型 / 写回 / 构建属于下一里程碑。</p>
        </div>
      </div>

      {notice && <div className={`banner banner-${notice.tone}`}>{notice.text}</div>}

      <section className="card">
        <h2>署名</h2>
        <p className="hint">写进术语的 created_by / approved_by、基线的 archived_by 与审计日志。</p>
        <div className="row gap">
          <input
            className="input"
            value={actorName}
            onChange={(event) => setActorName(event.target.value)}
            placeholder="你的名字或昵称"
          />
          <button type="button" className="btn btn-primary" onClick={() => void save()} disabled={busy}>
            {busy ? '保存中…' : '保存署名'}
          </button>
        </div>
      </section>

      <section className="card">
        <h2>路径</h2>
        {settings.error && <div className="banner banner-error">{settings.error}</div>}
        <dl className="kv">
          <dt>仓库根</dt>
          <dd className="mono">{settings.data?.repoRoot ?? '…'}</dd>
          <dt>数据目录</dt>
          <dd className="mono">{settings.data?.dataDir ?? '…'}</dd>
          <dt>SQLite</dt>
          <dd className="mono">{settings.data?.dbPath ?? '…'}</dd>
          <dt>术语快照</dt>
          <dd className="mono">{settings.data?.glossaryPath ?? '…'}</dd>
          <dt>包根</dt>
          <dd className="mono">{settings.data?.packageRoot ?? '…'}</dd>
        </dl>
        <p className="hint">
          <code>data/</code> 是运行态、不进仓库；<code>glossary.json</code> 是共享数据、需提交。
        </p>
      </section>

      <section className="card">
        <h2>能力状态</h2>
        {capabilities.error && <div className="banner banner-error">{capabilities.error}</div>}
        <div className="feature-grid">
          {capabilities.data &&
            Object.entries(capabilities.data.features).map(([key, value]) => (
              <div className="feature" key={key}>
                <div className="feature-name">{FEATURE_LABELS[key] ?? key}</div>
                <div className={value === 'milestone-2' ? 'feature-state muted' : 'feature-state'}>
                  {featureState(value)}
                </div>
              </div>
            ))}
        </div>
        <p className="hint">
          可用 matcher：{capabilities.data?.matchers.join('、') ?? '…'}。后续扩展匹配器不需要改表结构。
        </p>
      </section>

      <section className="card">
        <h2>里程碑 1 范围</h2>
        <ul className="plain-list">
          <li>版本抓取与缓存：精确版本 ID、sha1/大小校验、断网可重算。</li>
          <li>五类差异；无归档基线时 changed_zh / changed_en / removed 诚实显示“未知”。</li>
          <li>术语表 CRUD / 批准 / 弃用 / 修订史，以及可提交的 glossary.json 快照。</li>
          <li>只读评审队列：筛选、分页、行详情与术语命中合规展示。</li>
          <li>LLM / 写回 / 构建只保留接口与 501 占位。</li>
        </ul>
      </section>
    </div>
  );
}
