# LLM 辅助、人工把关的梗体中文更新框架

> 适用范围：`modules/meme_resourcepack`、`modules/lang_sfw`、`modules/lang_sfc`
> 工具目录：`tools/lang_update`
> 版本：v1 设计稿，2026-12-04
> 试跑对象：Minecraft 26.3 → 26.4-rc-1（只读，未改动数据）

配套文档：

- [QUICKSTART.md](./QUICKSTART.md)：三条命令、三队列、断点续跑、错误码（**人类入口，先读这个**）。
- [TLDR.md](./TLDR.md)：一页版：形态、当前进度、下一步、必知事项。
- [STYLE_PLAYBOOK.md](./STYLE_PLAYBOOK.md)：从历史数据总结出的风格、术语与决策矩阵。
- [MODEL_ROUTING.md](./MODEL_ROUTING.md)：低成本/高性价比模型调研与路由建议。
- [VALIDATION.md](./VALIDATION.md)：确定性校验规则，以及对现有语料的审计结果。
- [PROMPTS.md](./PROMPTS.md)：可直接使用的提示词、JSON schema 与评审提示词。
- [RUNBOOK_26.4.md](./RUNBOOK_26.4.md)：26.4-rc-1 的具体试跑清单与风险点。
- [DATA_NOTES.md](./DATA_NOTES.md)：版本哈希、统计口径、复现方法与关键数据口径。

---

## 1. 结论先行

这个框架的定位不是“让模型自动翻译”，而是：

> **用模型生成候选，用历史证据约束候选，用确定性脚本拦截格式错误，最后由人做取舍。**

因此有五条硬规则：

1. **`KEEP` 是一等决策。** 官方译文已经合适时，保留它就是正确结果，不是“没干活”。
2. **证据优先于创意。** 每条 `MODIFY` 候选都应能指向相似的既有键；找不到证据的梗，默认进 `REVIEW`。
3. **确定性与判断分离。** 占位符、`§` 格式码、换行、键集合由脚本判定；语义、语气、梗是否合适由人判定。
4. **候选与最终值分离。** 模型输出只写入 `candidates`；人确认后的值才写入 `decisions`；`apply` 只读 `decisions`。
5. **每次更新可复现。** 版本、语言文件哈希、模型 ID、提示词版本、成本都落盘到 `runs/<version>/manifest.json`。

---

## 2. 现状：哪些能留，哪些不够用

现有工具链的骨架是对的，问题主要在“差异覆盖面”和“缺少评审层”。

| 脚本 | 现在做什么 | 问题 | 处置 |
|---|---|---|---|
| `scripts/make_table.py` | 下载指定版本的原版 `en_us` / `zh_cn`，与 `zh_meme.json` 对比，生成 `memified.csv`、`kept.csv` | 只产出 CSV，没有机器可读的差异结构；每次都要重新下载 | **保留为核心语料构建器**，增加缓存与 JSON 输出 |
| `scripts/gen_diff.py` | 以 `zh_meme.json` 的键为基准，找出目标 `zh_cn` 中“没有的键”，写入 `state/pending.json`（值 = 官方中文） | 只覆盖「相对 `zh_meme` 缺失的键」；忽略官方译文变化、英文原文变化、被移除的键、只有英文没有中文的键；`state/pending.json` 同时承担“源文本”和“最终译文”两个角色 | **保留为过渡**，新增 `diff` 阶段输出五类差异 |
| `scripts/apply_patch.py` | 把 `state/pending.json` 合并进 `zh_meme.json`，并按 `state/filters.json` 的关键词生成 `sfc` / `sfw` 映射 | 无校验、不可重复执行、无报告；`sfc` / `sfw` 只从本次 pending 派生，历史值不会重新覆盖 | **保留接口，内部重写**为“只应用 `decisions.json` + 全量重建过滤器” |
| `scripts/filter_enus_nonexist.py` | 用 `en_us` 的键过滤 `zh_cn`，排除“中文文件里已出现、但英文还没有”的键 | 是一次性工具 | 保留为工具函数，纳入 `diff` 阶段 |
| `state/pending.json` / `state/filters.json` | `state/` 下的旧缓存 | 是 26.3 批次留下的，**不是 26.4 的输入**；已在 `.gitignore` 中 | 不直接采用；由新流程重新生成 |

### 2.1 26.4-rc-1 的只读试跑结果

用 Mojang 版本清单和资源索引实际比对后，26.3 → 26.4-rc-1 的差异是：

| 类别 | 数量 | 说明 |
|---|---:|---|
| `new`：目标 `zh_cn` 有、`zh_meme` 没有 | **250** | 本次要处理；**不等于“26.4 全新内容”**，见下方说明 |
| `changed_zh`：两边都有、官方中文变了 | **unknown（当前抓取差异 0；无 pinned base）** | 26.3 与 26.4 当前抓取的 `zh_cn` 解析到同一对象；`assetIndex` 是版本区间，旧版本的 `zh_cn` 会滚动更新，**不能据此认为 26.4 没改官方中文**。真正计算需要固定的 base `zh_cn` 快照。 |
| `changed_en`：两边都有、英文原文变了 | **312** | 绝大多数是大小写、引号、冠词、标点等修饰性变化；当前抓取的 `zh_cn` 未变，通常不需要重译（历史是否变过需 pinned base） |
| `removed`：`zh_meme` 有、目标 `zh_cn` 没有 | **101** | 历史上一直保留的兼容键；**不要自动删除** |
| `en_only`：目标 `en_us` 有、`zh_cn` 没有 | **2** | `potion.potency.0`、`selectWorld.gameMode.spectator.line2`，值为空；跳过 |

> 注意：这是 `26.4-rc-1` 快照。正式版可能再变；每次换版本都要重跑，不要复用本次数字。
>
> **重要口径（已修正）**：`new` 只表示“相对 `zh_meme` 缺失”，不等于“目标版本新内容”。这 250 条在当前抓取的 26.3 `zh_cn` 中也存在，但 **不能** 据此推断它们在 26.3 发布时就存在、也不能推断是“中文先行”：Minecraft 的 `assetIndex` 是**版本区间映射**，26.3 的 `zh_cn` 会滚动更新，可能包含 26.4 的字符串。
>
> 能确认的是：
> - 26.3 `client.jar` 的 `en_us` 没有这 250 条；26.4 的 `en_us` 有 → 它们是“目标版本新增英文键”。
> - 26.3 发布时的 `zh_cn` 是否已有它们，**未知**；当前 26.3 抓取不能作为历史证据。
>
> 因此：
> - 术语基线用**目标版本**的 `zh_cn`，不要用“26.3 历史”叙事；
> - `origin` 默认 `new_en_unknown_zh`；只有拿到 base 版本当时的 `zh_cn` 快照，才能判断 `translation_ahead` / `missed`；
> - `changed_zh` 没有 pinned base snapshot 时应标 `unknown`，不要直接写 0。

### 2.2 现有语料的规模

`data/26.3/` 的 CSV 覆盖 8553 个键：

- `memified.csv`：6018 条，`zh_cn != zh_meme`。
- `kept.csv`：2535 条，`zh_meme == zh_cn`。
- 另有 101 条 `zh_meme` 键在目标 `zh_cn` 中不存在（兼容保留）。

> `data/26.3/` 的 CSV 也依赖当时抓取的 `zh_cn`；如果它不是固定快照，重新生成可能因 `assetIndex` 滚动而变化。做历史对比前先确认哈希。

整体改写率约 **70.4%**。这个数字只能说明“项目整体偏向改写”，**不能当作新版本的 KPI**；不同键族的差异极大（详见风格手册的决策矩阵）。

### 2.3 `assetIndex` 是滚动映射（会改变框架行为）

Minecraft 的 `assetIndex` 编号对应一个**版本区间**，不是单个版本。后果：

- `en_us` 来自该版本固定的 `client.jar`，是稳定快照；`zh_cn` 来自 `assetIndex`，**会随区间滚动更新**。
- 今天抓 26.3 的 `zh_cn`，可能已经包含 26.4.x 的新字符串；不能用它推断 26.3 发布时的状态。
- `changed_zh` 只有在**base 版本的 `zh_cn` 快照被固定**时才有意义；否则只能标 `unknown`。
- `make_table.py` 对旧版本生成的历史表也可能随 `assetIndex` 滚动而变化；做过 baseline 的 CSV 必须记录抓取时间/哈希，不能假定可复现。
- 因此框架必须把“抓取时的 `assetIndex` id/sha1 + `zh_cn` sha1”写入 `manifest.json`，并把 base `zh_cn` 存到 `data/<base>/zh_cn.json` 或 `cache/`；之后不再重新抓旧版本当历史。
- 注意：当前 `data/` 是 `.gitignore` 的本地目录。如果 base 快照需要跨机器/CI 复现，必须把它归档到可追踪的位置（或 CI artifact），否则别人无法计算可信的 `changed_zh`。

---

## 3. 目标流水线

```
┌──────────────────────────────────────────────────────────────────┐
│ 0. 冻结输入                                                       │
│    target version / base commit / assetIndex id+sha1 / zh_cn    │
│    snapshot hashes（旧版本 zh_cn 不可重抓）                     │
└──────────────────────────────┬───────────────────────────────────┘
                               ▼
┌──────────────────────────────────────────────────────────────────┐
│ 1. 构建语料                                                       │
│    vanilla 缓存 + memified.csv + kept.csv                        │
└──────────────────────────────┬───────────────────────────────────┘
                               ▼
┌──────────────────────────────────────────────────────────────────┐
│ 2. 计算差异（diff.json）                                          │
│    new / changed_zh / changed_en / removed / en_only / readded   │
└──────────────────────────────┬───────────────────────────────────┘
                               ▼
┌──────────────────────────────────────────────────────────────────┐
│ 3. 检索证据                                                       │
│    同族键、同后缀键、术语命中、历史决策（改写/保留）               │
└──────────────────────────────┬───────────────────────────────────┘
                               ▼
┌──────────────────────────────────────────────────────────────────┐
│ 4. LLM 候选生成（candidates.jsonl）                               │
│    每条：status / zh_meme / alternatives / rationale / evidence   │
└──────────────────────────────┬───────────────────────────────────┘
                               ▼
┌──────────────────────────────────────────────────────────────────┐
│ 5. 确定性校验（validation.json）                                  │
│    占位符 / § / 换行 / 长度 / 术语 / 键集合                       │
└──────────────────────────────┬───────────────────────────────────┘
                               ▼
┌──────────────────────────────────────────────────────────────────┐
│ 6. 人工评审（review.csv → decisions.json）                        │
│    KEEP / MODIFY / REVIEW；可编辑最终值                           │
└──────────────────────────────┬───────────────────────────────────┘
                               ▼
┌──────────────────────────────────────────────────────────────────┐
│ 7. 应用（apply）                                                  │
│    zh_meme.json + 全量重建 lang_sfc / lang_sfw + 报告             │
└──────────────────────────────┬───────────────────────────────────┘
                               ▼
┌──────────────────────────────────────────────────────────────────┐
│ 8. 验证与复盘                                                     │
│    键集合、构建、抽样、术语表、提示词、成本、人工耗时              │
└──────────────────────────────────────────────────────────────────┘
```

### 3.1 建议的命令接口

> 以下脚本已实现（2026-12-04）；旧的 `scripts/gen_diff.py` / `scripts/apply_patch.py` 保留为过渡。所有命令都应在 `tools/lang_update` 下执行。

```bash
# 0) 一条命令版（推荐）：抓取 → 差异 → 证据 → 生成 → 校验 → 摘要，停在评审点
#    默认 --resume；中断后重跑同一条命令不重复计费
python scripts/run.py 26.4-rc-1

# 0b) 评审：看摘要、按队列处理（批量接受的护栏见 QUICKSTART.md 3.1）
python scripts/review.py summary
python scripts/review.py accept --family block

# 以下为分步版（调试、CI、或某阶段失败时手工重跑）

# 1) 冻结输入并构建语料
python scripts/prepare.py 26.4-rc-1

# 2) 计算差异 + 检索证据
python scripts/diff.py runs/26.4-rc-1
python scripts/retrieve.py runs/26.4-rc-1

# 3) 生成候选（可分批、可断点续跑）
python scripts/generate.py runs/26.4-rc-1 --model deepseek-v4.1-flash

# 4) 校验
python scripts/validate.py runs/26.4-rc-1

# 5) 评审（review.py 三队列，或直接编辑 review.csv）后，落 decisions
python scripts/finalize_review.py runs/26.4-rc-1

# 6) 应用并重建 sfc/sfw
python scripts/apply.py runs/26.4-rc-1 --write

# 7) 审计与报告
python scripts/audit.py runs/26.4-rc-1
```

### 3.2 回炉支线

触发条件（任一）：

- 人在 `review.csv` 把 `decision` 设为 `rework`；
- 人在 `feedback` 里写了需要改术语、改范围、加 `sfc`/`sfw` 变体、或标记风险的意见；
- `term_revisions.json` 新增了一条 `approved` 的术语修订。

流程：

```bash
# 1) 把自然语言反馈解析成结构化意图（结果必须人确认）
python scripts/parse_feedback.py runs/26.4-rc-1

# 2) 计算影响面：精确值、键族、术语索引、语义邻键、人工补充
python scripts/rework.py runs/26.4-rc-1 --revision TR-2026-12-001

# 3) 对需要上下文改写的条目重新生成（机械替换可跳过生成）
python scripts/generate.py runs/26.4-rc-1 --rework

# 4) 回炉专用校验：术语残留、覆盖齐全、占位符、sfc/sfw 冲突
python scripts/validate.py runs/26.4-rc-1 --rework

# 5) 人工复核 rework-review.csv 后，合并回 decisions
python scripts/finalize_review.py runs/26.4-rc-1 --rework

# 6) 应用（主文件 + 两个覆盖层）
python scripts/apply.py runs/26.4-rc-1 --write

# 7) 审计：影响面是否全覆盖、是否还有旧术语、是否幂等
python scripts/audit.py runs/26.4-rc-1 --rework
```

注意：

- `parse_feedback.py` 只做“自然语言 → 结构化意图”，不做最终翻译；`confirmed_by_human=false` 时，后续步骤只能生成草案。
- `rework.py` 的 `affected_keys` 不完整时，`validate.py --rework` 必须报 `ERROR`，不能“差不多就行”。
- 回炉不是“重跑整批”，只处理影响面 + 人指定的额外 key；未受影响的条目不应被无谓改写。


### 3.3 人类接口：一键入口、三队列与断点续跑

> 规范性细节在 [QUICKSTART.md](./QUICKSTART.md)；这里只写契约，避免两处漂移。

- **一键入口**：`scripts/run.py <version> [--until diff|review|apply|ship] [--resume|--no-resume] [--dry-run] [--max-cost N] [--explain]`。依赖缺失/阶段无法执行时返回退出码 6（`STAGE_NOT_IMPLEMENTED`），打印“当前可用到哪一步 + 一条降级命令”，不得静默跳过。
- **断点续跑**：`runs/<version>/progress.json` 记录阶段与批次状态；生成批次的缓存键为 `hash(version, family, keys, prompt_version, model)`，命中即跳过；响应存 `cache/llm/`。写盘一律“临时文件 + rename”。
- **三队列**：`review.csv` 增加 `queue` 列（`A` 逐条 / `B` 按族批量 / `C` 抽检）。A = 全部 `REVIEW` + 带风险或格式 flag 或低置信的 `MODIFY`；B = 高置信、无 flag、校验通过的 `MODIFY` + 全部 `KEEP`；C = 每族 10–20% 的已接受条目。
- **批量接受护栏**：不得覆盖 `REVIEW` / `SKIP` / 任何 `risk_flags` / 未解释的 `WARN` 或 `ERROR` / 置信 < 0.85 / 证据 < 2 / 带 `term_revision_id` / `sfc_value`、`sfw_value` 非空的条目；只改被选中的行；幂等；`reviewer` 记 `bulk:<family>`，`notes` 记批次时间戳；可用 `review.py unaccept --family <f> --since <ts>` 只回滚该批。
- **退出码**：`0` 成功；`2` 有 `pending`；`3` 版本不存在；`4` 校验 `ERROR`；`5` 超预算；`6` 阶段未实现或依赖缺失；`7` 缺 base 快照（`changed_zh` 只能 `unknown`）。
- **对话驱动**：项目 skill `.dsh/skills/lang-update/` 只做“人话 → 上述命令”，不承载业务逻辑，也不得代替人裁决 `REVIEW`。
- **实现备注（与上文契约的差异，均为有意为之）**：
  - `generate.py` 在无模型配置时进入 `offline`（全 REVIEW），也支持 `heuristic`（只做 block 后缀模板）和 `--from-jsonl`（DSH workflow 导入）。
  - `queue=C` 的抽检条目在 `review.py build` 时确定性抽样并自动记为 `accepted`（`reviewer=sample:<family>`），只记录、不阻塞。
  - `apply` 对未受本次 decisions 影响的覆盖层条目**原样保留**；只重建受影响键，并在报告里分 `curated` / `legacy` 计数。严格“从 filters 全量重建”会丢掉 600+ 条历史 curated 覆盖，故不采用。
  - `PLACEHOLDER_ORDER` 在显式编号且绑定一致时降为 `WARN`（人工确认），避免把 `commands.spreadplayers.*` 这类合法重排误报成 `ERROR`。

---

## 4. 数据契约

### 4.1 目录布局

```
tools/lang_update/
  README.md
  requirements.txt
  docs/
    QUICKSTART.md
    TLDR.md
    FRAMEWORK.md
    STYLE_PLAYBOOK.md
    MODEL_ROUTING.md
    VALIDATION.md
    PROMPTS.md
    RUNBOOK_26.4.md
    DATA_NOTES.md
  scripts/
    make_table.py
    gen_diff.py
    apply_patch.py
    filter_enus_nonexist.py
    common.py               # 路径/IO/版本抓取/进度/CSV 契约
    run.py                  # 一键入口：串阶段、断点续跑、预算上限
    review.py               # 三队列、批量接受、摘要
    prepare.py
    diff.py
    retrieve.py
    generate.py             # OpenAI 兼容 / offline / heuristic；批次缓存
    validate.py
    finalize_review.py
    apply.py
    audit.py
    parse_feedback.py       # 自然语言反馈 -> 结构化意图
    rework.py               # 术语修订/打回的影响面与回炉任务
  data/
    26.3/
      memified.csv
      kept.csv
  state/                     # 本地产物，已忽略
    pending.json
    filters.json
  workspace/                 # 生成的语料工作区，已忽略
  runs/
    26.4-rc-1/
      manifest.json          # 版本、哈希、模型、prompt、时间
      progress.json          # 阶段/批次状态，断点续跑与成本累计
      diff.json              # 五类差异
      neighbors.jsonl        # 每个新键的历史证据
      candidates.jsonl       # LLM 候选
      validation.json        # 确定性校验结果
      review.csv             # 人工评审表（可编辑；queue 列区分 A/B/C）
      review_summary.md      # 分族摘要：逐条/批量/抽检、校验与术语命中
      feedback.jsonl         # 人工自然语言反馈（原始）
      parsed_feedback.jsonl  # 解析后的意图 + 人工确认
      affected.json          # 术语修订/打回的影响面
      candidates-rework.jsonl
      rework-review.csv      # 回炉条目的复核表
      term_revisions.json    # 术语修订台账
      validation-rework.json
      decisions.json         # 最终决策（apply 的唯一输入）
      apply-report.md        # 变更摘要、冲突、sfc/sfw 增量
      metrics.json           # 成本、通过率、人工耗时
  cache/
    vanilla/
      26.4-rc-1/
        en_us.json
        zh_cn.json
        meta.json
    llm/                     # 生成批次的响应缓存（按键名集合 + prompt + model 去重）
      <model>/<batch_key>.json
```

`data/` 保存只读语料快照（`data/26.3/` 是当前文档引用的历史样本），与 `state/`、`workspace/`、`runs/`、`cache/` 一样属于本地产物，已加入 `.gitignore`。

### 4.2 `manifest.json`

```json
{
  "schema": 1,
  "target": "26.4-rc-1",
  "base": "26.3",
  "base_commit": "<git rev-parse HEAD>",
  "created_at": "2026-12-04T12:00:00+08:00",
  "vanilla": {
    "en_us_sha1": "...",
    "zh_cn_sha1": "...",
    "client_sha1": "...",
    "asset_index": {
      "id": "36",
      "sha1": "5bca3224cd0dd8bfb3033b730ae2d004e4f4032d",
      "base_id": "34",
      "base_sha1": "5f17bbc481450244cde803db58ecfc9c7fae2bc1"
    }
  },
  "base_zh_cn_sha1": null,
  "counts": {
    "new": 250,
    "changed_zh": null,
    "changed_zh_status": "unknown_no_base_snapshot",
    "changed_en": 312,
    "removed": 101,
    "en_only": 2
  },
  "models": [
    {"role": "generate", "id": "deepseek-v4.1-flash", "route": "tokenplus/deepseek/deepseek-v4.1-flash-1017"},
    {"role": "adjudicate", "id": "qwen3.5-122b-a10b", "route": "optional"},
    {"role": "extract_intent", "id": "qwen3-8b", "route": "siliconflow/Qwen/Qwen3-8B", "optional": true}
  ],
  "prompt_version": "meme-v1.1",
  "tool_versions": {"make_table": "current", "diff": "draft", "parse_feedback": "draft", "rework": "draft"}
}
```

### 4.3 `diff.json`

```json
{
  "schema": 1,
  "target": "26.4-rc-1",
  "base": "26.3",
  "base_snapshot": {
    "zh_cn_sha1": null,
    "pinned": false
  },
  "changed_zh_status": "unknown",
  "new": [
    {
      "key": "block.minecraft.calcite_slab",
      "en_us": "Calcite Slab",
      "zh_cn": "方解石台阶",
      "en_in_base": false,
      "zh_in_base": null,
      "origin": "new_en_unknown_zh",
      "family": "block",
      "action_hint": "MODIFY"
    }
  ],
  "changed_zh": [],
  "changed_en": [
    {"key": "advancements.nether.distract_piglin.title", "old_en_us": "Oh Shiny", "en_us": "Oooh, Shiny!", "zh_cn": "噢，闪亮"}
  ],
  "removed": [
    {"key": "createWorld.customize.custom.baseSize", "zh_meme": "基准深度大小", "compat": "retain"}
  ],
  "en_only": [
    {"key": "potion.potency.0", "en_us": "", "action": "skip"}
  ],
  "readded": []
}
```

字段约定：

- `family`：键的稳定前缀或语义族，如 `block`、`item`、`subtitles`、`mco`、`narration`。
- `en_in_base`：基线版本的 `en_us` 是否已有该键。
- `zh_in_base`：基线版本的 `zh_cn` 是否已有该键；没有 pinned base 快照时为 `null`，不能猜。
- `origin`：
  - `new_en_unknown_zh`：英文在 base 不存在、目标存在；中文历史未知（本次 250 条的默认）。
  - `translation_ahead`：base `zh_cn` 已有、base `en_us` 没有。
  - `missed`：base `en_us` / `zh_cn` 都有、但 `zh_meme` 漏了。
  - `new`：base 两种语言都没有、目标才有。
  - `unknown`：没有 base 快照，无法分类。
- `changed_zh_status`：`known`（有 pinned base）或 `unknown`（只能比对当前抓取，不能当历史结论）。
- `action_hint`：机器按历史率给出的**建议**，不是决策；人工评审可覆盖。
- `changed_en` 默认 `action = "none"`；只有英文语义变化且中文需要跟随时，才升级为候选。
- `removed` 默认 `compat = "retain"`；只有确认目标版本不再需要时才改为 `drop`。

### 4.4 `candidates.jsonl`

每条一行，便于断点续跑和 diff：

```json
{
  "key": "block.minecraft.calcite_slab",
  "status": "MODIFY",
  "zh_meme": "凯尔希半砖",
  "alternatives": ["凯尔希台阶"],
  "rationale": "历史基名 block.minecraft.calcite=凯尔希；同后缀 slab 在 101 个条目中译为“半砖”。",
  "evidence_keys": ["block.minecraft.calcite", "block.minecraft.andesite_slab"],
  "confidence": 0.92,
  "flags": [],
  "model": "deepseek-v4.1-flash",
  "prompt_version": "meme-v1.1"
}
```

- `status`：`KEEP | MODIFY | REVIEW | SKIP`。
- `KEEP` 时 `zh_meme` 必须等于 `zh_cn`。
- `REVIEW` 时 `zh_meme` 可以为 `null`，但必须写 `rationale` 与需要人判断的点。
- `evidence_keys` 必须真实存在于 `zh_meme.json`，校验阶段会检查。
- `confidence` 只是排序信号，不用于自动通过。

### 4.5 `review.csv`

列固定，人主要改 `decision`、`final_zh_meme`、`sfc_value`、`sfw_value`、`feedback`、`reviewer`、`notes`：

```csv
key,family,en_us,zh_cn,proposed,status,queue,decision,final_zh_meme,sfc_value,sfw_value,confidence,flags,feedback,term_revision_id,reviewer,notes
block.minecraft.calcite_slab,block,Calcite Slab,方解石台阶,凯尔希半砖,MODIFY,B,accepted,凯尔希半砖,,,0.92,,,,bulk:block,批量接受 2026-12-04T15:00:00+08:00
entity.minecraft.frostbite,entity,Frostbite,冻尸,,REVIEW,A,pending,,,,0.4,"entity_name,one_off",,,,
```

约定：

- `queue`：`A`（必须逐条）、`B`（可按族批量）、`C`（抽检）。由 `run.py`/`review.py` 判定，人不手改；规则与护栏见 §3.3 和 [QUICKSTART.md](./QUICKSTART.md) 3.1。
- 批量接受只会把 `B` 队列条目写成 `accepted`，`reviewer` 记 `bulk:<family>`，`notes` 记批次时间戳；撤销用 `review.py unaccept --family <f> --since <ts>`，不要手工批量改回。
- `decision`：`accepted | edited | rejected | rework | pending`；`rework` 表示“打回重做”，进入回炉队列，不直接写 `decisions.json`。
- `final_zh_meme`：`accepted` 时可留空（取 `proposed`）；`edited` 时必填；`rejected` / `rework` 时留空。
- `sfc_value` / `sfw_value`：可选。非空时作为该 key 的显式覆盖，优先于 `filters.json` 的全局替换；`sfc`、`sfw` 可以同时存在。
- `feedback`：**人工自然语言意见**。理由、补充、范围、`sfc`/`sfw` 要求都可以写在这里；`parse_feedback.py` 会解析成结构化字段，解析结果必须人确认。
- `term_revision_id`：如果这条修改属于某个术语修订，填 `term_revisions.json` 的 id；用于影响面追踪。
- `REVIEW` 未裁决前不得进入 `decisions.json`。
- 不覆盖旧译文：如果键已存在且值不同，`notes` 必须写明“为什么改”。
- `notes` 给人看；`feedback` 给解析器看。不要把 `sfc`/`sfw` 变体只写在 `notes` 里，程序读不到。

### 4.6 `decisions.json`

`apply` 的唯一输入，按 `zh_meme.json` 的排序输出：

```json
{
  "schema": 1,
  "target": "26.4-rc-1",
  "entries": {
    "block.minecraft.calcite_slab": {
      "value": "凯尔希半砖",
      "source": "MODIFY",
      "decision": "accepted",
      "sfc_value": null,
      "sfw_value": null,
      "term_revision_id": null,
      "feedback_id": null
    },
    "entity.minecraft.frostbite": {
      "value": "冻尸",
      "source": "KEEP",
      "decision": "accepted",
      "sfc_value": null,
      "sfw_value": null,
      "term_revision_id": null,
      "feedback_id": null
    }
  }
}
```

`KEEP` 也必须进入 `decisions.json`：`zh_meme.json` 是完整语言文件，不是“仅改写条目”。

> `apply` 是 merge，不是 replace：`decisions.json` 覆盖目标 `zh_cn` 的键；`zh_meme` 中不在目标 `zh_cn` 的 101 条兼容键默认保留。只有显式 `drop` 才删除。
>
> sfc/sfw 的“全量重建”指重新计算 active 映射；`add.json` 中不在主文件的旧兼容键默认保留，除非显式清理。
>
> 显式 `sfc_value` / `sfw_value` 优先于术语级映射，也优先于 `filters.json` 的全局子串替换；同一个 key 可以同时有 `sfc` 和 `sfw` 两个覆盖，分别写入 `lang_sfc/add.json` 与 `lang_sfw/add.json`，互不覆盖。
>
> `apply` 只从 `decisions.json` 取译文值；`term_revisions.json` 只用于状态、审计和回炉默认值。不要指望 `apply` 自动把术语映射铺到所有 key。

### 4.7 `feedback.jsonl` 与 `parsed_feedback.jsonl`

人工复核时，人可以直接写自然语言（理由、补充、范围、`sfc`/`sfw` 要求）。`review.csv` 的 `feedback` 列是入口，先写入 `feedback.jsonl`（原始记录：`feedback_id`、`key`、`comment`、`source`、`reviewer`、`timestamp`）；`parse_feedback.py` 再输出 `parsed_feedback.jsonl`（结构如下，保留 `comment` 原文）。**原始自然语言与解析结果都保留**，便于追溯。

```json
{
  "feedback_id": "fb-2026-12-001",
  "key": "block.minecraft.example",
  "source": "review.csv",
  "comment": "人工写的原话：为什么改、补充什么、影响哪些范围、sfc/sfw 分别用什么",
  "parsed": {
    "actions": ["edit", "term_change", "scope", "sfc", "sfw", "risk"],
    "final_zh_meme": "候选最终值，或 null",
    "rationale": "改写/打回的理由，一两句",
    "supplement": "补充说明（风险、范围、例外）",
    "term": {"old": "红石", "new": "赤石"},
    "scope": "entry|family|term|global",
    "target_modules": ["main", "sfc", "sfw"],
    "sfc_value": "可选的 sfc 覆盖值，或 null",
    "sfw_value": "可选的 sfw 覆盖值，或 null",
    "risk_flags": ["real_person", "deceased", "controversial", "legal", "nsfw", "nsfc"],
    "needs_clarification": ["需要人再确认的问题"],
    "confidence": 0.0
  },
  "confirmed_by_human": false,
  "reviewer": "reviewer-id",
  "timestamp": "2026-12-04T13:00:00+08:00"
}
```

规则：

- `comment` 是唯一允许自由文本的字段；`parsed` 必须来自解析器，不得由人手工伪造。
- 解析器**不得发明** `sfc_value` / `sfw_value` / `scope`；原文没说的，填 `null`，并在 `needs_clarification` 里问。
- `confirmed_by_human = false` 时，回炉流程只能生成待确认草案，不能写 `decisions.json`。
- `rationale` 与 `supplement` 分开：前者是“为什么”，后者是“还有什么要求/风险/例外”。
- 一条反馈可以触发多个动作（例如“改名 + 全局范围 + sfw 变体 + 风险标记”），但每个动作都要能落到结构化字段。
- 解析是“自然语言意图分析”，不是最终裁决；人确认后才算数。

### 4.8 `term_revisions.json`

术语级修改（例如“红石 → 赤石”）必须有台账，否则无法回滚、无法解释、无法复用。

```json
{
  "schema": 1,
  "revisions": [
    {
      "id": "TR-2026-12-001",
      "old_term": "红石",
      "new_term": "赤石",
      "scope": "global",
      "keys": [],
      "rationale": "为什么这个术语要改",
      "supplement": "适用范围、例外、风险说明",
      "sfc_map": {"红石": "赤石"},
      "sfw_map": {"红石": "赤石"},
      "risk_flags": [],
      "status": "draft|approved|applied|rolled_back",
      "round": 1,
      "max_rounds": 3,
      "affected_keys": [],
      "approved_by": null,
      "created_at": "2026-12-04T13:00:00+08:00",
      "applied_at": null
    }
  ]
}
```

规则：

- `scope`：`entry`（单键）、`family`（键族/前缀）、`term`（术语但由影响面决定）、`global`（所有出现处）。
- `keys` 只在 `scope=entry|family` 时使用；`global/term` 由 `rework.py` 计算 `affected_keys`。
- `sfc_map` / `sfw_map` 是生成阶段的术语级默认映射；**`apply` 不直接使用它们**，每个受影响 key 的最终值仍必须出现在 `decisions.json` 的 `sfc_value` / `sfw_value` 里。
- `round` / `max_rounds` 用于防止回炉打转；超过上限必须人工决定“接受现状/换方向/回滚”，不能无限重试。
- 只有 `status=approved` 才能进入 `apply`；`applied` 后保留历史，不回改旧记录。
- 回滚通过新建一条反向 revision 完成，不要原地改旧记录。

### 4.9 `affected.json` 与 `rework-review.csv`

`rework.py` 输出影响面；每一条都要说明“为什么被算进来”，避免 AI 漏项或扩大化。

```json
{
  "revision_id": "TR-2026-12-001",
  "items": [
    {
      "key": "block.minecraft.example",
      "match": "exact_value|key_slug|lexicon|neighbor|human_hint",
      "action": "mechanical|rewrite|review|no_change",
      "main_current": "当前 zh_meme 值",
      "proposed": null,
      "sfc_value": null,
      "sfw_value": null,
      "reason": "为什么受影响"
    }
  ]
}
```

`rework-review.csv` 列：

```csv
key,en_us,zh_cn,current,proposed,sfc_value,sfw_value,action,decision,reviewer,notes
```

规则：

- `match=exact_value|key_slug` 的覆盖必须 **100%**；`neighbor` / `human_hint` 是补充，不是漏项借口。
- `action=no_change` 必须写理由（例如“这是引用/专名/官方术语，不跟随本次改名”）。
- `action=mechanical` 只适用于“术语是独立词、替换不改变语法”的情况；仍要跑校验。
- `action=rewrite` 必须由 AI 结合上下文改写，人复核；不能直接全局替换。
- `decision=pending` 的条目不得进入 `decisions.json`。
- `sfc_value` / `sfw_value` 为空表示“不覆盖”；非空表示“这个 key 的覆盖值”，优先于术语映射。


---

## 5. 决策模型

### 5.1 提议状态

| 状态 | 含义 | 典型触发 |
|---|---|---|
| `KEEP` | 官方中文已经合适 | 法律/隐私文本、技术描述、专有名词、短 UI、缺少玩梗空间 |
| `MODIFY` | 适合改写，且能找到历史依据 | 方块/物品族、字幕、进度、死亡消息、聊天/社交 UI |
| `REVIEW` | 上下文不足或风险高 | 新生物/新维度名、官方译文本身已是双关、长段落、占位符复杂、跨模块影响 |
| `SKIP` | 不进入本次更新 | `en_only` 空值、测试字符串、已确认不采用的键 |

### 5.2 评审状态

`pending → accepted / edited / rejected / rework`。只有 `accepted` 与 `edited` 能进入 `decisions.json`；`rework` 进入回炉支线，处理完再回到 `accepted/edited/rejected`。

### 5.3 理由码

建议在 `flags` 中使用稳定字符串，便于统计：

- `new_key`、`changed_source`、`removed_key`、`en_only`
- `family_template`、`lexicon_hit`、`one_off`
- `placeholder_risk`、`multiline`、`format_code`
- `entity_name`、`proper_noun`、`legal_text`
- `nsfw_risk`、`needs_sfc`、`needs_sfw`
- `real_person`、`deceased`、`controversial`
- `term_change`、`scope_family`、`scope_global`
- `sfc_override`、`sfw_override`、`feedback_unconfirmed`
- `conflict_with_existing`、`official_is_pun`

---

## 6. 人工闸门

| 闸门 | 时机 | 人要看什么 | 不通过会怎样 |
|---|---|---|---|
| G1 分诊 | 候选生成前/后 | 所有 `REVIEW`；按族抽 10% 的 `KEEP` | 该键不进入生成或留在 REVIEW |
| G2 候选 | 候选生成后 | `A` 队列逐条（`REVIEW` + 风险/低置信 `MODIFY`）；`B` 队列看族摘要后一键；`C` 队列抽检 | 打回 `REVIEW`、改 `KEEP` 或 `rework` |
| G2R 回炉 | 影响面生成后 | 解析后的意图是否确认；`affected` 是否完整；`sfc`/`sfw` 覆盖；风险是否签核 | 补影响面、改 scope、退回重解析 |
| G3 应用 | `apply` 前 | `git diff`、校验报告、sfc/sfw 增量、`term_revisions` 状态 | 回退本次 `apply` |
| G4 发布 | 构建后 | 键集合、构建成功、抽样进游戏、sfc/sfw 开关 | 不发版 |

建议的抽检比例（不是硬性规定；`run.py` 会把它们落成 `queue=C` 的抽样清单，人不手数）：

- `block` / `item` / `subtitles`：`MODIFY` 全看（`A`）；`KEEP` 抽 10%（`C`）。
- `mco` / `options` / `commands` / `narration`：`KEEP` 抽 20%，重点看是否误删信息。
- 任何含 `%`、`§`、换行的条目：100% 看校验报告，且不得进入 `B` 队列。

---

## 7. 质量指标

| 指标 | 目标 | 说明 |
|---|---|---|
| 键覆盖 | 100% | 目标 `zh_cn` 的每个键都在 `decisions.json` 中有处置 |
| 格式通过率 | 100% | 占位符、`§`、`%%`、换行；见 VALIDATION.md |
| 术语一致率 | ≥ 95% | 同族后缀、颜色、木材、生物名与历史一致 |
| 人工接受率 | 记录，不设硬指标 | `accepted+edited / proposed MODIFY`，用于评估模型 |
| 人工改写率 | 记录 | `edited / reviewed`，高说明候选需要更强约束 |
| 回炉影响面覆盖 | 100% | `exact_value` + `key_slug` 必须全覆盖；邻键/人工补充另记 |
| 自然语言解析确认率 | 100% | 未确认的 `parsed` 不得进入回炉 |
| sfc/sfw 覆盖 | 100% | 人要求覆盖的 key 必须在对应 `add.json` 中 |
| 术语残留 | 0 | 在已批准 scope 内，主文件不得残留旧术语（allowlist 除外） |
| REVIEW 率 | 记录 | 过高说明检索/提示词不足；过低可能过度自信 |
| 必须逐条裁决数 | ≤ 90 / 250 条 | `queue=A` 的条目数；过高说明证据或置信度不足 |
| 按族一键占比 | 记录 | `B` 队列条目 / `new` 总数，用于评估分诊质量 |
| 首次到评审耗时 | < 10 min | 干净工作树到 `review_summary.md` 可看（不含下载/人工） |
| 成本 | 记录 | 每次 `runs/<version>/metrics.json` |
| 人工耗时 | 记录 | 分钟/键，按族统计 |

不建议把 BLEU / 精确匹配当作质量门槛：梗体中文的目标不是复现某条历史译文，而是“语义正确 + 风格一致 + 人认可”。

---

## 8. 与 DeepSeek Harness 的分工

DSH 适合做“编排 + 评审界面”，不适合把每个键都包成一个带工具的 agent。

| 角色 | 承载 | 说明 |
|---|---|---|
| 编排 | DSH `workflow` | 按族分批、并发、结构化输出、失败重试 |
| 难题 | DSH `subagent` | 只对 `REVIEW` 或低置信度条目做第二意见；可指定不同模型 |
| 批量生成 | Python + 模型 API（JSON mode） | 20–30 条/请求，稳定、便宜、可缓存；不要一条一个 agent |
| 确定性校验 | Python | 不经过模型，保证可重复 |
| 反馈解析 | 小模型 + JSON schema + 人工确认 | 自然语言 → 结构化意图；可选 Qwen3-8B，不能用它做最终裁决 |
| 回炉影响面 | Python `rework.py` | 精确值/键族/术语索引/邻键；AI 只负责上下文改写 |
| 多模型路由 | profile provider + `subagent` / `workflow` 的 model override | DeepSeek 编排、Qwen 复核；不需要为换模型装插件 |
| 人工评审 | DSH Web GUI + `review.csv` / `rework-review.csv` | 人看证据、写自然语言反馈、改最终值、留理由 |
| 人机入口 | `scripts/run.py` / `review.py` + 项目 skill `lang-update` | 人只说目标；脚本决定顺序，skill 只把话翻译成命令 |

### 8.1 工作流草图

```js
// 概念示意；实际实现时按 DSH workflow 的 schema 约束书写
const batches = groupByFamily(args.entries, 20)

const results = await pipeline(
  batches,
  async (batch) => await agent(buildPrompt(batch), {
    schema: CANDIDATE_SCHEMA,
    model: 'deepseek-v4.1-flash',
    label: `generate:${batch.family}`,
  }),
  async (candidates) => validateCandidates(candidates),
)
```

注意：

- `workflow` 的 agent 是完整 agent，会带工具和系统提示，token 开销高于裸 API；批量生成优先用脚本，只有需要多轮工具调查时才用 agent。
- 同一批的稳定前缀（系统提示、风格手册、术语表）应放在前面，利用 DeepSeek 的上下文缓存（缓存命中价约为未命中的 1/50）。
- 低峰时段价格是峰值的一半；大批量任务可安排在低峰。

### 8.2 当前 DSH 可用路由

本会话中 `list_subagent_models` 只暴露：

```text
tokenplus/deepseek/deepseek-v4.1-flash-1017
```

即 DeepSeek V4.1 Flash。要使用其他厂商，需要在 profile 中挂载对应的 LLM provider / 路由；这属于 DSH 配置变更，不在本轮范围内。模型对比与接入建议见 [MODEL_ROUTING.md](./MODEL_ROUTING.md)。

多模型协作的实现方式：

- **DeepSeek 调 Qwen**：不需要插件。先在 profile 挂 Qwen provider，再由 `subagent` / `workflow` 的 `provider` + `model` 参数指定；编排 agent 仍是 DeepSeek。
- **固定角色**：如果“审校 agent 永远用 Qwen、生成 agent 永远用 DeepSeek”这种模式反复使用，可以做一个轻量 agent preset，固定 persona、提示词和工具；但模型路由仍属于 profile 配置，preset 不是“换模型”的必需品。
- **插件**：只有需要新工具（如 `rework` 一键命令）或 Web 评审面板时才需要。当前阶段不建议为“多模型”单独装插件，先把 provider 路由和脚本接口稳定下来。

---

## 9. 迁移路径

> 状态（2026-12-04）：Phase 1–4 已落地；Phase 5（CI 回归）部分完成（`tests/` 单测 + 文档化检查命令）。老命令 `gen_diff.py` / `apply_patch.py` 仍可用。

不要一次性重写整条工具链；按阶段替换，保持老命令可用。

### Phase 0：文档与试跑（本轮）

- 写入 `docs/` 的框架、风格、模型、校验、提示词、runbook。
- 只读试跑 26.4-rc-1，确认差异口径。
- 验收：文档中的数字可复现；不修改数据文件。

### Phase 1：只读差异器

- 新增 `scripts/diff.py`：输出五类差异；缓存 vanilla；不写 `zh_meme`。
- 必须记录/校验 `assetIndex` id+sha1 与 base `zh_cn` 快照；没有 base 快照时，`changed_zh` 标 `unknown`，不要写 0。
- `scripts/gen_diff.py` 保留，内部改为调用 `scripts/diff.py` 的 `new` 桶。
- 验收：26.4-rc-1 得到 250 / changed_zh=unknown（或有 pinned base 时的值）/ 312 / 101 / 2；重复执行结果一致。

### Phase 2：校验器

- 新增 `scripts/validate.py`：键集合、占位符、`§`、换行、长度、术语。
- 对 26.3 现有语料跑一遍，允许已知例外（见 VALIDATION.md）。
- 验收：已知 2 个真实占位符错误能被抓出；无大量误报。

### Phase 3：候选生成

- 新增 `scripts/retrieve.py` + `scripts/generate.py`；先只处理 `new` 桶。
- 用 100 条历史键做盲测：隐藏 `zh_meme`，让模型生成，人工评分。
- 验收：格式通过率 100%；人工接受率 ≥ 70%；单键成本可核算。

### Phase 3.5：人机入口

- `scripts/run.py`：串阶段、默认 `--until review`、默认 `--resume`、`--max-cost`、`--explain`；缺失阶段返回退出码 6 并打印可用范围。
- `scripts/review.py`：`summary` / `list --queue` / `set` / `accept --family` / `reject` / `status` / `unaccept`；只处理 `review.csv`，不碰 `decisions.json`。
- 生成批次缓存：`cache/llm/<model>/<batch_key>.json`，批次键含 `version + family + keys + prompt_version + model`。
- 项目 skill `.dsh/skills/lang-update/`：只把人话翻译成上述命令，不承载业务逻辑。
- 验收：中断两次重跑 0 重复计费；批量接受幂等且可撤销；250 条新增里 `queue=A` ≤ 90。

### Phase 4：评审、回炉与应用

- `review.csv` + `scripts/finalize_review.py`；`scripts/apply.py` 只读 `decisions.json`。
- 新增 `scripts/parse_feedback.py`：自然语言反馈 → 结构化意图，结果必须人工确认。
- 新增 `scripts/rework.py`：术语修订/打回的影响面 + `rework-review.csv`。
- `decisions.json` 支持 per-key `sfc_value` / `sfw_value`；`apply` 写主文件 + 两个覆盖层。
- sfc/sfw 改为全量重建，而不是只看本次 pending。
- 验收：`apply` 幂等；重复执行不产生额外 diff；sfc/sfw 可复现；`exact_value` + `key_slug` 影响面 100% 覆盖。

### Phase 5：CI 与回归

- CI 增加：JSON 可解析、键集合、占位符、构建、per-key 覆盖一致性。
- 维护一组“黄金样例”（含 KEEP、MODIFY、REVIEW、格式陷阱、回炉）。
- 每次术语修订后重跑黄金样例和受影响族；验收：PR 上能自动拦截格式错误、键缺失、旧术语残留和覆盖冲突。

---

## 10. 风险清单

| 风险 | 表现 | 缓解 |
|---|---|---|
| 强行玩梗 | 每条都改，读起来累 | `KEEP` 优先；按族设默认；人可否决 |
| 官方译文照抄 | 新方块名直接抄 `方解石台阶`，破坏 `半砖` 体系 | 先查基名与同后缀历史；`calcite → 凯尔希` |
| 丢失占位符/信息 | 删除 `%s`、删掉整段说明 | 校验器 + 段落变更 flag；100% 人看 |
| 术语漂移 | `进步` / `进度` 混用；`姜丝` / `僵尸` 混用 | 术语表 + 同族检索 + 一致率指标 |
| 旧缓存污染 | 把 26.3 的 `state/pending.json` 当 26.4 输入 | 每次重建；旧缓存已在 `.gitignore` |
| 单条当规则 | 看到一个 `凯尔希` 就给所有 calcite 乱改 | 要求 `evidence_keys` + 计数；单条只能进 `REVIEW` |
| sfc/sfw 漏覆盖 | 主文件含敏感词，但 add.json 没跟上 | 全量重建 + 覆盖审计 |
| 模型幻觉键 | 输出不存在的 key 或证据键 | 校验键集合；证据键必须存在 |
| 未审先应用 | 直接 merge 模型输出 | `apply` 只读 `decisions.json`；`REVIEW` 阻断 |
| 版本漂移 | RC 与正式版不同 | 每次更新重跑；manifest 记录哈希 |
| `assetIndex` 滚动 | 旧版本 `zh_cn` 被抓取时已含新字符串，历史对比失真 | 记录 `assetIndex` id/sha1 + `zh_cn` sha1；base 快照落盘；没有快照就把 `changed_zh` 标 unknown |
| 自然语言反馈被误解 | 把“只改这一条”理解成“全局改名” | 解析结果必须人确认；`scope`/`needs_clarification` 明确列出 |
| 回炉影响面漏项 | 只 grep 旧词，漏掉语义相关但文本不含旧词的 key | `exact_value` + `key_slug` 硬覆盖；`neighbor`/`human_hint` 补充；人工可追加 |
| sfc/sfw 覆盖冲突 | 术语级映射与 per-key 覆盖不一致 | 明确优先级：per-key > term map > global filter；冲突报 ERROR |
| 真实人物/争议内容 | 主文件用了有法律/舆论风险的梗 | `real_person`/`deceased`/`controversial` 风险码；必须人工签核 + 对应覆盖层 |
| 回炉打转 | 改了又改，没有收敛 | revision `status` + 轮次上限；每轮必须减少未决项或记录原因 |

---

## 11. 一个版本的“完成”定义

- [ ] `manifest.json` 记录目标版本、基线 commit、`assetIndex` id/sha1、`en_us`/`zh_cn` 哈希、模型与提示词版本。
- [ ] `diff.json` 五类差异齐全；`new` 数量与 `zh_cn` / `zh_meme` 键差一致；`changed_zh` 有 pinned base 或明确标 `unknown`。
- [ ] 每个 `new` 键都有 `candidates` 与人工 `decision`。
- [ ] 所有 `REVIEW` 已裁决；没有 `pending`。
- [ ] `scripts/validate.py` 的 `ERROR` 为 0；`WARN` 已逐条解释。
- [ ] `zh_meme.json` 已按既有格式（4 空格、`sort_keys`、UTF-8 不转义）写回。
- [ ] `lang_sfc/add.json`、`lang_sfw/add.json` 已从全量 `zh_meme` 重建并审计。
- [ ] 如有回炉：`feedback` 已解析且 `confirmed_by_human=true`；`term_revisions` 状态为 `applied`。
- [ ] 如有回炉：`exact_value` + `key_slug` 影响面 100% 覆盖；`rework-review.csv` 无 `pending`。
- [ ] 如有回炉：人要求的 `sfc`/`sfw` 覆盖均已写入对应 `add.json`，且无旧术语残留。
- [ ] `node preset_build.js` 构建通过；至少一个预设包能加载。
- [ ] 抽样进游戏检查：方块名、字幕、进度、命令输出、好友/举报界面。
- [ ] `progress.json` 显示所有阶段 `done`；中断后重跑同一命令不重复计费。
- [ ] `review_summary.md` 已生成；`queue=A` ≤ 90 条且全部裁决完毕，无 `pending`。
- [ ] 批量接受的条目 `reviewer=bulk:<family>` 且可追溯；`queue=C` 抽检已在 `notes` 记录。
- [ ] `metrics.json` 记录成本、接受率、改写率、人工耗时。
- [ ] 风格手册与术语表已按本次新词更新（没有新词也要记录“无新增”）。
