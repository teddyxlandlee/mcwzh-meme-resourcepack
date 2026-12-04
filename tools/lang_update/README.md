# 语言更新工具 · 使用指南

这是给**资源包维护者**的工具，不是玩家安装包。它把一个 Minecraft Java 版的语言变化整理成可评审的梗体中文候选，校验后写回资源包。

你**不需要**安装 Minecraft 客户端或 Java。工具只下载 Mojang 的语言 JSON，不启动游戏。

> **最短路径**：装好第 2 节的依赖 → 照第 3 节跑三条命令 → 用第 4 节评审 → 第 5 节 apply。其余章节按需查。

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

最后一条应显示 `Ran ... OK`（当前 31 项）。测试不联网，不需要模型。

以下命令都默认你已经 `cd tools/lang_update`。在其他目录执行时，请写完整路径，例如 `python3 tools/lang_update/scripts/run.py ...`。

---

## 3. 五分钟跑一遍

以 `26.4-rc-1` 为例：

```bash
# 1. 只抓取并看差异，不生成候选、不评审
python3 scripts/run.py 26.4-rc-1 --until diff

# 2. 跑到评审点（默认 --until review）
python3 scripts/run.py 26.4-rc-1

# 3. 看还剩多少、先看哪一族
python3 scripts/review.py summary
```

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
python3 scripts/run.py 26.4-rc-1 --explain
```

---

## 4. 评审：只处理该处理的

`review.py` 默认操作最近一次 `runs/*`；同时存在多个版本时，给命令加 `--run runs/<version>`。它把条目分成三个队列：

| 队列 | 是什么 | 怎么处理 |
|---|---|---|
| **A** | 必须逐条看：`REVIEW`、带风险标记、低置信、证据不足、带 `sfc`/`sfw` 覆盖等 | 用 `set` / `reject` 逐条决定 |
| **B** | 高置信、无风险、校验通过的 `MODIFY`，以及全部 `KEEP` | 按族批量接受，或抽查 |
| **C** | 每族按比例自动抽检的已接受条目 | 已自动接受；发现问题再改 |

先看摘要和 A 队列：

```bash
python3 scripts/review.py summary
python3 scripts/review.py list --queue A
python3 scripts/review.py list --queue A --limit 5
```

一条记录长这样：

```text
[advancements/A] advancements.adventure.what_goes_around_comes_around.description
  status=REVIEW decision=pending confidence=0.30 flags=one_off
  en_us=Kill a Frostbite using an Ice Ball
  zh_cn=用冰球杀死冻尸
  proposed=—
```

- `en_us`：官方英文。
- `zh_cn`：官方简体中文，也是 KEEP 的基础。
- `proposed`：模型/模板候选；`—` 表示没有候选，需要你定。
- `flags` / `confidence`：为什么它被放进 A。

### 常用动作

```bash
# 采用官方译文（记 KEEP）
python3 scripts/review.py set --key <key> --value "<官方 zh_cn>"

# 采用自己的梗体译文（记 MODIFY）
python3 scripts/review.py set --key <key> --value "<你的译文>" --notes "理由"

# 拒绝：不写入主文件
python3 scripts/review.py reject --key <key> --feedback "保留官方译名"

# 打回回炉（会阻塞 apply，需用 rework.py 处理）
python3 scripts/review.py rework --key <key> --feedback "术语要统一"

# 接受某族全部 B 队列条目
python3 scripts/review.py accept --family block

# 撤销该族所有批量接受；也可加 --since <ISO 时间> 只回滚某次
python3 scripts/review.py unaccept --family block
```

`accept --family` 有护栏：**不会**碰 `REVIEW`、`SKIP`、风险标记、低置信、证据不足、带 `term_revision_id`、带非空 `sfc`/`sfw`、以及已人工裁决的条目。重复执行是幂等的。

### 能 apply 了吗

```bash
python3 scripts/review.py status
```

- 输出 `可 apply：是` 且退出码 `0`：可以继续。
- 还有 `pending` / `rework`：退出码 `2`，先处理。
- 有校验 `ERROR`：退出码 `4`，先看 `runs/<version>/validation.json`。

`status` 里的 `queue A` 是该队列的**总条数**，不是剩余数；还剩多少看 `pending`。只看未处理的 A 队列：

```bash
python3 scripts/review.py list --queue A --pending-only
```

> 不要手写或手改 `review.csv`、`decisions.json`、`candidates.jsonl`、`zh_meme.json`。要改就用上面的命令，否则审计和幂等会失效。

---

## 5. 应用与构建

### 先预览，再写入

`apply.py` 默认是 **dry-run**：

```bash
python3 scripts/apply.py runs/26.4-rc-1
```

确认报告没问题后（且已经 `pending=0`），两种写法效果相同：

```bash
python3 scripts/run.py 26.4-rc-1 --until apply
# 或
python3 scripts/apply.py runs/26.4-rc-1 --write
```

写入前建议先提交或至少确认工作树干净，方便回滚：

```bash
git status
```

`apply` 会修改：

- `modules/meme_resourcepack/assets/minecraft/lang/zh_meme.json`
- `modules/lang_sfc/add.json`
- `modules/lang_sfw/add.json`

它是**合并**，不是整文件替换：只覆盖本次受影响的键，保留旧兼容键和已有的 curated/legacy 覆盖。写入后检查：

```bash
git diff --stat
python3 scripts/audit.py runs/26.4-rc-1
```

### 构建资源包（可选）

```bash
cd ../..              # 回到仓库根目录
pnpm install
node preset_build.js
```

或直接：

```bash
cd tools/lang_update
python3 scripts/run.py 26.4-rc-1 --until ship
```

`--until ship` 会先 apply、audit，再运行 `node preset_build.js`。没装 `node_modules` 时会返回退出码 `6` 并提示 `pnpm install`。

回滚：`git checkout -- modules/`（前提是提交过，或你接受丢弃本地改动）。

---

## 6. 接入模型（可选）

没有模型时：

- `auto` 会进入 `offline`：每条都落 `REVIEW`，流程完整，但 A 队列会很多；
- `--provider heuristic` 用确定性模板处理一部分 `block.*` 后缀，适合冒烟，不能替代模型。

配置 OpenAI 兼容端点（环境变量）：

```bash
export LANG_UPDATE_BASE_URL=https://api.example.com/v1
export LANG_UPDATE_API_KEY=...
export LANG_UPDATE_MODEL=deepseek-v4.1-flash
python3 scripts/run.py 26.4-rc-1 --provider auto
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
python3 scripts/run.py 26.4-rc-1 --max-cost 1.00
```

- `--max-cost` 是生成阶段硬上限，超了返回退出码 `5`。
- 同一批（同版本、同族、同 key 集合、同提示词、同模型）重跑会命中 `cache/llm`，不重复计费；`--no-cache` 可强制重算。
- 内置单价表只是估算，实际以服务商账单为准。
- **API key 不要写进仓库、不要贴进 issue/日志。** `config.local.json` 已在忽略列表里。

模型输出只是候选，仍会经过确定性校验和人工评审；不要把它当最终译文。

---

## 7. 用 DSH 对话（可选）

如果本机装了 DSH（DeepSeek Harness），并在本仓库目录打开会话，可以直接说：

- “把 26.4-rc-1 跑到评审点”
- “先给我看 block 族还剩什么”
- “block 的 B 队列全接受”
- “这条改成‘凯尔希半砖’，理由写新后缀”
- “现在能 apply 吗”

项目 skill 在 `.dsh/skills/lang-update/SKILL.md`，它调用的是同一批脚本，不手写 CSV/JSON。没有 DSH 就按本文命令做，功能完全一样。

---

## 8. 版本、基线与 `changed_zh`

- 版本号必须是 Mojang 清单里的**精确 ID**（如 `26.4-rc-1`）。不要用 `latest`；不存在时会返回 `3` 并列出相近版本。
- 基线默认取目标版本之前最近的 release，也可 `--base 26.3` 指定。
- `changed_zh` 表示“官方中文自身发生了变化”。它需要**事先归档**的 `data/<base>/zh_cn.json` 才能判定；仓库默认没有这个历史快照，所以会显示 `unknown`。
- `unknown` 是诚实标记，不是 `0`，也不影响流程。不要拿当前下载的旧版本文件冒充历史快照。

---

## 9. 常见问题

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
| `decisions.json` | 最终裁决 |
| `apply-report.md` | 写入了什么、保留了什么 |
| `audit-report.md` | 键覆盖、格式、幂等审计 |

命令速查：

```bash
python3 scripts/run.py <version> --until diff    # 抓取 + 差异
python3 scripts/run.py <version> --dry-run       # 只打印计划，不写盘
python3 scripts/run.py <version>                 # 到评审点
python3 scripts/run.py <version> --explain       # 我在哪、下一步
python3 scripts/review.py summary                # 分族摘要
python3 scripts/review.py list --queue A         # 必须逐条
python3 scripts/review.py set|reject|accept      # 裁决
python3 scripts/review.py status                  # 能否 apply
python3 scripts/run.py <version> --until apply   # 落 decisions + 写主文件
python3 scripts/audit.py runs/<version>          # 审计
python3 scripts/run.py <version> --until ship    # apply + 构建
```

所有阶段都可重复执行；写盘是原子的，中断不会留下半个 JSON。