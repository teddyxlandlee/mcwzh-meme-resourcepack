import { useEffect, useState } from 'react';
import type {
  CapabilitiesDto,
  LlmTestResponse,
  SettingsDto,
} from '../../shared/domain';
import { currencySymbol } from '../../shared/money';
import { apiDelete, apiPatch, apiPost, errorText } from '../api/client';
import { StatusBadge } from '../components/StatusBadge';
import { useApi } from '../hooks/useApi';

const FEATURE_LABELS: Record<string, string> = {
  manifest: '版本清单',
  fetch: '版本抓取 / 缓存',
  diff: '五类差异',
  baselines: '基线归档',
  glossary: '术语表',
  reviewQueue: '评审队列',
  decisions: '人工裁决 / 批量接受',
  validation: '确定性校验',
  llm: 'AI 提案',
  writeback: '写回 / 撤回',
  legacy: '翻旧账',
  reports: '报告导出',
  build: '打包',
};

function formatTime(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('zh-CN', { hour12: false });
}

export function SettingsPage() {
  const settings = useApi<SettingsDto>('/api/settings');
  const capabilities = useApi<CapabilitiesDto>('/api/capabilities');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error' | 'info'; text: string } | null>(null);

  const [actorName, setActorName] = useState('');
  const [llm, setLlm] = useState({
    baseUrl: '',
    model: '',
    apiKey: '',
    clearApiKey: false,
    temperature: 0.3,
    maxTokens: 2048,
    batchSize: 40,
    concurrency: 1,
    roundBudgetUsd: 1,
    usdPerMInput: 0,
    usdPerMOutput: 0,
    pricingMode: 'auto' as 'auto' | 'custom',
    currency: 'CNY' as 'CNY' | 'USD',
    promptVersion: 'memify-v1',
    formatProfile: 'auto' as 'auto' | 'responses' | 'chat' | 'object',
    reasoningEffort: 'off' as 'off' | 'low' | 'high' | 'max',
    timeoutMs: 120000,
    networkRetries: 2,
    jsonRetries: 2,
  });
  const [autoPricing, setAutoPricing] = useState<SettingsDto['llm']['autoPricing']>(null);
  const [thresholds, setThresholds] = useState({ maxLengthRatio: 2, minLengthRatio: 0.2, maxChars: 200 });
  const [safeWordsFile, setSafeWordsFile] = useState('');
  const [testResult, setTestResult] = useState<LlmTestResponse | null>(null);

  useEffect(() => {
    if (!settings.data) return;
    setActorName(settings.data.actorName);
    setLlm((previous) => ({
      ...previous,
      baseUrl: settings.data!.llm.baseUrl,
      model: settings.data!.llm.model,
      apiKey: '',
      clearApiKey: false,
      temperature: settings.data!.llm.temperature,
      maxTokens: settings.data!.llm.maxTokens,
      batchSize: settings.data!.llm.batchSize,
      concurrency: settings.data!.llm.concurrency,
      roundBudgetUsd: settings.data!.llm.roundBudgetUsd,
      usdPerMInput: settings.data!.llm.usdPerMInput,
      usdPerMOutput: settings.data!.llm.usdPerMOutput,
      pricingMode: settings.data!.llm.pricingMode,
      currency: settings.data!.llm.currency,
      promptVersion: settings.data!.llm.promptVersion,
      formatProfile: settings.data!.llm.formatProfile,
      reasoningEffort: settings.data!.llm.reasoningEffort,
      timeoutMs: settings.data!.llm.timeoutMs,
      networkRetries: settings.data!.llm.networkRetries,
      jsonRetries: settings.data!.llm.jsonRetries,
    }));
    setAutoPricing(settings.data.llm.autoPricing);
    setThresholds(settings.data.validation);
    setSafeWordsFile('');
  }, [
    settings.data?.llm.baseUrl,
    settings.data?.llm.model,
    settings.data?.llm.capabilities,
    settings.data?.llm.reasoningEffort,
    settings.data?.llm.concurrency,
  ]);

  const saveActor = async (): Promise<void> => {
    if (actorName.trim() === '') {
      setNotice({ tone: 'error', text: '署名不能为空。' });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      await apiPatch<SettingsDto>('/api/settings', { actorName: actorName.trim() });
      settings.reload();
      setNotice({ tone: 'ok', text: '署名已保存，会写进裁决 / 审计日志。' });
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const saveLlm = async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      await apiPatch<SettingsDto>('/api/settings', {
        llm: {
          baseUrl: llm.baseUrl.trim(),
          model: llm.model.trim(),
          ...(llm.apiKey.trim().length > 0 ? { apiKey: llm.apiKey.trim() } : {}),
          ...(llm.clearApiKey ? { clearApiKey: true } : {}),
          temperature: llm.temperature,
          maxTokens: llm.maxTokens,
          batchSize: llm.batchSize,
          concurrency: llm.concurrency,
          roundBudgetUsd: llm.roundBudgetUsd,
          usdPerMInput: llm.usdPerMInput,
          usdPerMOutput: llm.usdPerMOutput,
          pricingMode: llm.pricingMode,
          currency: llm.currency,
          networkRetries: llm.networkRetries,
          jsonRetries: llm.jsonRetries,
          promptVersion: llm.promptVersion.trim(),
          formatProfile: llm.formatProfile,
          reasoningEffort: llm.reasoningEffort,
          timeoutMs: llm.timeoutMs,
        },
      });
      settings.reload();
      setLlm((previous) => ({ ...previous, apiKey: '', clearApiKey: false }));
      setNotice({ tone: 'ok', text: '模型设置已保存；Key 只写不读，接口只返回“已设置/未设置”。' });
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const testLlm = async (): Promise<void> => {
    setBusy(true);
    setTestResult(null);
    setNotice(null);
    try {
      const result = await apiPost<LlmTestResponse>('/api/settings/llm/test', {
        baseUrl: llm.baseUrl.trim() || undefined,
        model: llm.model.trim() || undefined,
        ...(llm.apiKey.trim().length > 0 ? { apiKey: llm.apiKey.trim() } : {}),
      });
      setTestResult(result);
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const reprobe = async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      await apiDelete('/api/settings/llm/capabilities');
      settings.reload();
      setNotice({ tone: 'ok', text: '能力缓存已清空：下次请求会重新探测三档结构化输出。' });
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const saveValidation = async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      await apiPatch<SettingsDto>('/api/settings', { validation: thresholds });
      settings.reload();
      setNotice({ tone: 'ok', text: '校验阈值已保存；旧校验会按新 inputs_hash 重算。' });
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const saveSafeWordsPath = async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      await apiPatch<SettingsDto>('/api/settings', { safeWordsFile: safeWordsFile.trim() });
      settings.reload();
      setNotice({ tone: 'ok', text: '安全词文件路径已保存（空 = 默认 safe-words.json）。' });
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const data = settings.data;

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>设置</h1>
          <p className="page-sub">
            模型、预算、校验阈值与安全词都在本机；Key 只写不读，不会出现在日志、导出或审计里。
          </p>
        </div>
      </div>

      {notice && <div className={`banner banner-${notice.tone}`}>{notice.text}</div>}
      {settings.error && <div className="banner banner-error">{settings.error}</div>}

      <section className="card">
        <h2>署名</h2>
        <p className="hint">写进裁决、修订史、术语与审计日志。</p>
        <div className="row gap">
          <input className="input" value={actorName} onChange={(event) => setActorName(event.target.value)} />
          <button type="button" className="btn btn-primary" onClick={() => void saveActor()} disabled={busy}>
            保存署名
          </button>
        </div>
      </section>

      <section className="card">
        <div className="card-head">
          <h2>AI 模型（OpenAI 兼容）</h2>
          <span className={data?.llm.apiKeySet ? 'chip chip-ok' : 'chip chip-warn'}>
            {data?.llm.apiKeySet
              ? `Key 已设置（${data.llm.apiKeySource === 'env' ? '环境变量' : '本机设置'}）`
              : 'Key 未设置'}
          </span>
        </div>
        {data?.llm && (
          <div className="row gap small">
            <span
              className={
                data.llm.pricingStatus === 'unknown' ? 'chip chip-warn' : 'chip chip-ok'
              }
            >
              {data.llm.pricingStatus === 'official_estimate'
                ? '官方端点：自动价可用'
                : data.llm.pricingStatus === 'custom_estimate'
                  ? '自定义单价：估算可用'
                  : data.llm.officialEndpoint
                    ? '官方端点：模型无内置价目表'
                    : '非官方端点：消费未知'}
            </span>
            <span className="muted">
              推理：{data.llm.reasoningEffort === 'off' ? '关闭' : data.llm.reasoningEffort} ·
              价目表更新 {data.llm.catalogUpdatedAt ?? '—'}
            </span>
            {data.llm.capabilities.some((capability) => capability.reasoningUnsupported) && (
              <span className="chip chip-warn">端点拒绝 reasoning 参数，实际可能仍开启</span>
            )}
          </div>
        )}
        <div className="form-grid">
          <label className="form-row">
            <span>Base URL</span>
            <input
              className="input"
              placeholder="https://api.deepseek.com/v1"
              value={llm.baseUrl}
              onChange={(event) => setLlm({ ...llm, baseUrl: event.target.value })}
            />
          </label>
          <label className="form-row">
            <span>模型</span>
            <input
              className="input"
              placeholder="deepseek-chat"
              value={llm.model}
              onChange={(event) => setLlm({ ...llm, model: event.target.value })}
            />
          </label>
          <label className="form-row">
            <span>API Key（留空 = 不改）</span>
            <input
              className="input"
              type="password"
              placeholder={data?.llm.apiKeySet ? '已保存（不会回显）' : '粘贴 Key'}
              value={llm.apiKey}
              onChange={(event) => setLlm({ ...llm, apiKey: event.target.value })}
            />
          </label>
          <label className="form-row">
            <span>格式档位</span>
            <select
              className="input"
              value={llm.formatProfile}
              onChange={(event) =>
                setLlm({ ...llm, formatProfile: event.target.value as typeof llm.formatProfile })
              }
            >
              <option value="auto">auto（Responses schema → Chat schema → Chat object）</option>
              <option value="responses">强制 Responses json_schema</option>
              <option value="chat">强制 Chat json_schema</option>
              <option value="object">强制 Chat json_object</option>
            </select>
          </label>
          <label className="form-row">
            <span>推理强度</span>
            <select
              className="input"
              value={llm.reasoningEffort}
              onChange={(event) =>
                setLlm({ ...llm, reasoningEffort: event.target.value as typeof llm.reasoningEffort })
              }
            >
              <option value="off">关闭（默认；显式发送关闭参数）</option>
              <option value="low">低（更贵，会挤占输出预算）</option>
              <option value="high">高（更贵，会挤占输出预算）</option>
              <option value="max">最大（最贵，会挤占输出预算）</option>
            </select>
          </label>
          <label className="form-row">
            <span>温度</span>
            <input
              className="input"
              type="number"
              step="0.1"
              min={0}
              max={2}
              value={llm.temperature}
              onChange={(event) => setLlm({ ...llm, temperature: Number(event.target.value) })}
            />
          </label>
          <label className="form-row">
            <span>每请求最低输出预算（实际按条目数放大）</span>
            <input
              className="input"
              type="number"
              min={16}
              max={32768}
              value={llm.maxTokens}
              onChange={(event) => setLlm({ ...llm, maxTokens: Number(event.target.value) })}
            />
          </label>
          <label className="form-row">
            <span>每批条目（实际生效 {settings.data?.llm.effectiveBatchSize ?? llm.batchSize}）</span>
            <input
              className="input"
              type="number"
              min={1}
              max={200}
              value={llm.batchSize}
              onChange={(event) => setLlm({ ...llm, batchSize: Number(event.target.value) })}
            />
          </label>
          <label className="form-row">
            <span>并发数（1 = 串行）</span>
            <select
              className="input"
              value={llm.concurrency}
              onChange={(event) => setLlm({ ...llm, concurrency: Number(event.target.value) })}
            >
              <option value={1}>1（串行，默认）</option>
              <option value={2}>2</option>
              <option value={3}>3</option>
              <option value={4}>4</option>
            </select>
          </label>
          <label className="form-row">
            <span>计价方式</span>
            <select
              className="input"
              value={llm.pricingMode}
              onChange={(event) =>
                setLlm({ ...llm, pricingMode: event.target.value as 'auto' | 'custom' })
              }
            >
              <option value="auto">自动（内置 DeepSeek 峰谷价）</option>
              <option value="custom">自定义单价</option>
            </select>
          </label>
          <label className="form-row">
            <span>单轮预算（{currencySymbol(llm.currency)}，0 = 不限）</span>
            <input
              className="input"
              type="number"
              step="0.01"
              min={0}
              value={llm.roundBudgetUsd}
              onChange={(event) => setLlm({ ...llm, roundBudgetUsd: Number(event.target.value) })}
            />
          </label>
          <label className="form-row">
            <span>输入单价（未命中缓存，{currencySymbol(llm.currency)}/百万）</span>
            <input
              className="input"
              type="number"
              step="0.01"
              min={0}
              disabled={llm.pricingMode === 'auto'}
              value={llm.usdPerMInput}
              onChange={(event) => setLlm({ ...llm, usdPerMInput: Number(event.target.value) })}
            />
          </label>
          <label className="form-row">
            <span>输出单价（{currencySymbol(llm.currency)}/百万）</span>
            <input
              className="input"
              type="number"
              step="0.01"
              min={0}
              disabled={llm.pricingMode === 'auto'}
              value={llm.usdPerMOutput}
              onChange={(event) => setLlm({ ...llm, usdPerMOutput: Number(event.target.value) })}
            />
          </label>
          <label className="form-row">
            <span>计价币种（仅自定义）</span>
            <select
              className="input"
              value={llm.currency}
              disabled={llm.pricingMode === 'auto'}
              onChange={(event) => setLlm({ ...llm, currency: event.target.value as 'CNY' | 'USD' })}
            >
              <option value="CNY">人民币 CNY</option>
              <option value="USD">美元 USD</option>
            </select>
          </label>
          <label className="form-row">
            <span>网络重试次数（429/5xx/超时）</span>
            <input
              className="input"
              type="number"
              min={0}
              max={10}
              value={llm.networkRetries}
              onChange={(event) => setLlm({ ...llm, networkRetries: Number(event.target.value) })}
            />
          </label>
          <label className="form-row">
            <span>坏 JSON 重试次数（每档位）</span>
            <input
              className="input"
              type="number"
              min={0}
              max={10}
              value={llm.jsonRetries}
              onChange={(event) => setLlm({ ...llm, jsonRetries: Number(event.target.value) })}
            />
          </label>
          <label className="form-row">
            <span>请求超时（毫秒）</span>
            <input
              className="input"
              type="number"
              min={1000}
              value={llm.timeoutMs}
              onChange={(event) => setLlm({ ...llm, timeoutMs: Number(event.target.value) })}
            />
          </label>
          <label className="form-row">
            <span>Prompt 版本（改提示词必须改它）</span>
            <input
              className="input"
              value={llm.promptVersion}
              onChange={(event) => setLlm({ ...llm, promptVersion: event.target.value })}
            />
          </label>
        </div>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={llm.clearApiKey}
            onChange={(event) => setLlm({ ...llm, clearApiKey: event.target.checked })}
          />
          清除已保存的 Key
        </label>
        <div className="row gap">
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void saveLlm()}>
            保存模型设置
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => void testLlm()}>
            试连
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => void reprobe()}>
            重新探测格式能力
          </button>
        </div>
        {testResult && (
          <div className={`banner ${testResult.ok ? 'banner-ok' : 'banner-error'}`}>
            {testResult.ok ? (
              <>
                试连成功（{testResult.elapsedMs} ms）：{testResult.reply}
              </>
            ) : (
              <>
                试连失败：{testResult.error?.message}（{testResult.error?.code}）
              </>
            )}
          </div>
        )}
        {llm.pricingMode === 'auto' && (
          <p className="hint">
            内置自动计价：{autoPricing ? (
              <>
                {autoPricing.label}：缓存命中 {currencySymbol(autoPricing.currency)}
                {autoPricing.cacheHitPerM}/M，未命中 {currencySymbol(autoPricing.currency)}
                {autoPricing.cacheMissPerM}/M，输出 {currencySymbol(autoPricing.currency)}
                {autoPricing.outputPerM}/M（{autoPricing.period === 'peak' ? '高峰' : '空闲'}）。
              </>
            ) : (
              <>自动价不可用（非官方端点或模型无价目表），将只统计 tokens，金额显示“消费未知”。</>
            )}
          </p>
        )}
        <p className="hint">
          计价不可用时不拦预算、只统计 tokens；401/403/429 不做格式降级。Key 只写不读，
          环境变量 <code>LLM_API_KEY</code> 可作后备。
        </p>
      </section>

      <section className="card">
        <div className="card-head">
          <h2>格式能力矩阵</h2>
          <span className="muted">被拒的档位会缓存失败，第二次生成不再打 4xx</span>
        </div>
        {(data?.llm.capabilities.length ?? 0) === 0 && (
          <div className="empty">还没有探测记录；第一次生成时按 auto 链逐档探测。</div>
        )}
        {(data?.llm.capabilities.length ?? 0) > 0 && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>endpoint</th>
                  <th>模型</th>
                  <th>Responses schema</th>
                  <th>Chat schema</th>
                  <th>Chat object</th>
                  <th>探测时间</th>
                  <th>最近错误</th>
                </tr>
              </thead>
              <tbody>
                {data?.llm.capabilities.map((capability) => (
                  <tr key={`${capability.endpoint}-${capability.model}-${capability.identifier}`}>
                    <td className="mono small">{capability.endpoint}</td>
                    <td className="mono small">{capability.model}</td>
                    <td>
                      {capability.tested.includes('responses/json_schema') ? (
                        <StatusBadge kind="capability" value={String(capability.responsesSchema)} />
                      ) : (
                        <span className="badge badge-neutral">未探测</span>
                      )}
                    </td>
                    <td>
                      {capability.tested.includes('chat/json_schema') ? (
                        <StatusBadge kind="capability" value={String(capability.chatSchema)} />
                      ) : (
                        <span className="badge badge-neutral">未探测</span>
                      )}
                    </td>
                    <td>
                      {capability.tested.includes('chat/json_object') ? (
                        <StatusBadge kind="capability" value={String(capability.chatObject)} />
                      ) : (
                        <span className="badge badge-neutral">未探测</span>
                      )}
                    </td>
                    <td className="small">{formatTime(capability.checkedAt)}</td>
                    <td className="small">{capability.lastError ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card">
        <h2>校验阈值</h2>
        <div className="form-grid">
          <label className="form-row">
            <span>长度比下限</span>
            <input
              className="input"
              type="number"
              step="0.05"
              min={0}
              value={thresholds.minLengthRatio}
              onChange={(event) =>
                setThresholds({ ...thresholds, minLengthRatio: Number(event.target.value) })
              }
            />
          </label>
          <label className="form-row">
            <span>长度比上限</span>
            <input
              className="input"
              type="number"
              step="0.1"
              min={0.1}
              value={thresholds.maxLengthRatio}
              onChange={(event) =>
                setThresholds({ ...thresholds, maxLengthRatio: Number(event.target.value) })
              }
            />
          </label>
          <label className="form-row">
            <span>绝对长度上限（字符）</span>
            <input
              className="input"
              type="number"
              min={10}
              value={thresholds.maxChars}
              onChange={(event) => setThresholds({ ...thresholds, maxChars: Number(event.target.value) })}
            />
          </label>
        </div>
        <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void saveValidation()}>
          保存校验阈值
        </button>
      </section>

      <section className="card">
        <div className="card-head">
          <h2>通用安全词</h2>
          <span className="muted">M2 手工编辑 JSON；已有覆盖值不会被覆盖</span>
        </div>
        <p className="hint">
          路径：<code>{data?.safeWords.path ?? '…'}</code>
          {data?.safeWords.exists ? '' : '（文件不存在，视为空清单）'} · 条数 {data?.safeWords.count ?? 0} · 更新{' '}
          {formatTime(data?.safeWords.updatedAt ?? null)}
        </p>
        {data?.safeWords.error && <div className="banner banner-error">{data.safeWords.error}</div>}
        {(data?.safeWords.replacements.length ?? 0) > 0 && (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>原文</th>
                  <th>sfw</th>
                  <th>sfc</th>
                </tr>
              </thead>
              <tbody>
                {data?.safeWords.replacements.slice(0, 50).map((replacement) => (
                  <tr key={replacement.from}>
                    <td>{replacement.from}</td>
                    <td>{replacement.to.sfw ?? '—'}</td>
                    <td>{replacement.to.sfc ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="row gap">
          <input
            className="input grow"
            placeholder="安全词文件路径（留空 = 包根 safe-words.json）"
            value={safeWordsFile}
            onChange={(event) => setSafeWordsFile(event.target.value)}
          />
          <button type="button" className="btn" disabled={busy} onClick={() => void saveSafeWordsPath()}>
            保存路径
          </button>
        </div>
        <p className="hint">
          结构：<code>{'{"schemaVersion":1,"updatedAt":"…","replacements":[{"from":"…","to":{"sfw":"…","sfc":"…"}}]}'}</code>
          ；术语安全版排在安全词之前。
        </p>
      </section>

      <section className="card">
        <div className="card-head">
          <h2>打包前置条件</h2>
          <span className={data?.build.ready ? 'chip chip-ok' : 'chip chip-warn'}>
            {data?.build.ready ? '就绪' : '缺失'}
          </span>
        </div>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>项</th>
                <th>路径</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {data?.build.prerequisites.map((entry) => (
                <tr key={entry.id}>
                  <td>{entry.label}</td>
                  <td className="mono small">{entry.path}</td>
                  <td>
                    {entry.ok ? <span className="badge badge-green">就绪</span> : <span className="badge badge-red">缺失</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="hint">
          打包复用仓库现有脚本：<code>{data?.build.scriptPath ?? '…'}</code>，一次产出 8 个 zip。
        </p>
      </section>

      <section className="card">
        <h2>路径</h2>
        <dl className="kv">
          <dt>仓库根</dt>
          <dd className="mono">{data?.repoRoot ?? '…'}</dd>
          <dt>数据目录</dt>
          <dd className="mono">{data?.dataDir ?? '…'}</dd>
          <dt>SQLite</dt>
          <dd className="mono">{data?.dbPath ?? '…'}</dd>
          <dt>术语快照</dt>
          <dd className="mono">{data?.glossaryPath ?? '…'}</dd>
          <dt>写回文件</dt>
          <dd className="mono">
            {data ? `${data.writeback.paths.main} / ${data.writeback.paths.sfw} / ${data.writeback.paths.sfc}` : '…'}
          </dd>
          <dt>备份目录</dt>
          <dd className="mono">{data?.writeback.backupDir ?? '…'}</dd>
        </dl>
        <p className="hint">
          <code>data/</code> 是运行态、不进仓库；<code>glossary.json</code> 与 <code>safe-words.json</code> 是共享数据、需提交。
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
                <div className="feature-state">{value}</div>
              </div>
            ))}
        </div>
        <p className="hint">可用 matcher：{capabilities.data?.matchers.join('、') ?? '…'}。</p>
      </section>
    </div>
  );
}
