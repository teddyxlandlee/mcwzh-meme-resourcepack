# LLM 辅助、人工把关的梗体中文更新框架

> 适用范围：`modules/meme_resourcepack`、`modules/lang_sfw`、`modules/lang_sfc`
> 工具目录：`tools/lang_update`
> 版本：v1 设计稿，2026-12-04
> 试跑对象：Minecraft 26.3 → 26.4-rc-1（只读，未改动数据）

配套文档：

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
| `new`：目标 `zh_cn` 有、`zh_meme` 没有 | **250** | 本次要处理；**不等于 26.4 新内容**，见下方说明 |
| `changed_zh`：两边都有、官方中文变了 | **0** | 本次没有官方译文变更 |
| `changed_en`：两边都有、英文原文变了 | **312** | 绝大多数是大小写、引号、冠词、标点等修饰性变化；中文未变，通常不需要重译 |
| `removed`：`zh_meme` 有、目标 `zh_cn` 没有 | **101** | 历史上一直保留的兼容键；**不要自动删除** |
| `en_only`：目标 `en_us` 有、`zh_cn` 没有 | **2** | `potion.potency.0`、`selectWorld.gameMode.spectator.line2`，值为空；跳过 |

> 注意：这是 `26.4-rc-1` 快照。正式版可能再变；每次换版本都要重跑，不要复用本次数字。
>
> **重要口径**：`new` 只表示“相对 `zh_meme` 缺失”，不等于“目标版本新内容”。26.4-rc-1 的 250 条**全部已在 26.3 的 `zh_cn` 中存在**（两个版本的 `zh_cn` 文件哈希相同，都是 `a89aca01…`），但 26.3 的 `en_us` 里没有这些键（26.3：`en_us` 8559 / `zh_cn` 8803）。它们属于“中文先行、英文未跟上”，被类似 `scripts/filter_enus_nonexist.py` 的逻辑挡掉了；26.4 的 `en_us` 补齐到 8805 后才变成可处理。
>
> 因此：
> - 不要把这 250 条当成 26.4 的新世界观内容来重新设定术语；
> - 风格基线仍是 26.3 的 `zh_cn` 与既有 `zh_meme`；
> - `diff.json` 应记录 `origin`：`translation_ahead`（中文先行）或 `missed`（英文已有但上次漏掉），便于统计和复盘。

### 2.2 现有语料的规模

`data/26.3/` 的 CSV 覆盖 8553 个键：

- `memified.csv`：6018 条，`zh_cn != zh_meme`。
- `kept.csv`：2535 条，`zh_meme == zh_cn`。
- 另有 101 条 `zh_meme` 键在目标 `zh_cn` 中不存在（兼容保留）。

整体改写率约 **70.4%**。这个数字只能说明“项目整体偏向改写”，**不能当作新版本的 KPI**；不同键族的差异极大（详见风格手册的决策矩阵）。

---

## 3. 目标流水线

```
┌──────────────────────────────────────────────────────────────────┐
│ 0. 冻结输入                                                       │
│    target version / base commit / en_us & zh_cn hashes           │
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

> 以下脚本**尚未实现**，是下一阶段的目标接口；当前仍可用 `scripts/gen_diff.py` / `scripts/apply_patch.py` 过渡。所有命令都应在 `tools/lang_update` 下执行。

```bash
# 1) 冻结输入并构建语料
python scripts/prepare.py 26.4-rc-1

# 2) 计算差异 + 检索证据
python scripts/diff.py runs/26.4-rc-1
python scripts/retrieve.py runs/26.4-rc-1

# 3) 生成候选（可分批、可断点续跑）
python scripts/generate.py runs/26.4-rc-1 --model deepseek-v4.1-flash

# 4) 校验
python scripts/validate.py runs/26.4-rc-1

# 5) 人工编辑 runs/26.4-rc-1/review.csv 后，落 decisions
python scripts/finalize_review.py runs/26.4-rc-1

# 6) 应用并重建 sfc/sfw
python scripts/apply.py runs/26.4-rc-1 --write

# 7) 审计与报告
python scripts/audit.py runs/26.4-rc-1
```

---

## 4. 数据契约

### 4.1 目录布局

```
tools/lang_update/
  README.md
  requirements.txt
  docs/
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
    # 以下为目标接口（尚未实现）
    prepare.py
    diff.py
    retrieve.py
    generate.py
    validate.py
    finalize_review.py
    apply.py
    audit.py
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
      diff.json              # 五类差异
      neighbors.jsonl        # 每个新键的历史证据
      candidates.jsonl       # LLM 候选
      validation.json        # 确定性校验结果
      review.csv             # 人工评审表（可编辑）
      decisions.json         # 最终决策（apply 的唯一输入）
      apply-report.md        # 变更摘要、冲突、sfc/sfw 增量
      metrics.json           # 成本、通过率、人工耗时
  cache/
    vanilla/
      26.4-rc-1/
        en_us.json
        zh_cn.json
        meta.json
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
    "client_sha1": "..."
  },
  "counts": {
    "new": 250,
    "changed_zh": 0,
    "changed_en": 312,
    "removed": 101,
    "en_only": 2
  },
  "models": [
    {"role": "generate", "id": "deepseek-v4.1-flash", "route": "tokenplus/deepseek/deepseek-v4.1-flash-1017"},
    {"role": "adjudicate", "id": "qwen3.5-122b-a10b", "route": "optional"}
  ],
  "prompt_version": "meme-v1.0",
  "tool_versions": {"make_table": "current", "diff": "draft"}
}
```

### 4.3 `diff.json`

```json
{
  "schema": 1,
  "target": "26.4-rc-1",
  "new": [
    {
      "key": "block.minecraft.calcite_slab",
      "en_us": "Calcite Slab",
      "zh_cn": "方解石台阶",
      "en_in_base": false,
      "origin": "translation_ahead",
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
- `en_in_base`：基线版本的 `en_us` 是否已有该键。`false` 表示“中文先行”。
- `origin`：`translation_ahead`（中文先行、英文后补）、`missed`（英文已有但上次漏掉）、`new`（目标版本才出现）。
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
  "prompt_version": "meme-v1.0"
}
```

- `status`：`KEEP | MODIFY | REVIEW | SKIP`。
- `KEEP` 时 `zh_meme` 必须等于 `zh_cn`。
- `REVIEW` 时 `zh_meme` 可以为 `null`，但必须写 `rationale` 与需要人判断的点。
- `evidence_keys` 必须真实存在于 `zh_meme.json`，校验阶段会检查。
- `confidence` 只是排序信号，不用于自动通过。

### 4.5 `review.csv`

列固定，人只改 `decision`、`final_zh_meme`、`reviewer`、`notes`：

```csv
key,family,en_us,zh_cn,proposed,status,decision,final_zh_meme,confidence,flags,reviewer,notes
block.minecraft.calcite_slab,block,Calcite Slab,方解石台阶,凯尔希半砖,MODIFY,accepted,凯尔希半砖,0.92,,,
entity.minecraft.frostbite,entity,Frostbite,冻尸,,REVIEW,pending,,0.4,"entity_name,one_off",,
```

约定：

- `decision`：`accepted | edited | rejected | pending`。
- `final_zh_meme`：`accepted` 时可留空（取 `proposed`）；`edited` 时必填；`rejected` 时留空并回退到 `zh_cn`。
- `REVIEW` 未裁决前不得进入 `decisions.json`。
- 不覆盖旧译文：如果键已存在且值不同，`notes` 必须写明“为什么改”。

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
      "decision": "accepted"
    },
    "entity.minecraft.frostbite": {
      "value": "冻尸",
      "source": "KEEP",
      "decision": "accepted"
    }
  }
}
```

`KEEP` 也必须进入 `decisions.json`：`zh_meme.json` 是完整语言文件，不是“仅改写条目”。

> `apply` 是 merge，不是 replace：`decisions.json` 覆盖目标 `zh_cn` 的键；`zh_meme` 中不在目标 `zh_cn` 的 101 条兼容键默认保留。只有显式 `drop` 才删除。
>
> sfc/sfw 的“全量重建”指重新计算 active 映射；`add.json` 中不在主文件的旧兼容键默认保留，除非显式清理。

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

`pending → accepted / edited / rejected`。只有 `accepted` 与 `edited` 能进入 `decisions.json`。

### 5.3 理由码

建议在 `flags` 中使用稳定字符串，便于统计：

- `new_key`、`changed_source`、`removed_key`、`en_only`
- `family_template`、`lexicon_hit`、`one_off`
- `placeholder_risk`、`multiline`、`format_code`
- `entity_name`、`proper_noun`、`legal_text`
- `nsfw_risk`、`needs_sfc`、`needs_sfw`
- `conflict_with_existing`、`official_is_pun`

---

## 6. 人工闸门

| 闸门 | 时机 | 人要看什么 | 不通过会怎样 |
|---|---|---|---|
| G1 分诊 | 候选生成前/后 | 所有 `REVIEW`；按族抽 10% 的 `KEEP` | 该键不进入生成或留在 REVIEW |
| G2 候选 | 候选生成后 | 所有 `MODIFY` 的最终值、理由、证据键 | 改为 `KEEP` 或重写 |
| G3 应用 | `apply` 前 | `git diff`、校验报告、sfc/sfw 增量 | 回退本次 `apply` |
| G4 发布 | 构建后 | 键集合、构建成功、抽样进游戏、sfc/sfw 开关 | 不发版 |

建议的抽检比例（不是硬性规定）：

- `block` / `item` / `subtitles`：`MODIFY` 全看；`KEEP` 抽 10%。
- `mco` / `options` / `commands` / `narration`：`KEEP` 抽 20%，重点看是否误删信息。
- 任何含 `%`、`§`、换行的条目：100% 看校验报告。

---

## 7. 质量指标

| 指标 | 目标 | 说明 |
|---|---|---|
| 键覆盖 | 100% | 目标 `zh_cn` 的每个键都在 `decisions.json` 中有处置 |
| 格式通过率 | 100% | 占位符、`§`、`%%`、换行；见 VALIDATION.md |
| 术语一致率 | ≥ 95% | 同族后缀、颜色、木材、生物名与历史一致 |
| 人工接受率 | 记录，不设硬指标 | `accepted+edited / proposed MODIFY`，用于评估模型 |
| 人工改写率 | 记录 | `edited / reviewed`，高说明候选需要更强约束 |
| REVIEW 率 | 记录 | 过高说明检索/提示词不足；过低可能过度自信 |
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
| 人工评审 | DSH Web GUI + `review.csv` | 人看证据、改最终值、留理由 |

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

---

## 9. 迁移路径

不要一次性重写整条工具链；按阶段替换，保持老命令可用。

### Phase 0：文档与试跑（本轮）

- 写入 `docs/` 的框架、风格、模型、校验、提示词、runbook。
- 只读试跑 26.4-rc-1，确认差异口径。
- 验收：文档中的数字可复现；不修改数据文件。

### Phase 1：只读差异器

- 新增 `scripts/diff.py`：输出五类差异；缓存 vanilla；不写 `zh_meme`。
- `scripts/gen_diff.py` 保留，内部改为调用 `scripts/diff.py` 的 `new` 桶。
- 验收：26.4-rc-1 得到 250 / 0 / 312 / 101 / 2；重复执行结果一致。

### Phase 2：校验器

- 新增 `scripts/validate.py`：键集合、占位符、`§`、换行、长度、术语。
- 对 26.3 现有语料跑一遍，允许已知例外（见 VALIDATION.md）。
- 验收：已知 2 个真实占位符错误能被抓出；无大量误报。

### Phase 3：候选生成

- 新增 `scripts/retrieve.py` + `scripts/generate.py`；先只处理 `new` 桶。
- 用 100 条历史键做盲测：隐藏 `zh_meme`，让模型生成，人工评分。
- 验收：格式通过率 100%；人工接受率 ≥ 70%；单键成本可核算。

### Phase 4：评审与应用

- `review.csv` + `scripts/finalize_review.py`；`scripts/apply.py` 只读 `decisions.json`。
- sfc/sfw 改为全量重建，而不是只看本次 pending。
- 验收：`apply` 幂等；重复执行不产生额外 diff；sfc/sfw 可复现。

### Phase 5：CI 与回归

- CI 增加：JSON 可解析、键集合、占位符、构建。
- 维护一组“黄金样例”（含 KEEP、MODIFY、REVIEW、格式陷阱）。
- 验收：PR 上能自动拦截格式错误和键缺失。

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

---

## 11. 一个版本的“完成”定义

- [ ] `manifest.json` 记录目标版本、基线 commit、语言文件哈希、模型与提示词版本。
- [ ] `diff.json` 五类差异齐全；`new` 数量与 `zh_cn` / `zh_meme` 键差一致。
- [ ] 每个 `new` 键都有 `candidates` 与人工 `decision`。
- [ ] 所有 `REVIEW` 已裁决；没有 `pending`。
- [ ] `scripts/validate.py` 的 `ERROR` 为 0；`WARN` 已逐条解释。
- [ ] `zh_meme.json` 已按既有格式（4 空格、`sort_keys`、UTF-8 不转义）写回。
- [ ] `lang_sfc/add.json`、`lang_sfw/add.json` 已从全量 `zh_meme` 重建并审计。
- [ ] `node preset_build.js` 构建通过；至少一个预设包能加载。
- [ ] 抽样进游戏检查：方块名、字幕、进度、命令输出、好友/举报界面。
- [ ] `metrics.json` 记录成本、接受率、改写率、人工耗时。
- [ ] 风格手册与术语表已按本次新词更新（没有新词也要记录“无新增”）。
