# 确定性校验规则与现有语料审计

> 目的：把“模型可能犯的机械错误”挡在人工评审之前。语义、语气、梗是否合适仍由人判断。
> 基线：26.3 的 8553 条可比对条目（6018 `memified` + 2535 `kept`）。
> 原则：**以官方 `zh_cn` 为参照，不以 `en_us` 为参照。**

---

## 1. 为什么参照 `zh_cn` 而不是 `en_us`

官方中文经常调整占位符的编号与顺序，例如：

```text
en_us : Couldn't grant criterion '%s' of advancement %s to %s players ...
zh_cn : 无法将进度%2$s的达成条件“%1$s”赋予%3$s名玩家 ...
```

如果拿 `en_us` 逐字比对，这类合法重排会产生大量误报（26.3 语料里约 122 条）。`zh_cn` 已经完成了“中文语序 + 编号重排”，是更合适的基线。

但要区分两种情况：

- `zh_cn` 与 `en_us` 的**差异本身是官方选择**（重排、`%%`、`%s` ↔ `%d`）：`zh_meme` 可以沿用。
- `zh_meme` 与 `zh_cn` 的**差异是项目引入的**：必须校验。

所以规则是：**比较 `zh_meme` 与 `zh_cn`；如果 `zh_cn` 本身与 `en_us` 不同，先接受 `zh_cn` 的写法。**

---

## 2. 校验级别

| 级别 | 含义 | 处置 |
|---|---|---|
| `ERROR` | 可能运行时报错、丢失功能、键缺失 | 阻断 `apply`；必须修 |
| `WARN` | 可能改变语义/结构/风格，但不一定错 | 人工逐条确认；可加 allowlist |
| `INFO` | 风格提示、统计信息 | 记录，不阻断 |

`scripts/apply.py` 的行为：有任何 `ERROR` → 退出非零；`WARN` → 要求人工在 `review.csv` 的 `notes` 里写明理由。

> 实现状态（2026-12-04）：`validate.py` 已按本节规则落地，支持 `--corpus`（审计主文件）和 `--rework`（回炉校验）；单测见 `tests/test_core.py`。

---

## 3. 检查项

### 3.1 JSON 与结构

- `zh_meme.json`、`lang_sfc/add.json`、`lang_sfw/add.json` 可解析。
- 所有值都是字符串；不允许 `null`、数字、数组。
- 键不重复（JSON 解析器通常会静默保留最后一个；用 `object_pairs_hook` 检测重复）。
- 文件以 UTF-8 写入，不转义非 ASCII（`ensure_ascii=False`）。
- `zh_meme.json` 使用 4 空格缩进、键排序（与现有文件一致）。
- `decisions.json` 的每个 `value` 与 `source` 一致：`KEEP` 必须等于 `zh_cn`；`MODIFY` 不得等于 `zh_cn`（否则应记为 `KEEP`）。

### 3.2 键集合

- `new` 桶的每个键都在 `decisions.json` 中有处置。
- `decisions.json` 不包含目标 `zh_cn` 中不存在的键（兼容保留键单独列出）。
- `candidates.jsonl` 的 `evidence_keys` 必须存在于 `zh_meme.json` 或目标 `zh_cn`。
- 不允许“未知键”悄悄进入 `zh_meme.json`。
- `manifest.json` 必须记录抓取时的 `assetIndex` id/sha1、`en_us`/`zh_cn` 哈希；没有 base `zh_cn` 快照时，`changed_zh` 必须是 `unknown`（或空 + status unknown），不能写 0 冒充历史结论。

### 3.3 占位符

支持 Minecraft 常见形式：`%s`、`%d`、`%f`、`%i`、`%1$s`、`%%`。

解析与比较：

```python
import re
P = re.compile(r'%(?:(\d+)\$)?([sdif])|%%')

def bindings(s: str):
    idx2type = {}
    literal_percent = 0
    order = []
    seq = 0
    for m in P.finditer(s):
        if m.group(0) == '%%':
            literal_percent += 1
            continue
        idx = int(m.group(1)) if m.group(1) else None
        typ = m.group(2)
        if idx is None:
            seq += 1
            idx = seq
        else:
            seq = idx
        idx2type[idx] = typ
        order.append(idx)
    return idx2type, literal_percent, order
```

规则：

1. **数量与类型**：`zh_meme` 与 `zh_cn` 的 `{index: type}` 必须一致；`%%` 计数必须一致。
2. **显式编号可重排**：如果 `zh_cn` 全部使用 `%n$s`，`zh_meme` 可以换顺序；只要 `{index: type}` 一致。
3. **无编号不可乱序（当前实现降为 WARN）**：如果 `zh_cn` 使用无编号 `%s`，而 `zh_meme` 用显式 `%n$s` 重排，绑定关系仍然明确，**不一定是语义错误**。实现只在绑定一致时报告 `WARN PLACEHOLDER_ORDER`，要求人工确认；`26.4-rc-1` 的 `commands.spreadplayers.*` 属于此类。真正的参数交换（绑定类型/索引不一致）仍是 `ERROR PLACEHOLDER_MISSING`。
4. **类型变化**：`%s` ↔ `%d` 默认 `WARN`；如果参数可能是非数字，`ERROR`。`narration.suggestion*` 是已知例外（见 allowlist）。
5. **禁止删除/新增实参**：`chat.disabled.profile` 删掉 `%s`、`commands.item.block.set.success` 把 4 个实参压成 2 个，都是 `ERROR`。

### 3.4 `§` 格式码

- 取出所有 `§.` 两字符序列，比较多重集合。
- 顺序变化：`WARN`；缺失/新增：`ERROR`。
- 已知例外：`enchantment.level.2` 的 `ln §oe§r²` 是故意的视觉玩笑，加入 allowlist。

### 3.5 换行与段落

- 比较 `\n` 数量、`\n\n` 段落数、首尾换行。
- **段落减少**：`WARN`（可能丢信息，如 `mco.configure.world.close.question.line1` 从 3 段变 1 段）。
- **段落增加**：`INFO`（常见于加“警告：……”的梗，如 `advancements.*`、`options.hideLightningFlashes.tooltip`）。
- 行内空格变化：`WARN`；不得把 `\n` 改成空格或反之而不记录。

### 3.6 首尾空白

- 比较 `value.strip()` 与原值；首尾空格变化 `WARN`。
- 26.3 已有 4 条尾随空格（`commands.gamemode.success.self`、`multiplayer.disconnect.banned_ip.expiration`、`structure_block.load_not_found`、`subtitles.entity.puffer_fish.flop`）；不要在新条目里无理由复制。

### 3.7 长度

- 对短 UI/按钮/标题：`len(zh_meme) > max(2 * len(zh_cn), 40)` → `WARN`。
- 绝对上限：`len(zh_meme) > 200` → `ERROR`（现有最长 154，是 `mco.account.privacyinfo`）。
- tooltip/description/ narration 允许更长，但要用 allowlist 标注。

### 3.8 术语一致性

对 `block.minecraft.*` 的后缀做硬规则（26.3 实测几乎 100% 一致）：

| 后缀 | 必须包含 | 26.3 例外 |
|---|---|---|
| `_slab` | 半砖 | 0 / 101 |
| `_stairs` | 楼梯 | 0 / 97 |
| `_shelf` | 老虎机 | 0 / 13 |
| `_button` | 抱枕 | 0 / 15 |
| `_pressure_plate` | 阿姨压一压板 | 0 / 17 |
| `_trapdoor` | 陷阱门 | 0 / 22 |
| `_shulker_box` | 傻瓜盒子 | 0 / 16 |
| `_wall` | 墙 | 0 / 32 |
| `_sign` | 搞事牌 | 2 / 52（`pale_oak_sign`、`pale_oak_wall_sign` 仍是“告示牌”，疑似漏改） |

颜色、木材、材质按风格手册的映射检查；`_log` → 日志、`_wood` → 树皮、`_planks` → 木板。

术语检查只报 `WARN`，因为可能存在专名/新词例外；但同一族大量不一致时应升级为 `ERROR`。

### 3.9 证据键

- `evidence_keys` 至少 1 个，且真实存在。
- 证据键应包含“基名”或“同后缀”键；只有语义相近但无结构关系的键，置信度应降低。
- 不允许把 `zh_cn` 自己当唯一证据（那只是“照抄官方”）。

### 3.10 sfc / sfw 覆盖

- 对 `state/filters.json` 的每个关键词，扫描全量 `zh_meme`；命中值应出现在对应 `add.json` 中。
- 映射顺序有意义：先长后短（“啊我死了”先于“死”），避免短词先替换后长词无法命中；`state/filters.json` 的顺序变更视为内容变更，需要评审。
- 反向：`add.json` 的每个键应存在且值等于“主值替换后的结果”；旧兼容键单独列 white list。
- 26.3 现状：
  - `sfc` 878 条，其中 47 条不在 `zh_meme`（旧 `achievement.*`、旧生物群系等兼容键）。
  - `sfw` 221 条，其中 1 条不在 `zh_meme`（`multiplayer.disconnect.missing_public_key`）。
  - 这些不一定是错，但必须在报告中列出，不能静默保留。

### 3.11 可选：语义回译

- 用第二家族模型把 `zh_meme` 回译成英文，与 `en_us` 做要点比对。
- 只作为 `INFO`/`WARN`，不阻断；中文梗回译损失很大，不能当硬指标。
- 重点看：数字、否定、条件、对象、动作方向是否丢失。

### 3.12 幂等性

- 连续执行两次 `scripts/apply.py`，第二次不得产生新 diff。
- `decisions.json` 的顺序不影响输出；输出按 `sort_keys`。
- 重复运行不得重复追加 sfc/sfw 条目。

### 3.13 反馈解析

- `runs/<version>/parsed_feedback.jsonl` 每条必须有：`feedback_id`、`key`、`comment`、`parsed`、`confirmed_by_human`、`reviewer`、`timestamp`；`feedback.jsonl` 保留原始 `comment` 与来源。
- `parsed` 必须符合反馈 schema：`actions`、`scope`、`term`、`sfc_value`、`sfw_value`、`risk_flags`、`needs_clarification`、`confidence`。
- `confirmed_by_human=false` 时，不允许进入 `affected.json` / `decisions.json`；只能生成待确认草案。
- `parsed` 的 `scope` 必须是 `entry|family|term|global`；`term.old/new` 不能为空；`sfc_value`/`sfw_value` 必须是字符串或 `null`。
- 解析器不得发明原文没有的 `sfc_value`/`sfw_value`/`scope`；缺信息时必须在 `needs_clarification` 里列出。
- 原始 `comment` 必须保留；不能用解析结果覆盖自然语言原文。
- 同一个 `feedback_id` 只能对应一个 key；一个 key 可以有多条反馈，但合并时必须保留来源。

### 3.14 回炉与术语修订

- `term_revisions.json` 的 `id` 唯一；`status` 只能是 `draft|approved|applied|rolled_back`；`approved_by` 在 `approved/applied` 时必填；`round <= max_rounds`，超过上限必须人工裁决。
- 只有 `status=approved` 的 revision 能进入 `apply`；`applied` 后不得原地修改，回滚用新 revision。
- `affected.json` 必须覆盖：
  - 所有值包含旧术语的 key（`match=exact_value`）；
  - 所有 key 的 slug 含旧术语的 key（`match=key_slug`）；
  - 邻键/术语索引/人工补充作为 `neighbor|lexicon|human_hint`，可以追加，但不能替代前两类。
- `exact_value` + `key_slug` 的覆盖率必须 **100%**；缺一条即 `ERROR`。
- `rework-review.csv` 不得有 `pending`；每条 `no_change` 必须有 `notes` 说明理由。
- 在 `scope` 范围内，主文件不得残留旧术语；allowlist（引用、专名、官方术语）必须在 `term_exceptions` 中逐条登记。
- `decision` 引用的 `term_revision_id` 必须存在，且 revision 状态为 `approved/applied`。
- `sfc_value` / `sfw_value`：
  - 非空时，对应 `lang_sfc/add.json` / `lang_sfw/add.json` 必须有同 key、同值的条目；`term_revisions.sfc_map/sfw_map` 不能替代 `decisions` 里的逐 key 值；
  - 显式覆盖优先于术语级 `sfc_map`/`sfw_map`，再优先于 `state/filters.json`；
  - 两层同时存在且值不同 → `ERROR`（除非 revision 明确写了例外）；
  - `risk_flags` 含 `real_person|deceased|controversial|legal|nsfw|nsfc` 时，必须有人在 `approved_by` 签核，并按需要提供 `sfc`/`sfw` 覆盖。
- 回炉后必须重跑：占位符、`§`、换行、长度、术语、sfc/sfw 覆盖、幂等性。
- 26.3 没有回炉台账，本节为新增规则；用黄金样例和单测先验证，不要等真实回炉时才发现漏项。


### 3.15 一键入口、断点续跑与批量接受

- `progress.json` 的阶段/批次状态必须与产物一致：标 `done` 但文件缺失 = `ERROR`（`PROGRESS_STALE`）。`--resume` 不得重跑已完成批次；生成阶段重跑时“缓存命中数”必须可核对。
- 批次缓存键必须含 `version + family + key 集合 + prompt_version + model`；任一变化即视为新批次。
- `review.csv` 的 `queue` 只允许 `A` / `B` / `C`；`queue=A` 的行不得被 `review.py accept --family` 改写。
- 批量接受的合法集合：`status=KEEP` 且无 flag；或 `status=MODIFY` 且置信 ≥ 0.85、证据 ≥ 2 条、无风险/格式 flag、`validate` 无未解释 `WARN`。违反 → `BULK_INELIGIBLE`。
- 幂等：连续两次 `accept --family` 不得改变任何字节；`unaccept` 只回滚 `reviewer=bulk:<family>` 且时间戳匹配的行，不碰人工逐条决定。
- `review_summary.md` 的计数必须与 `review.csv` 的聚合完全一致（按族、按队列、按 status）→ 否则 `SUMMARY_MISMATCH`。
- 批量接受后写入 `decisions.json` 的条目必须保留 `reviewer`（`bulk:<family>`）与批次时间戳；缺失 = `ERROR`（`BULK_DRIFT`）。
- `run.py` 在 `pending > 0` 时进入 `apply` 必须返回退出码 2，不能只警告后继续。

---

## 4. 报告格式

`validation.json`（`--corpus` 写 `validation-corpus.json`，`--rework` 写 `validation-rework.json`，都不覆盖 run 的 canonical `validation.json`）：

```json
{
  "schema": 1,
  "target": "26.4-rc-1",
  "summary": {"errors": 0, "warnings": 3, "infos": 12},
  "findings": [
    {
      "key": "block.minecraft.calcite_slab",
      "severity": "WARN",
      "code": "TERM_TEMPLATE",
      "message": "_slab 通常包含“半砖”，当前值为“方解石台阶”",
      "expected": "半砖",
      "actual": "方解石台阶",
      "evidence": ["block.minecraft.andesite_slab"]
    }
  ]
}
```

常用 `code`：

`JSON_INVALID`、`KEY_MISSING`、`KEY_UNKNOWN`、`PLACEHOLDER_MISSING`、`PLACEHOLDER_TYPE`、`PLACEHOLDER_ORDER`、`FORMAT_CODE`、`NEWLINE`、`WHITESPACE`、`TOO_LONG`、`TERM_TEMPLATE`、`EVIDENCE_UNKNOWN`、`SFC_MISSING`、`SFW_MISSING`、`BACKTRANSLATION_DRIFT`、`FEEDBACK_UNCONFIRMED`、`TERM_LEAK`、`REWORK_INCOMPLETE`、`OVERRIDE_MISSING`、`OVERRIDE_CONFLICT`、`RISK_UNSIGNED`、`QUEUE_INVALID`、`BULK_INELIGIBLE`、`SUMMARY_MISMATCH`、`BULK_DRIFT`、`PROGRESS_STALE`。

---

## 5. 26.3 现有语料审计结果

### 5.1 占位符/`%%`（对 `zh_cn`）

共 **4** 条不一致：

| 键 | 问题 | 级别 | 说明 |
|---|---|---|---|
| `chat.disabled.profile` | 删除了 `%s`，并删掉“再按一次以获取更多信息” | `ERROR` | 用户无法知道下一步操作 |
| `commands.item.block.set.success` | 官方 4 个实参（坐标 + 物品），项目只剩 2 个 | `ERROR` | 坐标信息丢失，命令反馈不完整 |
| `narration.suggestion` | `%1$s/%2$s` → `%1$d/%2$d` | `WARN` | 参数若是整数可工作；与官方类型不一致 |
| `narration.suggestion.tooltip` | 同上 | `WARN` | 同上 |

> 早期用 `en_us` 做基线时会出现 122 条“误报”，主要是官方中文的合法重排；改用 `zh_cn` 后收敛到 4 条。这条经验应写进校验器默认配置。

### 5.2 `§` 格式码

只有 1 条值包含 `§`：

- `enchantment.level.2 = "ln §oe§r²"`（官方 `II`）。这是故意的视觉玩笑，加入 allowlist；校验器不应因此报错。

### 5.3 换行/段落

共 **11** 条 `\n` 数量与 `zh_cn` 不同：

| 键 | 变化 | 判读 |
|---|---|---|
| `advancements.adventure.fall_from_world_height.description` | 0 → 1 | 加了“警告：小心别dropdead了” |
| `advancements.adventure.honey_block_slide.description` | 0 → 1 | 加了“警告：你可能会被它的声音恶心到” |
| `advancements.adventure.play_jukebox_in_meadows.description` | 0 → 1 | 可能加梗 |
| `advancements.nether.charge_respawn_anchor.description` | 0 → 1 | 可能加梗 |
| `block.minecraft.spawn.not_valid` | 0 → 1 | 改成两句对话 |
| `options.hideLightningFlashes.tooltip` | 0 → 1 | “简单来说就是只有电没有闪” |
| `mco.configure.world.close.question.line1` | 2 → 0 | **段落丢失**，含“不会取消订阅”等说明；需人看 |
| `multiplayer.disconnect.invalid_public_key_signature` | 1 → 0 | 合并成一句；需人看 |
| `options.graphics.fabulous.tooltip` | 1 → 0 | 合并成一句；需人看 |
| `options.graphics.fancy.tooltip` | 1 → 0 | 合并成一句；需人看 |
| `outOfMemory.message` | 6 → 3 | 大幅压缩；需人看 |

规则：段落增加通常 `INFO`；段落减少 `WARN`，且必须在 `notes` 说明“信息是否仍完整”。

### 5.4 首尾空白

4 条首尾空白异常：

- `commands.gamemode.success.self`（尾随空格）
- `structure_block.load_not_found`（尾随空格）
- `subtitles.entity.puffer_fish.flop`（尾随空格）
- `multiplayer.disconnect.banned_ip.expiration`（前置换行 `\n`）

建议新条目避免无理由的尾随空格；旧条目可保留，但审计报告应列出。

### 5.5 键集合与兼容

- `zh_meme` 8654 键；当前抓取的 26.3 `zh_cn` 8803 键；其中 101 条在 `zh_meme` 但不在该 `zh_cn` 中。
- 当前抓取的 26.3 `zh_cn` 有 **250** 键不在 26.3 的 `en_us`；但 `assetIndex` 是版本区间、旧版本 `zh_cn` 会滚动更新，所以这不等于它们在 26.3 发布时就存在，不能叫“中文先行”。它们正是 26.4 的 250 个候选，但来源只能记 `new_en_unknown_zh`。
- 校验器必须把“当前抓取有/无”与“发布时有/无”分开；没有 pinned base 快照时，不要基于 `en_us` 缺失过滤键，也不要把 `changed_zh` 写成 0。
- 这 101 条主要是 `createWorld.customize.*`（62）、`disconnect.*`、`menu.*`、`advMode.*` 等旧键。
- 历史 port 没有删除它们；默认 **retain**，不要自动清理。
- 删除需要单独决策，并确认不会影响旧版本模块。

### 5.6 英文变化

26.3 → 26.4-rc-1 有 312 条 `en_us` 变化；当前抓取的两版 `zh_cn` 哈希相同，但这只说明抓到了同一滚动对象，**不能证明历史未变**。

- 多数是大小写、引号、冠词、`Control`/`Command`、连字符等修饰性变化。
- 少数语义变化示例：`Join Code` → `Invite Code`、`3rd-party` → `Third-party`、`hidden` → `muted`。
- 因为当前抓取的中文相同、且英文变化多为修饰性，默认 `action = none`；若英文语义变化导致中文不再准确，人工升级为 `changed_zh`。`changed_zh` 本身仍要依赖 pinned base 快照。

### 5.7 sfc / sfw 覆盖

- 主文件 `zh_meme` 含 192 条“死”、59 条“失败”、64 条“菊♂爆”等；这些依赖 `lang_sfc` / `lang_sfw` 叠加。
- `sfc` 878 条中有 47 条旧键不在主文件；`sfw` 221 条中有 1 条旧键不在主文件。
- 这些旧键可能是为旧版本/旧模块保留的；不要因为“主文件没有”就删除。审计报告应分组：`active` / `legacy` / `orphan`。

---

## 6. Allowlist（需要显式登记）

```json
{
  "format_code": ["enchantment.level.2"],
  "placeholder_type": ["narration.suggestion", "narration.suggestion.tooltip"],
  "long_text": ["mco.*", "options.*.tooltip", "advancements.*.description"],
  "test_strings": ["translation.test.*"],
  "legacy_key_prefixes": ["achievement.", "createWorld.customize.", "advMode."],
  "term_exceptions": ["block.minecraft.example"]
}
```

Allowlist 不能是“永久免死金牌”：每次更新都要复核；新增条目必须写理由。

---

## 7. CI 建议

```bash
# 1) 结构
python -m json.tool modules/meme_resourcepack/assets/minecraft/lang/zh_meme.json > /dev/null
python -m json.tool modules/lang_sfc/add.json > /dev/null
python -m json.tool modules/lang_sfw/add.json > /dev/null

# 2) 校验（已实现）
python tools/lang_update/scripts/validate.py runs/26.4-rc-1
python tools/lang_update/scripts/validate.py runs/26.4-rc-1 --rework

# 2b) 人类接口断言（已实现）
python tools/lang_update/scripts/review.py summary --check   # 摘要与 CSV 聚合一致
python tools/lang_update/scripts/review.py status            # 有 pending 时退出码 2

# 3) 构建
node preset_build.js
```

退出码：

- `ERROR` 存在 → 4（与 [QUICKSTART.md](./QUICKSTART.md) §5 一致；CI 如按 1 判定，可在包装脚本里映射）。
- 只有 `WARN` → 0，但 PR 必须贴出 `validation.json` 摘要与人工解释。
- 构建失败 → 1。

---

## 8. 人工看 `WARN` 的顺序

1. 先看 `PLACEHOLDER_*` 和 `FORMAT_CODE`：这些最可能真坏。
2. 再看 `NEWLINE` 中“段落减少”的条目：是否丢了条件、免责声明、操作步骤。
3. 再看 `TERM_TEMPLATE`：是否是新词例外，还是漏改。
4. 最后看 `TOO_LONG`、`WHITESPACE`：UI 溢出/显示问题。
5. 每条 `WARN` 在 `review.csv` 的 `notes` 写一句理由；不要只点“通过”。
6. 回炉时先看 `FEEDBACK_UNCONFIRMED`：解析结果没确认，后面都不要看。
7. 再看 `REWORK_INCOMPLETE`、`TERM_LEAK`、`OVERRIDE_MISSING`、`OVERRIDE_CONFLICT`、`RISK_UNSIGNED`：这些会直接导致回炉失败或覆盖层不一致。
