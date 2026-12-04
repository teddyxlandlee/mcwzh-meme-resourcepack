# 语言文件更新工具链

在 Minecraft 字符串更新时，可以使用本工具链将差异加载到工作区，经人工修改后可以 patch 回模块本体。

> **2026-12 状态**：`state/pending.json` / `state/filters.json` 是 26.3 批次留下的本地缓存（已被 `.gitignore` 忽略），**不要直接当作新版本的输入**。新流程见 [docs/FRAMEWORK.md](./docs/FRAMEWORK.md)。

## 目录结构

```text
tools/lang_update/
  README.md
  requirements.txt
  docs/                 # 设计、风格、校验、runbook 等文档
  scripts/              # 可执行脚本；目标接口也放在这里
  data/
    26.3/               # 只读语料快照：memified.csv / kept.csv（本地，已忽略）
  state/                # 本地可变状态：pending.json / filters.json（已忽略）
  workspace/            # 生成的语料工作区（已忽略）
  runs/                 # 每版本运行产物（已忽略）
  cache/                # 原版语言文件缓存（已忽略）
```

所有命令都在 `tools/lang_update` 目录下执行。

## 先读这些

| 文档 | 内容 |
|---|---|
| [docs/TLDR.md](./docs/TLDR.md) | **先读这个**：框架形态、当前进度、下一步、必知事项 |
| [docs/FRAMEWORK.md](./docs/FRAMEWORK.md) | 端到端框架：差异五分类、数据契约、人工闸门、迁移路径 |
| [docs/STYLE_PLAYBOOK.md](./docs/STYLE_PLAYBOOK.md) | 从 8553 条历史数据总结的风格、术语与决策矩阵 |
| [docs/MODEL_ROUTING.md](./docs/MODEL_ROUTING.md) | 低成本/高性价比模型调研、路由与成本估算 |
| [docs/VALIDATION.md](./docs/VALIDATION.md) | 占位符/格式码/换行/术语校验规则，以及 26.3 审计结果 |
| [docs/PROMPTS.md](./docs/PROMPTS.md) | 系统提示、JSON schema、裁决与回译提示词 |
| [docs/RUNBOOK_26.4.md](./docs/RUNBOOK_26.4.md) | 26.3 → 26.4-rc-1 的只读试跑与执行清单 |
| [docs/DATA_NOTES.md](./docs/DATA_NOTES.md) | 版本哈希、统计口径、复现方法与滚动 `assetIndex` 的口径 |

## 旧版两步流程（过渡）

以下命令仍然可用，但只覆盖“相对 `zh_meme` 缺失的键”；官方译文变化、英文变化、被移除的键需要新流程处理。

### 1. 生成差异

命令：`python scripts/gen_diff.py <version_id>` 或 `python scripts/gen_diff.py latest`

更新源为对应 Minecraft 版本的**简体中文语言文件 (zh_cn.json)**。

工具链会在 `state/` 下生成 `pending.json` 和 `filters.json`。

### `state/pending.json`

在这里对新的字符串进行 memification。

### `state/filters.json`

考虑到字符串中可能存在 NSFW 或 NSFC 内容，可以在该文件中添加映射。例如：

```json
{
    "sfc": {
        "胸部": "切斯特",
        "死": "失败"
    },
    "sfw": {
        "菊♂爆": "举办",
        "♂": ""
    }
}
```

### 2. 应用差异

命令：`python scripts/apply_patch.py`

将 `state/pending.json` 中的内容插入 `meme_resourcepack` 模块中的 `zh_meme.json` 中，并将翻译值排序。

同时，遍历 `state/pending.json` 中的翻译，如果包含 `sfc` 或 `sfw` 中的映射键，则会将映射后的键值对添加到对应模块中。

> `scripts/apply_patch.py` 目前只从 `state/pending.json` 派生 `sfc` / `sfw`，且没有格式校验；正式更新请走 [docs/FRAMEWORK.md](./docs/FRAMEWORK.md) 的目标流程。
