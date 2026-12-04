# Runbook：26.3 → 26.4-rc-1

> 试跑日期：2026-12-04。目标版本来自 Mojang 版本清单的 `latest.snapshot`。
> 状态：**只读分析，未改动任何数据文件**。正式执行时按本文步骤操作。
> 注意：`26.4-rc-1` 是候选版，正式版可能再变；**每次换版本都要重跑差异，不要复用本文数字**。

---

## 0. 最省事路径（不想看细节就读这一节）

```bash
cd tools/lang_update
python scripts/run.py 26.4-rc-1          # 一条命令到评审点，默认断点续跑
python scripts/review.py summary         # 还剩多少、按族分组
# 0 pending 后
python scripts/run.py 26.4-rc-1 --until apply
```

人只处理 `queue=A`（约 60–90 条）和风险/术语签核；`B` 队列按族一键，`C` 队列抽检。命令、错误码、批量接受护栏见 [QUICKSTART.md](./QUICKSTART.md)。下面的分步命令保留给调试、CI 或某阶段失败时手工重跑。

> 状态：`run.py` / `review.py` / 分阶段脚本已实现（2026-12-04）。没配置模型时默认 `offline`（全 REVIEW）；想先看模板候选可用 `--provider heuristic`。

---

## 1. 版本事实

| 项 | 值 |
|---|---|
| 当前正式版 | `26.3` |
| 目标快照 | `26.4-rc-1` |
| `en_us` 键数 | 26.3: 8559 → 26.4-rc-1: **8805** |
| `zh_cn` 键数 | 26.3: 8803 → 26.4-rc-1: **8803** |
| `zh_meme` 键数 | **8654** |
| 缺失键（`zh_cn` 有、`zh_meme` 无；`new` 桶） | **250** |
| 官方中文变化（两边都有） | **unknown（当前抓取差异 0；不可证明历史）** |
| 英文原文变化（两边都有） | **312** |
| 从目标 `zh_cn` 消失、但 `zh_meme` 仍保留 | **101** |
| 只有英文、没有中文 | **2**（空值） |

> **口径提醒（已修正）**：250 条是“目标 `zh_cn` 有、`zh_meme` 没有”，**不能**据此断言它们是 26.4 新内容或“中文先行”。当前抓取的 26.3 `zh_cn` 也含它们，但 `assetIndex` 是**版本区间**，旧版本 `zh_cn` 会滚动更新，可能已经包含 26.4 的字符串；不能用今天的 26.3 抓取推断 26.3 发布时的状态。能确认的是：26.3 `client.jar` 的 `en_us` 没有这 250 条，26.4 的 `en_us` 有。术语基线用 **26.4-rc-1 的 `zh_cn`**；`origin` 默认 `new_en_unknown_zh`，不要默认 `translation_ahead`。

### 1.1 250 个待处理键的分布

| 前缀/族 | 数量 | 默认倾向 | 说明 |
|---|---:|---|---|
| `narration.` | 62 | KEEP/轻改 | 新的槽位、分组导航、用法文本 |
| `gui.` | 59 | REVIEW/轻改 | 好友、玩家选项、玩家互动、配方书 |
| `block.` | 25 | **MODIFY** | calcite、packed_ice、snow、ice、soulshale 族 |
| `subtitles.` | 18 | **MODIFY** | frostbite、ice、ice_ball 等 |
| `mco.` | 14 | KEEP | 上传错误；技术文本 |
| `options.` | 13 | KEEP/REVIEW | improvedFog、improvedTransparency、DXGI、sharePresence |
| `commands.` | 10 | KEEP/轻改 | effect 命令的新 `.new` 变体、参数错误 |
| `recipe_book_category.` | 10 | MODIFY/REVIEW | 配方书分类；参考 `itemGroup.*` |
| `item.` | 7 | **MODIFY** | 冻尸刷怪蛋、冰球、冰冻药水族、唱片 |
| `narrator.` | 5 | KEEP/轻改 | 与 narration 同组 |
| `menu.` | 4 | REVIEW | other_players、draft_report |
| `argument.` | 3 | KEEP | 参数错误 |
| `key.` | 3 | KEEP | 按键名 |
| `advancements.` | 2 | **MODIFY** | “还掷其身”进度 |
| `chat_screen.` | 2 | KEEP/REVIEW | 好友限制说明 |
| `entity.` | 2 | **REVIEW/MODIFY** | frostbite、ice_ball |
| `multiplayer.` | 2 | KEEP/REVIEW | 连接被拒、其他玩家屏幕 |
| `tutorial.` | 2 | REVIEW | other_players |
| `biome.` | 1 | **REVIEW** | ice_caves |
| `container.` | 1 | MODIFY | creative_inventory |
| `effect.` | 1 | **REVIEW** | freezing |
| `jukebox_song.` | 1 | KEEP | Hyper Potions - Flurry |
| `record.` | 1 | KEEP/轻改 | playingNext |
| `restrictions_screen.` | 1 | KEEP | 好友消息限制 |
| `upgradeWorld.` | 1 | KEEP | regions |

> 计数加总：250。

---

## 2. 第 0 步：准备

```bash
cd tools/lang_update
git status --short          # 必须干净，或确认只包含本次预期的文件
git rev-parse HEAD          # 记入 manifest
```

确认：

- [ ] 当前分支基于 `port/26.3`，且已包含 26.3 的数据。
- [ ] `state/pending.json` / `state/filters.json` 是旧缓存，**不要**作为 26.4 的输入；它们已在 `.gitignore`。
- [ ] 有网络访问 Mojang 版本清单与资源索引。
- [ ] 有 DSH 会话/模型可用（当前路由 `tokenplus/deepseek/deepseek-v4.1-flash-1017`）。

---

## 3. 第 1 步：构建语料

当前可用：

```bash
python scripts/make_table.py -v 26.4-rc-1 --workspace workspace/26.4-rc-1
```

> `make_table.py` 对旧版本抓取 `zh_cn` 时可能拿到滚动后的对象；本 runbook 只把 **26.4-rc-1** 当作用户要翻译的目标，历史 baseline 必须用已保存的快照，不要现抓 26.3 当历史。

产出：

- `workspace/26.4-rc-1/memified.csv`
- `workspace/26.4-rc-1/kept.csv`

预期：与 26.3 的表相比，`memified` / `kept` 的键数会变化；新键暂时不在表里（因为 `zh_meme` 还没有）。

阶段命令（已实现）：

```bash
python scripts/prepare.py 26.4-rc-1
```

会同时缓存 `cache/vanilla/26.4-rc-1/{en_us,zh_cn}.json` 与 `meta.json`，记录哈希。

---

## 4. 第 2 步：计算差异

当前 `scripts/gen_diff.py` 只能得到 `new` 桶：

```bash
python scripts/gen_diff.py 26.4-rc-1
# 输出 state/pending.json；值 = 官方 zh_cn
```

> 这 250 条在目标 `diff.json` 里应标 `origin = new_en_unknown_zh`（英文在 base 不存在、目标存在；中文历史未知）。**没有 base `zh_cn` 快照时不要标 `translation_ahead`。**

它**不会**告诉你：

- 官方中文当前抓取没有差异（0）；但 `assetIndex` 滚动，历史是否变过未知，需 pinned base。
- 英文原文变了多少（本次 312，多数不需要动作）。
- 哪些键被移除（本次 101，默认保留）。
- 哪些键只有英文（本次 2，跳过）。

所以正式流程使用：

```bash
python scripts/diff.py runs/26.4-rc-1
```

预期 `diff.json` 的计数与第 1 节一致。若不一致，先查版本/资源索引，不要继续。

### 4.1 旧缓存对照

26.3 的 `state/pending.json` 有 436 条；与 26.4 的 250 个新键**交集为 0**。这证明它是上一批的缓存，不能直接复用。

---

## 5. 第 3 步：分诊

按族分批，先跑便宜的分诊（可用 Qwen3.7-Flash 或 DeepSeek 非思考模式）：

```bash
python scripts/generate.py runs/26.4-rc-1 --stage triage --model qwen3.7-flash
```

分诊后，人工先看所有 `REVIEW`，确认“哪些真的需要裁决”，再进入候选生成。

### 5.1 默认分诊建议

| 族 | 默认 | 需要人先看 |
|---|---|---|
| `block.*`（25） | MODIFY | 新基名（brittle_ice、ice_crystal、icicle、soulshale） |
| `subtitles.*`（18） | MODIFY | frostbite / ice 的动作措辞 |
| `item.*`（7） | MODIFY | 药水族模板、唱片 |
| `advancements.*`（2） | MODIFY | 官方标题“还掷其身”已是成语 |
| `entity.*`（2） | REVIEW | frostbite 官方“冻尸”已是双关 |
| `biome.*`（1） | REVIEW | ice_caves |
| `effect.*`（1） | REVIEW | freezing 与“冷冰冰”体系 |
| `recipe_book_category.*`（10） | MODIFY/REVIEW | 是否沿用 `itemGroup.*` 的“造房子用的”风格 |
| `gui.*`（59） | REVIEW/轻改 | 好友/玩家选项/举报；法律与隐私 |
| `narration.*`（62） | KEEP/轻改 | 是否统一 `Enter → 回车` |
| `mco.*`（14） | KEEP | 上传错误不要强行玩梗 |
| `options.*`（13） | KEEP | 技术 tooltip |
| `commands.*`（10） | KEEP/轻改 | effect 术语 buff/对象 |
| `argument.*` / `key.*` | KEEP | 技术名 |
| `jukebox_song.*` / `record.*` | KEEP | 曲名/作者 |

### 5.2 关键新族

#### calcite 族（12 个）

`calcite_pillar`、`calcite_slab`、`calcite_stairs`、`calcite_wall`、`polished_calcite`、`polished_calcite_slab`、`polished_calcite_stairs`、`polished_calcite_wall`、`polished_calcite_bricks`、`polished_calcite_brick_slab`、`polished_calcite_brick_stairs`、`polished_calcite_brick_wall`。

- 基名：`block.minecraft.calcite = 凯尔希`。
- 预期：`凯尔希半砖` / `凯尔希楼梯` / `凯尔希墙` / `凯尔希柱子`；`polished_` 用“使用了打磨工艺进行加工的…”。
- 风险：官方全部是“方解石…”，直接照抄会破坏既有基名。

#### packed_ice 族（5 个）

`packed_ice_bricks`、`packed_ice_brick_slab`、`packed_ice_brick_stairs`、`packed_ice_brick_wall`、`chiseled_packed_ice`。

- 基名：`block.minecraft.packed_ice = 商 品 冰`（带空格）。
- 待定：新变体是否保留空格节奏（`商 品 冰 砖` vs `商品冰砖`）。
- 预期进 `REVIEW` 或由人统一定调。

#### snow 族（4 个）

`snow_bricks`、`snow_brick_slab`、`snow_brick_stairs`、`snow_brick_wall`。

- 基名：`block.minecraft.snow = 思诺怀特`、`snow_block = 思诺怀特块`。
- 预期：`思诺怀特砖` / `思诺怀特砖半砖`。
- 风险：官方“雪砖”很自然；如果人认为“思诺怀特”只适合雪本身，可能 KEEP 官方。

#### ice / soulshale（4 个）

`brittle_ice`、`ice_crystal`、`icicle`、`chiseled_soulshale`；另有 `biome.minecraft.ice_caves` 单独归入生物群系。

- `ice` 既有：`ice = 冰，水为之而寒于水`、`blue_ice = 滑滑冰`、`frosted_ice = 霜冰`、`powder_snow = 更雪的雪`。
- `soul` 既有：`soul_sand = 亡魂沙`、`soul_soil = 亡魂泥`。
- 候选：`亡魂页岩`（soulshale）；`冰锥`/`冰晶`/`脆冰` 需要人定。
- 这些是新概念，**不要**只凭一条 `凯尔希` 的类推强行造梗。

#### frostbite / freezing（约 21 个）

- `entity.minecraft.frostbite` 官方 **冻尸**（谐音“冻死”）；`entity.minecraft.ice_ball` 官方 **冰球**。
- `item.minecraft.frostbite_spawn_egg`、`item.minecraft.ice_ball`。
- 5 条 `subtitles.entity.frostbite.*`、2 条 `subtitles.entity.ice_ball.*`、`subtitles.entity.zombie.converted_to_frostbite`、`subtitles.entity.drowned.converted_to_zombie`、`subtitles.entity.parrot.imitate.frostbite`。
- `effect.minecraft.freezing` + 4 条药水/箭。
- `advancements.adventure.what_goes_around_comes_around.title/description`（还掷其身 / 用冰球杀死冻尸）。
- 这是本次最集中的“新内容语义网”，建议单独一批、人工全程参与。

#### 社交 UI（约 60–70 个）

- `gui.friends.*`：已有 76 条历史，`friend = 好基友`、`accept = 中`、`decline = 不中`。
- `gui.player_options.*`、`gui.player_interactions.*`：新屏幕，参考 `gui.socialInteractions.*` 的“唠嗑 / 屏蔽 / 菊♂爆”。
- `gui.abuseReport.draft.*`：举报草稿，参考既有 `gui.abuseReport.*`；法律/隐私措辞优先。
- `gui.recipebook.*`：参考 `gui.recipebook.search_hint = 百度一下……`、`toggleRecipes.*`。
- `menu.other_players`、`menu.disconnect.draft_report.tooltip`、`chat_screen.restricted_friends_only*`、`restrictions_screen.*`。

#### narration（约 67 个）

- 62 条 `narration.*` + 5 条 `narrator.*`。
- 历史模板：`Press Enter to ...` → **按下回车键以…**；`Left-click to ...` → **单击鼠标左键…**；`Slot` → **槽位**；`Empty` → **空**。
- 默认 KEEP/轻改；不要逐条造梗。

#### mco 上传错误（14 个）

`mco.upload.error.*`：技术错误，默认 KEEP。历史 `mco.upload.close.failure = 土豆关不掉…` 是少数例外；不要给每个错误都加“土豆”。

#### options（13 个）

`options.improvedFog*`、`options.improvedTransparency.*`、`options.preferDXGIPresent*`、`options.sharePresence.*`、`options.graphicsApi.vulkanNonExperimental`。

历史 `options.improvedTransparency` 系列是 KEEP；新 tooltip 若改写，不要删技术条件。

#### commands（10 个）

`commands.effect.*.new`、`commands.effect.give.failed.*`、`commands.function.error.validation`、`argument.pattern.not_matched`、`argument.resource.validation_failed`、`argument.time.tick_count_too_high`。

- 既有术语：`buff`、`对象`、`进步`。
- 保留 `%s` / `%1$s` 等；命令反馈不要删信息。

---

## 6. 第 4 步：生成候选

```bash
python scripts/generate.py runs/26.4-rc-1 --stage candidates \
  --model deepseek-v4.1-flash \
  --batch-size 20 \
  --families block,item,subtitles,advancements
```

建议顺序：

1. `block` / `item`：模板清晰，先跑，建立信心。
2. `subtitles` / `advancements`：创意多，人看。
3. `gui` / `narration`：量大，分批，轻改优先。
4. `mco` / `options` / `commands` / `argument`：保守，KEEP 优先。
5. `entity` / `biome` / `effect`：最后单独做，人工全程。

每批产出写入 `candidates.jsonl`；失败/低置信度进 `REVIEW`。

---

## 7. 第 5 步：校验

```bash
python scripts/validate.py runs/26.4-rc-1
```

必须为 0 个 `ERROR`。重点看：

- 所有新键都有候选/决定。
- 占位符与 `zh_cn` 绑定一致；`%1$s` / `%2$s` 没有被交换。
- `§`、`%%`、换行没有被误改。
- `_slab → 半砖`、`_stairs → 楼梯`、`_wall → 墙` 等术语一致。
- `packed_ice` 的空格、`snow` 的“思诺怀特”是否被一致处理。

---

## 8. 第 6 步：人工评审

先用摘要决定“看什么”，不要从第一行开始读：

```bash
python scripts/review.py summary            # 分族：队列 A/B/C 计数、校验、术语命中
python scripts/review.py list --queue A     # 必须逐条的那 60–90 条
python scripts/review.py status             # 剩多少、能否 apply
```

三个队列（判定规则见 [FRAMEWORK.md](./FRAMEWORK.md) 4.5，护栏见 [QUICKSTART.md](./QUICKSTART.md) 3.1）：

| 队列 | 内容 | 做法 |
|---|---|---|
| `A` 逐条 | 所有 `REVIEW`；带风险/格式 flag 或低置信的 `MODIFY` | 一条一条决定，不能批量 |
| `B` 按族 | 高置信、无 flag、校验通过的 `MODIFY`；全部 `KEEP` | `review.py accept --family block`，或看摘要后一键 |
| `C` 抽检 | 每族 10–20% 已接受条目 | 只记录，不阻塞；重点看 `mco` / `options` / `narration` 是否误删信息 |

每条 `A` 队列条目至少留下：

- `decision`：`accepted` / `edited` / `rejected` / `rework`。
- `sfc_value` / `sfw_value`：需要覆盖时填；不确定就留空，让人在 `feedback` 里写清楚。
- `feedback`：自然语言理由、补充、范围、`sfc`/`sfw` 要求；解析后需确认。
- `notes`：给本人/后来人看的简短说明。
- `reviewer`：人名/代号。
- 如打回或改术语：`decision=rework`，在 `feedback` 写清楚，不要直接改 `zh_meme`；回炉流程见 [FRAMEWORK.md](./FRAMEWORK.md) 第 3.2 节。

批量接受是“有护栏的快捷方式”，不是“全选通过”：`REVIEW`、风险 flag、`term_revision_id`、带 `sfc`/`sfw` 的条目永远留在 `A` 队列。撤销用：

```bash
python scripts/review.py unaccept --family block --since 2026-12-04T15:00:00+08:00
```

完成后：

```bash
python scripts/finalize_review.py runs/26.4-rc-1
```

生成 `decisions.json`。`REVIEW` 仍有 `pending` → 阻断。

---

## 9. 第 7 步：应用

```bash
python scripts/run.py 26.4-rc-1 --until apply   # 先落 decisions 再应用；有 pending 会拒绝
# 或者分步：
python scripts/apply.py runs/26.4-rc-1 --write
```

会做：

1. 读取 `decisions.json`，合并进 `zh_meme.json`。
2. 按 4 空格、`sort_keys`、UTF-8 写回。
3. 从**全量** `zh_meme` 重建 `lang_sfc/add.json`、`lang_sfw/add.json`（不是只看本次 pending）。
4. 输出 `apply-report.md`：新增/修改/保留/删除、sfc/sfw 增量、冲突。

应用前先看 `git diff`；应用后重复执行一次，确认幂等（无新 diff）。

---

## 10. 第 8 步：验证与发布

```bash
node ../../preset_build.js
python scripts/audit.py runs/26.4-rc-1
```

检查：

- [ ] `zh_meme.json` 可解析，键数符合预期（8654 + 250 = 8904；若删除兼容键则相应减少）。
- [ ] `lang_sfc` / `lang_sfw` 覆盖所有敏感词；旧键分组列出。
- [ ] `node preset_build.js` 成功；至少加载一个预设包。
- [ ] 抽样进游戏：方块名、字幕、进度、命令输出、好友/举报界面、narration。
- [ ] `metrics.json` 记录成本、接受率、改写率、人工耗时。
- [ ] 更新 `docs/STYLE_PLAYBOOK.md`（新基名/后缀/术语）与 `manifest.json`。

---

## 11. 需要人先拍板的问题

这些问题不建议让模型“自己决定”，应在生成前定调：

1. `packed_ice` 的空格节奏是否延续到 `_bricks` / `_slab`？（`商 品 冰 砖` vs `商品冰砖`）
2. `snow` 族是否统一用“思诺怀特”，还是只在 `snow` / `snow_block` 保留，新砖用官方“雪砖”？
3. `frostbite`：保留官方“冻尸”，还是改成“冻死”/“冷冻姜丝”？
4. `freezing` 效果/药水：是否用“冷冰冰”体系？
5. `soulshale`：`亡魂页岩` 还是 `灵魂页岩`？
6. `ice_caves`：`冰封洞穴`（官方）还是另起（如“冰窖”）？
7. `narration` 62 条：是否统一 `Enter → 回车`、`Left-click → 单击鼠标左键`？还是整组 KEEP？
8. `recipe_book_category`：沿用 `itemGroup.*` 的“造房子用的/吃吃喝喝”，还是保留官方“建筑方块/食物”？
9. `gui.player_options` / `gui.player_interactions`：用“好基友”还是“玩家”？
10. `mco.upload.error.*`：是否允许个别轻改（如“土豆”）？还是整组 KEEP？

---

## 12. 本次试跑的边界

- 本文的 250 / unknown / 312 / 101 / 2 是**只读**比对结果（`unknown` 指 `changed_zh` 无 pinned base），没有写入任何数据文件。
- 没有生成候选译文；第 8 节的表是“演算示例”，不是定稿。
- 没有修改 `zh_meme.json`、`lang_sfc`、`lang_sfw`。
- 正式执行前，先确认 `26.4-rc-1` 仍是目标；如果已发正式版，重新跑第 1–2 步。
