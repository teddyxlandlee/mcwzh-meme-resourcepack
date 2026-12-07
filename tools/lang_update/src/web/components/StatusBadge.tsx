export type BadgeKind = 'category' | 'term' | 'run' | 'glossary' | 'severity' | 'job' | 'capability';

interface BadgeInfo {
  label: string;
  tone: 'neutral' | 'blue' | 'green' | 'amber' | 'red' | 'violet';
}

const MAPS: Record<BadgeKind, Record<string, BadgeInfo>> = {
  category: {
    new: { label: '新增', tone: 'blue' },
    changed_zh: { label: '官方中文改动', tone: 'violet' },
    changed_en: { label: '英文改动', tone: 'amber' },
    removed: { label: '已删除', tone: 'neutral' },
    en_only: { label: '仅英文', tone: 'amber' },
  },
  term: {
    none: { label: '无命中', tone: 'neutral' },
    hit_untranslated: { label: '命中·未译', tone: 'amber' },
    ok: { label: '术语合规', tone: 'green' },
    violation: { label: '术语违约', tone: 'red' },
  },
  run: {
    created: { label: '已创建', tone: 'neutral' },
    fetching: { label: '抓取中', tone: 'blue' },
    fetched: { label: '已抓取', tone: 'blue' },
    diffing: { label: '计算差异', tone: 'violet' },
    diffed: { label: '差异完成', tone: 'green' },
    generating: { label: '生成中', tone: 'blue' },
    generated: { label: '已生成', tone: 'blue' },
    reviewing: { label: '评审中', tone: 'violet' },
    validating: { label: '校验中', tone: 'blue' },
    validated: { label: '已校验', tone: 'violet' },
    applied: { label: '已写回', tone: 'amber' },
    audited: { label: '复查通过', tone: 'green' },
    built: { label: '已打包', tone: 'green' },
    rolled_back: { label: '已撤回', tone: 'amber' },
    failed: { label: '失败', tone: 'red' },
  },
  glossary: {
    draft: { label: '草案', tone: 'neutral' },
    approved: { label: '已批准', tone: 'green' },
    deprecated: { label: '已弃用', tone: 'red' },
  },
  severity: {
    error: { label: '严重', tone: 'red' },
    warn: { label: '警告', tone: 'amber' },
    info: { label: '提示', tone: 'blue' },
  },
  job: {
    queued: { label: '排队中', tone: 'neutral' },
    running: { label: '进行中', tone: 'blue' },
    succeeded: { label: '成功', tone: 'green' },
    failed: { label: '失败', tone: 'red' },
    canceled: { label: '已取消', tone: 'neutral' },
  },
  capability: {
    true: { label: '可用', tone: 'green' },
    false: { label: '不支持', tone: 'red' },
  },
};

export const FLAG_LABELS: Record<string, string> = {
  baseline_missing: '本轮未归档基线，无法判定历史变化',
  official_new: '基线中不存在该键，属于官方新增',
  main_debt: '基线中已存在，主文件一直未收录（历史漏收）',
  official_zh_changed: '英文新增的同时，官方中文也发生了变化',
  official_en_changed: '英文较基线发生变化',
  main_missing: '主文件缺少该键',
  zh_without_en: '官方中文有、英文无（异常数据）',
};

export function StatusBadge({ kind, value }: { kind: BadgeKind; value: string }) {
  const info = MAPS[kind][value] ?? { label: value, tone: 'neutral' as const };
  return <span className={`badge badge-${info.tone}`}>{info.label}</span>;
}

export function CategoryBadge({ value }: { value: string }) {
  return <StatusBadge kind="category" value={value} />;
}
