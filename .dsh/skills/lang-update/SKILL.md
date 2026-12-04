---
name: lang-update
description: 驱动 mcwzh-meme-resourcepack 的语言更新流水线（tools/lang_update）：跑一键命令、看分族评审摘要、按 key 落决定、按族批量接受。用于用户提出“更新某 Minecraft 版本的语言文件 / 评审梗体翻译候选 / 修 zh_meme 术语一致性”这类请求时。
whenToUse: 用户提到 lang_update、更新语言文件、目标版本（如 26.4-rc-1）、评审候选、批量接受、术语一致性大检查时。
---

# lang-update：用对话驱动语言更新

## 先读

`tools/lang_update/README.md` —— 面向使用者的完整指南：环境、三条命令、三队列、apply、模型配置、错误码。需要实现细节时读 `scripts/common.py` / `scripts/generate.py` 的 docstring。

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
| “只列必须我看的” | `python scripts/review.py list --queue A` |
| “这条改成 X” | `python scripts/review.py set --key <k> --value <v> [--notes ...]` |
| “这条打回去，理由是 …” | `python scripts/review.py reject --key <k> --feedback "..."`（术语级用 `rework`） |
| “<族> 的 KEEP 全接受” | `python scripts/review.py accept --family <family>` |
| “撤销刚才那批批量接受” | `python scripts/review.py unaccept --family <f> --since <ISO 时间>` |
| “能 apply 了吗” | `python scripts/review.py status` |
| “收尾 / 应用” | `python scripts/run.py <version> --until apply`（用户明确同意后才可加 `--until ship`） |
| “卡住了” | `python scripts/run.py <version> --explain` |
| “只想先看差异 / 没配模型” | `python scripts/run.py <version> --until diff`，或 `--provider heuristic` |

## 评审边界与模型

先读 `tools/lang_update/README.md` 每节的 **LLM/DSH** 批注；总原则：

- **可评审（只读）**：`diff.json`、`review_summary.md`、`validation.json`、`apply-report.md`、`audit-report.md`。给意见、列风险，不改文件。
- **A 队列**：只给建议、译法、证据键和风险；等用户明确点头再 `set`。
- **B 队列**：只在用户明确说“接受某族”后跑 `accept --family`；护栏会拦下不该批的。
- **写盘**：`apply --write`、`--until apply/ship`、`node preset_build.js` 必须先得到用户明确同意。
- **术语回炉**：可起草 `rework.py --create` 的 old/new/keys，不能替用户 `--approve`。

模型：

| 任务 | 建议 |
|---|---|
| 批量生成、摘要、分诊 | `deepseek-v4.1-flash` |
| A 队列第二意见、术语、争议、apply/audit 复核 | `deepseek-v4.1-pro` |
| 极低成本冒烟 | `qwen3.7-flash` |

以上按你的 provider 实际模型替换。`LANG_UPDATE_MODEL` 只影响 `generate`；DSH 自身的评审质量取决于会话模型。**全局指令**：“先读 README 的 AI 批注，按第 3–5 节执行；任何写盘、apply、批量接受前先问我。”

## 硬规则

- **不手写、不手改**：`review.csv`、`decisions.json`、`candidates.jsonl`、`zh_meme.json`、`lang_sfc/add.json`、`lang_sfw/add.json` 一律由脚本写。你要改就用脚本命令。
- **不替用户裁决 `queue=A`**：`REVIEW`、带风险 flag、低置信、带 `sfc`/`sfw` 覆盖的条目，你只能给建议 + 理由 + 证据键，等用户点头再 `set`。
- **批量接受要护栏**：只在用户明确说“接受某族”时执行；`accept --family` 本身已内置护栏（不碰 `REVIEW`/风险/低置信/`term_revision_id`），不要绕过它去改 CSV。
- **写主文件前必须确认**：`apply --write`、`node preset_build.js` 前先跑 `review.py status`，把数字给用户，得到明确同意。
- **脚本已实现**：`run.py` / `review.py` / 各阶段脚本都存在。遇到 `STAGE_NOT_IMPLEMENTED`（通常是构建依赖缺失）时，报告“该阶段无法执行 + 当前可用到哪一步 + 降级命令”，不要伪造结果，不要手写中间文件凑数。
- **没配模型不要假装有候选**：`generate` 无模型时默认 `offline`（全部 `REVIEW`）。这时 `queue=A` 会是 250 条；明确告诉用户“需要配置模型，或先用 `--provider heuristic` 冒烟”，不要声称已经到了 60–90 条。
- **不要用旧流程替代**：`gen_diff.py` + `apply_patch.py` 只在用户明确要救急时用，并说明它无证据检索、无格式校验、`sfc`/`sfw` 不完整。
- **数字必须来自文件**：任何计数引用 `runs/<version>/` 里的 `diff.json` / `progress.json` / `review_summary.md`；不要凭记忆复述 250 这类历史数字。
- **版本不存在不要兜底**：`run.py` 返回 `VERSION_NOT_FOUND` 时，列出相近版本让用户选，绝不用 `latest` 代替。
- **base 快照**：缺 base `zh_cn` 时 `changed_zh` 只能 `unknown`；不要写成 0，也不要现抓旧版本当历史。

## 输出风格

- 中文、简短；每次操作后给三行：**做了什么 / 关键数字 / 下一步命令**。
- 引用产物用相对路径，例如 `runs/26.4-rc-1/review_summary.md`。
- 涉及数据改动时，先给“将要写哪些文件”的一句话摘要。
