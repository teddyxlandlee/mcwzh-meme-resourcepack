# 一键流程与人类接口（QUICKSTART）

> **读这一份就够。** 你只需要记三条命令，其余时间都在看摘要和做判断。
> 适用：`tools/lang_update/` 下的版本更新（26.4-rc-1 起）。目录与契约见 [FRAMEWORK.md](./FRAMEWORK.md)，规则细节见 [VALIDATION.md](./VALIDATION.md)。
>
> **状态说明（2026-12-04）**：`run.py`、`review.py`、`prepare/diff/retrieve/generate/validate/finalize_review/apply/audit/parse_feedback/rework.py` 均已实现；旧的 `make_table.py` / `gen_diff.py` / `apply_patch.py` / `filter_enus_nonexist.py` 仍保留。实现细节、模型配置和测试见 [README.md](../README.md)。

---

## 1. 三条命令

```bash
cd tools/lang_update

python scripts/run.py 26.4-rc-1               # 抓取 → 差异 → 证据 → 生成 → 校验 → 摘要，停在评审点
python scripts/review.py summary              # 还剩多少、按族分组、建议先看哪族
python scripts/run.py 26.4-rc-1 --until apply # 收尾：落 decisions → apply → 报告（--until ship 再加构建）
```

第三条之前必须满足 `review.py status` 显示 **0 pending**；否则 `run.py` 拒绝进入 `apply`（退出码 2）。

### 1.1 状态 → 命令对照

| 你想干什么 | 命令 |
|---|---|
| 正常更新，只看差异 | `run.py 26.4-rc-1 --until diff` |
| 更新到“可以开始评审” | `run.py 26.4-rc-1`（默认就是 `--until review`） |
| 中断后继续 | 再跑同一条命令（默认 `--resume`，不需要额外参数） |
| 只看将发生什么，不写盘 | `run.py 26.4-rc-1 --dry-run` |
| 估一下要花多少钱 | `run.py 26.4-rc-1 --until review --max-cost 1.00`（超预算即停） |
| 只想应用 | `run.py 26.4-rc-1 --until apply` |
| 卡住了，想知道下一步 | `run.py 26.4-rc-1 --explain` |

**设计约束**：一条命令只做一件事，且每一步结束都打印三行——

```text
✔ 做了什么  抓取 26.4-rc-1，计算五类差异 → runs/26.4-rc-1/diff.json
  关键数字  new 12 / changed_zh 3 / changed_en 41 / removed 0 / en_only 0
  下一步    python scripts/review.py summary
```

---

## 2. 断点续跑与花钱保护

- `runs/<version>/progress.json` 记录每个阶段的 `done|running|failed|skipped` 和每批的完成情况；默认续跑。
- 生成阶段的批次键 = `hash(version, family, 该批 key 集合, prompt_version, model)`；命中即跳过，响应落在 `cache/llm/<model>/<batch_key>.json`。**同一批重跑不重复计费。**
- 所有写盘走“临时文件 + rename”，中断不会留下半个 `decisions.json`。
- 任何阶段失败：非零退出 + 一行人类可读原因 + 一条可直接复制的下一步命令。
- 开始前打印成本预估（按 [MODEL_ROUTING.md](./MODEL_ROUTING.md) 的单价）；`--max-cost` 是硬上限。
- 生成失败/超时 ≤ 3 次重试；仍失败则该批全部落 `REVIEW`，不阻塞其他批（[PROMPTS.md](./PROMPTS.md) 第 4 节）。

`progress.json` 最小结构：

```json
{
  "schema": 1,
  "target": "26.4-rc-1",
  "stages": {
    "prepare":  {"state": "done", "finished_at": "..."},
    "diff":     {"state": "done", "finished_at": "..."},
    "retrieve": {"state": "done", "finished_at": "..."},
    "generate": {"state": "running", "batches_done": 9, "batches_total": 13},
    "validate": {"state": "pending"},
    "review":   {"state": "pending"}
  },
  "cost_usd": 0.21,
  "last_error": null
}
```

---

## 3. 三个队列：把 250 条压到 60–90 条

`review.csv` 不再是一张 250 行的表，而是三个队列（CSV 里用 `queue` 列标记，见 [FRAMEWORK.md](./FRAMEWORK.md) 4.5）：

| 队列 | 内容 | 人的动作 | 典型条数（250 条新增） |
|---|---|---|---:|
| **A 逐条裁决** | 所有 `REVIEW`；带 `real_person` / `controversial` / `legal` / `nsfw` / 格式 flag 的 `MODIFY`；置信度 < 0.85 或证据 < 2 条的 `MODIFY` | 必须一条一条定 | **60–90** |
| **B 按族批量** | 高置信、无 flag、校验通过的 `MODIFY`；全部 `KEEP` | 一条命令一族，或看摘要后一键 | 8–15 次操作 |
| **C 抽检** | 每族 10–20% 的已接受条目 | 只记录，不阻塞 | 自动生成 |

```bash
python scripts/review.py list --queue A          # 只列必须人看的
python scripts/review.py accept --family block   # 接受该族所有 B 队列条目
python scripts/review.py set --key block.minecraft.calcite_slab --value 凯尔希半砖
python scripts/review.py reject --key entity.minecraft.frostbite --feedback "保留官方冻尸"
python scripts/review.py status                  # A 队列还剩几条 / 是否可 apply
```

`review.py summary --check` 会断言摘要与 `review.csv` 的聚合一致（CI 用；不一致返回 4）。

### 3.1 批量接受的护栏（硬规则）

批量接受**永远不能**碰下列条目：`REVIEW`、`SKIP`、任何 `risk_flags`、任何未解释的 `WARN` 或 `ERROR`、置信度 < 0.85、证据键 < 2、带 `term_revision_id`、或 `sfc_value`/`sfw_value` 非空。

同时保证：

- 只改被选中的行，其他行逐字节不变；
- 重复执行幂等（第二次不产生新 diff）；
- `reviewer` 写 `bulk:<family>`，`notes` 写 `批量接受（queue=B, <timestamp>）`，便于审计与撤销；
- 撤销：`review.py unaccept --family block --since <ISO 时间>`，只回滚该批次，不碰人工逐条决定。

### 3.2 摘要长什么样

`runs/<version>/review_summary.md` 每族一节：

```text
## block（12 待处理）
- 必须逐条：3 条（calcite_slab 等；原因：新基名 / 置信 0.72）
- 可批量接受：9 条（证据：_slab→半砖 ×101；polished_→使用了打磨工艺进行加工的…）
- 校验：0 ERROR / 1 WARN（calcite_wall 长度 +38%，见下方）
- 术语命中：凯尔希 ×1, 半砖 ×101
```

摘要只做“分诊”，不做裁决；数字必须可回溯到 `candidates.jsonl` / `validation.json` 的同一份数据。

---

## 4. 对话驱动（可选，也可以完全不记命令）

本仓库提供项目级 skill `lang-update`（`.dsh/skills/lang-update/SKILL.md`）。在 Web GUI 里直接说人话即可，例如：

- “把 26.4-rc-1 跑到评审点”
- “先给我看 block 族还剩什么”
- “block 的 KEEP 全接受”
- “这条改成‘凯尔希半砖’，理由写新后缀”
- “这个术语要全局改，但 calcite 那条别动”
- “现在能 apply 吗”

Agent 通过 skill 调用**同一批脚本**，不手写 CSV、不手改 JSON；最终值仍然落 `decisions.json`，`apply --write` 前必须得到你的明确同意。

判断边界：

- 模型可以做：调用脚本、解释摘要、起草 `feedback`、给第二意见。
- 模型不可以做：替你做 `REVIEW` 裁决、替你签 `risk_flags`、绕过 `validate` 直接写主文件。

---

## 5. 错误信息规范（给人看的）

| 退出码 / 错误码 | 人话 | 下一步 |
|---|---|---|
| `0` | 成功 | — |
| `2` / `PENDING_REVIEW` | 还有条目没裁决 | `review.py status` |
| `3` / `VERSION_NOT_FOUND` | 目标版本不在 Mojang 清单里（列出相近版本） | 换版本号；不要用 `latest` 兜底 |
| `4` / `VALIDATION_ERROR` | 有 `ERROR` 级校验问题 | 看 `validation.json` 摘要里第一条 |
| `5` / `BUDGET_EXCEEDED` | 超过 `--max-cost` | 调大预算，或先用 `--until diff` |
| `6` / `STAGE_NOT_IMPLEMENTED` | 阶段未实现或依赖缺失（例如 `node_modules` 没装，无法构建） | 按提示装依赖，或停在 `--until apply` |
| `7` / `NO_BASE_SNAPSHOT` | 缺 base `zh_cn` 快照，`changed_zh` 只能 unknown | 见 [FRAMEWORK.md](./FRAMEWORK.md) 2.3 |

---

## 6. 现状与边界（诚实版）

**已实现（本次落地）**：`common.py`、`prepare.py`、`diff.py`、`retrieve.py`、`generate.py`、`validate.py`、`review.py`、`finalize_review.py`、`apply.py`、`audit.py`、`parse_feedback.py`、`rework.py`、`run.py`；旧脚本 `make_table.py` / `gen_diff.py` / `apply_patch.py` / `filter_enus_nonexist.py` 保留。

**已验证的事实**（`26.4-rc-1` / base `26.3`）：

- `diff`：new 250 / changed_zh unknown（无 pinned base）/ changed_en 312 / removed 101 / en_only 2；重复执行一致。
- `validate --corpus`：抓到 `chat.disabled.profile`、`commands.item.block.set.success` 两个真实 `ERROR`；`spreadplayers` 的显式编号重排降为 `WARN`，不再误报成 `ERROR`。
- `review.py accept`：护栏正确拦下 `REVIEW`、风险 flag、低置信、`sfc_value`、人工已裁决条目；重复执行字节不变；`unaccept` 只回滚 `bulk:<family>`。
- `apply`：merge 而非 replace；101 条兼容键保留；`sfc`/`sfw` 对受影响键重建、旧 curated/legacy 保留；连跑两次第二次 0 diff。
- 单测：`python -m unittest discover -s tests`（31 项，无网络）。

**仍然需要人/外部条件**：

- 模型候选需要 OpenAI 兼容端点（见 [README.md](../README.md) 的配置）；没有配置时 `generate` 进入 `offline`，250 条全部落 `REVIEW`，`queue=A` 会超过 90 条。`--provider heuristic` 只覆盖 `block.*` 后缀模板，能把一部分降到 `B`，但不能替代模型。
- 真正的 Web 评审面板仍未做；当前是 `review.csv` + `review_summary.md` + 对话。
- 术语一致性目前只有 `block.*` 后缀/基名规则；`rework.py` 已能算 `exact_value + key_slug` 影响面，但“语义邻键”仍是启发式。
- `parse_feedback.py` 是规则解析，不做最终翻译；结果默认 `confirmed_by_human=false`，必须人确认后才进入回炉。
- 构建阶段需要 `pnpm install`；`--until ship` 在缺依赖时返回 6。

**可测的完成定义**：

1. 从干净工作树到“评审队列可看”，1 条命令（`run.py <version>`），实测 < 2 分钟（不含模型/下载）。
2. 中断后重跑同一命令，生成阶段命中 `cache/llm`，0 重复计费。
3. 接入模型后，250 条新增里必须逐条裁决目标 ≤ 90 条（`review.py status` 的 `queue=A`）。
4. 批量接受可审计、可撤销、幂等，且不触碰护栏条目（有单测）。
5. 任何失败都返回文档化退出码，并给一条可直接复制的下一步命令（`--explain` 兜底）。

---

## 7. 自评：5 → 8（本文件带来的增量）

评分口径：**机制是否存在、是否可执行、用户是否只需知道“怎么做”**；文档 3000 行不是加分项，能否少做手工才是。实现落地前，用户实际体验仍是 2–3 分，本表看的是机制。

| 维度 | 之前 | 现在 | 依据 |
|---|---:|---:|---|
| 入口清晰（脚本 / 对话） | 6 | 9 | 三命令 + `--explain` + 项目 skill，两种入口都覆盖 |
| 免手工编辑中间文件 | 4 | 8 | 三队列 + `review.py set/accept`，不再手改 250 行 CSV |
| 免手工一致性检查 | 5 | 8 | 校验自动跑；批量接受有护栏；摘要可回溯 |
| LLM 辅助 | 8 | 8 | 候选/证据/第二意见/反馈解析不变 |
| 可解释 / 可回退 | 5 | 8 | 退出码规范、progress.json、批量接受可撤销 |
| **均分** | **5.6** | **8.2** | **8 / 10** |

剩下到 9 分的差距（不假装做到）：真正的 Web 评审面板（现在还是 CSV + 摘要）、全量术语一致性发现（现在只有 `block.*` 后缀规则）、回炉仍未自动化到“人只看结论”。
