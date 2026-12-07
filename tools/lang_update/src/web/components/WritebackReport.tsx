import type { WritebackPreviewDto } from '../../shared/domain';

function StatsTable({ stats }: { stats: WritebackPreviewDto['stats'] }) {
  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>层</th>
            <th>新增</th>
            <th>修改</th>
            <th>保持</th>
            <th>删除</th>
          </tr>
        </thead>
        <tbody>
          {(['main', 'sfw', 'sfc'] as const).map((layer) => (
            <tr key={layer}>
              <td>{layer}</td>
              <td>{stats[layer].added}</td>
              <td>{stats[layer].changed}</td>
              <td>{stats[layer].kept}</td>
              <td>{stats[layer].removed}</td>
            </tr>
          ))}
          <tr>
            <td>翻旧账</td>
            <td colSpan={4}>
              main {stats.legacy.main} · sfw {stats.legacy.sfw} · sfc {stats.legacy.sfc}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

export function WritebackReport({ preview }: { preview: WritebackPreviewDto }) {
  return (
    <div className="writeback-report">
      {preview.blockers.length > 0 && (
        <div className="banner banner-error">
          <strong>写回被阻断：</strong>
          <ul className="plain-list">
            {preview.blockers.map((blocker) => (
              <li key={blocker.code}>
                <code>{blocker.code}</code> {blocker.message}
                {typeof blocker.details?.count === 'number' && `（${blocker.details.count} 条）`}
              </li>
            ))}
          </ul>
        </div>
      )}
      {preview.warnings.length > 0 && (
        <div className="banner banner-warn">
          <strong>警告（不阻断）：</strong>
          <ul className="plain-list">
            {preview.warnings.map((warning) => (
              <li key={warning.code}>
                <code>{warning.code}</code> {warning.message}
              </li>
            ))}
          </ul>
        </div>
      )}
      <StatsTable stats={preview.stats} />
      <p className="hint">
        {preview.idempotent
          ? '再算一遍预演是零变化（幂等）。'
          : '本轮有实际变更；确认后会先备份再原子写三个文件。'}
      </p>
      {(['main', 'sfw', 'sfc'] as const).map((layer) => {
        const diffs = preview.diffs[layer];
        if (diffs.length === 0) return null;
        return (
          <details key={layer} className="diff-details" open={layer === 'main'}>
            <summary>
              {layer} 变更样例（{diffs.length} 条{preview.diffs.truncated[layer] ? '，已截断' : ''}）
            </summary>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>键</th>
                    <th>写前</th>
                    <th>写后</th>
                  </tr>
                </thead>
                <tbody>
                  {diffs.map((diff) => (
                    <tr key={diff.key}>
                      <td className="mono key-cell">{diff.key}</td>
                      <td className="small">{diff.before ?? '（无）'}</td>
                      <td className="small">{diff.after ?? '（无）'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        );
      })}
      <p className="hint">
        输入指纹：main {preview.inputs.files.main.slice(0, 8)} · sfw {preview.inputs.files.sfw.slice(0, 8)} · sfc{' '}
        {preview.inputs.files.sfc.slice(0, 8)} · 术语 {preview.inputs.glossaryHash.slice(0, 12)}…
      </p>
    </div>
  );
}
