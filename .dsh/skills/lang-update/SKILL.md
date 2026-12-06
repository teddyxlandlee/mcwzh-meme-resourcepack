---
name: lang-update
description: 驱动 mcwzh-meme-resourcepack 的语言更新流水线（tools/lang_update）：跑一键命令、看分族评审摘要、按 key 落决定、按族批量接受。用于用户提出“更新某 Minecraft 版本的语言文件 / 评审梗体翻译候选 / 修 zh_meme 术语一致性”这类请求时。
whenToUse: 用户提到 lang_update、更新语言文件、目标版本（如 26.4-rc-1）、评审候选、批量接受、术语一致性大检查时。
---

# lang-update：用对话驱动语言更新

## 先读

`tools/lang_update/README.md` —— 面向使用者的完整指南：环境、一键命令、统一待决、提示、apply、模型配置、错误码。需要实现细节时读 `scripts/common.py` / `scripts/generate.py` 的 docstring。

运行前确认依赖可用：

```bash
python3 -c "import requests; print(requests.__version__)"
```

缺依赖先 `python3 -m pip install -r tools/lang_update/requirements.txt`。

## 你能调用的动作

所有命令都在 `tools/lang_update` 下执行（或加 `tools/lang_update/` 前缀）。

| 用户说什么 | 你执行什么 |
|---|---|
| “把 <version> 跑到评审点” | `python scripts/run.py <version>`（默认 `--until review`，默认断点续跑） |
| “先看差异” | `python scripts/run.py <version> --until diff` |
| “还剩多少 / 先看哪族” | `python scripts/review.py summary` |
| “只列还没处理的” | `python scripts/review.py list --pending-only` |
| “用网页评审 / 生成决策单” | `python scripts/review.py sheet [--run runs/<version>] [--open]`（待决 + 既有文本 + 术语表；建议先看排前面），让用户导出 `sheet-decisions-<version>.json` |
| “搜关键词并一键替换” | 让用户在 sheet 侧栏做（替换不会自动确认，要再点「确认选中的行」）；DSH 不要手改 CSV |
| “倒查既有文本 / 以前就译错的” | 让用户用 sheet 的「既有文本」页，导出 `corrections`；`decide` 会追加主文件键或覆盖已裁决行 |
| “术语表里有什么 / 查术语” | `python scripts/glossary.py list [--search ...] [--status draft] [--json]` |
| “把这个词定为 X” | `python scripts/glossary.py add --en-us ... --zh-cn ... --zh-meme ... [--severity ...]`，然后让用户确认 |
| “批准这些术语草案” | 先 `python scripts/glossary.py list --status draft`，等用户点头后 `glossary.py approve --id ... --by ...` |
| “按术语表检查一遍” | `python scripts/glossary.py check --run runs/<v>` 和/或 `--corpus`（只读） |
| “应用我导出的决策” | `python scripts/review.py decide --file <json>`（先 `--dry-run`；应用全部待决条目和备注；批量护栏只属于 `accept`；失败条目逐条报，不替用户改选择） |
| “这条改成 X” | `python scripts/review.py set --key <k> --value <v> [--notes ...]` |
| “这条和谁相关” | `python scripts/review.py related --key <k> [--old 旧] [--new 新] [--json]`（只读，按术语/关系跨族） |
| “改术语并带出相关键” | `python scripts/rework.py runs/<v> --create --from-key <k> --old <旧> --new <新> --scope term`，再让用户 `--approve` |
| “应用网页导出的术语草案” | `python scripts/rework.py runs/<v> --from-json <file>`（只创建 draft） |
| “这条打回去，理由是 …” | `python scripts/review.py reject --key <k> --feedback "..."`（术语级用 `rework`） |
| “<族> 的 KEEP 全接受” | `python scripts/review.py accept --family <family>` |
| “撤销刚才那批批量接受” | `python scripts/review.py unaccept --family <f> --since <ISO 时间>` |
| “能 apply 了吗” | `python scripts/review.py status` |
| “收尾 / 应用” | `python scripts/run.py <version> --until apply`（用户明确同意后才可加 `--until ship`） |
| “卡住了” | `python scripts/run.py <version> --explain` |
| “回滚到 generate 之前” | `python scripts/run.py <version> --rollback-to generate`（先 dry-run，确认后加 `--yes`） |
| “只想先看差异 / 没配模型” | `python scripts/run.py <version> --until diff`，或 `--provider heuristic` |

## 评审边界与模型

先读 `tools/lang_update/README.md` 每节的 **LLM/DSH** 批注；总原则：

- **可评审（只读）**：`diff.json`、`review_summary.md`、`validation.json`、`apply-report.md`、`audit-report.md`。给意见、列风险，不改文件。
- **待决条目**：只给建议、译法、证据键和风险；等用户明确点头再 `set`。
- **按族接受**：只在用户明确说“接受某族”后跑 `accept --family`；默认只批 KEEP，MODIFY 需逐条或显式 `--include-modify`；护栏会拦下不该批的。
- **写盘**：`apply --write`、`--until apply/ship`、`node preset_build.js` 必须先得到用户明确同意。
- **术语回炉**：可起草 `rework.py --create` 的 old/new/keys，不能替用户 `--approve`。
- **术语表**：可起草条目、跑 `check`、解释违约；`glossary.py approve` 是术语签字，必须用户明确同意。网页导出的术语只落 draft，`decide` 不会自动批准。
- **倒查修正**：`decide` 的 `corrections` 会覆盖已裁决行或追加主文件键，只能应用用户导出的内容，不能替用户改值。
- **不会自动传播**：改单条不会重算同族其他键；需要传播时显式用 `rework.py --scope term`（关系图，跨族）或 `--scope family`（命名空间桶，弱提示），不要声称已自动回炉。

模型：

| 任务 | 建议 |
|---|---|
| 批量生成、摘要、分诊 | `deepseek-v4.1-flash` |
| 重点条目第二意见、术语、争议、apply/audit 复核 | `deepseek-v4.1-pro` |
| 极低成本冒烟 | `qwen3.7-flash` |

以上按你的 provider 实际模型替换。`LANG_UPDATE_MODEL` 只影响 `generate`；DSH 自身的评审质量取决于会话模型。**全局指令**：“先读 README 的 AI 批注，按第 3–5 节执行；任何写盘、apply、批量接受前先问我。”

## 硬规则

- **术语先行**：用户说“术语必须统一 / 上次 AI 译错术语”时，先看 `tools/lang_update/glossary.json`，再跑 `glossary.py check --run`；需要改术语时给草案，不擅自 `approve`。
- **不手写、不手改**：`review.csv`、`decisions.json`、`candidates.jsonl`、`zh_meme.json`、`lang_sfc/add.json`、`lang_sfw/add.json` 一律由脚本写。你要改就用脚本命令。
- **不替用户裁决待决条目**：`REVIEW`、带风险 flag、自评偏低（仅提示）、带 `sfc`/`sfw` 覆盖的“建议先看”条目，你只能给建议 + 理由 + 证据键，等用户点头再 `set`。
- **confidence 不是许可**：它是模型自报/启发式常量，未校准；不要用“置信度高”劝用户跳过复核。
- **批量接受要护栏**：只在用户明确说“接受某族”时执行；`accept --family` 本身已内置护栏（不碰 `REVIEW`/风险/格式 flag/证据不足/`term_revision_id`），不要绕过它去改 CSV。
- **写主文件前必须确认**：`apply --write`、`node preset_build.js` 前先跑 `review.py status`，把数字给用户，得到明确同意。
- **脚本已实现**：`run.py` / `review.py` / 各阶段脚本都存在。遇到 `STAGE_NOT_IMPLEMENTED`（通常是构建依赖缺失）时，报告“该阶段无法执行 + 当前可用到哪一步 + 降级命令”，不要伪造结果，不要手写中间文件凑数。
- **没配模型不要假装有候选**：`generate` 无模型时默认 `offline`（全部 `REVIEW`）。这时 250 条全是待决/建议先看；明确告诉用户“需要配置模型，或先用 `--provider heuristic` 冒烟”，不要声称已经到了 60–90 条。
- **不要用旧流程替代**：`gen_diff.py` + `apply_patch.py` 只在用户明确要救急时用，并说明它无证据检索、无格式校验、`sfc`/`sfw` 不完整。
- **数字必须来自文件**：任何计数引用 `runs/<version>/` 里的 `diff.json` / `progress.json` / `review_summary.md`；不要凭记忆复述 250 这类历史数字。
- **版本不存在不要兜底**：`run.py` 返回 `VERSION_NOT_FOUND` 时，列出相近版本让用户选，绝不用 `latest` 代替。
- **base 快照**：缺 base `zh_cn` 时 `changed_zh` 只能 `unknown`；不要写成 0，也不要现抓旧版本当历史。

## 输出风格

- 中文、简短；每次操作后给三行：**做了什么 / 关键数字 / 下一步命令**。
- 引用产物用相对路径，例如 `runs/26.4-rc-1/review_summary.md`。
- 涉及数据改动时，先给“将要写哪些文件”的一句话摘要。
