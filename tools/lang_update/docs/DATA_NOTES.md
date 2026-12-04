# 数据快照与统计口径

> 记录 26.3 → 26.4-rc-1 只读试跑所用的版本、哈希、统计方法与关键口径，便于复核。
> 生成日期：2026-12-04。没有写入任何语言数据文件。

---

## 1. 版本快照

| 项 | 26.3 | 26.4-rc-1 |
|---|---|---|
| 类型 | release | snapshot |
| 发布时间（UTC） | 2026-09-15T11:23:02 | 2026-12-03T12:29:10 |
| client.jar SHA-1 | `e877b6a07acd633fb3bb475002175cec036e7b87` | `b8967e09e2fa0ef9919b7affbaced5fb2598c2a8` |
| client.jar 大小 | 41,483,720 | 42,627,106 |
| `en_us.json` 原始 SHA-1 | `b22392c061d51e964251369b9228bb017b390771` | `ff74a891c4f1336dbb58a34d1864deeaaed9c52d` |
| `en_us.json` 大小 | 546,577 | 565,097 |
| `en_us` 键数 | 8,559 | 8,805 |
| `zh_cn.json` SHA-1 | `a89aca01fd0955d28441b062821040acb7233902` | **相同** |
| `zh_cn.json` 大小 | 572,710 | **相同** |
| `zh_cn` 键数 | 8,803 | **相同** |
| `assetIndex` id | 34 | 36 |
| `assetIndex` SHA-1 | `5f17bbc481450244cde803db58ecfc9c7fae2bc1` | `5bca3224cd0dd8bfb3033b730ae2d004e4f4032d` |

本地基线：

- Git `HEAD`：`6d7e5061313b60862a509b10b4c1bd61130a813c`（`port/26.3`）
- `zh_meme.json` 的 Git blob：`af2d0d47c048ae221d1587ba91d048ed3576b30e`
- `zh_meme.json` 键数：8,654

> 两个版本当前抓取的 `zh_cn` 哈希相同，但 `assetIndex` id 不同（34 / 36），且 `assetIndex` 是**版本区间映射**：旧版本的 `zh_cn` 会滚动更新，可能包含后续版本的字符串。因此这**不能说明 26.4 没有改官方中文**；当前比对差异为 0，只是“两次抓取解析到同一对象”，不是发布时历史。

---

## 2. 键集合差异

| 类别 | 数量 | 定义 |
|---|---:|---|
| `new` | **250** | 目标 `zh_cn` 有、`zh_meme` 没有 |
| `changed_zh` | **unknown（当前抓取差异 0；无 pinned base）** | 两边都有、`zh_cn` 值变了；只有 pinned base 快照时才有意义 |
| `changed_en` | **312** | 两边都有、`en_us` 值变了 |
| `removed` | **101** | `zh_meme` 有、目标 `zh_cn` 没有 |
| `en_only` | **2** | 目标 `en_us` 有、`zh_cn` 没有 |

`en_us` 键集合本身：

- 新增 **250** 键。
- 移除 **4** 键：`item.minecraft.music_disc_bounce.desc`、`item.minecraft.music_disc_lava_chicken.desc`、`item.minecraft.music_disc_tears.desc`、`upgradeWorld.progress.type.region`。
- 净增 246（8,805 - 8,559）。
- 只有英文、没有中文：26.3 有 **6** 条，26.4-rc-1 有 **2** 条（`potion.potency.0`、`selectWorld.gameMode.spectator.line2`，均为空值）。

`zh_meme` 相对目标 `zh_cn` 的关系：

```text
zh_meme 8654
  = zh_cn 8803
  - 250（zh_cn 有、zh_meme 无）
  + 101（zh_meme 有、zh_cn 无）
```

### 2.1 关键口径：250 条是“目标缺失键”，不能断定是“26.4 新内容”或“中文先行”

逐键验证：

- 250 条**当前抓取的 26.3 `zh_cn` 也包含**，但 `assetIndex` 是版本区间、旧版本 `zh_cn` 会滚动更新，所以**不能**据此推断它们在 26.3 发布时就存在。
- 250 条**全部不在 26.3 的 `en_us`** 中。
- 250 条**全部在 26.4 的 `en_us`** 中。

结论：

- 能确认：这 250 条相对 `zh_meme` 缺失，且英文在 26.4 才出现；它们是“目标版本可处理的新增英文键”。
- 不能确认：它们在 26.3 发布时的 `zh_cn` 中是否已存在，因此不能断言“中文先行”，也不能断言“26.4 全新内容”。
- `diff.json` 的 `origin` 默认标 `new_en_unknown_zh`；只有拿到 base 版本当时的 `zh_cn` 快照，才能区分 `translation_ahead` / `missed` / `new`。
- 官方译名以 **26.4-rc-1 的 `zh_cn`** 为准；不要用“26.3 历史”叙事来定术语。
- 旧 `state/pending.json` 的 436 条与这 250 条**交集为 0**，仍然说明旧缓存不能复用。

---

## 3. 风格统计口径

数据源：`data/26.3/memified.csv` + `kept.csv`，共 8,553 条（101 条兼容键因缺 `en_us`/`zh_cn` 未纳入）。

> 这些 CSV 的 `zh_cn` 也来自当时抓取的 `assetIndex`；如果它后来滚动过，重新生成可能不同。风格统计只用文本对，不受影响；但不要用它们判断“26.3 发布时官方中文是什么”。

| 统计 | 值 |
|---|---:|
| `memified` | 6,018 |
| `kept` | 2,535 |
| 整体改写率 | 70.4% |

### 3.1 改写率

按 `key.split('.')[0]` 分组，统计 `memified` / (`memified` + `kept`)。用于决策矩阵，不代表 KPI。

### 3.2 后缀一致性

对 `block.minecraft.*` 的变体后缀，检查值是否包含预期词：

| 后缀 | 预期 | 26.3 例外 |
|---|---|---:|
| `_slab` | 半砖 | 0 / 101 |
| `_stairs` | 楼梯 | 0 / 97 |
| `_wall` | 墙 | 0 / 32 |
| `_trapdoor` | 陷阱门 | 0 / 22 |
| `_sign` | 搞事牌 | 2 / 52 |
| `_shelf` | 老虎机 | 0 / 13 |
| `_button` | 抱枕 | 0 / 15 |
| `_pressure_plate` | 阿姨压一压板 | 0 / 17 |
| `_shulker_box` | 傻瓜盒子 | 0 / 16 |

`_sign` 的 2 条例外是 `pale_oak_sign` / `pale_oak_wall_sign`，仍用“告示牌”，疑似漏改。

### 3.3 术语计数

对 `zh_meme` 的**值**做子串计数（不是键数），例如“半砖”101、“楼梯”97、“搞事牌”55、“老虎机”15、“咩咩毛”48、“具体的”64、“凯尔希”1。计数用于判断规律强度，单条只作线索。

### 3.4 占位符审计

以 `zh_cn` 为基线，解析 `%s`、`%d`、`%f`、`%i`、`%1$s`、`%%`，比较 `{参数序号: 类型}` 与 `%%` 计数。

结果：4 条不一致（2 ERROR、2 WARN），详见 [VALIDATION.md](./VALIDATION.md)。

### 3.5 格式与结构

- 含 `§` 的值：1 条（`enchantment.level.2`，故意）。
- `\n` 数量与 `zh_cn` 不同的 `memified` 条目：11 条。
- 首尾空白异常：4 条。
- `zh_meme` 中含换行的值：84 条；含 `%` 的值：1,084 条；空值：2 条。

### 3.6 sfc / sfw 覆盖

- `lang_sfc/add.json`：878 条，其中 47 条键不在 `zh_meme`（旧 `achievement.*`、旧生物群系等）。
- `lang_sfw/add.json`：221 条，其中 1 条键不在 `zh_meme`。
- 这些旧键可能是兼容保留，不自动删除；审计报告分组列出。

---

## 4. 复现方法

### 4.1 只读差异（不写文件）

```python
import requests, json, io, zipfile

MAN = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json'

def load(version):
    manifest = requests.get(MAN, timeout=30).json()
    meta = requests.get(
        next(v['url'] for v in manifest['versions'] if v['id'] == version),
        timeout=60,
    ).json()
    jar = requests.get(meta['downloads']['client']['url'], timeout=180).content
    with zipfile.ZipFile(io.BytesIO(jar)) as z:
        en = json.load(z.open('assets/minecraft/lang/en_us.json'))
    index = requests.get(meta['assetIndex']['url'], timeout=60).json()
    h = index['objects']['minecraft/lang/zh_cn.json']['hash']
    zh = requests.get(f'https://resources.download.minecraft.net/{h[:2]}/{h}', timeout=60).json()
    return en, zh, {"id": meta['assetIndex'].get('id'), "sha1": meta['assetIndex'].get('sha1'), "zh_cn_sha1": h}

en3, zh3, idx3 = load('26.3')
en4, zh4, idx4 = load('26.4-rc-1')
meme = json.load(open('modules/meme_resourcepack/assets/minecraft/lang/zh_meme.json', encoding='utf-8'))

# 注意：zh3 是“现在抓的 26.3”，不是 26.3 发布时的快照；assetIndex 会滚动。
# changed_zh 只有在 base zh_cn 快照固定时才有意义；否则必须标 unknown，不能写 0。
base_zh = None  # 换成 26.3 发布时保存的 zh_cn.json
changed_zh = None if base_zh is None else [k for k in set(base_zh) & set(zh4) if base_zh[k] != zh4[k]]
changed_en = [k for k in set(en3) & set(en4) if en3[k] != en4[k]]
removed = sorted(set(meme) - set(zh4))
en_only = sorted(set(en4) - set(zh4))
```

### 4.2 生成 CSV（会写文件）

```bash
cd tools/lang_update
python scripts/make_table.py -v 26.4-rc-1 --workspace workspace/26.4-rc-1
```

### 4.3 风格统计

- 后缀：`key.endswith('_slab')` 等。
- 术语：`sum(1 for v in meme.values() if term in v)`。
- 改写率：按前缀分组统计 CSV。
- 占位符：见 [VALIDATION.md](./VALIDATION.md) 的 `bindings()`。

---

## 5. 已知限制

- 26.4-rc-1 是快照；正式版可能改键或改中文，所有数字需要重跑。
- `kept.csv` 不全是主动保留，可能包含历史遗留/未审查条目。
- `memified.csv` 不全是好梗；存在占位符/段落丢失等失误。
- 术语计数是子串匹配，可能包含长词中的偶然命中；只用于排序证据，不用于自动裁决。
- `assetIndex` 是版本区间映射；旧版本 `zh_cn` 会滚动更新，不能把“现在抓的 26.3”当发布时快照。`changed_zh` 必须有 pinned base 快照，否则只能标 `unknown`。
- 本文件记录的是 26.3 → 26.4-rc-1 的一次快照，不是永久事实。
