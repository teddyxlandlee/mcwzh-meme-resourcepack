# 模型选型与路由：低成本 / 高性价比

> 调研日期：2026-12-04。价格会变，**每次大批量运行前重新核对官方价格页**；本文记录的是选型方法与当前快照。
> 适用任务：中文梗体翻译的「分诊 → 候选生成 → 第二意见 → 语义/格式复核」。
> 结论只针对本项目：公开的 Minecraft 字符串、中文网络梗、人工最终裁决、单次几百到几千条。

---

## 1. 结论

| 角色 | 推荐 | 理由 |
|---|---|---|
| 批量候选生成（主力） | **DeepSeek V4.1 Flash** | 中文母语级、创意写作强、JSON mode、1M 上下文、缓存便宜；本会话已可用 |
| 分诊 / 邻键排序 / 超大批量分类 | **Qwen3.7-Flash**（或 DeepSeek V4.1 Flash） | 价格约为主力的 1/8～1/10；≤32K 档最便宜，单键批次足够 |
| 第二意见 / 难题裁决 | **Qwen3.5-122B-A10B** 或 **GLM-5** | 与 DeepSeek 不同家族，降低同源错误；只处理 5%–10% 的 `REVIEW` |
| 语义/格式复核（可选） | **Claude Haiku 5.5** 或 **Gemini 2.5 Flash-Lite** | 指令跟随稳、便宜；但中文网络梗知识弱，只做“是否偏离原意/格式”检查 |
| 不建议用于批量 | DeepSeek V4 Pro、Kimi K2.5、Gemini 3 Flash、GPT-5.4 mini | 单价高 2–10 倍，收益不成比例；只用于极少数硬骨头 |

**一句话**：这个任务的成本瓶颈不是 token，而是人工评审时间。主力用 DeepSeek V4.1 Flash，分诊用更便宜的 Qwen Flash，难题才升级；不要把预算花在“更贵的模型把每条都重写一遍”。

---

## 2. 任务对模型的要求

按优先级：

1. **中文语感与网络梗知识**：要能区分“自然的口语改写”和“生造的尬梗”；要认识祖安、好基友、奸商、姜丝、爪巴者这类社区词。
2. **指令跟随与结构化输出**：稳定返回 JSON；能遵守 `KEEP/MODIFY/REVIEW`、`evidence_keys`、占位符保留等约束。
3. **长上下文/缓存**：批量放入风格手册、术语表、邻键证据；稳定前缀可缓存。
4. **低成本**：单版本 250–1000 条，单条 3K–5K input；总成本应远低于人工时间。
5. **可接入**：OpenAI/Anthropic 兼容接口；在 DSH 中可作为 subagent/workflow 的模型路由。
6. **数据边界**：字符串是公开的游戏文本，不涉及用户数据；但仍不要把 API key 写进仓库。

不需要的：超大推理预算、代码执行、视觉、超长思维链。梗翻译更接近“短文本创意改写 + 约束满足”，不是数学推理。

---

## 3. 当前候选对比

价格为 USD / 1M tokens（输入 / 输出），除非另注。上下文长度和模式以官方页面为准。

| 模型 | 输入 | 输出 | 上下文/分档 | 备注 | 适合 |
|---|---:|---:|---|---|---|
| **DeepSeek V4.1 Flash** | 0.30（峰值）/ 0.15（低峰）；缓存命中 0.006 / 0.003 | 1.20 / 0.60 | 1M | JSON mode；默认 thinking，可切非思考；缓存命中约 1/50 | **主力** |
| DeepSeek V4 Pro | 1.32 / 0.66 | 3.96 / 1.98 | 1M | 更强，但贵 4 倍 | 极少数难题 |
| **Qwen3.7-Flash** | 0.030（≤32K）/ 0.100（≤256K）/ 0.200（≤1M） | 0.130 / 0.400 / 0.800 | 价格按输入长度分档 | 极便宜；批量分诊 | **分诊/分类** |
| Qwen3.8-Flash | 0.15 | 0.47 | 1M | 比 3.7-Flash 贵，能力更强 | 备选主力 |
| **Qwen3.5-122B-A10B** | 0.115（≤128K）/ 0.287（≤256K） | 0.917 / 2.294 | 128K–256K | 不同家族的第二意见 | **裁决** |
| Qwen3.5-35B-A3B | 0.057 / 0.229 | 0.459 / 1.835 | 128K–256K | 更便宜的小模型 | 分诊/草稿 |
| Qwen3.5-27B | 0.086 / 0.258 | 0.688 / 2.064 | 128K–256K | 便宜、稳定 | 分诊 |
| Qwen4-35B-A3B | 0.057 | 0.452 | 1M | 新一代小模型 | 分诊/草稿 |
| **Gemini 2.5 Flash-Lite** | 0.10（batch 0.05） | 0.40（batch 0.20） | 1M | 极便宜，指令跟随好；中文梗弱 | 语义复核 |
| Gemini 3 Flash Preview | 0.50（batch 0.25） | 3.00（batch 1.50） | 1M | 贵，创意一般 | 不推荐批量 |
| **Claude Haiku 5.5** | 0.10（≤100K 提示）/ 0.50（>100K）；缓存读 0.01 | 0.50 / 2.50 | 200K+ | 指令跟随强，中文梗一般 | 语义/格式复核 |
| Claude Haiku 4.5 | 1.00 | 5.00 | — | 旧一代，贵 | 不推荐 |
| GLM-5 | 1.00 | 3.20 | 200K | 中文强，价格中等偏高 | 第二意见 |
| MiniMax M2.1 | 0.30 | 1.20 | 1M | 与 DeepSeek Flash 同价 | 备选主力 |
| Kimi K2.5 | 0.574 | 3.011 | — | 长文本强，输出贵 | 不推荐批量 |
| GPT-5.4 mini | 0.75 | 4.50 | 270K | 输出贵 | 不推荐 |
| GPT-5.4 nano | 0.20 | 1.25 | 270K | 便宜，但中文创意弱 | 分诊备选 |

> 说明：Qwen 的价格来自 Alibaba Cloud Model Studio 国际站/新加坡分档；不同区域、促销、批量接口会不同。Gemini/Claude 的价格也可能因区域端点、batch、缓存而不同。Kimi/GLM/MiniMax 的价格来自聚合页或官方网关，**接入前以官方控制台为准**。

---

## 4. 为什么把 DeepSeek V4.1 Flash 作为主力

1. **中文创意**：在公开的中文创意写作横评中，`deepseek-v4.1-flash` 的微型小说项目得分 96.4（第 2），`deepseek-v4-pro` 在文体实验项目 94.9（第 3）；这说明它在“短篇、语气、转折”上有竞争力，不是只会直译。（非官方榜单，仅作参考。）
2. **价格**：峰值 0.30 / 1.20，低峰减半；缓存命中 0.006，适合把风格手册 + 术语表 + 邻键证据放在稳定前缀。
3. **上下文**：1M，足够一次放入整族证据；JSON mode 减少解析失败。
4. **DSH 可用**：本会话的路由就是 `tokenplus/deepseek/deepseek-v4.1-flash-1017`，不需要额外接入即可开始。
5. **可切换思考模式**：分诊/格式检查用非思考、低温度；难题用思考模式，成本可控。

风险：

- 默认 thinking 可能让输出变长；批量时显式关闭或限制。
- 作为“主力”会形成同源偏差；`REVIEW` 条目用第二家族复核。
- 别名 `deepseek-flash` 可能随服务端升级；`manifest.json` 记录实际模型版本，不要只记别名。

---

## 5. 路由策略

### 5.1 按阶段

| 阶段 | 模型 | 模式 | 说明 |
|---|---|---|---|
| 分诊（KEEP/MODIFY/REVIEW） | Qwen3.7-Flash 或 DeepSeek Flash | 非思考，temperature 0.1–0.2 | 只需判断，不需要创意 |
| 邻键排序/证据摘要 | 本地 BM25/后缀匹配 | 不调用模型 | 确定性、零成本 |
| 候选生成（MODIFY） | DeepSeek V4.1 Flash | 非思考或轻思考，temperature 0.6–0.8 | 每条给 1–2 个候选 |
| 第二意见（REVIEW） | Qwen3.5-122B-A10B / GLM-5 | 非思考 | 只看分歧条目 |
| 语义/格式复核 | Claude Haiku 5.5 或 Gemini 2.5 Flash-Lite | 非思考，temperature 0 | 回译/要点比对，不做最终裁决 |
| 人工 | 人 | — | 看证据、定稿 |

### 5.2 按难度

- **简单**（同族模板明确，如 `calcite_slab`）：DeepSeek Flash 一次生成；人快速确认。
- **中等**（新基名、但同族有依据，如 `snow_bricks`）：DeepSeek Flash + 第二候选；人选择/改写。
- **困难**（官方已是双关、实体名、长段落，如 `frostbite`、`mco.*`）：DeepSeek Flash 生成 + Qwen/GLM 第二意见 + 人裁决；必要时 `REVIEW` 不生成。
- **格式陷阱**（多占位符、多段、`§`）：先跑确定性校验，再让模型只改措辞；校验不过直接打回。

### 5.3 不要做的事

- 不要为每条键启动一个带工具的 DSH agent：系统提示和工具定义会重复计费，且速度慢。
- 不要让模型“自由发挥整段重写”：先分句/分段，保留占位符骨架。
- 不要让同一个模型既生成又裁决：`REVIEW` 至少换一个家族。
- 不要用 BLEU/精确匹配当唯一指标：参考译文只有一条，创意改写本来就会不同。

---

## 6. 成本估算

假设每条：input ≈ 4K tokens（系统提示 1.5K + 风格/术语 1.5K + 邻键 0.8K + 条目 0.2K），output ≈ 200 tokens（decision + 候选 + 理由）。

| 规模 | 输入 | 输出 | DeepSeek Flash 峰值 | DeepSeek Flash 低峰 | Qwen3.7-Flash（≤32K） |
|---|---:|---:|---:|---:|---:|
| 250 条 | 1.0M | 50K | **$0.36** | $0.18 | **$0.04** |
| 1000 条 | 4.0M | 200K | **$1.44** | $0.72 | **$0.15** |
| 5000 条 | 20M | 1M | **$7.20** | $3.60 | **$0.73** |

加上第二意见（10% 条目、同样 4K/200）和复核（20%），总成本通常仍 **< $2 / 1000 条**。真正的成本是人工：250 条 × 1–2 分钟 ≈ 4–8 小时。

**缓存优化**：把系统提示、风格手册、术语表放在请求最前面，保持稳定；DeepSeek 缓存命中价约为未命中的 1/50。邻键证据和条目放在后面。

**低峰**：DeepSeek 峰值时段为 UTC 01:00–04:00 和 06:00–10:00（周一至周五，中国法定节假日除外），即北京时间 09:00–12:00、14:00–18:00；其余时间半价。大批量任务可安排在晚上/周末。

---

## 7. 在 DSH 中怎么接

### 7.1 当前可用

```text
provider: tokenplus
model:    deepseek/deepseek-v4.1-flash-1017
```

`list_subagent_models` 目前只返回这一条路由。`subagent` / `workflow` 的 `agent` 可以显式指定 `provider` + `model`；不指定时走默认。

### 7.2 加其他厂商

需要在 DSH profile 中挂载对应的 LLM provider / 路由（例如 OpenAI 兼容端点），这属于 profile 配置变更，**本轮不改**。原则：

- API key 放在 credentials/env，不写进仓库。
- 在 `manifest.json` 记录 provider、模型 ID、解析到的实际版本。
- 先用 20 条黄金样例做连通性和格式测试，再跑批量。
- 不同厂商的 JSON mode 行为不同；统一在客户端做 schema 校验和重试。

### 7.3 批量生成用脚本，不用 agent

推荐：

```python
# 伪代码：20–30 条/请求，稳定前缀 + JSON schema
messages = [
    {"role": "system", "content": STYLE_SYSTEM_PROMPT},  # 稳定，可缓存
    {"role": "user", "content": json.dumps(batch, ensure_ascii=False)},
]
resp = client.chat.completions.create(
    model="deepseek-flash",
    messages=messages,
    response_format={"type": "json_object"},
    temperature=0.7,
)
```

DSH 用在：

- `workflow` 按族并发、失败重试、结构化结果汇总。
- `subagent` 对 `REVIEW` 条目做第二意见/调查（可带 grep/read 工具查历史）。
- Web GUI 做人工评审与最终确认。

---

## 8. 选型评测（建议每季度/每版本做一次）

不要只看榜单；用本项目的历史键做盲测。

### 8.1 黄金集

- 从 `data/26.3/memified.csv` / `kept.csv` 分层抽样 100 条：block 20、item 15、subtitles 20、advancements 10、death 10、commands 10、mco 5、narration 5、其他 5。
- 覆盖 10 条格式陷阱（多占位符、多段、`§`、`%%`）。
- 覆盖 20 条 `KEEP`（官方已合适/法律/技术）。
- 隐藏 `zh_meme`，只给 `en_us` + `zh_cn` + 邻键证据（邻键也只给键和值，不给“这是正确答案”的标记）。

### 8.2 评分

- 格式通过（脚本，硬门槛）。
- 语义正确（人，1–5）。
- 风格一致（人，1–5）。
- 有趣/自然（人，1–5）。
- 是否愿意采用（是/否）。
- 成本/条、延迟。

### 8.3 通过标准

- 格式通过率 100%。
- “愿意采用” ≥ 70%（`MODIFY` 样本）。
- `KEEP` 样本中，模型误改率 ≤ 10%。
- 单条成本 ≤ $0.01（当前候选都远低于此）。
- 同一模型在不同批次上的接受率波动 ≤ 10 个百分点。

### 8.4 记录

把每次评测写入 `runs/eval-YYYY-MM/model-eval.md`：模型版本、prompt 版本、样本集哈希、分数、失败案例。模型升级后重跑，不要凭记忆替换。

---

## 9. 价格/版本刷新流程

1. 打开官方价格页，核对输入/输出/缓存/批量/区域。
2. 核对模型 ID 是否仍可用；别名是否指向新版本。
3. 检查是否新增更便宜的 Flash/小模型；在黄金集上跑 20 条快速对比。
4. 更新本文件的表格与日期；在 `manifest.json` 记录本次使用的实际模型。
5. 如果价格或能力变化超过 30%，重新评估主力模型，不要静默切换。

---

## 10. 数据与合规

- 只发送公开的 Minecraft 语言字符串；不发送用户数据、账号信息、未公开内容。
- API key 只放环境变量/凭据存储；不写入 `runs/`、不提交仓库。
- 保留模型输出与人工最终值，便于追溯“这条是谁定的”。
- 模型输出不构成最终译文；`decisions.json` 才是。

---

## 11. 参考来源

- DeepSeek 官方价格与模型说明：<https://api-docs.deepseek.com/quick_start/pricing>
- DeepSeek 价格汇总（2026-11）：<https://benchlm.ai/deepseek/api-pricing>
- Alibaba Cloud Model Studio 价格（Qwen 分档）：<https://www.alibabacloud.com/help/en/model-studio/model-pricing>
- Google Gemini 价格（含 Flash-Lite / Flash 分档）：<https://cloud.google.com/model-garden/pricing>
- Anthropic Claude 价格（Haiku 5.5 / 4.5）：<https://platform.claude.com/docs/en/about-claude/pricing>
- GLM-5 价格（Vercel AI Gateway）：<https://vercel.com/ai-gateway/models/zai/glm-5>
- MiniMax M2.1 价格：<https://futureagi.com/llm-cost-calculator/minimax/minimax-m2-1/>
- Kimi K2.5 价格（Alibaba Cloud）：<https://www.alibabacloud.com/help/en/model-studio/model-pricing>
- OpenAI 价格（GPT-5.4 mini/nano）：<https://openai.com/api/pricing/>
- 中文创意写作横评（非官方，参考）：<https://www.xsctbench.com/testcase/l_creative_004>
- LLM 翻译 API 对比（Gemini Flash 性价比）：<https://www.edenai.co/post/best-machine-translation-apis>

> 价格与榜单都可能随时变化；本文的“推荐”是方法 + 当前快照，不是永久结论。
