# 语言更新工具 · 使用指南

这是给**资源包维护者**的工具，不是玩家安装包。它把一个 Minecraft Java 版的语言变化整理成可评审的梗体中文候选，校验后写回资源包。

你**不需要**安装 Minecraft 客户端或 Java。工具只下载 Mojang 的语言 JSON，不启动游戏。

> **最短路径**：装好第 2 节的依赖 → 照第 3 节跑三条命令 → 用第 4 节评审 → 第 5 节 apply。其余章节按需查。
>
> **AI 标记**：`LLM` = 可用/需要语言模型；`DSH` = 可选，由 agent 代跑/汇总/起草；`人工` = 必须人签字。**只有 `generate` 内置 LLM 调用**；其他“LLM 评审”都是把 `runs/<version>/` 产物交给 DSH/模型，不会自动改 `review.csv`。
>
> **模型代号**：`F` = `deepseek-v4.1-flash`（默认，便宜）；`P` = `deepseek-v4-pro`（术语/争议/重点条目）；`Q` = `qwen3.7-flash`（极低成本试跑，需端点提供）。DSH 的评审质量取决于**会话模型**，`LANG_UPDATE_MODEL` 只影响 `generate`。

**哪些步骤需要 AI（速览）**

| 步骤 | LLM | DSH | 人工 | 建议 LLM |
|---|---|---|---|---|
| 安装/自检 | 不需要 | 可代跑 | 看结果 | — |
| 差异 `--until diff` | 可选复核 | 可代跑 | 看异常 | `F` |
| 生成候选 | **必需**（AI 路径） | 可代跑 | 评审候选 | `F`，难族 `P` |
| 摘要 / 待决列表 | 可建议 | 可汇总 | **逐条裁决** | `P`（重点）/`F`（摘要） |
| 按族批量接受 | 可抽检 | 可代跑* | 点名该族 | `F` |
| 术语表 / 术语检查 | 可起草 | 可代跑 | **批准术语** | `P` |
| 校验 `validation.json` | 可解释 | 可汇总 | 修值/拒绝 | `F`/`P` |
| apply | 可复核 dry-run | 可代跑 dry-run | **确认写入** | `P` |
| audit | 可解释 | 可代跑 | 看冲突 | `F`/`P` |
| 构建 `--until ship` | 不需要 | 可代跑 | 确认依赖 | — |
| 术语回炉 | 可起草 | 可整理 | **批准** | `P` |

\* 必须用户明确说“接受某族”，DSH 才可执行 `accept`。LLM 列的“必需”仅指 `--provider openai`；`offline` / `heuristic` 不调用 LLM。

---

## 1. 运行环境

### 必需

| 项目 | 要求 |
|---|---|
| 操作系统 | Linux / macOS / WSL；Windows 原生也可用，命令里的 `python3` 换成 `py -3` 或 `python` |
| Python | **3.10 或更高**（开发环境为 3.14） |
| Python 包 | [`requests`](requirements.txt)（唯一第三方依赖） |
| 网络 | 首次抓取 Mojang 版本清单、`client.jar` 和语言资源；使用在线模型时还需能访问模型端点 |
| 仓库 | 完整的 `mcwzh-meme-resourcepack` 仓库（脚本要读写 `modules/` 下的语言文件） |
| 磁盘 | 几十 MB 起步；每个版本的官方语言缓存很小，`client.jar` 只在下载时过一遍内存 |

### 可选

| 项目 | 用途 |
|---|---|
| **DSH** | 用自然语言驱动同一批脚本，见第 7 节。**没有 DSH 完全不影响命令行流程。** |
| OpenAI 兼容端点 | 生成 AI 候选。没有模型也能跑，只是所有条目都会落人工评审。 |
| Node.js 18+、pnpm 10 | 只在最后构建资源包（`--until ship` / `node preset_build.js`）时需要。 |

> 总结：**Python 3.10+、requests、网络、仓库**四样是硬要求；DSH、模型、Node 都是可选的。

---

## 2. 安装

```bash
cd tools/lang_update

python3 -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate
python -m pip install -r requirements.txt
```

验证：

```bash
python -c "import requests; print(requests.__version__)"
python -m unittest discover -s tests
```

最后一条应显示 `Ran ... OK`（当前 86 项）。测试不联网，不需要模型。

> **LLM/DSH**：不需要 LLM；DSH 可代跑安装与自检。**Agent**：“装依赖并跑测试，失败就贴第一条错误。” **模型**：—。

以下命令都默认你已经 `cd tools/lang_update`。在其他目录执行时，请写完整路径，例如 `python3 tools/lang_update/scripts/run.py ...`。

---

## 3. 五分钟跑一遍

以 `26.4-rc-1` 为例：

```bash
# 1. 只抓取并看差异，不生成候选、不评审
python3 scripts/run.py 26.4-rc-1 --until diff  # DSH 可代跑；LLM 可选复核 diff

# 2. 跑到评审点（默认 --until review）
python3 scripts/run.py 26.4-rc-1  # 内置 LLM 生成；先看成本再执行

# 3. 看还剩多少、先看哪一族
python3 scripts/review.py summary  # DSH 可读；LLM 可排优先级

# 4. 网页里做决定：生成离线决策单，导出后再应用
python3 scripts/review.py sheet --open
python3 scripts/review.py decide --file ~/Downloads/sheet-decisions-26.4-rc-1.json
```

> **LLM/DSH**：第 1 条 LLM 可选、DSH 可代跑；第 2 条是唯一内置 LLM 的步骤；第 3 条 DSH 可读摘要、LLM 可给优先顺序，但都不能替人裁决；第 4 条的选择必须由人做出。**Agent**：“跑完前三条，把 diff 五类计数、pending 数和建议先看的 3 个族列出来；需要时生成决策单交给用户。” **模型**：`F`（生成/摘要）；异常多或要第二意见用 `P`。

第 1 次会联网下载；中断后重跑同一条命令即可，默认断点续跑。

你会看到类似：

```text
26.4-rc-1：250 条；pending 227；A 108 / B 119 / C 23
校验：ERROR 0 / WARN 0 / INFO 0
先看：narration（A 21，pending 53）、gui（A 12，pending 53）……
摘要：tools/lang_update/runs/26.4-rc-1/review_summary.md
```

数字只是示例，以你实际运行结果为准。产物都在 `runs/<version>/`，且已被 `.gitignore` 忽略。

不知道当前卡在哪：

```bash
python3 scripts/run.py 26.4-rc-1 --explain  # DSH 可代跑
```

想回滚到某个阶段之前（只支持 `generate` / `validate` / `review`，不会动主文件）：

```bash
python3 scripts/run.py 26.4-rc-1 --rollback-to generate          # dry-run，只列要删什么
python3 scripts/run.py 26.4-rc-1 --rollback-to generate --yes    # 执行
```

回滚会删除目标阶段及之后的产物（含对应的 `cache/llm` 缓存），把 `progress` 中的阶段移除；`prepare/diff/retrieve` 保留。

---

## 4. 评审：所有条目一视同仁

`review.py` 默认操作最近一次 `runs/*`；同时存在多个版本时加 `--run runs/<version>`。

**没有 A/B/C 门槛**：每个新键都先落成 `pending`，由你决定。`review.csv` 的 `queue` 列只保留作「提示」排序（A = 触发了警报，B = 没触发），不再决定谁能批量接受、谁会被自动接受。C 的抽样自动接受已移除。

> 旧 run 里已经自动接受的 C 不会自动迁移；要全量复核，对该 run 跑一次 `python3 scripts/review.py build runs/<version> --reset`（会丢弃该 run 已有裁决）。

| 提示 | 触发条件 | 界面 |
|---|---|---|
| **建议先看** | `REVIEW`/`SKIP`、风险/格式 flag、校验 WARN/ERROR、MODIFY 自评 `< 0.85` 或证据 `< 2` | 排在最前，显示原因 |
| **未触发提示** | 其余（全部 KEEP + 高自评 MODIFY） | 正常列出，不隐藏 |

> **`confidence` 是模型自报或启发式硬编码，未校准**；只用于排序和展示，不是“可以免检”的依据。本版本 B/未提示的 147 条 KEEP 里就有 42 条自评 `< 0.85`。

先看摘要和待决列表：

```bash
python3 scripts/review.py summary                 # DSH 可代读；LLM 可排优先级
python3 scripts/review.py list --pending-only     # 全部待决
python3 scripts/review.py list --pending-only --limit 5  # 先抽几条试审
```

一条记录长这样：

```text
[advancements] advancements.adventure.what_goes_around_comes_around.description
  status=REVIEW decision=pending confidence=0.30 flags=one_off
  en_us=Kill a Frostbite using an Ice Ball
  zh_cn=用冰球杀死冻尸
  proposed=—
```

- `en_us`：官方英文。
- `zh_cn`：官方简体中文，也是 KEEP 的基础。
- `proposed`：模型/模板候选；`—` 表示没有候选，需要你定。
- `flags` / `confidence`：提示原因；`confidence` 仅供参考。

> **LLM/DSH**：DSH 可解释 `flags/confidence`、给译法、查 `neighbors.jsonl`；最终值仍由人给。**Agent**：“对待决条目给建议和证据键，不要写回。” **模型**：`P`。

### 常用动作

```bash
# 采用官方译文（记 KEEP）
python3 scripts/review.py set --key <key> --value "<官方 zh_cn>" --notes "理由"  # 人工给值

# 采用自己的梗体译文（记 MODIFY）
python3 scripts/review.py set --key <key> --value "<你的译文>" --notes "理由"  # 值必须人给

# 拒绝：不写入主文件；理由写进 feedback
python3 scripts/review.py reject --key <key> --feedback "保留官方译名"

# 打回回炉（会阻塞 apply，需用 rework.py 处理）
python3 scripts/review.py rework --key <key> --feedback "术语要统一"

# 按族批量接受 KEEP（MODIFY 默认逐条；确认要批 MODIFY 加 --include-modify）
python3 scripts/review.py accept --family block  # 用户明确点名该族后，DSH 才可代跑

# 撤销该族所有批量接受；也可加 --since <ISO 时间> 只回滚某次
python3 scripts/review.py unaccept --family block
```

> **LLM/DSH**：`set/reject` 必须人给结论，DSH 只代写；`rework` 可由 LLM 起草；`accept` 必须用户明确点名该族。**Agent**：“只执行我明确给出的 set/reject/accept；执行后报改了哪些 key、护栏拦下哪些。” **模型**：`P`（起草/复核）；`F`（批量摘要）。

`accept --family` 默认只批 `KEEP`（沿用官方），因为 `MODIFY` 是创作，拒绝率高；确认要批 `MODIFY` 时显式加 `--include-modify`。护栏与队列无关：**不会**碰 `REVIEW`、`SKIP`、风险/格式 flag、证据不足、带 `term_revision_id`、带非空 `sfc`/`sfw`、以及已人工裁决的条目。重复执行是幂等的。

### 术语传播（跨族，不是按前缀）

`family`（`entity.` / `item.` / `subtitles.`）是命名空间桶，不是语义单位。改 `Frostbite` 真正相关的是 `item.minecraft.frostbite_spawn_egg`、`subtitles.entity.frostbite.*`、`advancements...description`（"Kill a Frostbite…"），它们跨族。

```bash
# 只读：按 key token / 英文词 / 值 / 同基名 / 后缀 / 邻居关系找相关键
python3 scripts/review.py related --key entity.minecraft.frostbite --limit 20

# 从 key 直接生成 term 修订：自动带出相关键，仍要人工 approve
python3 scripts/rework.py runs/26.4-rc-1 --create \
  --from-key entity.minecraft.frostbite --old 冻尸 --new <新译> --scope term
python3 scripts/rework.py runs/26.4-rc-1 --approve TR-... --by <name>
python3 scripts/rework.py runs/26.4-rc-1 --revision TR-...
```

- `--scope term` 沿关系图扩散，包含**尚未 apply 的新键**（用 review.csv 的候选值）；`--scope family` 仍可用，但只作为弱提示。
- 只生成 `rework-review.csv` 和影响面，不会自动改值；机械替换只在值真的含旧术语且格式安全时发生。
- 决策单导出的 `rework-*.json` 可用 `python3 scripts/rework.py runs/<version> --from-json <file>` 导入为 draft。
- 改单条仍然不会自动传播；传播是显式动作。

### 术语表（`glossary.json`）

术语表解决“AI 每条都自己发明译名”的问题。它是**唯一**可以把 `Packed Ice` 固定为
`商 品 冰` 的地方，存在 `tools/lang_update/glossary.json`（随仓库提交）：

```json
{
  "id": "packed-ice",
  "en_us": "Packed Ice",
  "zh_cn": "浮冰",
  "zh_meme": "商 品 冰",
  "sfw": null,
  "sfc": null,
  "notes": "全项目统一；复合词写成“商 品 冰…”（如 商 品 冰砖）",
  "severity": "error",
  "status": "approved"
}
```

- **匹配**：英文术语按整词、忽略大小写匹配 `en_us`；`aliases` 可补复数/别名。
  同时会匹配 `block.minecraft.packed_ice` 这类 key 形式。
- **三处生效**：
  1. `generate` 按批 cherry-pick 命中的 approved 条目塞进提示词；**术语表是硬约束**，
     命中后官方 `zh_cn` 译法也要换成 `zh_meme`，并因此判 `MODIFY`；
  2. `validate` / `apply` 把 approved 条目当校验约束：英文术语出现、译文却没有
     `zh_meme` → `GLOSSARY_TERM`（`severity: error` 会阻断 apply）；
  3. 评审网页可以倒查当前版本、一键替换，并把新术语导出成 **draft**。
- **severity**：`error`（默认）/ `warn` / `info`。批准一个术语就意味着它必须被使用；
  拿不准时用 `--severity warn`，或先留 `draft`。
- **sfw / sfc fallback**：覆盖层派生时把 `zh_meme` 换成对应变体；`sfc` 缺省时回退到
  `sfw`，`sfw` 缺省时保持 `zh_meme`（不替换）。`filters.json` 的通用替换仍在之后执行。
  注意：覆盖层只在本次重算的键上更新；新增术语不会自动回填所有旧覆盖层（旧键下次变更时生效）。
- **status**：`draft` 不进入提示词/校验；`approved` 生效；`deprecated` 保留备查。
- **术语变了要重跑生成**：`generate` 只对尚未生成的批次生效；已有 `candidates.jsonl`
  不会因为改术语表自动重算。需要重生成时先 `run.py <v> --rollback-to generate --yes`
  （会丢评审），同批缓存键含术语表哈希，重跑不会命中旧缓存。

```bash
python3 scripts/glossary.py list [--status draft] [--search 浮冰] [--json]
python3 scripts/glossary.py add --en-us "Packed Ice" --zh-cn 浮冰 --zh-meme "商 品 冰" \
  --notes "全项目统一" [--severity error] [--draft]
python3 scripts/glossary.py approve --id packed-ice --by <name>
python3 scripts/glossary.py set --id packed-ice --zh-meme "商 品 冰"
python3 scripts/glossary.py import --file ~/Downloads/sheet-decisions-26.4-rc-1.json
python3 scripts/glossary.py check --run runs/26.4-rc-1        # 检查评审值/候选
python3 scripts/glossary.py check --corpus                   # 检查整个 zh_meme.json
```

> **LLM/DSH**：DSH 可以起草术语、跑 `check`、解释违约；`approve` 是人对术语的签字，必须用户点头。
> 网页里新建的条目在 `decide` 时只会落 **draft**。**模型**：`P`（术语边界）。

### 用决策单网页（推荐给人用）

不想逐条敲 `set` 时，先生成离线决策单（单文件、无服务器，双击即可打开）：

```bash
python3 scripts/review.py sheet            # 写 runs/<version>/sheet.html
python3 scripts/review.py sheet --open     # 生成并用浏览器打开
```

- 左侧栏：族筛选、搜索、**查找替换**、全选/全不选、确认选中的行。
- 三个页签：**待决**（本版本新键）、**既有文本**（倒查）、**术语表**。
- 待决页列出**全部**待决条目；建议先看的排在最前，但不隐藏任何行；按建议预选（有候选选候选，否则官方）。
- **查找替换**：在译文里查找（如 `浮冰`；「查找」留空时直接用上方搜索词），替换成（如 `商 品 冰`）。匹配列表默认全选，可「全选匹配/全不选」；点「替换勾选的条目」只改值，**不会自动确认**；替换后的行带「替换·待确认」并自动勾选，点「确认选中的行」才算确认。术语违约的条目还有「套用术语」，一次把官方译法换成 `zh_meme`。
- **既有文本页**（倒查）：本 run 已裁决的行 + 主文件 `zh_meme.json` 全量 + sfc/sfw 覆盖层。可搜索、替换、改值、写备注；`确认` 后导出为 `corrections`。主文件里不在本次 diff 的键会由 `decide` 追加进 `review.csv`（`finalize`/`apply` 照常处理），已裁决的行则以「倒查修正」覆盖。覆盖层独有的键只读。
- **术语表页**：查看 approved 条目；从任意行「存为术语」或手填表单，加入「待导出草案」；导出后 `decide` 会写成 draft。条目上的「填入替换（当前版本）」会把官方译法填进查找、统一译法填进替换，回到待决页手动勾选确认。
- 筛选只影响浏览；导出默认全部待决 + 你改过的既有文本；勾选「只导出当前筛选」才按族/搜索收窄。
- 每行可写备注；备注写入 `notes`，选「拒绝」时写入 `feedback`，倒查修正也写 `notes`。
- 每行有「确认」/「撤销」：确认 = 已复核（即使沿用建议值），撤销 = 恢复建议值并清备注。页头「已确认」= 改过或点过确认的行数。
- `confidence` 显示为「模型自评（未校准）」，只作排序/参考，不是质量保证；「建议先看」的原因会翻译成中文。
- 每行可展开「相关键 N」：列出跨族相关键及关系；**勾选**决定是否写入 `rework-*.json` 草案（不勾选只是参考），填旧/新术语即可导出。
- 「回炉」条目只读，先用 `rework.py` 处理。
- 点「导出决策 JSON」会下载 `sheet-decisions-<version>.json`；这是**输入清单**，不是 `runs/<version>/decisions.json`。
- 页面不写任何文件；真正落盘仍在 `decide`。

导出后应用：

```bash
python3 scripts/review.py decide --file ~/Downloads/sheet-decisions-26.4-rc-1.json
# 先看会改什么、不写盘：
python3 scripts/review.py decide --file ~/Downloads/sheet-decisions-26.4-rc-1.json --dry-run
```

`decide` 应用的是**你明确做出的选择**，因此不套用批量护栏（护栏只属于 `accept --family`）：

- 接受任意 `pending` 条目；`set` 动作的备注写入 `notes`，`reject` 写入 `feedback`。
- `corrections` 用于倒查：可以覆盖已裁决的行（`decision=edited` + `notes` 记「倒查修正」），也可以给主文件里不在 diff 的键追加 review 行；只是改覆盖层时带上 `sfc_value` / `sfw_value`。
- `glossary` 是网页里新建的术语，`decide` 只写 **draft**（不批准），批准仍要 `glossary.py approve`。
- 决策单带生成时的快照；`review.csv` 变了会报 `STALE`，要求重新生成，不拿旧值覆盖。
- 同一份文件重复执行是幂等的（已应用会跳过）。
- 失败不静默：逐条列出 key + 原因（`STALE` / `KEY_MISSING` / `ALREADY_DECIDED` / `GLOSSARY_INVALID` …），成功的仍然落盘。

> 上次评审作废、想从头再来的话：先备份 `cp runs/<v>/review.csv runs/<v>/review.csv.bak`，再
> `python3 scripts/review.py build runs/<v> --reset`（会丢弃裁决，保留 candidates），
> 然后重跑 `validate.py --candidates` 和 `sheet`。

> **LLM/DSH**：`sheet` 只读生成，DSH 可代跑；`decide` 是人做出选择后的落盘动作，DSH 可代跑并回报失败条目，但**不能替人改选择**。**模型**：—。

### 校验结果

`validate` 在生成后自动跑，结果在 `validation.json`；ERROR 阻断 apply，WARN 需要解释。

```bash
python3 scripts/validate.py runs/26.4-rc-1 --candidates  # DSH 可代跑；LLM 可解释
```

> **LLM/DSH**：LLM 可解释 ERROR/WARN；DSH 可汇总受影响 key；人工决定改值/拒绝/回炉。**Agent**：“读 validation.json，按族列 ERROR/WARN 和第一条原因，不要 --force。” **模型**：`F`（摘要）；格式边界用 `P`。

### 能 apply 了吗

```bash
python3 scripts/review.py status  # DSH 可代跑；无需 LLM
```

- 输出 `可 apply：是` 且退出码 `0`：可以继续。
- 还有 `pending` / `rework`：退出码 `2`，先处理。
- 有校验 `ERROR`：退出码 `4`。全部裁决后 `status` 会**重新校验最终值**（含术语表约束），
  不再只信候选阶段的 `validation.json`；候选阶段的旧 ERROR 若已在评审中修正，会提示
  「已在评审中修正」。

> **LLM/DSH**：不需要 LLM；DSH 可代跑并回报 `0/2/4`。**Agent**：“跑 status，报 pending/rework/校验计数，不要改数据。” **模型**：—。

`status` 里的「建议先看」只是提示条数，不是剩余数；还剩多少看 `pending`：

```bash
python3 scripts/review.py list --pending-only  # 只读；DSH 可代跑
```

> 不要手写或手改 `review.csv`、`decisions.json`、`candidates.jsonl`、`zh_meme.json`。要改就用上面的命令，否则审计和幂等会失效。

---

## 5. 应用与构建

### 先预览，再写入

`apply.py` 默认是 **dry-run**：

```bash
python3 scripts/apply.py runs/26.4-rc-1  # DSH 可代跑；LLM 可复核报告
```

> **LLM/DSH**：dry-run 报告可让 LLM/DSH 复核；真正写入必须人工确认。**Agent**：“跑 dry-run，报主文件/覆盖层变化和异常键，不要加 --write。” **模型**：`P`。

确认报告没问题后（且已经 `pending=0`），两种写法效果相同：

```bash
python3 scripts/run.py 26.4-rc-1 --until apply  # 人工确认后；DSH 不得自动执行
# 或
python3 scripts/apply.py runs/26.4-rc-1 --write  # 同上
```

写入前建议先提交或至少确认工作树干净，方便回滚：

```bash
git status  # 人工确认工作树
```

`apply` 会先用 `glossary.json` 的 approved 条目校验最终值；违约的 `GLOSSARY_TERM` 会阻止写入（确需强写才用 `--force`）。它修改：

- `modules/meme_resourcepack/assets/minecraft/lang/zh_meme.json`
- `modules/lang_sfc/add.json`
- `modules/lang_sfw/add.json`

它是**合并**，不是整文件替换：只覆盖本次受影响的键，保留旧兼容键和已有的 curated/legacy 覆盖。写入后检查：

```bash
git diff --stat  # 人工看
python3 scripts/audit.py runs/26.4-rc-1  # DSH 可代跑；LLM 可解释
```

> **LLM/DSH**：LLM 可读 `audit-report.md` 找缺失/冲突；DSH 可代跑并解释。**Agent**：“跑 audit，列出 ERROR/WARN、缺失键和覆盖层冲突。” **模型**：`F`（摘要）/`P`（冲突复查）。

### 构建资源包（可选）

```bash
cd ../..              # 回到仓库根目录
pnpm install          # 不需要 LLM
node preset_build.js  # 不需要 LLM；DSH 需先确认依赖
```

或直接：

```bash
cd tools/lang_update
python3 scripts/run.py 26.4-rc-1 --until ship  # 人工确认后；DSH 可代跑构建
```

`--until ship` 会先 apply、audit，再运行 `node preset_build.js`。没装 `node_modules` 时会返回退出码 `6` 并提示 `pnpm install`。

> **LLM/DSH**：构建不需要 LLM；DSH 可在依赖就绪时代跑。**Agent**：“确认 node_modules 后构建，失败贴日志。” **模型**：—。

回滚：`git checkout -- modules/`（前提是提交过，或你接受丢弃本地改动）。

---

## 6. 接入模型（可选）

> **LLM/DSH**：这是唯一真正调用 LLM 的流水线步骤；DSH 可代跑，但先报成本。**Agent**：“先报预估成本和批次，再生成；失败批次列出来。” **模型**：`F` 默认；高风险族/质量不够用 `P`。

生成时每批会打印进度；失败会按指数退避重试（默认 3 次，`--retries` 或 `LANG_UPDATE_MAX_RETRIES` 可调）。重试耗尽才把该批落 `REVIEW` 并标 `model_batch_failed`，不会静默混进候选。

**结构化输出**：DeepSeek 的 Chat Completions `response_format` 只接受 `text` / `json_object`；`json_schema` 只在 Responses API 的 `text.format` 里支持。因此 DeepSeek 默认走 `POST /responses` + `text.format=json_schema`，遇到 400/404/422（不支持 schema）自动回退到 `/chat/completions` + `json_object`，并在后续批次记住该 fallback。其他 OpenAI 兼容端点先试 Chat Completions 的 `response_format.json_schema`，再回退 `json_object`。

没有模型时：

- `auto` 会进入 `offline`：每条都落 `REVIEW`，流程完整，但「建议先看」会很多；
- `--provider heuristic` 用确定性模板处理一部分 `block.*` 后缀，适合冒烟，不能替代模型。

配置 OpenAI 兼容端点（环境变量）：

```bash
export LANG_UPDATE_BASE_URL=https://api.example.com/v1
export LANG_UPDATE_API_KEY=...
export LANG_UPDATE_MODEL=deepseek-v4.1-flash  # 只影响 generate，不影响 DSH 会话模型
python3 scripts/run.py 26.4-rc-1 --provider auto  # 生成候选，仍需人工评审
```

或写 `tools/lang_update/config.local.json`（`*.local.json` 已被忽略，不会提交）：

```json
{
  "llm": {
    "provider": "openai",
    "base_url": "https://api.example.com/v1",
    "api_key": "只放本地",
    "model": "deepseek-v4.1-flash"
  }
}
```

成本相关：

```bash
python3 scripts/run.py 26.4-rc-1 --max-cost 1.00  # 生成阶段硬上限；DSH 可代跑
```

- `--max-cost` 是生成阶段硬上限，超了返回退出码 `5`。
- 同一批（同版本、同族、同 key 集合、同提示词、同模型）重跑会命中 `cache/llm`，不重复计费；`--no-cache` 可强制重算。
- 内置单价表只是估算，实际以服务商账单为准。
- **API key 不要写进仓库、不要贴进 issue/日志。** `config.local.json` 已在忽略列表里。

建议模型：

| 任务 | 建议 |
|---|---|
| 批量候选、摘要、分诊 | `F`（`deepseek-v4.1-flash`） |
| 重点条目第二意见、术语、争议、apply 复核 | `P`（`deepseek-v4.1-pro`） |
| 极低成本冒烟 | `Q`（`qwen3.7-flash`，需端点提供） |

这些是建议，按你的端点实际可用的模型名替换；`F/P/Q` 只是本文的代号。`LANG_UPDATE_MODEL` 只控制 `generate`。DSH 读报告、给建议用的是**会话模型**，两者可以不同；做重点条目复核时建议把 DSH 会话切到 `P`。

模型输出只是候选，仍会经过确定性校验和人工评审；不要把它当最终译文。

---

## 7. 用 DSH 对话（可选）

如果本机装了 DSH（DeepSeek Harness），并在本仓库目录打开会话，可以直接说：

- “把 26.4-rc-1 跑到评审点”
- “先给我看 block 族还剩什么”
- “block 的待决条目全接受”
- “这条改成‘凯尔希半砖’，理由写新后缀”
- “现在能 apply 吗”

> **DSH 评审边界**：可读 `diff` / `summary` / `validation` / `apply-report` / `audit-report` 并给意见；可代跑只读命令，用户明确点名后可跑护栏内的 `accept`；不可替人裁决待决条目、不可未经同意 apply、不可手改 CSV/JSON。**全局 Agent**：“先读 README 的 AI 批注，按第 3–5 节执行；任何写盘、apply、批量接受前先问我。” **模型**：`P`（评审）；`F`（跑命令/摘要）。

项目 skill 在 `.dsh/skills/lang-update/SKILL.md`，它调用的是同一批脚本，不手写 CSV/JSON。没有 DSH 就按本文命令做，功能完全一样。

---

## 8. 版本、基线与 `changed_zh`

- 版本号必须是 Mojang 清单里的**精确 ID**（如 `26.4-rc-1`）。不要用 `latest`；不存在时会返回 `3` 并列出相近版本。
- 基线默认取目标版本之前最近的 release，也可 `--base 26.3` 指定。
- `changed_zh` 表示“官方中文自身发生了变化”。它需要**事先归档**的 `data/<base>/zh_cn.json` 才能判定；仓库默认没有这个历史快照，所以会显示 `unknown`。
- `unknown` 是诚实标记，不是 `0`，也不影响流程。不要拿当前下载的旧版本文件冒充历史快照。

---

## 9. 常见问题

> **LLM/DSH**：DSH 可读退出码和报告做诊断；LLM 可解释校验错误；都不应自动 `--force`。**Agent**：“根据退出码和报告给两个下一步，不要改数据。” **模型**：`F`。

| 现象 | 原因 / 处理 |
|---|---|
| `ModuleNotFoundError: requests` | 没激活 venv 或没装依赖；`python -m pip install -r requirements.txt` |
| `VERSION_NOT_FOUND`（退出码 3） | 版本号不在 Mojang 清单；看提示里的相近版本，换精确 ID |
| `PENDING_REVIEW`（退出码 2） | 还有 `pending`/`rework`；`review.py status`，再逐条处理 |
| `VALIDATION_ERROR`（退出码 4） | 有 ERROR；看 `validation.json` 第一条。不要习惯性 `--force` |
| `BUDGET_EXCEEDED`（退出码 5） | 超过 `--max-cost`；调大预算，或先 `--until diff` |
| `STAGE_NOT_IMPLEMENTED`（退出码 6） | 构建依赖缺失，通常是没 `pnpm install`；或停在 `--until apply` |
| `NO_BASE_SNAPSHOT`（退出码 7） | 用了 `--require-base` 但没有归档基线中文；去掉该参数，或接受 `unknown` |
| 全是 `REVIEW`，没有候选 | 没配置模型；见第 6 节。这是正常降级，不是失败 |
| `GLOSSARY_TERM` 阻断 apply | 译文没用术语表的 `zh_meme`；在 sheet 里「套用术语」或改值，或调整该条 severity |
| AI 又把 `Packed Ice` 译成「浮冰」 | 确认 `glossary.json` 有 approved 的 `packed-ice`；重跑 `validate.py --candidates`，sheet 里用「套用术语」 |
| `apply` 被拒绝 | 还有 pending/rework，或有校验 ERROR；先 `review.py status` |
| 重跑会重复花钱吗 | 不会。同批命中 `cache/llm`；要强制重算才用 `--no-cache` |

退出码固定为：`0` 成功、`1` 一般错误、`2` 待评审、`3` 版本不存在、`4` 校验失败、`5` 超预算、`6` 阶段/依赖未就绪、`7` 缺基线快照。

---

## 10. 产物与命令速查

每次运行都落在 `runs/<version>/`：

| 文件 | 内容 |
|---|---|
| `manifest.json` | 版本、基线、输入哈希、差异计数 |
| `diff.json` | 五类差异（new / changed_zh / changed_en / removed / en_only） |
| `neighbors.jsonl` | 每条新键的证据邻居 |
| `candidates.jsonl` | 候选及理由 |
| `validation.json` | 校验结果 |
| `review.csv` | 评审表（用 `review.py` 操作） |
| `review_summary.md` | 分族摘要 |
| `sheet.html` | 离线评审决策单（待决 + 既有文本 + 术语表；`decide --file` 的输入来源） |
| `term_revisions.json` | 术语修订台账（draft / approved / applied） |
| `affected.json` | 术语修订影响面（含关系/覆盖） |
| `rework-review.csv` | 回炉复核表（人工过一遍后 `finalize_review.py --rework`） |
| `decisions.json` | 最终裁决 |
| `apply-report.md` | 写入了什么、保留了什么 |
| `audit-report.md` | 键覆盖、格式、幂等审计 |

项目术语表不在 `runs/` 下，而是随仓库提交的 `tools/lang_update/glossary.json`；approved
条目进入 generate 提示词和校验，draft 等人工批准。

> **LLM/DSH**：最值得给 LLM 看的是 `diff.json`、`validation.json`、`apply-report.md`、`audit-report.md`；DSH 可汇总，不写回。**Agent**：“读这四份，列高风险键、缺失项和前后不一致。” **模型**：`P`（审计）；`F`（摘要）。

命令速查：

```bash
python3 scripts/run.py <version> --until diff    # 抓取 + 差异；DSH 可代跑
python3 scripts/run.py <version> --dry-run       # 只打印计划；无 AI
python3 scripts/run.py <version>                 # 到评审点；内置 LLM 生成
python3 scripts/run.py <version> --explain       # 我在哪；DSH 可代跑
python3 scripts/review.py summary                # 分族摘要；DSH/LLM 可读
python3 scripts/review.py list --pending-only    # 全部待决；LLM 只建议
python3 scripts/review.py set|reject|accept      # 裁决；set/reject 人工，accept 需点名
python3 scripts/review.py sheet [--open]         # 决策单（待决 + 既有文本 + 术语表）
python3 scripts/review.py decide --file <json>   # 应用决策单；可先加 --dry-run
python3 scripts/review.py related --key <k>      # 相关键（跨族，只读）
python3 scripts/glossary.py list                # 术语表（只读）
python3 scripts/glossary.py add|approve|set      # 维护术语（批准需人工）
python3 scripts/glossary.py check --run runs/<v> # 按术语表检查评审值
python3 scripts/glossary.py check --corpus       # 按术语表检查主文件
python3 scripts/rework.py runs/<v> --create --from-key <k> --old <旧> --new <新> --scope term
python3 scripts/rework.py runs/<v> --from-json <json>  # 导入决策单里的术语草案
python3 scripts/review.py status                  # 能否 apply；DSH 可代跑
python3 scripts/run.py <version> --until apply   # 写主文件；人工确认
python3 scripts/audit.py runs/<version>          # 审计；DSH 可代跑
python3 scripts/run.py <version> --until ship    # apply + 构建；无 LLM
```

所有阶段都可重复执行；写盘是原子的，中断不会留下半个 JSON。