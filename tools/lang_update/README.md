# 语言文件更新工具链

在 Minecraft 字符串更新时，可以使用本工具链将差异加载到工作区，经人工修改后可以patch回模块本体。

> **2026-12 状态**：`pending.json` / `filters.json` 是 26.3 批次留下的本地缓存（已被 `.gitignore` 忽略），**不要直接当作新版本的输入**。新流程见 [FRAMEWORK.md](./FRAMEWORK.md)。

## 先读这些

| 文档 | 内容 |
|---|---|
| [FRAMEWORK.md](./FRAMEWORK.md) | 端到端框架：差异五分类、数据契约、人工闸门、迁移路径 |
| [STYLE_PLAYBOOK.md](./STYLE_PLAYBOOK.md) | 从 8553 条历史数据总结的风格、术语与决策矩阵 |
| [MODEL_ROUTING.md](./MODEL_ROUTING.md) | 低成本/高性价比模型调研、路由与成本估算 |
| [VALIDATION.md](./VALIDATION.md) | 占位符/格式码/换行/术语校验规则，以及 26.3 审计结果 |
| [PROMPTS.md](./PROMPTS.md) | 系统提示、JSON schema、裁决与回译提示词 |
| [RUNBOOK_26.4.md](./RUNBOOK_26.4.md) | 26.3 → 26.4-rc-1 的只读试跑与执行清单 |
| [DATA_NOTES.md](./DATA_NOTES.md) | 版本哈希、统计口径、复现方法与“250 条中文先行”的验证 |

## 旧版两步流程（过渡）

以下命令仍然可用，但只覆盖“相对 `zh_meme` 缺失的键”；官方译文变化、英文变化、被移除的键需要新流程处理。

### Steps

### 1. 生成差异

命令：`python gen_diff.py <version_id>` or `python gen_diff.py latest`

更新源为对应 Minecraft 版本的**简体中文语言文件 (zh_cn.json)**。

工具链会生成 `pending.json` 和 `filters.json`。

### `pending.json`

在这里对新的字符串进行 memification。

### `filters.json`

考虑到字符串中可能存在NSFW或NSFC内容，可以在该文件中添加映射。例如：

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

命令：`python apply_patch.py`

将`pending.json`中的内容插入`meme_resourcepack`模块中的`zh_meme.json`中，并将翻译值排序。

同时，遍历`pending.json`中的翻译，如果包含`sfc`或`sfw`中的映射键，则会将映射后的键值对添加到对应模块中。

> `apply_patch.py` 目前只从 `pending.json` 派生 `sfc` / `sfw`，且没有格式校验；正式更新请走 [FRAMEWORK.md](./FRAMEWORK.md) 的目标流程。
