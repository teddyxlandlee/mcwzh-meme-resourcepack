# 里程碑 2.1 设计草案：生成稳定性、成本透明、调用明细与可选并发

> 状态：**已实现（2026-12-07）**；实现与本文的差异见下方“实现说明”。
>
> 版本定位：**M2.1 是 M2 的修补子版本，排在 M3 之前。** 本文只描述下一小版本的改动范围与验收，不包含 M3 的全局搜索替换、术语候选、旧产物导入、历史全量清理。
>
> 依据：
> - [`milestone-2-design.md`](./milestone-2-design.md)（M2 契约与实现说明）
> - 真实 DeepSeek 使用反馈：当前 run 为 **84 成功 / 52 失败 / 5 预算跳过**（52 行对应 46 个唯一 batch key）；其中 45 行是 f839 之前的旧失败，7 行是重跑后的失败。**100 次 `parse_error` 全部是输出截断，没有一次是真正的 JSON 语法错误**
> - 用户确认的四点：**官方端点才自动计价、未知单价不 fallback 0、token 比货币更 major、货币必须标“估算”、失败明细带时间戳**
> - 追加要求：**先修生成稳定性**（输出预算、截断识别、batchSize、reasoning 默认关闭），再谈并发与成本展示
> - [`lang-update-workbench-design.md`](./lang-update-workbench-design.md)（产品流程）

### 实现说明

- 迁移文件实际命名为 `0005_m21_stability_pricing.sql`，同时包含稳定性与计价字段。
- reasoning 设置实现为 `llm.reasoningEffort`（`off/low/high/max`，默认 `off`），不再使用 `isDeepSeekModel`；旧 `llm.thinking` 仅保留读取/写入映射。
- `generate` / `retryFailed` 已实现可选 worker pool；默认 1，上限 4。
- 缓存 key 未加入 `maxTokens` / `reasoningEffort` / `batchSize`，旧缓存继续可命中；重切的大批旧 key 成为孤儿，不删除。
- 截断自动切批、旧失败批重切、并发预算预占均按本文实现；`retry_of` 关系目前只用于内部/后续展示，未扩展独立 UI 列表。

---


## 0. 结论先行

| 决策 | M2.1 计划 |
|---|---|
| 自动官方价 | **只有 `https://api.deepseek.com`（含 `/v1`）才启用 DeepSeek 官方人民币价**；其他 baseUrl 一律不自动套官方价 |
| 未知单价 | `cost = null`、`pricingStatus = unknown`；界面明确显示“消费未知”，**不再显示 0 / 未计价混用** |
| token 展示 | **token 是一等公民**：输入/输出/缓存命中 token 用逗号分隔（`1,234,567`），在批次、总览、报告、调用日志中都排在费用前面 |
| 货币展示 | 所有金额都是**估算**：标题/徽标写“估算费用”；没有精确账单，不冒充实际扣费 |
| 混合已知/未知 | 不把未知批当 0；显示“已知部分估算 + N 批消费未知”，或全部未知时只显示 token |
| 输出预算 | **不再固定 2048**：按条目数计算输出预算，先按 `batchSize` 切批，再按输出预算/prompt 大小切；截断单独报错，不伪装成坏 JSON |
| reasoning | **默认关闭，不按模型名判断**；用户显式选择 `low/high/max` 才开启；`null` 不等于关闭，缺省/null 一律按 `off` 读取 |
| 失败明细 | 有 `startedAt/finishedAt` 就显示为小字；旧批次没有时间戳就不显示，不造假；截断错误显示“输出被截断”，不再显示“不是合法 JSON” |
| 缓存 | `llm_cache` 表与 key 算法不变；不删旧缓存，不把 reasoning/output 预算加入 key；旧结果可继续命中，重新切分的大批会产生新 key |
| 并发 | **可选**，默认 1（串行）；允许 1–4；必须有原子预算预占、限流、单写者协调；**必须在输出稳定性修好之后实现** |
| 数据库 | 新增 `0005_pricing_transparency.sql`；旧批次标 `legacy_unknown` / `legacy_estimate`，不追溯重算；只加列，不重建 `llm_cache` |
| API 兼容 | 只做加法；既有字段保留一个版本，新增 `costAmount/costCurrency/pricingStatus`、`reasoningEffort` 等显式字段 |

---

## 1. 背景与证据

M2 实现后的真实使用暴露了四类问题：

1. **生成稳定性**：当前 run 的 100 次 `parse_error` **全部**是输出被 `max_tokens=2048` / `max_output_tokens=2048` 截断，不是 JSON 语法错误。53/71 条的大批仍在发，`finish_reason=length` 或 `incomplete_details.reason=max_output_tokens`，响应在 JSON 中途断掉。
2. **批次配置失效**：设置里的 `llm.batchSize=40` 没被使用；[`batches.ts`](../src/server/domain/llm/batches.ts) 算出 `batchSize` 后，实际只调用 `splitByPromptSize()`，因此出现 53/71 条的批次。
3. **计价依据错了**：当前 [`pricing.ts`](../src/server/domain/llm/pricing.ts) 的 `autoPriceFor` 只按模型名匹配。任何第三方中转只要模型叫 `deepseek-flash`，也会套 DeepSeek 官方人民币价；反过来，官方端点使用模型别名又不计价。
4. **消费与失败展示误导**：部分结果仍可能把未知金额呈现成 0；失败只显示“模型返回的不是合法 JSON”，没有区分截断、schema、HTTP 错误。`llm_attempts` 已有完整请求/响应，足以诊断，M2.1 要把诊断结论显示出来。

M2 已修了 Responses 思维链解析、`llm_attempts` 调用日志和 DeepSeek 峰谷价；但 **M2 的“46/47 失败根因是思维链”这个结论不完整**：f839 之后重跑的 7 个大 batch 仍然 100% 因截断失败。M2.1 先修生成稳定性，再定死计价边界、未知消费、失败明细和可选并发。

---

## 2. 范围

### 2.1 M2.1 包含

1. **输出预算与截断识别**：按条目数计算 `max_tokens` / `max_output_tokens`；真正执行 `batchSize`；截断单独报 `LLM_OUTPUT_TRUNCATED`，不按坏 JSON 重试。
2. **Reasoning 默认关闭**：去掉 `isDeepSeekModel` 判断，设置 `llm.reasoningEffort` 默认 `off`；用户显式选 `low/high/max` 才开启。
3. 官方端点判定：自动价只对 `https://api.deepseek.com`（含 `/v1`）生效。
4. 计价状态模型：`official_estimate` / `custom_estimate` / `unknown` / `legacy_*`；未知绝不 fallback 0。
5. token 优先展示 + 千分位格式（`1,234,567`），覆盖批次、总览、报告、调用日志。
6. 所有金额统一标注“估算”；混合已知/未知的汇总口径。
7. 失败明细时间戳 + 截断/错误的可读文案：批次行、调用日志行的小字时间。
8. 可选并发：`llm.concurrency` 默认 1，允许 1–4；原子预算预占、限流、单写者协调。**排在生成稳定性之后。**
9. `0005` 迁移、API/DTO、前端、测试、README/设计文档更新。

### 2.2 M2.1 不做（M3）

- 全局三层搜索/替换、术语候选、旧 3 份人工产物导入、历史全量清理。
- 登录/多人协作/第二审核人、Electron、云同步、启动游戏、构建子目标筛选。
- 自动从网页抓取最新 DeepSeek 价格（价目表仍随代码发布；页面展示“价目表更新日期”）。
- 法定节假日峰谷日历（继续按工作日近似；UI 注明）。
- 历史失败批的 usage 追溯（旧数据没有 usage，无法可靠重建）。
- 用模型名/端点名猜测 reasoning 能力；M2.1 只按 API 形态发送，端点拒绝时显式降级并提示。

---

## 3. 关键决策

### 3.1 自动价只认官方端点

**规则**：只有同时满足以下条件才使用内置 DeepSeek 官方价：

1. `baseUrl` 可被 URL 解析；
2. `protocol === 'https:'`；
3. `hostname === 'api.deepseek.com'`；
4. `pathname` 为空、`/` 或 `/v1`（允许末尾 `/`，读取配置时已去尾斜杠）；
5. 模型名命中内置价目表（`deepseek-flash`、`deepseek-v4-flash`、`deepseek-v4-flash-vision-exp`、`deepseek-v4-pro`）。

其他情况：

| baseUrl / 模型 | 计价状态 | 展示 |
|---|---|---|
| `https://api.deepseek.com` + `deepseek-flash` | `official_estimate` | 估算 ¥ |
| `https://api.deepseek.com/v1` + `deepseek-flash` | `official_estimate` | 估算 ¥ |
| 第三方中转（任何 host）+ `deepseek-flash` | `unknown` | 消费未知；token 照常 |
| 官方 host + 模型别名（如 `deepseek/deepseek-flash`） | `unknown` | 消费未知；建议自定义单价 |
| 官方 host + 未知模型 | `unknown` | 消费未知；建议自定义单价 |
| 自定义模式（任意 host） | `custom_estimate` | 估算，按用户选择的币种 |

**补充**：
- `http://api.deepseek.com` 不自动计价（避免误把本地代理当官方）；测试里用假 fetch 时可以直接伪造 `https://api.deepseek.com`。
- 不处理 `api.deepseek.com/anthropic` 等非 OpenAI 兼容路径；需要用户自定义或新增 provider 预设。
- 设置页在“自动”模式下实时显示：官方端点 / 非官方端点 / 模型无价目表；自动模式不可用时禁用保存或提示改用自定义。

### 3.2 计价状态与“未知消费”

新增显式状态，不再用 `usd === 0` 表达未知：

```ts
type PricingStatus =
  | 'official_estimate'   // 官方端点 + 内置价目表，估算 CNY
  | 'custom_estimate'     // 用户自定义单价/币种，估算
  | 'unknown'             // 非官方端点 / 无价目表 / 未配置自定义价
  | 'legacy_estimate'     // M2.1 之前的旧批次，有金额但没有定价依据
  | 'legacy_unknown';     // M2.1 之前的旧批次，没有金额
```

规则：

- `costAmount: number | null`；`unknown` / `legacy_unknown` 时为 `null`，**不得写成 0**。
- `costCurrency: 'CNY' | 'USD' | null`；未知时 `null`。
- 汇总：
  - 全部已知：显示“估算合计 ¥x.xx”。
  - 部分未知：显示“已知部分估算 ¥x.xx + N 批消费未知”，不声称总额。
  - 全部未知：只显示 token 总量和“消费未知”。
- 预算：
  - `official_estimate` / `custom_estimate` 才做预算拦截。
  - `unknown` 时**不估算、不拦截、不假装 0**；明确提示“单价未知，预算保护不可用”，是否继续由用户决定。
  - 该行为对并发同样适用。
- 金额是估算，不是账单：所有货币展示带“估算”字样；文档和 UI 说明以服务商账单为准。

### 3.3 token 比货币更 major

展示层级统一为：

```text
1,234,567 tokens
  输入 1,000,000 · 输出 200,000 · 缓存命中 34,567
  估算费用 ¥0.4321（官方价目表 · 高峰）
```

或：

```text
1,234,567 tokens
  输入 1,000,000 · 输出 200,000 · 缓存命中 34,567
  消费未知（非官方端点，未配置自定义单价）
```

落地：

- 新增 `formatCount(n)`：`Intl.NumberFormat('en-US')`，保证 `1,234,567`；`null/undefined → —`。
- 批次表列顺序：`输入 tokens`、`输出 tokens`、`缓存命中`、`费用（估算/未知）`。
- 总览成本徽标：token 在前，费用在后；费用前加“估算”或“未知”。
- 报告表格：token 列在前，费用列标题写“估算费用”；未知时单元格写“消费未知”。
- 调用日志：每条 attempt 先显示 `tokens 1,234 in / 567 out（缓存 123）`，再显示 `估算 ¥...` / `消费未知`。

### 3.4 失败明细时间戳

数据来源：`llm_attempts.started_at` / `finished_at` / `duration_ms`；批次自身也有 `started_at` / `finished_at`。

展示：

- 批次列表失败行：在错误文案下面用小字显示 `开始 2026-12-07 10:25:02 → 结束 10:25:31（29s）`。
- 调用日志抽屉：每行 header 下用小字显示 `startedAt → finishedAt · 1234ms`。
- 旧批次没有 attempt 时间戳：不显示，不补假时间；显示“无调用日志（旧版本批次）”。
- 批量“重跑全部失败批”后，新 attempt 会带时间戳。

### 3.5 输出预算与截断（先修）

#### 证据

- 当前 run 的 191 次 attempt：83 次 ok、100 次 `parse_error`、8 次 `schema_error`。
- **100/100 的 `parse_error` 都是截断**：47 次 Chat `finish_reason=length`，53 次 Responses `status=incomplete` / `incomplete_details.reason=max_output_tokens`。
- 38 条的 Responses 返回 6,436 字符，在 `"无法菊♂爆该玩家，服务器` 处断掉；usage 正好 `output_tokens=2048`。
- 一个 Chat 返回 `content=""`、`reasoning_content` 7,570 字符、`reasoning_tokens=2051`；2048 预算被思维链吃光。
- 这些错误当前统一显示“模型返回的不是合法 JSON”，归类为 `parse_error`，并按 JSON 错误重试/降级，重复浪费。

#### 规则

1. **先按 `batchSize` 切，再按输出预算切，最后按 prompt 字符数切。**
   - 旧 CLI 的 `BATCH_SIZE=20` 是参考；M2.1 **保留默认 40**，因为 `400 × 40 = 16,000` 仍在 32,768 上限内，且现网成功批基本 ≤38。
   - 设置仍是 `llm.batchSize`（默认 40），但必须真正生效；53/71 条超过 40 的批会被切分。
   - `splitByPromptSize()` 保留，只作为最后一道限制（24,000 字符）。
2. **输出预算按条目数计算，不写死 2048。**
   - 常量 `OUTPUT_TOKENS_PER_ENTRY = 400`（沿用旧 CLI 的保守估计）。
   - `reasoningReserve = reasoningOff ? 0 : 4096`。
   - `requiredOutputTokens = OUTPUT_TOKENS_PER_ENTRY * entryCount + reasoningReserve`。
   - `requestMaxTokens = min(32768, max(config.maxTokens, requiredOutputTokens))`。
   - 预算估算/并发预占也必须使用 `requestMaxTokens`，不能继续用 `config.maxTokens`，否则会低估花费。
   - 若 `requiredOutputTokens > 32768`，或 `entryCount > batchSize`，继续切半，直到满足；单条仍超限则失败并明确提示，不无限切。
3. **`config.maxTokens` 的语义改为“每请求最低输出预算”**，设置页文案同步；用户把它调大仍然生效，调小不会低于按条目计算的预算。
4. **截断必须单独识别。**
   - Chat：`choices[0].finish_reason === 'length'`。
   - Responses：`status === 'incomplete'` 且 `incomplete_details.reason === 'max_output_tokens'`。
   - 抛出 `LLM_OUTPUT_TRUNCATED`，`details` 带 `maxOutputTokens`、`outputTokens`、`entryCount`、`reason`；`error.message` 用“模型输出被截断（上限 N tokens），不是 JSON 语法错误”。
   - 不新增 `llm_attempts.status` 枚举值（SQLite 改 CHECK 要重建表）；用 `error_json.code=LLM_OUTPUT_TRUNCATED` + 新增 `finish_reason` / `incomplete_reason` 列区分。UI 用错误码显示“输出截断”徽标。
5. **截断不按坏 JSON 重试。**
   - `jsonRetries` 只用于真正的 JSON 语法错误 / schema 错误。
   - 截断时：`entryCount > 1` 由批次编排器切半重发，每次切分创建子批，直到单条或满足预算（层数上限 4，防死循环）；`entryCount === 1` 直接失败，提示“单条仍截断，请提高 maxTokens 或换模型”。
   - 截断不触发 Responses→Chat→json_object 的格式降级；格式降级只用于格式不支持。
6. **旧失败批重跑时不能复用旧 chunk。**
   - `retryBatch` 不能直接拿 `request_json.input.entries`（可能是 53/71 条）原样重发；必须按当前 `batchSize` + 输出预算重新切分。
   - 旧行保留作历史；新增 `retry_of` / `superseded_by` 列，UI 将已被替代的旧行折叠或标“已重切”。状态枚举不变。
7. **批次 ID 稳定但可分支**：原 `prefix#0` 切分后可用 `prefix#0.1`、`prefix#0.2`；`batch_key` 不是缓存键，允许重复/分支，缓存仍按 entries 精确匹配。

#### 诊断字段

`llm_attempts` 新增：

```sql
ALTER TABLE llm_attempts ADD COLUMN finish_reason TEXT;
ALTER TABLE llm_attempts ADD COLUMN incomplete_reason TEXT;
```

`llm_attempts.error_json` 示例：

```json
{"code":"LLM_OUTPUT_TRUNCATED","message":"模型输出被截断（上限 2048 tokens），不是 JSON 语法错误","details":{"maxOutputTokens":2048,"outputTokens":2048,"entryCount":53,"reason":"length"}}
```

### 3.6 Reasoning 默认关闭（不按模型名判断）

#### 结论

**默认关闭 reasoning，用户手动选择强度。** 不再使用 `isDeepSeekModel()` 之类的模型名判断；是否发送 reasoning 参数只由设置和 API 形态决定。

设置：

```ts
type ReasoningEffort = 'off' | 'low' | 'high' | 'max';
```

| 键 | 默认 | 可选值 | 说明 |
|---|---|---|---|
| `llm.reasoningEffort` | `off` | `off` / `low` / `high` / `max` | `off` 显式关闭；其余显式开启并指定强度 |

**为什么默认不是 `null`：** 在 API 语义里，`reasoning` 缺省/null 表示“不指定”，而 DeepSeek 默认是**开启 thinking、effort=high**。`null` 不能保证关闭，反而会重演当前问题。持久值必须是 `off`；旧配置缺失/null 在读取时一律解释为 `off`。UI 可以显示“关闭（默认）”，但不要把它存成 `null`。

#### 请求映射（不判断模型名）

- Chat Completions：
  - `off` → `thinking: {type: "disabled"}`，不发送 `reasoning_effort`。
  - `low/high/max` → `thinking: {type: "enabled"}` + `reasoning_effort: <level>`。
- Responses：
  - `off` → `reasoning: {effort: "none"}`。
  - `low/high/max` → `reasoning: {effort: <level>}`。

依据：DeepSeek 的 Chat 格式用 `thinking.type` 开关、`reasoning_effort` 控强度；Responses 格式用 `reasoning.effort`，`none` 关闭。当前模型名是 `deepseek/deepseek-v4.1-flash-1017`，带 provider 前缀，旧的 `/^deepseek[-_]/` 永远匹配不到，所以 M2 即使设置 `disabled` 也没发关闭参数。

#### 旧配置兼容

- 保留 `llm.thinking` 读取一个版本：
  - `disabled` → `off`
  - `enabled` → `high`
  - `auto` → `off`（M2.1 的安全默认，不再表示“模型默认开启”）
- API/DTO 新增 `reasoningEffort`；旧 `thinking` 字段保留但标记 deprecated，写入时映射到新值。
- 设置页从三档“思考模式”改为四档“推理强度”：关闭（默认）/ 低 / 高 / 最大。说明“关闭会显式发送关闭参数；开启更贵，且会挤占输出预算”。

#### 端点不支持时

- 不按模型名猜。若端点对 `thinking` / `reasoning` / `reasoning_effort` 返回 400，记录能力 `reasoningUnsupported=true`，该次请求重试一次并去掉 reasoning 字段；UI 明确提示“端点拒绝关闭推理，实际可能仍开启”，**不假装已关闭**。
- 若端点静默忽略关闭参数，无法从协议层判断；M2.1 在 attempt 中记录实际请求和 `reasoning_content`/`reasoning_tokens`，调用日志显示“检测到 reasoning tokens”，提示用户换端点或模型。

### 3.7 并发可选（默认关闭）

#### 设置

| 键 | 默认 | 范围 | 说明 |
|---|---|---|---|
| `llm.concurrency` | 1 | 1–4 | 1 = 串行；>1 = 有界并发 |

- 设置页放在“每批条目”旁，说明“只影响生成/重跑请求，不影响校验/写回/打包”。
- 默认 1，保持现有行为；开启后 UI 显示“并发 N”。

#### 执行模型

- `generate` / `retryFailed` 使用固定大小 worker pool（`min(concurrency, 待跑批次数)`）。
- 每个批次独立：缓存查询 → 预算预占 → 请求 → 归一 → 写候选 → 写 attempt → 结算。
- 进度用 `已完成批次 / 总批次`，不承诺完成顺序；批次表按 `created_at` 或用户排序展示。
- 单个批次失败不影响其他批次；重试仍按批次隔离。

#### 预算（关键）

串行的“查已花 → 估算 → 发请求”在并发下会超支，必须改为**预留-结算**：

1. 发请求前在事务里预占 `estimateUsd`：`reserved += estimate`，检查 `spent + reserved <= budget`。
2. 不满足则把剩余批次标 `skipped_budget`（与现在语义一致）。
3. 请求结束按实际 usage 结算：`reserved -= estimate`，`spent += actual`；差额释放。
4. 进程崩溃时，启动恢复把 `running` 批次标失败，并释放对应预占（`llm_batches` 记录 `reserved` 或启动清零）。
5. `unknown` 定价不预占、不拦截；UI 明确“预算保护不可用”。

#### 限流与 SQLite

- 加一个轻量令牌桶/最小间隔（可先固定：每分钟最多 `concurrency × 30` 次请求，或直接依赖 429 退避）；后续再暴露设置。
- 每次 attempt 写入用短事务；候选/批次更新也尽量短事务，避免 `BEGIN IMMEDIATE` 长时间持有。
- 所有写入仍由单进程 SQLite 串行化；并发只并发 HTTP，不并发数据库写。
- 若连续出现 `SQLITE_BUSY`，自动降低并发到 1 并在任务结果里标注。

#### 并发收益/代价

- 收益：墙钟时间下降；重跑 52 个失败行（46 个唯一 batch key）不用等很久；能更好利用 DeepSeek 的并发额度。
- 代价：429/重试可能变多；预算与日志顺序复杂；SQLite 写竞争；取消/恢复更复杂；账单不会因并发降低（按 token 计费）。
- 因此：**默认关闭，显式开启，上限 4**。并发必须在 3.5/3.6 之后做；否则只是更快地重复截断。

### 3.8 与 M2 已有缓存的兼容性

结论：**不破坏已缓存的正确结果；但重新切分的大批会产生新 cache key，旧 key 可能不再命中。不删除、不改写旧缓存。**

具体规则：

1. **`llm_cache` 表不改、不迁移、不清空。** 现有 83 条成功缓存保持原样。
2. **`cacheKeyFor()` 不变**：仍由 `model + promptVersion + glossaryHash + apiStyle + formatMode + entries + terms + evidence` 组成。
   - **不把 `maxTokens` / `reasoningEffort` / `batchSize` 加进 key。** 它们影响“怎么生成”，不影响输入语义；旧成功结果仍然有效。
   - 这是有意的兼容性取舍：若把 reasoning 加进 key，83 条旧缓存会全部 miss。用户改推理强度后仍可能命中旧结果；要强制新结果，使用现有“重新生成”（`regenerate=true`）。
3. **batchSize 修复的软影响：**
   - 旧批次如果条目集合和新批次完全一致，key 不变，继续命中。
   - 旧的大批（>新 batchSize）会被切成多个小批，新 key 与旧的大批 key 不同；旧行成为孤儿但无害。
   - 当前 83 条缓存中，79 条 suggestions ≤40；按默认 `batchSize=40`，只有 **4 条 >40** 的大结果会被重切、旧 key 不再命中。若把 `batchSize` 调到 20，则最多 16 条大结果不再命中。它们不会被删除，也不会产生错误结果。
4. **retry 重切的影响：** 旧失败批本来就没有缓存；重切后按新 entries 计算 key，不会误用旧失败结果。旧成功批不在 retry 范围。
5. **`promptVersion` 不因 M2.1 升级而变**：提示词没有改，术语哈希/模型/格式不变，避免全量失效。若以后要按 reasoning 严格隔离，另开 `cache_schema=2` 做双读迁移，不塞进 M2.1。
6. **回归测试**：预置一条 M2 格式的 `llm_cache` 行（不带新字段），用 M2.1 配置执行同一批，断言 `cached=true` 且候选值一致。

#### 为什么不把 reasoning 纳入 key

缓存是“同一输入集合的结果复用”，不是“请求参数的逐字节重放”。温度、最大输出、推理强度都属于生成策略；M2 已有缓存没有这些字段，M2.1 为了兼容选择不拆 key。代价是用户切换推理强度后旧结果仍可能命中，因此 UI 在“推理强度”旁注明：*“修改后旧缓存仍可能命中；需要全新结果请点重新生成。”* 这比无声清空 83 条缓存更可控。

---

## 4. 数据与迁移（`0005_pricing_transparency.sql`）

```sql
-- 批次：显式成本字段，usd 仅作为历史兼容列保留
ALTER TABLE llm_batches ADD COLUMN cost_amount REAL;
ALTER TABLE llm_batches ADD COLUMN cost_currency TEXT;
ALTER TABLE llm_batches ADD COLUMN pricing_status TEXT NOT NULL DEFAULT 'legacy_unknown';
ALTER TABLE llm_batches ADD COLUMN pricing_note TEXT;
ALTER TABLE llm_batches ADD COLUMN token_source TEXT; -- 'usage' | 'estimated' | 'legacy'

UPDATE llm_batches SET cost_amount = usd;
UPDATE llm_batches SET cost_currency = currency;
UPDATE llm_batches SET pricing_status = CASE
  WHEN usd IS NULL THEN 'legacy_unknown'
  ELSE 'legacy_estimate'
END;

-- 调用尝试：记录计价状态、token 来源与截断原因
ALTER TABLE llm_attempts ADD COLUMN pricing_status TEXT NOT NULL DEFAULT 'legacy_unknown';
ALTER TABLE llm_attempts ADD COLUMN token_source TEXT;
ALTER TABLE llm_attempts ADD COLUMN finish_reason TEXT;
ALTER TABLE llm_attempts ADD COLUMN incomplete_reason TEXT;

-- 失败/重跑：旧行保留，子批通过 retry_of 关联；UI 折叠已被替代的旧行
ALTER TABLE llm_batches ADD COLUMN retry_of TEXT;
ALTER TABLE llm_batches ADD COLUMN superseded_by TEXT;

-- 端点能力：记录该端点是否拒绝 reasoning 关闭参数
ALTER TABLE llm_capabilities ADD COLUMN reasoning_unsupported INTEGER NOT NULL DEFAULT 0
  CHECK (reasoning_unsupported IN (0,1));

-- 并发与 reasoning 设置
INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES
  ('llm.concurrency', '1', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.reasoningEffort', 'off', strftime('%Y-%m-%dT%H:%M:%fZ','now'));
```

要点：

- 不删除 `usd` / `currency` 旧列；新代码只读写 `cost_amount` / `cost_currency` / `pricing_status`。
- 旧批次统一标 `legacy_*`，**不追溯**套官方价；它们只保证 token 与“历史未知/历史估算”可读。
- 新批次在请求完成后写入 `pricing_status` 与 `pricing_note`（如 `official api.deepseek.com` / `非官方端点` / `自定义单价`）。
- `token_source` 用于标记 usage 缺失时的字符估算；UI 对 `estimated` 加“估算 token”提示。
- **`llm_cache` 不在 `0005` 里改**：不新增列、不清空、不改 key；兼容性见 3.8。
- `llm.thinking` 保留读取一个版本，不删除；`reasoningEffort` 缺省或 null 一律读成 `off`。

---

## 5. API / DTO 变更（只加字段）

### 5.1 批次与汇总

```ts
interface CostInfo {
  status: PricingStatus;
  amount: number | null;       // 未知时为 null
  currency: 'CNY' | 'USD' | null;
  estimated: boolean;          // 所有金额都是估算，此字段恒 true；未知时 false
  note: string | null;         // “官方端点 · 高峰价” / “非官方端点” / “自定义单价”
  tokenSource: 'usage' | 'estimated' | 'legacy';
}

interface LlmBatchDto {
  // ...现有字段
  tokens: { input: number | null; output: number | null; cacheHit: number | null; cacheMiss: number | null };
  cost: CostInfo;
  // 新增：截断错误码与重切关系
  error: { code: string; message: string; details?: Record<string, unknown> } | null;
  retryOf: string | null;
  supersededBy: string | null;
}

interface LlmBatchesSummary {
  tokens: { input: number; output: number; cacheHit: number; cacheMiss: number };
  cost: {
    status: 'all_known' | 'partial_unknown' | 'all_unknown';
    knownAmount: number | null;
    currency: 'CNY' | 'USD' | null;
    unknownBatches: number;
  };
}
```

- 保留旧 `usd`/`inputTokens` 字段一个版本作为兼容别名；前端改用 `cost` / `tokens`。
- `GenerateResultDto` 同样返回 `tokens` + `cost`（含 `unknownBatches`）。
- `LlmSettingsDto` 增加：
  - `pricingStatus`（当前配置是否可用于自动价）
  - `officialEndpoint: boolean`
  - `catalogUpdatedAt: string | null`
  - `concurrency: number`
  - `reasoningEffort: 'off' | 'low' | 'high' | 'max'`
  - `effectiveBatchSize: number`（实际生效值，便于发现“设置没生效”）
  - `outputTokensPerEntry: number`（当前常量 400，前端展示用）

### 5.2 调用日志

`GET /api/runs/:id/batches/:batchId/attempts` 已有时间戳；M2.1 补：

```ts
interface LlmAttemptDto {
  // ...现有字段
  pricingStatus: PricingStatus;
  tokenSource: 'usage' | 'estimated';
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  cost: { amount: number | null; currency: 'CNY' | 'USD' | null };
  finishReason: string | null;
  incompleteReason: string | null;
  truncated: boolean;
}
```

- 前端直接读 `startedAt/finishedAt` 小字显示；字段缺失则不显示。
- `truncated=true` 时 header 显示“输出截断”，不显示“非法 JSON”。

### 5.3 设置

`PATCH /api/settings` 的 `llm` 增加：

```ts
{
  concurrency?: 1 | 2 | 3 | 4;
  reasoningEffort?: 'off' | 'low' | 'high' | 'max';
  /** @deprecated 兼容 M2；服务端映射 disabled→off、enabled→high、auto→off */
  thinking?: 'auto' | 'enabled' | 'disabled';
}
```

- 服务端校验范围；任务运行中修改只对下一次任务生效，界面注明。
- `reasoningEffort` 缺省/null 读成 `off`；不把 null 写进新配置。
- `pricingMode` / `currency` 语义不变；`auto` 仅在官方端点可用。

---

## 6. 前端改动

### 6.1 设置页

- “计价方式”旁显示：
  - 官方端点 + 命中价目表：`自动官方价可用 · 价目表更新于 2026-12-07`
  - 非官方端点：`自动官方价不可用（当前端点不是 api.deepseek.com）`，建议自定义单价
  - 官方端点 + 未知模型：`当前模型没有内置价目表`
- 自动模式不可用时，保存仍允许，但明确提示“将显示消费未知”。
- 新增“推理强度”选择：关闭（默认）/ 低 / 高 / 最大；说明“关闭会显式发送关闭参数；开启更贵，可能挤占输出预算；修改后旧缓存仍可能命中，需要全新结果请重新生成”。
- “最大输出 tokens”改为“每请求最低输出预算”，说明实际预算会按条目数自动放大，不再固定 2048。
- “每批条目”旁显示实际生效值 `effectiveBatchSize`；若与设置不一致，直接提示“设置未生效”。
- 新增“并发数”选择（1–4），说明默认串行、只影响生成请求；并发在稳定性修复后才可用。
- 预算标签：`单轮预算（¥/US$，仅估算可用时生效）`。

### 6.2 评审页（生成/批次）

- 生成结果卡片：
  - 第一行大号 `tokens 1,234,567`，小字拆分输入/输出/缓存；
  - 第二行 `估算费用 ¥0.4321（官方价目表 · 高峰）` 或 `消费未知（非官方端点）`。
- 批次表：
  - 列顺序改为 `批次 | 状态 | 条目 | 格式 | 输入 tokens | 输出 tokens | 缓存命中 | 费用 | 错误 | 操作`；
  - 金额列标题带“估算”；
  - 失败行错误文案下加小字时间：`开始 … → 结束 …（29s）`；
  - `LLM_OUTPUT_TRUNCATED` 显示“输出被截断（上限 N tokens）”，不要显示“不是合法 JSON”；
  - 已被重切替代的旧行折叠或标“已重切”，不重复计入失败统计。
- “重跑全部失败批”按当前 `batchSize` + 输出预算重切；并发开启时按钮旁显示 `并发 3`。

### 6.3 调用日志抽屉

- 每条 attempt：
  - header：`#3  parse_error (truncated)  responses/json_schema  HTTP 200  1,234 ms`
  - 小字：`2026-12-07 10:25:02 → 10:25:04 · 1,234ms`
  - 第三行：`tokens 1,234 in（缓存 123）/ 567 out` → `估算 ¥0.0042` 或 `消费未知`
  - 截断行额外显示 `finish_reason=length` / `incomplete=max_output_tokens` 与“上限 2,048 tokens”
  - 检测到 `reasoning_content` / `reasoning_tokens` 时显示“本次发生 reasoning：N tokens”，帮助判断关闭是否生效
- 保留“查看请求/响应”折叠；旧批次空日志显示“无调用日志（旧版本批次）”。

### 6.4 总览/报告

- 总览：token 徽标在前，费用徽标在后；混合未知显示“已知部分估算 + N 批未知”。
- 报告 Markdown/JSON：
  - 表格列：输入 tokens / 输出 tokens / 缓存命中 / 估算费用；
  - 表头注明“费用为估算，以服务商账单为准”；
  - 未知批次单列“消费未知”，不参与已知合计。

---

## 7. 实施顺序

1. **生成稳定性（先做）**：截断识别（`LLM_OUTPUT_TRUNCATED`、attempt 新列）、按条目计算输出预算、真正执行 `batchSize`、reasoning 默认关闭、截断不重试、旧失败批重切。
2. **定价语义**（无并发）：`0005` 迁移、官方端点判定、`PricingStatus`、去除 0 fallback、旧批次标记。
3. **展示层**：token 优先、`formatCount` 千分位、金额“估算”标签、混合未知汇总、报告、截断错误文案。
4. **失败明细**：批次行/attempt 行时间戳小字；旧数据兼容。
5. **缓存回归**：预置 M2 缓存行验证兼容；确认重新切分只会让旧大 key 变成孤儿，不删除。
6. **可选并发**：设置项、worker pool、预算预占/结算、限流、SQLite 写协调、进度与失败隔离。**必须前 1–3 步通过后才做。**
7. **测试与文档**：新增测试、README、M2 设计文档“实现说明”补 M2.1 条目。

每完成 1–2 步跑 `pnpm test` + `pnpm typecheck`。第 1 步完成前不要开始并发：否则只是把截断请求并发化。

---

## 8. 测试与验收

### 8.1 自动化

| 文件 | 覆盖 |
|---|---|
| `tests/pricing.test.ts` | 官方端点判定（https/http、`/v1`、子路径、大小写、第三方）；官方+已知模型 → CNY 估算；第三方 → unknown；官方+别名 → unknown；自定义 USD/CNY；峰谷时间（固定时间戳）；缓存命中/未命中计算 |
| `tests/format.test.ts` | `formatCount(1234567) === '1,234,567'`；`null → —`；负值/0；报告与 UI 可复用 |
| `tests/llm.test.ts`（扩展） | **40/53/71 条按 `batchSize` 切分，任一 chunk ≤ batchSize**；输出预算按 400/条放大；预算估算/预占使用 `requestMaxTokens`；Chat `finish_reason=length` 与 Responses `incomplete/max_output_tokens` 均映射 `LLM_OUTPUT_TRUNCATED`；截断不触发 `jsonRetries`/格式降级；1 条仍截断时明确失败；重跑旧 53 条输入会重切；未知价不产生 0；批次/汇总 `unknownBatches`；失败 attempt 时间戳；token 来源 usage/estimated |
| `tests/llm.test.ts`（reasoning） | `reasoningEffort=off` 时 Chat 带 `thinking.type=disabled`、Responses 带 `reasoning.effort=none`；`deepseek/...` 路由名不影响关闭；`low/high/max` 映射正确；旧 `thinking` 映射 disabled→off、enabled→high、auto→off；端点 400 拒绝时去掉参数并标警告 |
| `tests/llm.test.ts`（缓存） | 预置 M2 格式缓存行 → 同 entries 命中 `cached=true`；改 `reasoningEffort`/`maxTokens` 不改变 key；旧 53 条 key 在重切后不再命中但不删除；`regenerate=true` 绕过 |
| `tests/concurrency.test.ts` | 最大在飞请求数 ≤ N；预算预占不超支；3 个预占只允许 2 个通过；429 重试仍受并发限制；失败批不阻塞其他批；SQLite 无 busy 错误；进度按完成数 |
| `tests/api.test.ts`（扩展） | settings 返回 `officialEndpoint/catalogUpdatedAt/concurrency/reasoningEffort/effectiveBatchSize`；PATCH reasoning 范围校验；批次 DTO 新字段；截断错误文案；报告“估算/未知”文案 |
| 既有 105 个用例 + M2.1 新增 13 个 | 全部不回归（当前 118） |

### 8.2 手动验收

1. `baseUrl=https://api.deepseek.com` + `deepseek-flash`：批次显示 `tokens 1,234,567`，金额 `估算 ¥…`；设置页显示“自动官方价可用”。
2. `baseUrl=https://proxy.example.com` + `deepseek-flash`：金额列显示“消费未知”，token 照常；设置页提示非官方端点；汇总不把未知当 0。
3. `baseUrl=https://api.deepseek.com` + 未知模型：同上“消费未知”，建议自定义单价。
4. 自定义 USD 单价：金额显示 `估算 $…`，币种与设置一致。
5. 失败批：批次行/调用日志能看到开始/结束时间小字；旧批次显示“无调用日志”。
6. **截断复现**：把 `maxTokens` 调到 64、批次保持 20 条，请求应显示“输出被截断（上限 64 tokens）”而不是“不是合法 JSON”；不能出现 3 次 JSON 重试；切分后子批继续直到单条。
7. **reasoning 默认关闭**：设置默认 off，模型名写成 `deepseek/deepseek-v4.1-flash-1017`；请求体必须有 `thinking.type=disabled` 或 `reasoning.effort=none`；日志不出现 reasoning tokens。手动切 high 后才出现。
8. **batchSize 生效**：设置 20，53/71 条的输入应切为 ≤20 的多个批次；设置页显示实际生效值。
9. **缓存兼容**：用 M2 生成的同一 run 重跑一个已完成批，应显示“用了旧结果”；大 batch 重切后旧 key 不命中但不报错、不删除。
10. 并发设 3，跑一批：同时最多 3 个请求；预算上限不被突破；进度/日志顺序不保证；任务结果带并发说明。
11. 关掉并发：行为与 M2 一致。

### 8.3 完成定义

- 未知单价不再出现 `0` / `$0.0000`。
- token 永远可见且千分位；金额永远带“估算”或“未知”。
- 官方/非官方端点行为符合第 3.1 节。
- 失败明细时间戳可见（有则显示，无则明确说明缺失）。
- **100% 的 `finish_reason=length` / `max_output_tokens` 显示为“输出截断”，不再显示“不是合法 JSON”。**
- **默认 reasoning 关闭且请求显式带关闭参数；不依赖模型名。**
- **`batchSize` 真正生效；53/71 条不再原样发出。**
- **M2 缓存不删除、不清空；同一 entries 的缓存回归测试通过。**
- 并发默认关闭；开启后预算不超支、失败隔离、可回退串行。
- `pnpm test`、`pnpm typecheck`、`pnpm build` 通过；README/M2 文档更新。

---

## 9. 风险与待确认

1. **官方端点白名单**：是否只允许 `api.deepseek.com` 与 `/v1`？`api.deepseek.com/beta`、区域域名、未来新域名如何处理？默认未知，等确认再扩。
2. **价目表时效**：官方调价后需要代码更新；UI 显示 `catalogUpdatedAt`，是否要“忽略版本检查”开关？
3. **峰谷节假日**：暂不内置中国法定节假日；是否接受工作日近似？
4. **历史旧批**：只标 `legacy_*`，不追溯；是否要提供“按当前官方价估算旧 tokens”的可选动作（明确标注估算）？
5. **未知价 + 预算**：确认“预算保护不可用、照常请求”是否符合预期；另一种选择是“未知价禁止生成”，但会挡住第三方端点。
6. **并发上限**：1–4 是否够？DeepSeek Flash 并发额度很高，但本地 SQLite 与预算控制是瓶颈；后续可提到 8。
7. **token 估算兜底**：usage 缺失时是否继续用字符估算，还是直接标“token 未知”？建议：保留估算但加 `tokenSource=estimated`，不参与精确账单。
8. **reasoning 端点差异**：默认 `off` 会显式发送 `thinking.type=disabled` / `reasoning.effort=none`；若第三方中转拒绝该字段，降级后实际可能仍是 thinking-on。M2.1 只能警告，不能保证第三方行为。
9. **reasoning 与缓存**：为保留 M2 的 83 条缓存，M2.1 不把 reasoning 纳入 cache key；切换强度后旧结果仍可能命中。需要全新结果时用“重新生成”。若未来要求严格隔离，另开缓存版本迁移。
10. **输出预算上限**：400 tokens/条是保守估计；极端长文本仍可能截断。单条截断必须给出明确错误，不能无限切分或无限重试。

---

## 10. 与 M3 的边界

M2.1 只解决“生成稳定性 + 成本透明 + 调用明细 + 可选并发”。以下仍属 M3：

- 全局三层搜索/替换（候选 + 主文件 + sfw/sfc）。
- 术语候选算法。
- 导入旧 3 份人工产物（250 条裁决、术语种子、覆盖层对照表）。
- 按术语表全量清理历史包。
- 按 key 类型分档的长度阈值、自动补占位符、§ 位置修复。
- 多人协作/第二审核人、Electron、云同步、启动游戏、构建子目标筛选、成本历史报表。

---

## 11. 确认清单（实现前）

- [ ] 截断识别：Chat `finish_reason=length` / Responses `incomplete+max_output_tokens` → `LLM_OUTPUT_TRUNCATED`，不显示“非法 JSON”。
- [ ] 输出预算 = `max(config.maxTokens, 400 × 条目数 + reasoningReserve)`，上限 32768；超限切批。
- [ ] `batchSize` 真正生效；53/71 条不再原样发出。
- [ ] 截断不按坏 JSON 重试；切半直到单条或满足预算（层数上限 4）；单条仍截断则明确失败。
- [ ] reasoning 默认 `off`，不判断模型名；Chat/Responses 分别发送关闭参数；旧 `thinking` 正确映射。
- [ ] 旧失败批重跑按当前策略重切，旧行保留并标 `superseded_by`。
- [ ] `llm_cache` 表、key 算法不变；不删除/不清空；83 条旧缓存可继续命中同 entries。
- [ ] 官方端点白名单按 `https://api.deepseek.com` + `/v1` 执行。
- [ ] 未知单价：`cost=null` + “消费未知”，不 fallback 0；预算保护不可用并提示。
- [ ] token 为第一层信息，金额为第二层并标“估算”；千分位格式。
- [ ] 失败明细有 `startedAt/finishedAt` 就显示小字；旧数据不造假。
- [ ] 并发默认 1，范围 1–4；预算预占/结算；未知价不预占；排在稳定性之后。
- [ ] 旧批次标 `legacy_*`，不追溯重算。
- [ ] 只改 M2.1 范围，不夹带 M3。
