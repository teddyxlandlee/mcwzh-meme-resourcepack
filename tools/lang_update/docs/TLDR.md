# TLDR：这套框架是什么、现在到哪、下一步做什么

> 一句话：它不是“AI 自动翻译器”，而是 **Python 确定性流水线 + LLM 候选 + 人工裁决 + 回炉修订** 的混合系统；DSH 负责编排和对话，文件负责传递状态。

---

## 0. 最省事路径（只想更新版本，读这一节就够）

```bash
cd tools/lang_update

python scripts/run.py 26.4-rc-1               # 一条命令跑到评审点（默认断点续跑）
python scripts/review.py summary              # 看还剩多少、按族分组、先看哪族
python scripts/run.py 26.4-rc-1 --until apply # 0 pending 后收尾（--until ship 再加构建）
```

人只需要做两件事：**在约 60–90 条“必须逐条”的条目上做决定**，以及**对风险/术语/`sfc`/`sfw` 签核**；其余按族批量或自动。

- 详细的人类接口、断点续跑、错误码、以及“250 条为什么只剩 60–90 条要人看”的算法：[QUICKSTART.md](./QUICKSTART.md)。
- 也可以完全不记命令：在 Web GUI 里用项目 skill `lang-update` 说人话（“把 rc-2 跑到评审点”“block 的 KEEP 全接受”）。
- **状态**：`run.py` / `review.py` / 分阶段脚本已实现（2026-12-04）；没配置模型时默认 `offline`，全部落 `REVIEW`，可先用 `--provider heuristic` 做无模型冒烟。

---

## 1. 最终形态

```
┌─────────────────────────────┐
│ scripts/  Python CLI         │
│ diff / retrieve / generate   │
│ validate / apply / rework    │
└──────────────┬──────────────┘
               │ 读写 runs/<version>/
               ▼
┌─────────────────────────────┐
│ runs/<version>/              │
│ diff.json  candidates.jsonl  │
│ review.csv decisions.json    │
│ feedback.jsonl               │
│ term_revisions.json          │
└──────────────┬──────────────┘
               │
               ▼
┌─────────────────────────────┐
│ DSH                          │
│ workflow：分批/并发          │
│ subagent：第二意见/难题      │
│ Web GUI：人机对话            │
│ review.csv：人工逐条裁决     │
└─────────────────────────────┘
```

| 层 | 是什么 | 现状 |
|---|---|---|
| **Python CLI** | 差异、检索、生成、校验、应用、回炉 | 已实现：`prepare/diff/retrieve/generate/validate/apply/audit/parse_feedback/rework.py` + `common.py`；旧脚本保留 |
| **人机入口** | `run.py` 一键 + `review.py` 三队列 + 项目 skill | 已实现，见 [QUICKSTART.md](./QUICKSTART.md)；`review.py` 支持三队列、护栏、撤销、摘要自检 |
| **DSH** | 编排、第二意见、人工对话 | 可用；当前只暴露 DeepSeek 路由 |
| **文件** | 所有阶段的契约；可 diff、可回滚、可 CI | `runs/<version>/` 全链路产物已可生成；`review.csv` / `decisions.json` / `validation.json` 有单测 |
| **模型** | DeepSeek 主力生成；Qwen/GLM 复核 | DeepSeek 可用；其他需在 profile 挂 provider |

**不是**独立 Web 应用，**不是**另起一个 Harness-like CLI，**也不是**“每条 key 一个 agent”。这里的 Python CLI 只是确定性工具链，不重复实现 agent loop；批量生成用脚本直接调 API，DSH 只做编排、难题和人工环节。

---

## 2. 一次版本更新的标准流程

1. **冻结输入**：目标版本、基线 commit、`en_us` / `zh_cn` 哈希。
2. **五类差异**：`new` / `changed_zh` / `changed_en` / `removed` / `en_only`。
3. **检索证据**：同族、同后缀、同基名、术语表、历史决策。
4. **LLM 候选**：`KEEP / MODIFY / REVIEW / SKIP` + 理由 + `evidence_keys`。
5. **确定性校验**：占位符、`§`、换行、长度、术语、键集合。
6. **人工评审**：`review.csv`，人可写自然语言反馈；可 `rework` 打回。
7. **应用**：只读 `decisions.json`，写主文件 + `lang_sfc` + `lang_sfw`。
8. **审计/构建**：键集合、覆盖、`node preset_build.js`、抽样。

关键原则：**KEEP 是一等决策**；候选与最终值分离；校验用 `zh_cn` 做基线，不用 `en_us`；未确认的反馈不得自动传播。

---

## 3. 现在到哪了

### 已完成

- 文档：本文 + 7 份设计/风格/模型/校验/提示词/runbook/数据说明 + [QUICKSTART.md](./QUICKSTART.md)（人类接口）。
- 26.3 → 26.4-rc-1 的**只读试跑**：
  - 250 个 `zh_meme` 缺失键
  - `changed_zh` 未知（当前抓取差异 0；`assetIndex` 滚动，不能当历史结论）
  - 312 个英文变化
  - 101 个 `zh_meme` 保留但目标 `zh_cn` 没有的兼容键
  - 2 个只有英文、没有中文的空值
- 26.3 语料审计：2 个真实占位符错误、1 个故意的 `§`、11 个换行差异、4 个首尾空白异常。
- 回炉机制文档：自然语言反馈、`term_revisions`、影响面、per-key `sfc`/`sfw`。
- 人机入口：`run.py` / `review.py` 三队列、断点续跑、错误码；项目 skill `lang-update`（`.dsh/skills/lang-update/`）。
- **实现落地（2026-12-04）**：
  - `diff` 在 26.4-rc-1 复现 250 / unknown / 312 / 101 / 2；
  - `validate --corpus` 复现 2 个真实 `ERROR`；
  - `review.py` 批量接受幂等、可撤销、护栏有单测；
  - `apply` merge + 覆盖层重建，连跑两次第二次 0 diff；
  - `python -m unittest discover -s tests` 31 项通过。

### 没完成 / 仍需外部条件

- 模型候选需要 OpenAI 兼容端点；未配置时 `offline` 全 REVIEW（`queue=A` 会 >90），或 `--provider heuristic` 只覆盖 block 模板。
- 没有真正的 Web 评审 UI；当前形态是 `review.py` 三队列 + `review_summary.md` + 对话。
- 术语一致性目前只有 `block.*` 后缀/基名规则；语义邻键仍是启发式。
- 没有装 DSH 插件，也没有建 Agent preset（多 agent 用现成的 `workflow` / `subagent`，不需要插件）。
- 没有改动任何语言数据文件（实现只写 `runs/` / `cache/`）。

---

## 4. 26.4 最重要的一件事：先固定快照

**250 条是“目标 `zh_cn` 有、`zh_meme` 没有”，不能简单说成“26.4 新内容”或“中文先行”。**

- 当前抓取的 26.3 `zh_cn` 也包含它们，但 `assetIndex` 是**版本区间映射**，旧版本的 `zh_cn` 会滚动更新，可能已经包含 26.4 的字符串；
- 所以不能用“今天抓的 26.3”推断 26.3 发布时的状态；
- 能确认的是：26.3 `client.jar` 的 `en_us` 没有这 250 条，26.4 的 `en_us` 有 → 它们是“目标版本可处理的新增英文键”；
- 因此 `origin` 默认 `new_en_unknown_zh`；`changed_zh` 没有 pinned base 快照时标 `unknown`，不要写 0；
- 官方译名以 **26.4-rc-1 的 `zh_cn`** 为准，不要用“26.3 历史”叙事定术语。

旧 `state/pending.json` / `filters.json` 是 26.3 缓存，不能复用。

---

## 5. 回炉机制一句话版

人可以在 `review.csv` 的 `feedback` 里用自然语言写：

> 改成什么、为什么、补充什么、影响单条还是整个族、`sfc` 和 `sfw` 分别用什么、有没有真实人物/争议风险。

系统做三件事：

1. **解析 + 人确认**：自然语言 → 结构化字段；不确认不传播。
2. **找全影响面**：`exact_value`（文本含旧词）+ `key_slug`（key 属于该族）+ 邻键/术语索引/人工补充；前两类必须 100% 覆盖。
3. **重写 + 校验 + 再评审**：AI 改写，自动化查格式/术语残留/覆盖冲突，人逐条 accept/edit/reject，最后 `apply` 写主文件 + `sfc` + `sfw`。

谁做什么：**自动化找范围/查格式，AI 写候选，人定 Canon 和风险**。不是“AI 全自动同步”，也不是“人手工 grep”。

---

## 6. 落地顺序与当前状态

> 第 1–4 步已实现；保留原验收标准，方便复核。第 5 步仍是可选方向。

### 第 1 步：只读 `diff.py`（已实现）

- 输出五类差异 + `origin`（`new_en_unknown_zh` / `translation_ahead` / `missed` / `new` / `unknown`）。
- 不写 `zh_meme`；缓存 vanilla。
- 验收：26.4-rc-1 得到 **250 / changed_zh=unknown（或有 pinned base 时的值）/ 312 / 101 / 2**；重复执行结果一致。

### 第 2 步：`validate.py`（已实现）

- 先支持：键集合、占位符、`§`、换行、长度、后缀术语。
- 用 26.3 语料做回归：应抓到 `chat.disabled.profile` 和 `commands.item.block.set.success` 两个真实错误，且不要误报官方中文的合法重排。
- 验收：已知 `ERROR` 能复现，`WARN` 可解释。

### 第 2.5 步：人机入口（run.py / review.py / 项目 skill）（已实现）

- 先落地 `run.py` 骨架：阶段缺失时返回 `STAGE_NOT_IMPLEMENTED` 并打印可用范围；已有阶段直接串起来，默认 `--until review`、默认 `--resume`。
- `review.py` 只做三队列与批量接受，护栏见 [QUICKSTART.md](./QUICKSTART.md) 第 3.1 节；不允许它替你裁决 `REVIEW`。
- 项目 skill 放在 `.dsh/skills/lang-update/`，只负责“把话翻译成命令”，不写业务逻辑。
- 验收：两次中断重跑，生成阶段 0 重复计费；批量接受幂等且可撤销；`run.py --explain` 永远给出一条能直接跑的下一步。

### 第 3 步：最小评审/应用闭环（已实现）

- `review.csv` → `finalize_review.py` → `decisions.json` → `apply.py`。
- `apply` 只读 `decisions`；主文件 + `sfc`/`sfw` 全量重建；重复执行幂等。
- 先不做回炉，确保“新增 250 条”能走通。

### 第 4 步：回炉（已实现基础版）

- `parse_feedback.py` + `rework.py` + per-key `sfc_value`/`sfw_value`。
- 先拿一个安全的术语改名做演练（不要拿真实人物/争议内容做第一个测试）。
- 验收：`exact_value + key_slug` 100% 覆盖；旧术语不残留；sfc/sfw 不冲突。

### 第 5 步：可选：DSH 插件 / preset

- **多模型不需要插件**：在 profile 挂 Qwen provider，然后用 `subagent` / `workflow` 的 `provider` + `model` 覆盖即可。
- **Agent preset 可选**：固定“审校用 Qwen、生成用 DeepSeek”这种角色时才需要。
- **插件只在新工具/评审 UI 时才值得做**；现在先把脚本和文件契约跑通。

---

## 7. 必须知道的事

- **校验基线是 `zh_cn`，不是 `en_us`**。否则官方中文的合法重排会产生大量误报。
- **不要用旧 `pending.json` / `filters.json`**；它们是 26.3 缓存。
- **`assetIndex` 是版本区间，旧版本 `zh_cn` 会滚动**：历史对比必须用当时保存的快照；不要现抓 26.3 当 26.3 发布时的真相。
- **base 快照要放在可复现的位置**：`data/` 当前是 gitignored；跨机器/CI 需要归档，否则 `changed_zh` 只能一直标 `unknown`。
- **`zh_meme.json` 是完整语言文件**，KEEP 也要写进去；apply 是 merge，101 条兼容键默认保留。
- **`sfc` 和 `sfw` 是两层独立覆盖**：per-key 覆盖 > 术语映射 > `filters.json` 全局替换。
- **当前 DSH 只有 DeepSeek 路由**；Qwen/GLM 需要挂 provider，属于 profile 配置，不是装插件。
- **Qwen3-8B 可选用，不是必需**：适合做反馈解析草稿；8B 会漏字段/编字段，必须 schema + 重试 + 人确认 + 失败回退。
- **成本很低**：250 条约 $0.18–0.36；1000 条含第二意见通常 < $2。真正成本是人工，250 条约 4–8 小时。
- **人只看三队列**：约 60–90 条必须逐条，其余按族批量或抽检；不要把 250 行 CSV 变成体力活（[QUICKSTART.md](./QUICKSTART.md) §3）。
- **批量接受有护栏**：不碰 `REVIEW`、风险 flag、低置信、带 `term_revision_id` 的条目；可审计、可撤销、幂等。
- **真实人物/争议/法律风险**：走 `risk_flags` + 人工签核 + `sfc`/`sfw` 覆盖，不直接进主文件。
- **文档与实现同步**：`scripts/` 下已有实现；行为以脚本 + 单测为准，发现文档漂移先改文档或补测试。
- **覆盖层不是纯 filter 重建**：现有 `add.json` 含大量 curated/legacy 条目；`apply` 只重建受影响键，未受影响条目原样保留并在报告里计数。

---

## 8. 只读这五份就够

1. [QUICKSTART.md](./QUICKSTART.md)：三条命令、三个队列、断点续跑与错误码。**只想更新版本就读它。**
2. 本文。
3. [FRAMEWORK.md](./FRAMEWORK.md) §1–4（总纲、差异、数据契约）。
4. [RUNBOOK_26.4.md](./RUNBOOK_26.4.md) §1 / §5 / §11（26.4 事实、分诊、待拍板）。
5. [STYLE_PLAYBOOK.md](./STYLE_PLAYBOOK.md) 当字典查（§2 决策矩阵、§3 术语表、§8 演算）。

其余文档按需查：

- 模型/成本/多模型：[MODEL_ROUTING.md](./MODEL_ROUTING.md)
- 校验规则/错误码：[VALIDATION.md](./VALIDATION.md)
- 提示词/反馈解析/回炉重写：[PROMPTS.md](./PROMPTS.md)
- 哈希/统计口径/复现：[DATA_NOTES.md](./DATA_NOTES.md)
