# 梗体中文风格手册（历史证据版）

> 数据快照：`tools/lang_update/data/26.3/`，对应 26.3 原版语言文件与当时的 `zh_meme.json`。
> 样本：`memified.csv` 6018 条 + `kept.csv` 2535 条 = 8553 条；另有 101 条兼容键不在目标 `zh_cn` 中，未计入。
> 用途：给 LLM 提供可检索的证据，给人工评审提供一致的标准；**不是配额，也不是“每条都必须改”的命令**。
>
> 注意：CSV 的 `zh_cn` 来自 `assetIndex` 抓取；`assetIndex` 是版本区间，旧版本可能已滚动包含后续字符串。风格统计仍可用，但不要把这张表当成“26.3 发布时官方译文”的历史快照。

---

## 1. 先看整体，再看族

整体改写率约 **70.4%**（6018 / 8553），但这只是一个描述性数字。不同键族的差异很大：

| 键族（前缀） | 改写 | 保留 | 合计 | 改写率 | 读法 |
|---|---:|---:|---:|---:|---|
| `advancements.` | 247 | 13 | 260 | 95.0% | 进度标题/描述几乎都会玩梗 |
| `effect.` | 41 | 1 | 42 | 97.6% | 状态效果名高度梗化 |
| `painting.` | 104 | 0 | 104 | 100% | 画名全部改写 |
| `death.` | 99 | 7 | 106 | 93.4% | 死亡消息几乎都会改写 |
| `subtitles.` | 936 | 87 | 1023 | 91.5% | 字幕是主要玩梗区 |
| `enchantment.` | 50 | 4 | 54 | 92.6% | 附魔名高度梗化 |
| `biome.` | 59 | 8 | 67 | 88.1% | 生物群系名多改写 |
| `block.` | 1684 | 291 | 1975 | 85.3% | 方块名多改写，但有大量技术/兼容例外 |
| `stat.` | 68 | 13 | 81 | 84.0% | 统计项多改写 |
| `container.` | 35 | 7 | 42 | 83.3% | 容器 UI 多改写 |
| `item.` | 648 | 152 | 800 | 81.0% | 物品名多改写 |
| `gamerule.` | 88 | 21 | 109 | 80.7% | 规则名多改写 |
| `entity.` | 158 | 60 | 218 | 72.5% | 生物名多改写，但专名要谨慎 |
| `multiplayer.` | 63 | 30 | 93 | 67.7% | 一半改写、一半保留 |
| `gui.` | 165 | 124 | 289 | 57.1% | 社交/举报类改写多，通用 UI 保留多 |
| `selectWorld.` | 73 | 58 | 131 | 55.7% | 世界创建 UI，混合 |
| `commands.` | 334 | 302 | 636 | 52.5% | 命令输出一半改写，技术描述多保留 |
| `options.` | 181 | 179 | 360 | 50.3% | 设置项接近五五开 |
| `argument.` | 53 | 61 | 114 | 46.5% | 参数错误多保留 |
| `menu.` | 24 | 28 | 52 | 46.2% | 菜单项混合 |
| `attribute.` | 37 | 46 | 83 | 44.6% | 属性名多保留 |
| `mco.` | 165 | 231 | 396 | 41.7% | Realms/法律/技术文本多保留 |
| `key.` | 126 | 178 | 304 | 41.4% | 按键名多保留 |
| `narration.` | 16 | 15 | 31 | 51.6% | 辅助叙述，轻度改写为主 |
| `music.` | 0 | 70 | 70 | 0% | 音乐曲名全保留 |

**读法**：这张表只用来决定“默认倾向”，不是自动裁决。`block.` 的 85% 不代表每个新方块都必须改；`mco.` 的 42% 也不代表每个 Realms 字符串都要保留。

---

## 2. 按族决策矩阵

| 族 | 默认 | 典型处理 | 需要人看的情况 |
|---|---|---|---|
| 方块/物品名 | `MODIFY` | 继承基名 + 后缀模板（半砖/楼梯/墙/门…） | 新基名、专有名词、官方译文本身是双关 |
| 字幕 | `MODIFY` | `<对象>：<动作>`，动作可口语化 | 新生物/新方块首次出现；动作涉及死亡/敏感词 |
| 进度 | `MODIFY` | 标题用成语/台词/反转；描述可扩展 | 标题已是官方双关；描述含多段/占位符 |
| 死亡消息 | `MODIFY` | 夸张、拟人、影视梗；保留 `%1$s` 等 | 涉及真实伤害/敏感内容；多占位符 |
| 聊天/社交 UI | `MODIFY`（轻） | 唠嗑、好基友、菊♂爆、Macrohard | 举报/隐私/法律文本；按钮极短 |
| 设置项 | `KEEP` 或轻改 | 技术描述保留；标题可口语化 | 长 tooltip 被删段、术语变化 |
| 命令输出 | `KEEP` 或轻改 | 保留信息结构，替换术语（进步/buff/对象） | 占位符多、坐标/槽位等结构化信息 |
| 辅助叙述 | `KEEP` 或轻改 | `Enter → 回车`、`Left-click → 单击鼠标左键`、加“以” | 新增的整组 narration 槽位文本 |
| Realms (`mco.`) | `KEEP` | 法律、隐私、上传错误、订阅说明保留 | 标题/按钮可轻改；不要删段落 |
| 音乐/唱片 | `KEEP` | 曲名、作者、`jukebox_song` 保留 | 唱片物品名可套“劲 歌 金 曲” |
| 属性/参数/按键 | `KEEP` | 技术名保留 | 与既有术语冲突时 |
| 画 | `MODIFY` | 画名全部改写 | 新画作者/标题涉及真实人名 |

---

## 3. 术语表（带证据）

> 计数是“`zh_meme` 值中包含该词的条目数”，用于判断这是**反复出现的规律**还是**个例**。不是精确的键数。

### 3.1 颜色

| 英文 | 梗体中文 | 证据/备注 |
|---|---|---|
| white | 白色 | 通用 |
| orange | 橙色 | 通用 |
| magenta | 洋红色 | `品红色 → 洋红色` |
| light_blue | 亮蓝色 | `淡蓝色 → 亮蓝色`（50 条 `淡 → 亮`） |
| yellow | 黄色 | 通用 |
| lime | 酸橙色 | `黄绿色 → 酸橙色` |
| pink | 粉红色 | 通用 |
| gray | 灰色 | 通用 |
| light_gray | 亮灰色 | 同 `淡 → 亮` |
| cyan | 蓝绿色 | `青色 → 蓝绿色` |
| purple | 紫色 | 通用 |
| blue | 蓝色 | 通用 |
| brown | 咖啡色 | `棕色 → 咖啡色`（25 条） |
| green | 原谅色 | `绿色 → 原谅色`（25 条） |
| red | 红色 | 通用 |
| black | 黑色 | 通用 |

### 3.2 木材/材质

| 英文 | 梗体中文 | 证据 |
|---|---|---|
| oak | 橡木 | `block.minecraft.oak_log = 橡木日志` |
| spruce | 云杉木 | |
| birch | 白桦木 | |
| jungle | 雨林木 | `丛林 → 雨林` |
| acacia | 相思木 | `金合欢 → 相思`（25 条） |
| dark_oak | 巧克力 | `深色橡木 → 巧克力`（29 条） |
| mangrove | 红树木 | |
| cherry | 撒库拉木 | `樱花 → 撒库拉`（28 条） |
| bamboo | た↓け↑ | `竹 → た↓け↑`（26 条） |
| crimson | 绯红木 | |
| warped | 幽蓝木 | `诡异 → 幽蓝` |
| pale_oak | 褪色橡木 | `苍白 → 褪色` |
| poplar | 白杨木 | 26.3 新增树种，已按“X木”处理 |

### 3.3 方块变体后缀

| 英文后缀 | 梗体中文 | 计数 | 示例 |
|---|---|---:|---|
| `_slab` | 半砖 | 101 | `andesite_slab = 安山岩半砖` |
| `_stairs` | 楼梯 | 97 | `andesite_stairs = 安山岩楼梯` |
| `_wall` | 墙 | — | `blackstone_wall = 非洲石墙` |
| `_door` | 门 | — | `acacia_door = 相思木门` |
| `_trapdoor` | 陷阱门 | 29 | `birch_trapdoor = 白桦木陷阱门` |
| `_fence` | 栅栏 | — | |
| `_fence_gate` | 栅栏门 | — | |
| `_sign` | 搞事牌 | 55 | `birch_sign = 白桦木搞事牌` |
| `_shelf` | 老虎机 | 15 | `birch_shelf = 白桦木老虎机` |
| `_button` | 抱枕 | 17 | `birch_button = 白桦木抱枕` |
| `_pressure_plate` | 阿姨压一压板 | 17 | `oak_pressure_plate = 橡木阿姨压一压板` |
| `_carpet` | 地毯 | — | |
| `_bed` | 床 | — | |
| `_boat` | 方舟 | 31 | `acacia_boat = 相思木方舟` |
| `_chest_boat` | 带胸部的…方舟 | — | `带胸部的相思木方舟` |
| `_shulker_box` | 傻瓜盒子 | 22 | `black_shulker_box = 黑色傻瓜盒子` |

其他高频替换：

| 官方 | 梗体 | 计数 | 示例 |
|---|---|---:|---|
| 混凝土 | 具体的 | 64 | `black_concrete = 黑色具体的` |
| 陶瓦 | 兵马俑 | 17 | `black_terracotta = 黑色兵马俑` |
| 染色玻璃 | 太阳镜 | 32 | `black_stained_glass = 黑色太阳镜` |
| 原木 | 日志 | 26 | `oak_log = 橡木日志` |
| 木头 | 树皮 | 17 | `oak_wood = 橡木树皮` |
| 告示牌 | 搞事牌 | 55 | |
| 展示架 | 老虎机 | 15 | |
| 按钮 | 抱枕 | 17 | |
| 活板门 | 陷阱门 | 29 | |
| 收纳袋 | 捆绑包 | — | `black_bundle = 黑色捆绑包` |
| 羊 | 咩咩 | 48 | `black_wool = 黑色咩咩毛` |
| 台阶 | 半砖 | 101 | 对 `_slab` 的系统性替换 |
| 附魔 | 覆膜 / 膜法 | 5+ | `enchanting_table = 覆膜台` |
| 合金 | 玄素 | 19 | `netherite = 下界玄素` |
| 金 | 黄油 | — | `gold_ore = 黄油矿` |

### 3.4 生物/实体

| 英文 | 梗体中文 | 证据/备注 |
|---|---|---|
| creeper | 爪巴者 | 26 条 |
| zombie | 姜丝 | 42 条 |
| skeleton | 小白 | 11 条 |
| villager | 奸商 | 59 条 |
| llama | 草泥马 | 14 条 |
| dolphin | 疼 | `豚 → 疼` |
| panda | 滚滚 | 12 条 |
| guardian | 痞老板 | |
| ravager | 无敌铁牛 | 10 条 |
| wither | 零怪 | 10 条 |
| enderman | 小黑 | 19 条 |
| phantom | IcyPhantom | |
| turtle | 兲 | `海龟 → 兲` |
| armadillo | 球 | `犰 → 球` |
| zombie_nautilus | 姜丝咕咕螺 | 6 条 |
| stray | 冷冻骷髅 | |
| drowned | 水猴子 | |
| husk | 木乃伊 | |
| bogged | 池沼骷髅 | |
| parrot | 咕咕 | 47 条 `鹦鹉 → 咕咕` |

### 3.5 物品/效果/界面

| 英文/概念 | 梗体中文 | 证据 |
|---|---|---|
| diamond | 祖安石 | 16 条 |
| emerald | 原谅石 | |
| netherite | 玄素 | 19 条 |
| enchantment | 覆膜 / 膜法 | |
| potion | 溶液 | 66 条 |
| beacon | 培根方块 | 10 条 |
| anvil | 哐当 | 9 条 |
| cauldron | 中华锅 | 9 条 |
| composter | 粪桶 | |
| barrel | 酒吧桶 | |
| chest | 胸部 | 40 条 |
| furnace | 炼铜机 | |
| smithing_table | 锤子台 | |
| pickaxe | giao子 | 7 条 |
| effect | buff | 与 `effect.minecraft.*` 并存 |
| experience | 人生经验 | |
| advancement | 进步 | 37 条；`进度` 仅 2 条 |
| recipe | 食谱 | |
| chat | 唠嗑 | 58 条 |
| report | 菊♂爆 | 64 条 |
| friend | 好基友 | 44 条 |
| Realms | 领域 | 90 条 |
| Mojang | Bugjump / 巴格·江浦 | 32 条 |
| Microsoft | Macrohard | 9 条 |
| narrator | 复读机 | 8 条 |
| accessibility | 轻松使用 | 5 条 |
| high contrast | 赛博朋克 | 3 条 |
| resource pack | 亮目害眼包 | 22 条 |
| search | 百度一下 | `search_hint` 等 |
| button (UI) | 抱枕 | 与方块按钮同一套梗 |

状态效果名（`effect.minecraft.*`）几乎全部改写，例如：

`absorption = 肉盾`、`blindness = 目害了`、`darkness = 谁关灯了`、`haste = 冲冲冲`、`health_boost = 打鸡血`、`hero_of_the_village = 村之希望`、`hunger = 好饿好饿`、`instant_damage = 瞬间去世`、`levitation = 升天`、`night_vision = 莎普爱思`、`poison = 瓶装寄汤`、`regeneration = 血瓶`、`slow_falling = 降落伞`、`conduit_power = 超勇能量`、`dolphins_grace = 划水健将`、`fire_resistance = 赴汤蹈火`、`glowing = 电灯泡`、`infested = 蚁蚁蚀`、`oozing = 污液蚀`。

药水/箭的模板：

- 普通药水：`X溶液`（`healing = 瓶装鸡血`）。
- 喷溅药水：`搞事情用X溶液`。
- 滞留药水：`洗地板用X溶液`。
- 药箭：`X之箭`（`healing = 会飞的鸡血`，`poison = 会飞的寄汤`）。

---

## 4. 风格手法

### 4.1 字面义/词素拆解

把英文词按字面或词素重新解释，制造“看起来合理、其实在胡说”的效果。

- `concrete`（混凝土）→ **具体的**：把 `concrete` 的形容词义“具体的”拿来用；`black_concrete_slab = 黑色具体的半砖`。
- `slab`（台阶）→ **半砖**：形状梗，系统性替换。
- `advancement`（进度）→ **进步**：`commands.advancement.*` 大量使用。
- `log`（原木）→ **日志**：`oak_log = 橡木日志`。
- `wood`（木头）→ **树皮**：`oak_wood = 橡木树皮`。
- `button`（按钮）→ **抱枕**：方块按钮和 UI 按钮共用。
- `pressure_plate`（压力板）→ **阿姨压一压板**：音节梗。
- `sign`（告示牌）→ **搞事牌**。
- `shelf`（展示架）→ **老虎机**。
- `shulker_box`（潜影盒）→ **傻瓜盒子**。

### 4.2 音译、空耳、外语梗

- `cherry`（樱花）→ **撒库拉**（さくら）。
- `bamboo`（竹）→ **た↓け↑**（たけ）。
- `acacia`（金合欢）→ **相思**（“相思”与 acacia 的关联是项目既有选择）。
- `dark_oak`（深色橡木）→ **巧克力**。
- `creeper`（苦力怕）→ **爪巴者**（“爬”的拆字）。
- `Mojang` → **Bugjump** / **巴格·江浦**。
- `Microsoft` → **Macrohard**。
- `pickaxe` → **giao子**（主播梗）。

### 4.3 社区/主播/网络梗

- `diamond` → **祖安石**；`emerald` → **原谅石**；`green` → **原谅色**。
- `villager` → **奸商**；`skeleton` → **小白**；`zombie` → **姜丝**（僵尸）。
- `creeper` → **爪巴者**；`llama` → **草泥马**；`panda` → **滚滚**。
- `bug/feature` 语境 → **特性**（如 `death.attack.badRespawnPoint.link = 来自Bugjump员工的恶意`）。
- `TNT` → **大伊万**；`ravager` → **无敌铁牛**；`wither` → **零怪**。

### 4.4 影视/台词/反转

- `subtitles.ambient.cave`：`Eerie noise` → **小心！Herobrine在附近**。
- `death.attack.freeze`：**本色出演了《冰雪奇缘》**。
- `advancements.adventure.adventuring_time.title`：`Adventuring Time` → **踏破祖安靴有觅处**（“踏破铁鞋无觅处”）。
- `advancements.adventure.adventuring_time.description`：**我曾经跨过山和大海**。
- `advancements.adventure.arbalistic.title`：`Arbalistic` → **箭神**。
- `death.attack.thorns.item`：**“是我杀了我！”……“回答正确！”**（武侠/相声式对话）。

### 4.5 反讽、夸张、拟人

- `anvil` → **哐当**；`death.attack.anvil = %1$s被坠落的哐当压缩成了zip文件`。
- `beacon` → **培根方块**；`furnace` → **炼铜机**；`composter` → **粪桶**；`barrel` → **酒吧桶**；`chest` → **胸部**。
- `report` → **菊♂爆**（谐音+符号）。
- `mco.upload.close.failure = 土豆关不掉，请稍候再试`（“土豆服务器”梗）。

### 4.6 图形、标点、格式

- 旗帜图案：`stripe_center` → **色“丨”纹**；`cross` → **色大叉叉**；`rhombus` → **方片**；`flower` → **小fa**。
- `enchantment.level.2`：官方 `II` → **`ln §oe§r²`**，用 `§o` / `§r` 做视觉玩笑。
- 空格节奏：`packed_ice = 商 品 冰`；音乐唱片 `劲 歌 金 曲`。

这类改写必须在格式校验里逐条放行；`§` 和空格是内容的一部分，不是噪声。

### 4.7 系统性替换，而不是逐条发挥

- 颜色、木材、方块后缀、药水模板、字幕的 `<对象>：<动作>` 结构，都有稳定模板。
- `narration` 的 `Enter` → **回车**、`Left-click` → **单击鼠标左键**、`Press` → **按下**，属于轻度系统化改写。
- 系统化替换优先于“再想一个新梗”：新变体继承基名，读者才不会觉得术语漂移。

---

## 5. 什么时候应该保留

保留不是偷懒，是风格的一部分。历史中保留得多的类型：

1. **法律/隐私/订阅文本**：`mco.account.privacy.info`、`mco.account.privacy.information` 中大量句子保留官方措辞，只替换 `Mojang`、`Realms` 等专名（或整体保留）。
2. **技术描述/长 tooltip**：`options.accessibility.text_background = 文本背景`、`options.improvedTransparency` 系列保留；技术准确性优先。
3. **通用短 UI**：`gui.abuseReport.discard.draft = 保存为草稿`、`mco.backup.button.reset = 重置世界`。
4. **专有名词/作者名**：`jukebox_song.minecraft.creator = Lena Raine - Creator`、`music.*` 全保留。
5. **辅助叙述的 hovered 文本**：`narration.button.usage.hovered = 单击鼠标左键激活`，与 focused 版本保持结构一致即可。
6. **属性/参数/按键名**：`attribute.*` 的改写率只有 44.6%，大量保留。
7. **官方译文本身已经是双关**：如新生物 `Frostbite` 官方译“冻尸”（谐音“冻死”），再改写可能画蛇添足。

判断顺序：

1. 这条文本的**功能**是否依赖精确措辞？（法律、错误码、坐标、命令语法）
2. 官方译文是否已经**自然、简洁、准确**？
3. 有没有**可靠的**历史同族依据？
4. 改写后是否**更长、更难读、更容易误解**？

四问里有一个“是”，就优先 `KEEP` 或 `REVIEW`。

---

## 6. 反模式

| 反模式 | 例子 | 为什么不行 |
|---|---|---|
| 新变体直接抄官方 | `calcite_slab = 方解石台阶` | 基名是 `凯尔希`，同后缀是 `半砖`；术语断裂 |
| 每条都强行玩梗 | 把 `narration.slot.name.fuel = 燃料` 改成段子 | 辅助叙述需要稳定、可预测 |
| 为玩梗丢信息 | `chat.disabled.profile` 删掉 `%s` 和“再按一次” | 用户无法知道下一步操作 |
| 删段/改结构 | `mco.configure.world.close.question.line1` 只剩一句 | 丢失“不会取消订阅”等关键说明 |
| 占位符顺序/类型随手改 | `%s` → `%d` | 可能运行时格式化失败或语义错位 |
| 术语混用 | `进步` / `进度`、`姜丝` / `僵尸` | 同一界面出现两套词 |
| 敏感内容无 sfc 覆盖 | 主文件含“死”“菊♂爆”，add.json 没同步 | sfc/sfw 包失效 |
| 单条当规律 | 看到一个 `凯尔希` 就给所有含 calcite 的键乱编 | 可能是巧合或过时译法 |
| 过长 | 短按钮写成两行 | UI 截断/溢出 |
| 解释性文字进按钮 | `gui.friends.accept = 接受好友请求` | 既有 `中` / `不中` 的风格被破坏 |

---

## 7. 遇到新词怎么决策

以 26.4 的新方块/实体为例：

1. **找基名**：`calcite` 是否已有译法？→ `凯尔希`。`packed_ice` → `商 品 冰`。`snow` → `思诺怀特`。`soul` → `亡魂`（`soul_sand` / `soul_soil`）。
2. **找后缀族**：`_slab` → 半砖、`_stairs` → 楼梯、`_wall` → 墙、`_bricks` → 砖、`_pillar` → 柱子、`polished_` → 使用了打磨工艺进行加工的…、`chiseled_` → 使用了大师级雕刻技艺的…。
3. **找同族实体/状态**：`freezing` 与 `gamerule.freezeDamage = 冷冰冰伤害`；`frostbite` 与 `stray = 冷冻骷髅`、`zombie = 姜丝`。
4. **看官方译文是否已是梗**：`冻尸` 已经是“冻死”的谐音，改写要谨慎。
5. **给状态**：能同时满足“语义正确 + 同族一致 + 有历史依据”才给 `MODIFY`；否则 `REVIEW`。
6. **写证据**：在候选里列出 `evidence_keys`；只有单条证据时，降低置信度并倾向 `REVIEW`。
7. **回写术语表**：新接受的基名/后缀进入本手册，注明键与计数。

---

## 8. 26.4 的演算示例（候选，不是定稿）

> 26.4-rc-1 的 250 个“新键”是**相对 `zh_meme` 缺失**；当前抓取的 26.3 `zh_cn` 也包含它们，但 `assetIndex` 是版本区间、旧版本 `zh_cn` 会滚动更新，**不能**据此断言它们在 26.3 发布时就存在。下列官方译名以 **26.4-rc-1 的 `zh_cn`** 为准；是否在 26.3 已存在只影响 `origin` 统计，不改变候选应以目标官方译名为基名/后缀依据。

### 8.1 calcite 家族（12 个）

- 基名：`block.minecraft.calcite = 凯尔希`（1 条，但这是基名，权重高于普通个例）。
- 后缀：`_slab` → 半砖、`_stairs` → 楼梯、`_wall` → 墙、`_pillar` → 柱子（`purpur_pillar = 珀珀柱子`、`quartz_pillar = 石英柱子`）。
- `polished_` → `使用了打磨工艺进行加工的…`（36 条）。
- `_bricks` → `…砖`（`deepslate_bricks = 深♂砖石`、`nether_bricks = 尼德兰砖块`）。

候选：

| 键 | 官方 | 候选 | 依据 |
|---|---|---|---|
| `calcite_slab` | 方解石台阶 | **凯尔希半砖** | 基名 + `_slab` 模板 |
| `calcite_stairs` | 方解石楼梯 | **凯尔希楼梯** | 基名 + `_stairs` |
| `calcite_wall` | 方解石墙 | **凯尔希墙** | 基名 + `_wall` |
| `calcite_pillar` | 方解石柱 | **凯尔希柱子** | `_pillar` 模板 |
| `polished_calcite` | 磨制方解石 | **使用了打磨工艺进行加工的凯尔希** | `polished_` 模板 |
| `polished_calcite_slab` | 磨制方解石台阶 | **使用了打磨工艺进行加工的凯尔希半砖** | `polished_` + `_slab` |
| `polished_calcite_stairs` | 磨制方解石楼梯 | **使用了打磨工艺进行加工的凯尔希楼梯** | `polished_` + `_stairs` |
| `polished_calcite_wall` | 磨制方解石墙 | **使用了打磨工艺进行加工的凯尔希墙** | `polished_` + `_wall` |
| `polished_calcite_bricks` | 磨制方解石砖 | **使用了打磨工艺进行加工的凯尔希砖** | `polished_` + `_bricks` |
| `polished_calcite_brick_slab` | 磨制方解石砖台阶 | **使用了打磨工艺进行加工的凯尔希砖半砖** | 组合模板 |
| `polished_calcite_brick_stairs` | 磨制方解石砖楼梯 | **使用了打磨工艺进行加工的凯尔希砖楼梯** | 组合模板 |
| `polished_calcite_brick_wall` | 磨制方解石砖墙 | **使用了打磨工艺进行加工的凯尔希砖墙** | 组合模板 |

### 8.2 packed_ice 家族

- 基名：`block.minecraft.packed_ice = 商 品 冰`（带空格）。
- `_bricks`、`chiseled_` 需要决定空格是否保留。

| 键 | 官方 | 候选 | 备注 |
|---|---|---|---|
| `packed_ice_bricks` | 浮冰砖 | **商 品 冰 砖**（或 `商品冰砖`） | 空格风格需人工确认 |
| `packed_ice_brick_slab` | 浮冰砖台阶 | **商 品 冰 砖 半砖** | 同上 |
| `chiseled_packed_ice` | 雕纹浮冰 | **使用了大师级雕刻技艺的商 品 冰** | `chiseled_` 模板 |

### 8.3 snow 家族

- 基名：`block.minecraft.snow = 思诺怀特`、`snow_block = 思诺怀特块`（Snow White 梗）。
- 新 `snow_bricks` 若直接译“雪砖”，会与基名脱节；候选 **思诺怀特砖**，`snow_brick_slab` → **思诺怀特砖半砖**。

### 8.4 soulshale

- `soul_sand = 亡魂沙`、`soul_soil = 亡魂泥`；`shale` = 页岩。
- 候选 **亡魂页岩**；`chiseled_soulshale` → **使用了大师级雕刻技艺的亡魂页岩**。
- 若“页岩”与既有“沙/泥”体系不搭，进 `REVIEW`。

### 8.5 frostbite / freezing

- `entity.minecraft.frostbite` 官方 **冻尸**，本身是“冻死”的谐音；项目可能保留，也可能改成 **冻死** / **冷冻姜丝**。这是典型 `REVIEW`，不要自动改。
- `effect.minecraft.freezing` 官方 **冰冻**；既有 `gamerule.freezeDamage = 冷冰冰伤害`，可延伸 **冷冰冰**；药水族可套：
  - `potion.effect.freezing` → **冷冰冰溶液**
  - `splash_potion.effect.freezing` → **搞事情用冷冰冰溶液**
  - `lingering_potion.effect.freezing` → **洗地板用冷冰冰溶液**
  - `tipped_arrow.effect.freezing` → **冷冰冰之箭**
  - 但“冷冰冰”是否合适，需人工确认；不同意就保留官方。

### 8.6 新社交 UI

- 基名：`gui.friends.*` 已有 76 条，`friend = 好基友`；`accept = 中`、`decline = 不中`。
- 新 `gui.friends.title` → **好基友**；`accept.tooltip` / `decline.tooltip` 可轻度改写，但不要破坏 `中` / `不中` 的按钮风格。
- `gui.player_options.*` / `gui.player_interactions.*` 是新屏幕，但同属社交 UI；参考 `gui.socialInteractions.*` 的 **唠嗑 / 屏蔽 / 菊♂爆**，再决定哪些保留。

### 8.7 narration 新组

- 62 条新 narration 槽位/用法文本；历史 `narration.*` 是轻度系统化改写，不是段子。
- 模板：`Press Enter to ...` → **按下回车键以…**；`Left-click to ...` → **单击鼠标左键…**；`Slot` → **槽位**；`Empty` → **空**。
- 默认 `KEEP` 或轻改；不要逐条造梗。

---

## 9. 使用这张表时的边界

- **计数是证据，不是规则。** 1 条 `凯尔希` 之所以权重高，是因为它是基名；1 条 `哐当` 不代表所有 anvil 文本都要叫哐当。
- **`kept.csv` 不全是“主动保留”。** 其中可能有历史遗留、未审查、或因为缺少 `en_us` / `zh_cn` 而被动保留的条目；不要把“未改写”一律解释为“风格选择”。
- **`memified.csv` 不全是“好梗”。** 历史也有失误（见 VALIDATION.md 的占位符问题）；不要盲目模仿。
- **sfc/sfw 是叠加层。** `lang_sfc/add.json` 和 `lang_sfw/add.json` 是替换映射，不是主风格证据；主风格看 `zh_meme.json`。
- **版本会变。** 26.3 的基名/术语可能在 26.4 被官方改动；每次更新先重跑 `scripts/make_table.py`，再看本表。
