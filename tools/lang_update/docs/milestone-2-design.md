# 里程碑 2 设计草案：AI 提案 / 人工裁决 / 校验 / 写回 / 复查 / 打包

> 状态：**已实现并通过自动化验收（2026-12-06）；行为以代码与 [README](../README.md) 为准。**
>
> 依据：
> - [`lang-update-spa-handoff.md`](./lang-update-spa-handoff.md)（约束与验收来源）
> - [`lang-update-workbench-design.md`](./lang-update-workbench-design.md)（产品流程与行为约束）
> - [`milestone-1-design.md`](./milestone-1-design.md)（已实现的只读底座：抓取、五类差异、术语表、只读队列）
>
> 本文是 M2 的设计契约，回答四件事：**这次多出哪些表、AI 怎么提案、人怎么裁决、写回怎么做才安全**。第一里程碑已经落地的抓取/差异/术语/只读队列不在本文重复，只写扩展点。


### 实现说明（2026-12-06 落地时确认）

1. `safe-words.json` 的条目结构确定为 `{ "from": string, "to": { "sfw": string|null, "sfc": string|null } }`；某层为 null 表示该层不替换。
2. 术语缺某层变体时**跳过该术语、继续通用安全词**；校验的术语规则同样按“有变体才要求”执行（main 始终要求 `zhMeme`）。
3. 覆盖层已有值一律保留；这些“保留但未写出”的值**不参与**本轮六类校验与 error 阻断，只用 `overlay_kept` 警告提示。
4. 写回预演的 `diffs` 每层最多返回 200 条并带 `truncated`；完整清单通过写回报告导出。
5. 术语影响面默认取最新 run，并支持可选 `?runId=`。
6. `llm_capabilities` 额外增加内部列 `tested_json`，用于区分“从未探测”与“探测后不支持”，避免把未探测档位误判为不支持。
7. 写后复查拆成 9 项：`parseable` / `file_style` / `duplicate_keys` / `main_key_count` / `expected_values` / `overlay_values` / `untouched_keys` / `idempotent` / `term_checks`。
8. `MODIFY` 因无旁证降级 `REVIEW` 时保留建议值供人参考；仅 `KEEP`/`SKIP` 的值清空。
9. 生成任务即使有批次失败也返回 `succeeded`，结果带 `failed` 与 `unsupportedFormats`；写回/打包仍要求零待办、零 error、审计通过。
10. **调用现场**：新增 `0003_llm_telemetry_cost.sql` 与 `llm_attempts` 表，每次 HTTP 调用（含 429/5xx 重试、格式降级、坏 JSON 重试）单独记录请求体、原始响应、状态、tokens、费用与耗时；评审页可按批查看“调用日志”。
11. **DeepSeek Responses 思维链**：思考模式会先返回 `type=reasoning` 的思维链 item，再返回 `type=message`。解析器只取 message 内的 `output_text`/`text`，并忽略 `reasoning_text`；这正是此前“46/47 批不是合法 JSON”的根因，schema 本身没有问题。
12. **重试策略**：原设计“坏 JSON 不重试”改为**有界重试**——每个格式档位内按指数退避重试 `llm.jsonRetries`（默认 2）次，仍失败则降级到下一档；429/5xx/网络错误按 `llm.networkRetries`（默认 2）指数退避。所有尝试都落库、都计费，不做无限重试。
13. **成本**：默认按 DeepSeek 官方人民币峰谷价自动计价（`deepseek-flash` / `deepseek-v4-pro`，缓存命中/未命中分开），失败请求的 token 也计入；只有模型无内置价且未配置自定义单价时才显示“未计价”，不再把未计价显示成 0。
14. **思考模式**：新增 `0004_llm_thinking.sql`，默认 `llm.thinking=disabled`，Responses 请求带 `reasoning.effort="none"`、Chat 请求带 `thinking.type="disabled"`。翻译批次不需要思维链，关闭后 JSON 更稳、输出不被挤占、成本更低；设置页可切回模型默认或开启。


---

## 0. 结论先行

| 决策 | 草案 |
|---|---|
| M2 范围 | **完整闭环**：AI 提案 → 人工裁决 → 确定性校验 → 写回三个语言文件 → 复查/审计 → 打包；并包含**翻旧账**（已发布文本的查改与写回） |
| M2 不做 | 全局三层搜索/替换（含本轮候选）、术语候选算法、旧 3 份人工产物导入、历史全量清理、多人协作、Electron、启动游戏 → 全部留 M3 |
| AI 接口 | OpenAI 兼容；按 **Responses `json_schema` → Chat Completions `json_schema` → Chat Completions `json_object`** 逐级降级 |
| 格式兼容 | 兼容性按 `endpoint + model + 标识` 缓存，已知不支持的组合不再发请求；设置页可“重新探测”；401/403/429 不降级 |
| API Key | 存本机 SQLite 的 `settings` 表；接口只返回 `hasApiKey`，界面打码，日志/导出/审计永不出现；环境变量可作后备 |
| 提案粒度 | 按 key 顶层前缀分组（`block.` / `item.` / `advancements.` …），每组再按 `llm.batchSize`（默认 40）切片 |
| 提案缓存 | 版本 + 批次条目集 + prompt 版本 + 模型 + 术语哈希 + 格式档位一致才命中；命中不计费，界面标“用了旧结果” |
| 人工裁决 | 每条差异三种最终决定：`keep`（跟官方）、`modify`（写指定值）、`skip`（本轮不动）；没有决定 = 待办 |
| 批量接受 | 只接受 AI 判 `KEEP` 且通过护栏的行；必须显式点名该批；可整批撤回；重复执行结果一致 |
| 校验 | 占位符、`§` 格式码、换行、空白、长度、术语模板六类死规矩；分 `error` / `warn` / `info`，`error` 默认阻断写回（写回页可显式忽略并留痕） |
| 写回 | 先预演（只出报告）→ 人确认 → 备份三文件 → 合并主文件 + 重搭 `sfw`/`sfc` → 原子写 → 自动复查 |
| 覆盖层 | **已有值一律保留**；只对没有值的键按“显式修正 > 术语安全版 > 通用安全词 > 回退主文件”派生；主文件变了而覆盖层保留旧值时预演警告 |
| 翻旧账 | 搜已发布的 `main`/`sfw`/`sfc`，改值、写备注，作为“翻旧账修正”进入本轮写回；同一层同一键的修正压过本轮裁决 |
| 审计 | 每次裁决写 `decision_revisions`（before/after + 候选快照 + 旁证 + 经手人） |
| 报告 | 写回/复查/本轮汇总支持 Markdown / JSON 导出 |
| 影响面 | 术语页可查“改这个术语会牵动主文件 / 覆盖层 / 本轮候选多少条” |
| 打包 | 调用仓库现有 `preset_build.js`，一次产出全部 8 个 zip；跑完恢复它改写的 `mappings/mapping.json` |
| 安全 | 服务仍只监听 `127.0.0.1`；写回/打包必须显式确认；任何写动作先给影响面；写回可撤回 |

---

## 1. 范围与边界

### 1.1 M2 包含

1. **AI 提案**：OpenAI 兼容 provider、分批、证据检索、提示词版本、成本与预算、缓存、离线/失败降级。
2. **人工裁决**：逐条 `keep/modify/skip`、行内改值、批量接受 KEEP（带护栏/撤回）、`存为术语`、`套用术语`、打回待办。
3. **确定性校验**：六类规则、三级严重度、逐层检查、错误清单与跳转、写回阻断。
4. **写回**：预演报告、备份、合并主文件、重建覆盖层、原子写、幂等、撤回。
5. **复查/审计**：覆盖、格式、重复键、条目数、术语、再预演零变化；写回与审计报告。
6. **翻旧账**：已发布三层的搜索、编辑、备注、作为修正写回、审计标记。
7. **打包**：调用 `preset_build.js`，列产物、存日志。
8. **前端引导**：流程步骤条、下一步按钮、任务可恢复、写回阻断原因、成本可见。
9. **M1 遗留体验修复**：基线入口常驻、归档后提示重算、刷新后恢复任务进度、评审页空状态引导。
10. **审计链**：裁决修订史、校验输入哈希、修正即时校验。
11. **报告导出**：写回/复查/本轮汇总导出 Markdown / JSON。
12. **术语影响面**：术语变更前预览影响范围。

### 1.2 M2 不包含（M3）

- **全局三层搜索/替换**：同时搜本轮候选 + 主文件 + `sfw`/`sfc`，预览、勾选、确认替换、批量套用术语。M2 只有“翻旧账”的已发布层搜索与逐条修正；不做跨候选的批量替换。
- **术语候选算法**：从高频词、同词根、现有译法冲突里自动提草案。
- **导入旧 3 份人工产物**：250 条人工裁决、术语种子、人工覆盖层对照表。
- **历史全量清理**：把整个已发布包按术语表扫一遍并批量修正，M2 只按需翻旧账。
- 多人协作、第二审核人、Electron、云同步、启动游戏、构建子目标筛选。
- 复杂校验分档（按 key 类型分别设长度阈值）——M2 用统一阈值，M3 细化。

### 1.3 与 M1 的兼容

- M1 的所有只读接口保持不变；新增字段只做加法。
- `runs.status` 扩展为：`created → fetching → fetched → diffing → diffed → generating → generated → reviewing → validated → applied → audited → built`，另有 `failed` / `rolled_back`。SQL 里没有枚举约束，无需 ALTER。
- `jobs.type` 扩展：`generate_run` / `validate_run` / `build_run`；M1 的 `fetch_run` / `diff_run` / `archive_baseline` 不变。
- 迁移新增 `0002_m2_pipeline.sql`；M1 的 `0001_init.sql` 与既有数据保持不变。
- 术语表 `approved_hash` 仍是候选缓存的失效键；校验额外使用 `inputs_hash`（校验输入哈希 = 术语哈希 + 阈值 + 安全词哈希 + 值），阈值或安全词变化也会让旧校验失效。

---

## 2. 已确认的决策

| 问题 | 你的选择 | 落地方式 |
|---|---|---|
| M2 范围 | 完整闭环 | 本文第 4–8 节全部实现；搜索替换/术语候选/旧成果导入留 M3 |
| AI 接入 | OpenAI 兼容 + 密钥存本机 | 设置页写 base URL / 模型 / Key；Key 只写不读；支持环境变量后备 |
| 写回门槛 | 严格 + 翻旧账这次做 | 零待办 + 零 ERROR 才能写回；翻旧账修正进入同一轮写回 |
| 旧人工产物 | 不导入 | M2 从空术语表开始；导入接口留到 M3 |
| 批次与预算（未单独问，取默认） | 按前缀分组、每批 ≤ 40、每轮默认 $1 上限 | 全部可在设置页改；计价未配置时只统计 tokens、不拦预算 |
| 打包方式（未单独问，取默认） | 调用现有 `preset_build.js` | 一次产 8 个包；不修改脚本；跑完恢复 `mappings/mapping.json` |
| 覆盖层旧值 | 已有值一律保留 | 只给没有值的键派生；主文件变了但覆盖层保留旧值时预演警告并链到翻旧账 |
| 模型输出格式 | Responses json_schema → Chat json_schema → Chat json_object | 兼容性按 endpoint+model+标识缓存；设置页可重新探测 |
| M2 修正项 | 全部纳入 | 决策审计链、校验输入哈希、修正即时校验、报告导出、术语影响面 |

---

## 3. 目录结构新增

只列新增/替换的文件；已有目录沿用 M1。

```text
tools/lang_update/
├── safe-words.json                     # 通用安全词对照（提交；网页可编辑，文件仍是运行态来源）
├── src/
│   ├── shared/
│   │   ├── domain.ts                   # 追加 Candidate / Decision / Validation / Writeback / Build 类型
│   │   ├── api.ts                      # 追加请求 schema
│   │   ├── glossary.ts                 # 不变
│   │   └── errors.ts                   # 追加错误码
│   ├── server/
│   │   ├── db/migrations/
│   │   │   └── 0002_m2_pipeline.sql
│   │   ├── domain/
│   │   │   ├── llm/
│   │   │   │   ├── provider.ts          # 接口（M1 已有，实装）
│   │   │   │   ├── openai.ts            # OpenAI 兼容实现
│   │   │   │   ├── prompts.ts           # system/user 模板与 promptVersion
│   │   │   │   ├── evidence.ts          # 旁证检索
│   │   │   │   ├── batches.ts           # 分批 / 缓存 / 预算 / 结果归一
│   │   │   │   └── cost.ts              # tokens / usd 计算
│   │   │   ├── review/
│   │   │   │   ├── queue.ts             # 扩展：返回候选/裁决/校验
│   │   │   │   ├── decisions.ts         # 单条裁决 / 打回 / 套用术语
│   │   │   │   └── bulk.ts              # 批量接受 / 撤回
│   │   │   ├── validation/
│   │   │   │   ├── engine.ts            # 规则调度与聚合
│   │   │   │   ├── placeholders.ts
│   │   │   │   ├── format-codes.ts
│   │   │   │   ├── whitespace.ts
│   │   │   │   ├── length.ts
│   │   │   │   └── term-template.ts
│   │   │   ├── writeback/
│   │   │   │   ├── plan.ts              # 预演：算三层变更与阻断
│   │   │   │   ├── merge.ts             # 主文件缝补与序列化
│   │   │   │   ├── overlay.ts           # 覆盖层派生
│   │   │   │   ├── apply.ts             # 备份 + 原子写
│   │   │   │   ├── audit.ts             # 写后复查
│   │   │   │   └── rollback.ts
│   │   │   ├── legacy/
│   │   │   │   ├── search.ts            # 查已发布文本
│   │   │   │   └── corrections.ts       # 翻旧账修正 CRUD
│   │   │   └── build/
│   │   │       └── service.ts           # 调用 preset_build.js
│   │   ├── routes/
│   │   │   ├── llm.ts                   # 生成/批次/成本
│   │   │   ├── decisions.ts             # 裁决/批量/套用术语
│   │   │   ├── validation.ts            # 校验任务与清单
│   │   │   ├── writeback.ts             # 预演/写回/撤回
│   │   │   ├── legacy.ts                # 翻旧账
│   │   │   └── build.ts                 # 打包
│   │   └── ...                          # M1 文件按需扩展
│   └── web/
│       ├── components/
│       │   ├── StepBar.tsx              # 流程步骤条
│       │   ├── VerdictButtons.tsx
│       │   ├── ValidationList.tsx
│       │   ├── CostBadge.tsx
│       │   ├── WritebackReport.tsx
│       │   └── LegacyEditor.tsx
│       └── pages/
│           ├── OverviewPage.tsx         # 扩展步骤条/成本/下一步
│           ├── ReviewPage.tsx           # 裁决、批量、校验徽标
│           ├── WritebackPage.tsx
│           ├── LegacyPage.tsx
│           ├── BuildPage.tsx
│           └── SettingsPage.tsx         # LLM/预算/校验阈值
└── tests/
    ├── llm.test.ts
    ├── decision.test.ts
    ├── validation.test.ts
    ├── writeback.test.ts
    ├── audit.test.ts
    ├── legacy.test.ts
    └── build.test.ts
```

---

## 4. SQLite schema（`0002_m2_pipeline.sql`）

约定沿用 M1：UTC ISO 字符串、`INTEGER 0/1` 布尔、JSON 列 `*_json`、`STRICT` 表、迁移在事务内执行。

```sql
-- AI 批次：一次请求一行；失败/预算跳过也留痕
CREATE TABLE IF NOT EXISTS llm_batches (
  id             TEXT PRIMARY KEY,
  run_id         TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  batch_key      TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','skipped_budget')),
  model          TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  glossary_hash  TEXT NOT NULL,
  api_style      TEXT NOT NULL DEFAULT 'chat' CHECK (api_style IN ('chat','responses')),
  format_mode    TEXT NOT NULL DEFAULT 'json_object' CHECK (format_mode IN ('json_schema','json_object','none')),
  entry_count    INTEGER NOT NULL,
  cached         INTEGER NOT NULL DEFAULT 0 CHECK (cached IN (0,1)),
  input_tokens   INTEGER,
  output_tokens  INTEGER,
  usd            REAL,
  request_json   TEXT NOT NULL,
  response_json  TEXT,
  error_json     TEXT,
  created_at     TEXT NOT NULL,
  started_at     TEXT,
  finished_at    TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS ix_llm_batches_run ON llm_batches(run_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_llm_batches_status ON llm_batches(status);

-- AI 候选：每条差异一条最新候选；重新生成覆盖
CREATE TABLE IF NOT EXISTS candidates (
  run_id         TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  key            TEXT NOT NULL,
  verdict        TEXT NOT NULL CHECK (verdict IN ('KEEP','MODIFY','REVIEW','SKIP')),
  value          TEXT,
  evidence_json  TEXT NOT NULL DEFAULT '[]',
  confidence     REAL,
  risks_json     TEXT NOT NULL DEFAULT '[]',
  batch_id       TEXT REFERENCES llm_batches(id) ON DELETE SET NULL,
  model          TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  cached         INTEGER NOT NULL DEFAULT 0 CHECK (cached IN (0,1)),
  created_at     TEXT NOT NULL,
  PRIMARY KEY (run_id, key)
) STRICT;
CREATE INDEX IF NOT EXISTS ix_candidates_verdict ON candidates(run_id, verdict);

-- 提案缓存：模型 + prompt + 术语哈希 + 输入条目集合一致才命中
CREATE TABLE IF NOT EXISTS llm_cache (
  cache_key      TEXT PRIMARY KEY,
  model          TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  glossary_hash  TEXT NOT NULL,
  response_json  TEXT NOT NULL,
  input_tokens   INTEGER,
  output_tokens  INTEGER,
  usd            REAL,
  created_at     TEXT NOT NULL,
  last_used_at   TEXT NOT NULL
) STRICT;

-- 结构化输出能力缓存：避免反复用已知不支持的档位打 4xx
CREATE TABLE IF NOT EXISTS llm_capabilities (
  endpoint         TEXT NOT NULL,
  model            TEXT NOT NULL,
  identifier       TEXT NOT NULL DEFAULT '',
  responses_schema INTEGER NOT NULL DEFAULT 0 CHECK (responses_schema IN (0,1)),
  chat_schema      INTEGER NOT NULL DEFAULT 0 CHECK (chat_schema IN (0,1)),
  chat_object      INTEGER NOT NULL DEFAULT 0 CHECK (chat_object IN (0,1)),
  checked_at       TEXT NOT NULL,
  last_error_json  TEXT,
  PRIMARY KEY (endpoint, model, identifier)
) STRICT;

-- 批量接受批次：用于整批撤回与审计
CREATE TABLE IF NOT EXISTS bulk_accept_batches (
  id             TEXT PRIMARY KEY,
  run_id         TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  filter_json    TEXT NOT NULL,
  accepted_count INTEGER NOT NULL,
  actor          TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  undone_at      TEXT
) STRICT;

-- 人工裁决：没有行 = 待办；verdict 只有三种最终决定
CREATE TABLE IF NOT EXISTS review_decisions (
  run_id      TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  key         TEXT NOT NULL,
  verdict     TEXT NOT NULL CHECK (verdict IN ('keep','modify','skip')),
  final_value TEXT,
  note        TEXT,
  actor       TEXT NOT NULL,
  batch_id    TEXT REFERENCES bulk_accept_batches(id) ON DELETE SET NULL,
  revision    INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (run_id, key)
) STRICT;
CREATE INDEX IF NOT EXISTS ix_review_decisions_batch ON review_decisions(batch_id);

-- 裁决修订史：永久保留；打回/批量接受/撤回也记
CREATE TABLE IF NOT EXISTS decision_revisions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id         TEXT NOT NULL,
  key            TEXT NOT NULL,
  revision       INTEGER NOT NULL,
  action         TEXT NOT NULL,
  before_json    TEXT,
  after_json     TEXT,
  candidate_json TEXT,
  evidence_json  TEXT,
  actor          TEXT,
  note           TEXT,
  created_at     TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS ix_decision_revisions_entry
  ON decision_revisions(run_id, key, id DESC);

-- 确定性校验：每条裁决结果的最新检查
CREATE TABLE IF NOT EXISTS entry_validations (
  run_id        TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  key           TEXT NOT NULL,
  value         TEXT,
  status        TEXT NOT NULL CHECK (status IN ('ok','warn','error','skipped')),
  issues_json   TEXT NOT NULL DEFAULT '[]',
  inputs_hash   TEXT NOT NULL,
  checked_at    TEXT NOT NULL,
  PRIMARY KEY (run_id, key)
) STRICT;
CREATE INDEX IF NOT EXISTS ix_entry_validations_status ON entry_validations(run_id, status);

-- 翻旧账修正：作为本轮写回的一部分；同一层同一键唯一
CREATE TABLE IF NOT EXISTS legacy_corrections (
  id           TEXT PRIMARY KEY,
  run_id       TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  layer        TEXT NOT NULL CHECK (layer IN ('main','sfw','sfc')),
  key          TEXT NOT NULL,
  before_value TEXT,
  after_value  TEXT NOT NULL,
  note         TEXT,
  actor        TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','applied','discarded')),
  validation_status TEXT CHECK (validation_status IN ('ok','warn','error','skipped')),
  validation_json   TEXT NOT NULL DEFAULT '[]',
  checked_at        TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  applied_at   TEXT,
  UNIQUE (run_id, layer, key)
) STRICT;
CREATE INDEX IF NOT EXISTS ix_legacy_corrections_run ON legacy_corrections(run_id, status);

-- 写回：预演与正式写各留一行；备份目录相对 data/
CREATE TABLE IF NOT EXISTS writebacks (
  id               TEXT PRIMARY KEY,
  run_id           TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  status           TEXT NOT NULL CHECK (status IN ('preview','applied','audited','rolled_back','failed')),
  stats_json       TEXT NOT NULL,
  blockers_json    TEXT NOT NULL DEFAULT '[]',
  warnings_json    TEXT NOT NULL DEFAULT '[]',
  inputs_json      TEXT NOT NULL,
  output_sha1_json TEXT,
  backup_dir       TEXT,
  audit_json       TEXT,
  created_by       TEXT,
  created_at       TEXT NOT NULL,
  applied_at       TEXT,
  audited_at       TEXT,
  rolled_back_at   TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS ix_writebacks_run ON writebacks(run_id, created_at DESC);

-- 打包任务
CREATE TABLE IF NOT EXISTS builds (
  id           TEXT PRIMARY KEY,
  run_id       TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  writeback_id TEXT REFERENCES writebacks(id) ON DELETE SET NULL,
  status       TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed')),
  target       TEXT NOT NULL,
  command      TEXT NOT NULL,
  log          TEXT,
  outputs_json TEXT,
  error_json   TEXT,
  created_at   TEXT NOT NULL,
  started_at   TEXT,
  finished_at  TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS ix_builds_run ON builds(run_id, created_at DESC);

-- 新增设置项（已存在则保留）
INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES
  ('llm.baseUrl', '', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.model', '', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.apiKey', '', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.temperature', '0.3', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.maxTokens', '2048', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.batchSize', '40', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.roundBudgetUsd', '1.00', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.usdPerMInput', '0', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.usdPerMOutput', '0', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.promptVersion', 'memify-v1', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.formatProfile', 'auto', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('llm.timeoutMs', '120000', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('validation.maxLengthRatio', '2.0', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('validation.minLengthRatio', '0.2', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('validation.maxChars', '200', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ('safeWordsFile', '', strftime('%Y-%m-%dT%H:%M:%fZ','now'));
```

> 不新增 `diff_entries` 列：候选、裁决、校验各自成表，避免一条差异行越滚越宽；队列读模型用 `LEFT JOIN` 拼回。M1 的 `queued`、`term_status`、`term_hits_json` 仍有效。

---

## 5. 领域语义

### 5.1 三个不同的“状态”

| 概念 | 表 | 谁产生 | 含义 |
|---|---|---|---|
| 候选 `candidate` | `candidates` | AI | 建议 `KEEP` / `MODIFY` / `REVIEW` / `SKIP`，附建议值、旁证、自评分、风险标记 |
| 裁决 `decision` | `review_decisions` | 人 | 最终 `keep` / `modify` / `skip`，附最终值、备注、经手人 |
| 校验 `validation` | `entry_validations` | 机器 | 对“最终值”的六类死规矩检查，按层记录 |

- **没有 decision 行 = 待办**；打回（rework）就是删除该行并写审计，不是第四种裁决。
- `keep` 的 `final_value` 在服务端解析并存储：官方 `zh_cn` 有就用它，没有就用官方 `en_us`。
- 官方值本身是空串时，`keep` 会得到一个空串，并被 `empty` 规则判 `error`。26.4-rc-1 有 2 条 `en_only` 的英文值就是空串；这类行请 `skip` 或手工填值，界面会直接显示“（空串）”。
- `modify` 必须带非空 `final_value`。
- `skip` 的 `final_value` 为 `null`，写回时不动该键（主文件原值保留，覆盖层也不重建）。
- `revision` 用于乐观锁；批量接受写入的 `batch_id` 用于整批撤回。

### 5.2 最终值（effective value）

```text
decision.keep   → zh ?? en            （zh/en 来自本轮官方版本）
decision.modify → final_value
decision.skip   → null（不写）
decision 缺失   → null（待办，阻断写回）
```

### 5.3 校验规则

对**每条已裁决（keep/modify）的最终值**，以及它派生出的 `sfw`/`sfc` 值逐层检查：

| 规则 | 判据 | 默认严重度 |
|---|---|---|
| `placeholder` | `%s` / `%d` / `%1$s` / `%%` 的类型、数量、编号引用与原文一致；无编号时顺序一致 | error |
| `format_code` | `§` 格式码序列与原文完全一致（数量、顺序、码值） | error |
| `newline` | `\n` 数量一致；位置变化只警告；`\r\n` 混用警告 | error（数量）/ warn（位置） |
| `whitespace` | 首尾空格一致；连续空格、NBSP、零宽字符变化 | warn；内部连续空格 info |
| `length` | 相对英文原文的长度比超出 `[0.2, 2.0]`，或绝对长度超 200 字 | warn / info |
| `term` | 英文命中已批准术语时，该层必须包含对应译法（`zh_meme` / `sfw` / `sfc`） | 跟术语 `severity` 走 |
| `empty` | 需要写出的值为空串 | error |

- 原文基准：官方 `en_us`；`en_us` 缺失时退回官方 `zh_cn`。
- 一条记录可有多条 issue；聚合状态取最高严重度（`error` > `warn` > `info` > `ok`）。
- `skip` 的行状态为 `skipped`，不参与阻断。
- 校验结果带 `glossary_hash`：术语一变，旧校验视为过期，队列读取时惰性重算（同 M1 的术语命中）。

### 5.4 写回范围

写回只动两类键：

1. 本轮已裁决为 `keep` / `modify` 的差异键；
2. 翻旧账修正涉及的键（按层）。

其他键（包括 `skip`、未裁决、历史兼容键）一律不动。

### 5.5 覆盖层派生顺序（重要）

写回时，覆盖层按“**已有值不动，只给没值的键生成**”处理：

```text
对每个本轮写到的键：
1. 本层有显式修正（legacy_corrections.status=draft）→ 用修正值
2. 本层已有值 → 原样保留（一律视为人工定稿）
3. 本层没有值 → 按顺序派生：
   a. 术语安全版：把基值里出现的该术语 zhMeme / zhCn 替换成该层变体
      · sfw 用 term.sfw；没有就不建 sfw 条目
      · sfc 用 term.sfc ?? term.sfw；都没有就不建 sfc 条目
   b. 通用安全词：`orderMode=auto` 时按原文长度从长到短做字面替换，避免短词抢先命中；`manual` 时按列表顺序；目标 `null`=该层不替换，``=替换为空串
   c. 回退：结果等于主值 → 不建覆盖条目（玩家看到主文件值）
```

补充规则：

- 已有值包括历史人工定稿和旧版本派生值；M2 不区分，一律保留。想改旧值，用“翻旧账修正”显式表达。
- 主文件值变了、但覆盖层保留旧值时，预演报告列出这些键（`overlay_kept` 警告）并链到翻旧账；**不阻断写回**。
- 术语替换按被替换串（`zhMeme` / `zhCn`）长度从长到短处理，避免“浮冰”抢先命中“浮冰砖”的一部分。
- 基值可能是主文件现值、`keep` 得到的官方中文，或 `modify` 的新值；两种写法都要能替换到。
- 历史兼容键、覆盖层独有的键，不在本轮范围就不动。
- 这样 5 个 Packed Ice 新键（原本没有覆盖值）会派生；旧的安全版台词不会被冲掉。

### 5.6 翻旧账修正

- 搜索范围：当前已发布的 `main` / `sfw` / `sfc`（不是本轮快照）。
- 一条修正 = `{layer, key, beforeValue, afterValue, note}`，保存即 `draft`。
- 写回时：同一 `(layer, key)` 的修正**压过**本轮裁决；修正的 `beforeValue` 必须与写回时读到的当前值一致，否则 `CORRECTION_CONFLICT` 阻断。
- 修正创建/更新时就跑该层校验（占位符/`§`/换行/空白/长度/术语），结果写回 `validation_status/json/checked_at`；`error` 默认阻断写回（写回页可显式忽略并留痕），界面不必等预演就能看到。
- 写回成功后修正置 `applied`；撤回写回后回到 `draft`。
- 修订历史永久保留（`audit_log` + 修正行本身）。

### 5.7 打包

- 只有 `preset_build.js` 一个目标（`preset-all`），它内部固定产出 8 个 zip。
- 前置条件：仓库根存在 `preset_build.js`、`node_modules/memepack-builder`、`mappings/all_mappings`、`modules/priority.txt`；缺失返回 `BUILD_PREREQUISITE` 并列出缺什么。
- 运行前记录 `mappings/mapping.json` 是否存在及内容；运行后恢复原状（原本不存在就删除），避免在仓库留下工具生成的中间文件。
- 产物识别：`builds/` 下 mtime ≥ 本次开始时间的 `mcwzh-meme_*.zip`；记录路径、大小、sha1。
- 打包要求：最近一次写回为 `audited` 且审计通过；否则 `BUILD_PREREQUISITE`。
- **不修改 `preset_build.js`**：M2 只负责调用、收集日志、恢复中间文件。脚本本身的改进（例如可选方案）在 M3 或仓库其他位置单独提出。

---

## 6. 状态机

### 6.1 run

```text
diffed → generating → generated → reviewing → validated → applied → audited → built
            │             │            │           │
            └── failed ───┴────────────┴───────────┘
                                      applied → rolled_back（可重新写回）
```

- `generating` / `validating` 是后台任务进行中的临时态；任务失败置 `failed`，但数据保留，可重试。
- 第一次产生裁决时 `generated → reviewing`。
- 校验任务成功即 `validated`（即使有 `error`；写回时再拦）。
- 写回成功 → `applied`；复查通过 → `audited`；打包成功 → `built`。
- `rolled_back` 后可以重新预演/写回。

### 6.2 entry

```text
pending → keep | modify | skip
pending ← rework
```

### 6.3 批量接受

```text
选中一批 → 服务端重算护栏 → 通过的写 keep 并记 batch_id → 可整批撤回（删除该 batch_id 的裁决）
```

---

## 7. 领域流程与算法

### 7.1 AI 提案

**配置**（`settings`）：

| 键 | 默认 | 说明 |
|---|---|---|
| `llm.baseUrl` | 空 | 例如 `https://api.deepseek.com/v1`；不填不能生成 |
| `llm.model` | 空 | 例如 `deepseek-chat` |
| `llm.apiKey` | 空 | 只写不读；环境变量 `LLM_API_KEY` 可后备 |
| `llm.temperature` | 0.3 | |
| `llm.maxTokens` | 2048 | |
| `llm.batchSize` | 40 | 每批最多条目 |
| `llm.roundBudgetUsd` | 1.00 | 0 = 不设上限 |
| `llm.usdPerMInput` / `llm.usdPerMOutput` | 0 | 计价；都为 0 时只统计 tokens，不拦预算 |
| `llm.promptVersion` | `memify-v1` | 改提示词必须改版本，缓存随之失效 |
| `llm.formatProfile` | `auto` | `auto` = Responses json_schema → Chat json_schema → Chat json_object；也可强制 `responses` / `chat` / `object` |
| `llm.timeoutMs` | 120000 | |

**接口风格与能力探测**：

- 同一 `endpoint + model` 可能支持不同档位，按以下顺序尝试：
  1. **Responses API** + `text.format = { type: "json_schema", name: "m2_batch", strict: true, schema }`；
  2. **Chat Completions** + `response_format = { type: "json_schema", json_schema: { name, strict, schema } }`；
  3. **Chat Completions** + `response_format = { type: "json_object" }`。
- 每次尝试的成败按 `endpoint + model + 标识` 写入 `llm_capabilities`；下次跳过已知不支持的档位，减少 4xx 无效请求。`identifier` 用于区分同一模型在不同供应商/API 版本下的差异（默认空串）。
- 只有 **400 / 404 / 422 且错误信息指向“格式/端点/参数不支持”** 才降级；401 / 403 / 429 / 5xx 不降级（5xx 重试，429 退避），避免把鉴权或限流当成格式问题。
- 设置变更（baseUrl / model / Key / formatProfile）或点“重新探测”时，清空对应能力缓存。
- 两套 API 的差异：

| | Responses | Chat Completions |
|---|---|---|
| 路径 | `POST {baseUrl}/responses` | `POST {baseUrl}/chat/completions` |
| 消息 | `input`（角色/内容数组） | `messages` |
| 输出约束 | `text.format` | `response_format` |
| 输出上限 | `max_output_tokens` | `max_tokens` |
| 取文本 | `output[].content[].text`（或 SDK 的 `output_text`） | `choices[0].message.content` |
| usage | `usage.input_tokens` / `output_tokens` | `usage.prompt_tokens` / `completion_tokens` |

- 每批在 `llm_batches.api_style` / `format_mode` 记录实际使用的档位，便于审计与排查。

请求示例：

```http
// 1) Responses
POST {baseUrl}/responses
{
  "model": "…",
  "input": [
    { "role": "system", "content": [{ "type": "input_text", "text": "梗体规则 / 占位符与 § 约束 / 输出约定" }] },
    { "role": "user",   "content": [{ "type": "input_text", "text": "<批次 JSON>" }] }
  ],
  "text": { "format": { "type": "json_schema", "name": "m2_batch", "strict": true, "schema": { "…": "…" } } },
  "max_output_tokens": 2048,
  "temperature": 0.3
}

// 2) Chat Completions
POST {baseUrl}/chat/completions
{
  "model": "…",
  "messages": [
    { "role": "system", "content": "梗体规则 / 占位符与 § 约束 / 输出约定" },
    { "role": "user",   "content": "<批次 JSON>" }
  ],
  "response_format": { "type": "json_schema", "json_schema": { "name": "m2_batch", "strict": true, "schema": { "…": "…" } } },
  "max_tokens": 2048,
  "temperature": 0.3
}
```

批次 JSON（user 消息的内容）示例：

```json
{
  "batchId": "block#3",
  "promptVersion": "memify-v1",
  "glossaryHash": "sha256:…",
  "terms": [
    { "en": "Packed Ice", "zhCn": "浮冰", "zhMeme": "商 品 冰", "sfw": null, "sfc": null, "severity": "error" }
  ],
  "entries": [
    {
      "key": "block.minecraft.packed_ice_bricks",
      "en": "Packed Ice Bricks",
      "zh": "浮冰砖",
      "main": null,
      "termHits": ["Packed Ice"],
      "evidence": [{ "key": "block.minecraft.packed_ice", "value": "商 品 冰" }]
    }
  ]
}
```

- strict schema 的所有字段都列入 `required`、`additionalProperties: false`；可空字段用 `["string", "null"]`。若上游不接受 union 或 strict 约束，按能力链降级。
- 请求体不包含 API Key（只在 `Authorization` 头）；不包含整份语言文件、其他 run 或无关条目。

**分批**：

1. 取本轮 `queued=1` 的差异行；可选按 `category` / 顶层前缀过滤。
2. 按 key 的顶层前缀分组（第一个 `.` 之前），组内按 M1 队列顺序（类别优先 → key）。
3. 每组按 `batchSize` 切片；若估算 prompt 字符数 > 24,000，继续对半切。
4. 生成批次 ID：`<prefix>#<index>`；写入 `llm_batches`（`queued`）。

**提示词**（`memify-v1`，结构固定，措辞可迭代）：

- system：
  - 身份与项目：这是《mcwzh-meme-resourcepack》的梗体中文；保持梗，但不得破坏游戏功能。
  - 死规矩：保留 `%s`/`%d`/`%1$s`/`%%`、`§` 格式码、换行、首尾空格。
  - 术语：英文命中已批准术语时，译文必须包含对应 `zh_meme`；不得自创术语译法。
  - 四种结论：`KEEP`（官方中文可直接用）、`MODIFY`（改写，必须给出真实旁证键）、`REVIEW`（拿不准）、`SKIP`（纯技术/不宜梗化）。
  - 只输出 JSON，不输出解释、代码围栏或多余文本。
- user：
  - 本批用到的已批准术语（只放命中的，字段：en / zhCn / zhMeme / sfw / sfc / severity）。
  - 每条：`key`、英文、官方中文、主文件现值、术语命中摘要、最多 3 条旁证（key + 主文件值）。
  - 输出约定：走 `json_schema` 时提示词只放一句“严格按提供的 schema 输出”；只有退回 `json_object` / 无格式时，才把完整结构写进提示词，避免重复占 token。
- 返回 schema：

```ts
{
  suggestions: Array<{
    key: string;
    verdict: 'KEEP' | 'MODIFY' | 'REVIEW' | 'SKIP';
    value: string | null;
    evidenceKeys: string[];
    confidence: number | null;   // 0..1，只是排序提示
    risks: string[];             // 短代码：placeholder/format/term/uncertain/...
  }>;
}
```

**结果归一**（服务端强制）：

- 返回里多出的 key 丢弃并记 warning。
- 缺失的 key 补 `REVIEW`，`risks: ["missing_from_response"]`。
- `MODIFY` 的 value 为空 → 降级 `REVIEW`。
- `MODIFY` 的 `evidenceKeys` 不在本批提供的旁证集合里 → 过滤；过滤后为空 → 降级 `REVIEW`，`risks: ["no_evidence"]`。
- `KEEP`/`SKIP` 的 value 一律置空。
- 候选不因“占位符丢了”而被丢弃：留给校验阶段报 `error`，评审时可见。

**失败与重试**：

- 传输错误 / 5xx：同一批重试 1 次；429 按 Retry-After 退避后重试。
- 格式不支持导致的降级不计入失败：按能力链换下一档重发。
- 三档都不支持，或响应不是合法 JSON / 不符合 schema：不无限重试（避免重复计费），批次 `failed`，条目保持无候选；UI 标“这批没跑通”，可手动重试。
- 单批失败不影响其他批；任务最终 `succeeded`，结果里带 `failedBatches` 与 `unsupportedFormats`。

**预算**：

- 每批开始前计算“已花 + 本批估算”；超过上限则停止，剩余批次标 `skipped_budget`，任务成功返回 `{ budgetExceeded: true, skipped: n }`。
- 估算 = 输入字符数 / 4 × 输入单价 + `maxTokens` × 输出单价（保守）。
- 计价未配置（两个单价都为 0）时不做预算拦截，只显示 tokens。

**缓存**：

- `cache_key = sha256(JSON.stringify({ model, promptVersion, glossaryHash, apiStyle, formatMode, entries, terms, evidence }))`。
- 命中时把缓存响应直接归一成候选，批次标 `cached=1`，`usd=0`，不调上游。
- “重新生成”显式忽略缓存，并在界面提示“会再花一笔”。

**权限与密钥**：

- `GET /api/settings` 只返回 `llm.apiKeySet: true/false`，永不返回值。
- `PATCH /api/settings` 支持 `llm.apiKey` 写入与 `clearApiKey: true` 清除。
- 任何日志、审计、导出、错误详情都不得包含 Key；请求头统一 redact。

### 7.2 旁证检索（服务端确定性）

- 为每轮建立一次索引：主文件的 key、英文词、`key` 分段、末段后缀。
- 对每条差异打分：
  - 共享 key 分段（稀有分段权重高）；
  - 共享英文词（忽略停用词）；
  - 同末段（`*_bricks`、`*_slab`）；
  - 同顶层前缀 + 同二级分组。
- 取分数最高的 3 条，排除自身；值截断到 120 字符。
- 旁证只作为“可引用的键集合”交给模型；模型引用集合外的键会被过滤。
- 候选落 `candidates.evidence_refs_json` 保存生成时的旁证快照（key、值、命中依据、是否被引用）；旧候选为空数组。评审抽屉点 key 可查当前 main/sfw/sfc 值，“为什么是这几条”默认折叠；`GET /api/runs/:id/published?keys=` 提供精确查询。

### 7.3 人工裁决

**单条** `PATCH /api/runs/:id/entries/:key`：

```json
{
  "verdict": "modify",
  "value": "姜丝：你跑不过我你信吗",
  "sfwValue": "姜丝：转变为冻尸",
  "sfcValue": "姜丝：安全版",
  "note": "术语统一",
  "expectedRevision": 2
}
```

- `expectedRevision` 可选：无行时忽略，有行时必须匹配，否则 `409 REVISION_CONFLICT`。
- `keep` 不传 value；服务端解析 `zh ?? en` 存入 `final_value`。
- `modify` 必须带非空 value。
- `skip` 清空 `final_value`，并清空单键覆盖层。
- `sfwValue` / `sfcValue` 可选：只对 `keep` / `modify` 生效；`null` 或空串 = 不显式覆盖（写回时保留已发布值，否则按术语/安全词派生），非空 = 本轮显式覆盖。去首尾空白后落库。
- 写回优先级：翻旧账修正 > 裁决级覆盖 > 已发布已有值 > 术语变体 > 通用安全词 > 回退主文件。两者不同时，预演产生 `decision_overlay_conflict` warning 并采用翻旧账值。
- 写入裁决后立即对该条做校验（含单键覆盖与派生覆盖层），同一事务写 `entry_validations`。
- 同一事务写 `decision_revisions`（`action=decided`）：before/after 裁决、候选快照（结论/值/旁证/自评分/风险/模型）、引用的旁证键、actor、note。
- 写审计 `review.decided`。

**打回** `POST /api/runs/:id/entries/:key/rework`：删除裁决行、删除该条校验、写 `decision_revisions`（`action=reworked`，保留 before 快照与理由）、写审计（带理由）。

**套用术语** `POST /api/runs/:id/entries/:key/apply-term`：

- 基准值 = 当前裁决值 ?? 主文件现值 ?? 官方中文 ?? 英文。
- 对每个命中的术语，若 `zhCn` 非空，把基准值里的 `zhCn` 全部替换成 `zhMeme`（按 `zhCn` 长度降序）。
- 返回 `{ value, replacements }`，不直接写裁决；前端展示预览，用户确认后再发 `modify`。
- 没有 `zhCn` 或一个都没替换到时返回 `409 TERM_NOT_APPLICABLE`。

这个接口正好覆盖 Packed Ice 场景：官方“浮冰砖”里的“浮冰”被替换成“商 品 冰”，得到“商 品 冰砖”。

**存为术语**：前端在评审页内弹出术语表单（不跳转，保留筛选/分页/抽屉），把该行的英文、官方中文、最终值预填进去，走 M1 的 `POST /api/glossary`（强制 draft）；M2 不新增接口。

### 7.4 批量接受 KEEP

`POST /api/runs/:id/entries/bulk-accept`：

```json
{
  "filter": { "category": ["new"], "q": "block.minecraft" },
  "maxCount": 200,
  "note": "26.4 新增方块批量沿用",
  "confirm": true
}
```

护栏（服务端逐条重算，不能只靠前端）：

- 候选必须是 `KEEP`；整轮完全没有候选（纯人工模式）时，允许把未裁决行直接按“跟官方”接受；
- 尚未裁决；
- 校验不是 `error`（未校验的当场算一遍）；
- `sfw` / `sfc` 当前没有值；
- flags 不含 `zh_without_en`（异常数据）；
- 一次最多 `maxCount`（默认 200，上限 500）。

返回：

```json
{
  "batchId": "…",
  "accepted": 187,
  "skipped": [{ "key": "…", "reason": "candidate_review" }]
}
```

- 写入 `review_decisions`（`verdict=keep`，带 `batch_id`）与 `bulk_accept_batches`。
- 每个被接受的行写一条 `decision_revisions`（`action=bulk_accepted`，带 batch_id）；撤回时写 `action=bulk_undone`。
- 同一筛选重复执行：已裁决的行被跳过，结果幂等。
- 撤回：`POST /api/runs/:id/entries/bulk-accept/:batchId/undo` 删除该批写入且未被单独改过的裁决（删除时按 `batch_id` 精确匹配），写审计；已撤回的再撤回返回 409。

### 7.5 校验

**触发**：

- 单条裁决写入时：只算该条；
- 批量接受：算被接受的行；
- 缓存失效：`run.glossary_hash` 或当前 `inputs_hash` 不一致时，队列/清单读取前整轮惰性重算，同时刷新术语命中与 `entry_validations`；
- `POST /api/runs/:id/validate`：后台任务全量重算，任务完成把 run 置 `validated`。

**逐条算法**：

1. 取裁决值；`skip` → 存 `skipped` 结束。
2. 按 §5.5 派生 `sfw` / `sfc` 值（不含翻旧账修正；修正单独校验）。
3. 对主值 + 两个覆盖值逐层跑六类规则；`term` 规则用命中术语的逐层期望值。
4. 聚合状态与 issues，写入 `entry_validations`。
5. 计算 `inputs_hash = sha256(canonical({ glossaryHash, thresholds, safeWordsHash, value, derived: { sfw, sfc } }))` 存入；读取时与当前值比较，不一致就重算。

**展示**：

- 队列可按 `validation=error|warn|ok|pending` 筛选；
- 行详情按层列出 issue：规则、严重度、期望、实际、修正建议；
- 校验报告按错误/警告/提示分组，可跳到对应行；`套用术语` 直接可点。

### 7.6 写回

#### 预演（只读）

`POST /api/runs/:id/writeback/preview`：

1. 读当前三个文件（记录 sha1）。
2. 收集 `review_decisions`（keep/modify）与 `legacy_corrections`（draft）。
3. 阻断检查（全部列出，不是只报第一条）：
   - 待裁决数 > 0 → `PENDING_ENTRIES`
   - 已裁决行中 `validation.status = error` → `VALIDATION_ERRORS`
   - 修正的 `before_value` 与当前文件值不一致 → `CORRECTION_CONFLICT`
   - 修正自身校验有 error → `VALIDATION_ERRORS`
   - 没有任何可写内容 → `NOTHING_TO_WRITEBACK`
4. 计算三层计划与统计（added/changed/kept/removed）。
5. 计算输入指纹：

```json
{
  "files": { "main": "sha1", "sfw": "sha1", "sfc": "sha1" },
  "glossaryHash": "sha256:…",
  "safeWordsHash": "sha256(规范化的 safe-words.json)",
  "decisionsDigest": "sha256(规范化裁决)",
  "correctionsDigest": "sha256(规范化修正)"
}
```

6. 计算 `warnings`（不阻断，只提示）：
   - `overlay_kept`：主文件值本轮会变，但该键覆盖层已有旧值被保留；
   - `files_changed_since_diff`：当前文件 sha1 与 M1 `run_layers` 快照不同；
   - `corrections_pending`：有草稿修正会随本轮生效的键清单。
7. 写一行 `writebacks`（status=preview，blockers/stats/inputs/audit 为空），返回 `{ writebackId, stats, blockers, warnings, idempotent, diffs }`。

#### 应用

`POST /api/runs/:id/writeback/apply`：

```json
{ "writebackId": "…", "confirm": true }
```

1. 校验 `writebackId` 存在、status=`preview`；重新计算输入指纹，任何一项变化 → `409 PREVIEW_STALE`。
2. 备份三文件到 `data/backups/<writebackId>/`（含 `manifest.json`：原路径、sha1、大小）。
3. 原子写三个文件（tmp → rename）。
4. 记录 `output_sha1_json`、`applied_at`，status=`applied`；run 置 `applied`；写审计 `writeback.applied`。
5. 立即跑复查（§7.7）：通过则 status=`audited`、run 置 `audited`；不通过保留 `applied` 并在响应里给出问题。

#### 主文件合并

- 以当前文件解析出的**键顺序**为准：已有键原位改值；新键插入到“最后一个同顶层前缀键”之后；找不到就追加到末尾。
- 不删除任何键（历史兼容键必须保留）。
- 检测原文件缩进（默认 4 空格）与末尾换行（M1 主文件无尾随换行）；写出时保持一致。
- 写后自检：新旧对象的“键集合差异”只能包含本轮新增键。
- 已知取舍：整文件重新序列化；不保留注释（JSON 本来没有）与键内转义风格差异。

#### 覆盖层重建

按 §5.5 处理本轮范围内的键：已有值保持不变，只补充没有值的键；已有键保持原顺序，新键追加。结果与当前文件做差异统计。

#### 撤回

`POST /api/runs/:id/writeback/rollback`：

```json
{ "writebackId": "…", "confirm": true }
```

- 只允许撤回**最新一次** applied/audited 写回。
- 当前文件 sha1 必须等于该次写回的 `output_sha1_json`；否则 `409 FILE_CHANGED`。
- 恢复备份；修正回到 `draft`；写回 status=`rolled_back`；run 置 `rolled_back`；写审计。

### 7.7 复查/审计

写回成功后立即执行，结果存 `writebacks.audit_json`：

| 检查 | 失败处理 |
|---|---|
| 三个文件可解析、顶层对象、值全是字符串 | error |
| 缩进与末尾换行符合写前风格；无 CRLF | error |
| 无重复键（对原始文本做轻量 token 扫描） | error |
| 主文件键数 = 写前 + 新增（不为负） | error |
| 本轮每个 keep/modify 键在文件中的值符合预期 | error |
| 覆盖层值符合派生结果或显式修正 | error |
| 再算一遍预演 → 零变化 | error |
| 本轮触达键的术语检查无 error | error |
| 无关键未被改动（对比写前快照） | error |

审计 `status`: `ok` / `issues`。`issues` 时写回仍保留（文件已写），但 UI 大红条，且阻止打包；人可以用撤回或再修再写。

### 7.8 翻旧账

**搜索** `GET /api/runs/:id/legacy?q=&layer=&page=`：

- 读当前三个文件（不是快照），按 key / 值 LIKE 搜索，转义 `%` `_`；
- 返回 `{ layer, key, value, inRun: boolean, hasDecision: boolean }`；
- `inRun` 表示该键在本轮差异里；有裁决的修正会压过裁决。

**修正 CRUD**：

- `POST` 创建/覆盖（同层同键唯一，已有 draft 则更新）；
- 创建/更新时立即跑该层校验，把 `validation_status / validation_json / checked_at` 写回行；草稿列表直接显示徽标，`error` 修正参与写回阻断；
- `PATCH` 改值/备注；
- `DELETE` 丢弃 draft；
- 写审计 `legacy.corrected` / `legacy.discarded`。

**预览**：写回预演里单独列“翻旧账修正”统计（按层 added/changed），不混进主文件新增计数。

### 7.9 打包

`POST /api/runs/:id/build` → 202 `{ jobId }`，job 类型 `build_run`：

1. 前置检查（文件、依赖、最近写回 audited）。
2. 记录 `mappings/mapping.json` 原状。
3. `spawn('node', ['preset_build.js'], { cwd: repoRoot, env: … })`，逐行收集 stdout/stderr（经 SSE 推送，log 存库，截断 200KB）。
4. 结束码非 0 → build `failed`，保留日志末尾。
5. 恢复 `mappings/mapping.json`。
6. 扫描 `builds/` 新产物，记录路径/大小/sha1；build `succeeded`，run 置 `built`。
7. 写审计 `build.succeeded` / `build.failed`。

---

## 8. HTTP API

### 8.1 新增/变更端点

| Method | Path | 用途 | 说明 |
|---|---|---|---|
| GET | `/api/settings` | 设置 | **变更**：返回 `llm` 配置（Key 打码为 `apiKeySet`）、校验阈值、格式能力摘要 |
| PATCH | `/api/settings` | 改设置 | **变更**：接受 LLM / 阈值字段；`apiKey` 只写；`clearApiKey` |
| POST | `/api/settings/llm/test` | 试连模型 | 发一条最小请求，返回模型回显/延迟/错误 |
| GET | `/api/settings/llm/capabilities` | 格式能力矩阵 | 各 endpoint/model 的 Responses/Chat schema/object 支持情况 |
| DELETE | `/api/settings/llm/capabilities` | 清空能力缓存 | 下次请求重新探测；“重新探测”按钮走这里 |
| POST | `/api/runs/:id/generate` | 生成提案（异步） | `{ category?, prefixes?, batchSize?, regenerate? }` → 202 |
| GET | `/api/runs/:id/batches` | 批次与成本 | 列表 + 汇总 tokens/usd/失败批 |
| POST | `/api/runs/:id/batches/:batchId/retry` | 重跑单批 | 202 |
| GET | `/api/runs/:id/candidates` | 候选列表 | 筛选/分页（或并入 entries） |
| PATCH | `/api/runs/:id/entries/:key` | 单条裁决 | `{ verdict, value?, note?, expectedRevision? }` |
| POST | `/api/runs/:id/entries/:key/rework` | 打回 | `{ note }` |
| POST | `/api/runs/:id/entries/:key/apply-term` | 套用术语 | `{ glossaryId? }`，返回建议值 |
| GET | `/api/runs/:id/entries/:key/revisions` | 裁决修订史 | `decision_revisions`，倒序 |
| POST | `/api/runs/:id/entries/bulk-accept` | 批量接受 KEEP | 护栏 + `confirm:true` |
| POST | `/api/runs/:id/entries/bulk-accept/:batchId/undo` | 撤回该批 | 幂等/冲突 |
| POST | `/api/runs/:id/validate` | 全量校验（异步） | 202 |
| GET | `/api/runs/:id/validations` | 校验清单 | `status=error|warn|ok|pending` + 分页 |
| POST | `/api/runs/:id/writeback/preview` | 写回预演 | 返回统计/阻断/警告/指纹 |
| POST | `/api/runs/:id/writeback/apply` | 正式写回 | `{ writebackId, confirm:true }` |
| POST | `/api/runs/:id/writeback/rollback` | 撤回写回 | `{ writebackId, confirm:true }` |
| GET | `/api/runs/:id/writeback` | 最近写回 | 含审计结果 |
| GET | `/api/runs/:id/writeback/:writebackId/report` | 写回+复查报告 | `format=md|json`，可下载 |
| GET | `/api/runs/:id/report` | 本轮汇总报告 | 版本/裁决统计/校验/成本/写回/复查，`format=md|json` |
| GET | `/api/glossary/:id/impact` | 术语影响面 | 主文件/覆盖层/本轮候选各命中多少条 |
| GET | `/api/runs/:id/legacy` | 翻旧账搜索 | `q/layer/page` |
| POST | `/api/runs/:id/legacy` | 新建修正 | `{ layer,key,afterValue,note }` |
| PATCH | `/api/runs/:id/legacy/:id` | 改修正 | |
| DELETE | `/api/runs/:id/legacy/:id` | 丢弃修正 | 仅 draft |
| POST | `/api/runs/:id/build` | 打包（异步） | `{ target:'preset-all', confirm:true }` → 202 |
| GET | `/api/builds` / `/api/builds/:id` | 打包记录 | 日志与产物 |

原有 501 占位（`generate` / `writeback/*` / `build`）全部替换为真实实现；`GET /api/capabilities` 相应改为 `ok`。

### 8.2 队列读模型扩展

`GET /api/runs/:id/entries` 返回的每条在 M1 字段之外增加：

```json
{
  "candidate": {
    "verdict": "MODIFY",
    "value": "商 品 冰砖",
    "evidenceKeys": ["block.minecraft.packed_ice"],
    "confidence": 0.82,
    "risks": [],
    "model": "…",
    "promptVersion": "memify-v1",
    "cached": false
  },
  "decision": {
    "verdict": "modify",
    "finalValue": "商 品 冰砖",
    "note": "术语统一",
    "actor": "local",
    "revision": 3,
    "decidedAt": "…"
  },
  "validation": {
    "status": "ok",
    "issues": [],
    "inputsHash": "sha256:…"
  }
}
```

新增筛选：`verdict=keep|modify|skip|pending`、`validation=error|warn|ok|pending`、`candidate=KEEP|MODIFY|REVIEW|SKIP`。`counts` 同步增加 `byDecision` / `byValidation` / `byCandidate`。

### 8.3 新增错误码

| HTTP | code | 说明 |
|---|---|---|
| 409 | `LLM_NOT_CONFIGURED` | 没填 baseUrl / model / Key |
| 409 | `LLM_BUDGET_EXCEEDED` | 开始生成时预算已用尽 |
| 502 | `LLM_FORMAT_UNSUPPORTED` | Responses/Chat schema/object 三档都不被上游接受 |
| 502 | `LLM_UPSTREAM_ERROR` | 模型网络/格式错误，`details.phase='llm'`、`details.batchId` |
| 404 | `BATCH_NOT_FOUND` | 批次不存在 |
| 409 | `PENDING_ENTRIES` | 写回时仍有待裁决，`details.count/sample` |
| 409 | `VALIDATION_ERRORS` | 写回时仍有 error，`details.count/sample` |
| 409 | `PREVIEW_STALE` | 预演后输入变了，必须重新预演 |
| 409 | `FILE_CHANGED` | 文件在预演/写回后被外部改动 |
| 409 | `CORRECTION_CONFLICT` | 翻旧账修正的 beforeValue 与当前值不一致 |
| 409 | `NOTHING_TO_WRITEBACK` | 没有任何可写内容 |
| 409 | `BUILD_PREREQUISITE` | 打包前置条件不满足或审计未通过 |
| 409 | `TERM_NOT_APPLICABLE` | 套用术语时没有可替换的官方译法 |
| 404 | `WRITEBACK_NOT_FOUND` / `CORRECTION_NOT_FOUND` | 资源不存在 |

### 8.4 示例：生成

```http
POST /api/runs/c1b2…/generate
{ "prefixes": ["block", "item"], "regenerate": false }

202 { "jobId": "…" }
```

SSE：

```text
event: progress
data: {"phase":"llm_batch","progress":0.42,"message":"batch block#3 已完成（12/28 批），已花 $0.14"}

event: done
data: {"status":"succeeded","result":{"batches":28,"failed":1,"skippedBudget":0,"apiStyle":"responses","formatMode":"json_schema","tokens":{"input":18230,"output":9040},"usd":0.21}}
```

### 8.5 示例：预演被拦

```json
{
  "writebackId": "…",
  "stats": { "main": { "added": 2, "changed": 5, "kept": 0, "removed": 0 } },
  "blockers": [
    { "code": "PENDING_ENTRIES", "message": "还有 13 条未裁决", "details": { "count": 13 } },
    { "code": "VALIDATION_ERRORS", "message": "3 条有严重校验问题", "details": { "count": 3 } }
  ],
  "warnings": [
    { "code": "overlay_kept", "message": "5 个键的主文件值会变，但覆盖层保留旧值", "details": { "keys": ["…"] } }
  ],
  "idempotent": false,
  "diffs": { "main": [{ "key": "…", "before": "…", "after": "…" }] }
}
```

### 8.6 示例：写回成功

```json
{
  "writebackId": "…",
  "status": "audited",
  "files": {
    "main": { "path": "modules/meme_resourcepack/assets/minecraft/lang/zh_meme.json", "sha1": "…", "backup": "data/backups/…/main.json" },
    "sfw": { "…": "…" },
    "sfc": { "…": "…" }
  },
  "stats": { "main": { "added": 2, "changed": 5 }, "sfw": { "added": 1, "changed": 3 }, "sfc": { "added": 0, "changed": 4 } },
  "audit": { "status": "ok", "checks": [{ "id": "idempotent", "status": "ok" }] }
}
```

---

## 9. TypeScript 接口草案

### 9.1 共享类型（`src/shared/domain.ts` 追加）

```ts
export const CANDIDATE_VERDICTS = ['KEEP', 'MODIFY', 'REVIEW', 'SKIP'] as const;
export type CandidateVerdict = (typeof CANDIDATE_VERDICTS)[number];

export const DECISION_VERDICTS = ['keep', 'modify', 'skip'] as const;
export type DecisionVerdict = (typeof DECISION_VERDICTS)[number];

export type ValidationStatus = 'ok' | 'warn' | 'error' | 'skipped';
export type ValidationRule =
  | 'placeholder' | 'format_code' | 'newline' | 'whitespace' | 'length' | 'term' | 'empty';

export interface ValidationIssue {
  rule: ValidationRule;
  severity: Severity;
  layer: Layer;
  message: string;
  expected?: string;
  actual?: string;
  glossaryId?: string;
}

export interface CandidateDto {
  verdict: CandidateVerdict;
  value: string | null;
  evidenceKeys: string[];
  confidence: number | null;
  risks: string[];
  model: string;
  promptVersion: string;
  cached: boolean;
}

export interface DecisionDto {
  verdict: DecisionVerdict;
  finalValue: string | null;
  note: string | null;
  actor: string;
  revision: number;
  decidedAt: string;
  batchId: string | null;
}

export interface DecisionRevisionDto {
  id: number;
  key: string;
  revision: number;
  action: 'decided' | 'reworked' | 'bulk_accepted' | 'bulk_undone';
  before: DecisionDto | null;
  after: DecisionDto | null;
  candidate: CandidateDto | null;
  evidenceKeys: string[];
  actor: string | null;
  note: string | null;
  createdAt: string;
}

export interface EntryValidationDto {
  status: ValidationStatus;
  issues: ValidationIssue[];
  inputsHash: string;
  checkedAt: string;
}

export interface ReviewEntryDto extends QueueItem {
  candidate: CandidateDto | null;
  decision: DecisionDto | null;
  validation: EntryValidationDto | null;
}

export interface ValidationSummary {
  error: number;
  warn: number;
  ok: number;
  pending: number;
}

export interface WritebackStats {
  main: { added: number; changed: number; kept: number; removed: number };
  sfw: { added: number; changed: number; kept: number; removed: number };
  sfc: { added: number; changed: number; kept: number; removed: number };
  legacy: { main: number; sfw: number; sfc: number };
}

export interface WritebackBlocker {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface WritebackPreviewDto {
  writebackId: string;
  stats: WritebackStats;
  blockers: WritebackBlocker[];
  warnings: WritebackBlocker[];
  idempotent: boolean;
  inputs: WritebackInputs;
}

export interface WritebackInputs {
  files: Record<Layer, string>;
  glossaryHash: string;
  safeWordsHash: string;
  decisionsDigest: string;
  correctionsDigest: string;
}

export interface WritebackAuditCheck {
  id: string;
  status: 'ok' | 'fail';
  detail: string;
}

export interface WritebackAudit {
  status: 'ok' | 'issues';
  checks: WritebackAuditCheck[];
  completedAt: string;
}

export interface WritebackDto {
  id: string;
  runId: string;
  status: 'preview' | 'applied' | 'audited' | 'rolled_back' | 'failed';
  stats: WritebackStats;
  blockers: WritebackBlocker[];
  warnings: WritebackBlocker[];
  inputs: WritebackInputs;
  audit: WritebackAudit | null;
  backupDir: string | null;
  createdBy: string | null;
  createdAt: string;
  appliedAt: string | null;
  auditedAt: string | null;
  rolledBackAt: string | null;
}

export interface LegacyCorrectionDto {
  id: string;
  layer: Layer;
  key: string;
  beforeValue: string | null;
  afterValue: string;
  note: string | null;
  actor: string;
  status: 'draft' | 'applied' | 'discarded';
  validation: { status: ValidationStatus | null; issues: ValidationIssue[] };
  createdAt: string;
  updatedAt: string;
  appliedAt: string | null;
}

export interface BuildDto {
  id: string;
  runId: string;
  writebackId: string | null;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  target: string;
  log: string | null;
  outputs: Array<{ path: string; size: number; sha1: string }>;
  error: { code: string; message: string } | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface LlmSettingsDto {
  baseUrl: string;
  model: string;
  apiKeySet: boolean;
  temperature: number;
  maxTokens: number;
  batchSize: number;
  roundBudgetUsd: number;
  usdPerMInput: number;
  usdPerMOutput: number;
  promptVersion: string;
  formatProfile: 'auto' | 'responses' | 'chat' | 'object';
  timeoutMs: number;
  capabilities: LlmCapabilityDto[];
}

export interface LlmCapabilityDto {
  endpoint: string;
  model: string;
  identifier: string;
  responsesSchema: boolean;
  chatSchema: boolean;
  chatObject: boolean;
  checkedAt: string;
  lastError: string | null;
}

export interface GlossaryImpactDto {
  glossaryId: string;
  main: number;
  sfw: number;
  sfc: number;
  candidates: number;
  decisions: number;
}

export type ReportFormat = 'md' | 'json';
```

### 9.2 Provider（实装 M1 契约）

```ts
// src/server/domain/llm/provider.ts（M1 已有接口，M2 补实装）
export interface LlmProvider {
  readonly id: string;
  estimate(input: LlmBatchInput): Promise<{ usd: number | null; inputTokens: number }>;
  generate(input: LlmBatchInput, signal: AbortSignal): Promise<LlmBatchResult>;
}

export interface LlmFormatAttempt {
  apiStyle: 'responses' | 'chat';
  formatMode: 'json_schema' | 'json_object' | 'none';
}

export interface LlmCapabilityStore {
  get(endpoint: string, model: string, identifier?: string): LlmCapabilityDto | null;
  record(
    endpoint: string,
    model: string,
    identifier: string,
    attempt: LlmFormatAttempt,
    ok: boolean,
    error?: string,
  ): void;
  clear(endpoint?: string, model?: string, identifier?: string): void;
}

export class OpenAiCompatibleProvider implements LlmProvider {
  constructor(private readonly options: {
    baseUrl: string;
    apiKey: string;
    model: string;
    temperature: number;
    maxTokens: number;
    formatProfile: 'auto' | 'responses' | 'chat' | 'object';
    usdPerMInput: number;
    usdPerMOutput: number;
    timeoutMs: number;
    capabilities: LlmCapabilityStore;
  }) {}

  readonly id = 'openai-compatible';
  estimate(input: LlmBatchInput): Promise<{ usd: number | null; inputTokens: number }>;
  generate(input: LlmBatchInput, signal: AbortSignal): Promise<LlmBatchResult>;
}
```

### 9.3 校验器

```ts
export interface LintContext {
  entry: {
    key: string;
    en: string | null;
    zh: string | null;
    baselineZh: string | null;
  };
  layer: Layer;
  value: string;
  terms: TermHit[];            // 已命中术语
  thresholds: {
    maxLengthRatio: number;
    minLengthRatio: number;
    maxChars: number;
  };
}

export interface LintRule {
  readonly id: ValidationRule;
  check(context: LintContext): ValidationIssue[];
}

export function lintEntry(context: {
  entry: ReviewEntryDto;
  decision: DecisionDto;
  layers: LayerValues;
  terms: TermHit[];
  thresholds: ValidationThresholds;
}): EntryValidationDto;  // 内含 inputsHash
```

### 9.4 写回计划

```ts
export interface WritebackPlan {
  stats: WritebackStats;
  blockers: WritebackBlocker[];
  warnings: WritebackBlocker[];
  inputs: WritebackInputs;
  main: Record<string, string>;
  sfw: Record<string, string>;
  sfc: Record<string, string>;
  diffs: Record<Layer, Array<{ key: string; before: string | null; after: string | null }>>;
  newKeys: Record<Layer, string[]>;
}

export function buildWritebackPlan(deps: {
  db: Database;
  config: AppConfig;
  runId: string;
  glossary: GlossaryService;
  safeWords: SafeWord[];
}): WritebackPlan;
```

---

## 10. 前端

### 10.1 步骤条（解决 M1 的“不知道下一步”）

总览顶部固定一条步骤条：

```text
抓取 → 生成 → 评审 → 校验 → 写回 → 复查 → 打包
```

- 每步显示状态（完成 / 进行中 / 待办 / 被阻断）与计数（如“评审 剩 13 条”“校验 3 个 error”）。
- 右侧只有一个主按钮：**下一步该做什么**。例如：
  - 没有候选 → “生成建议”
  - 有待办 → “继续评审（剩 13 条）”
  - 零待办但有 error → “修复校验错误”
  - 零待办零 error → “写回预演”
  - 已写回未审计通过 → “查看复查问题”
  - 已审计 → “打包”
- 点击步骤条可跳到对应页面。

### 10.2 总览

- run 状态、五类统计、层信息保持 M1。
- 新增：候选/裁决/校验三段计数、tokens 与花费、失败批次、最近写回/打包。
- **基线卡片常驻**（不再等第一次 diff）：没有基线时直接显示“未归档基线，后三类未知”，并提供版本输入与归档按钮；归档完成后就地出现“基线已更新，需要重算差异”的按钮，不要求用户自己猜。
- 任务可恢复：进行中的 `jobId` 写进 URL（`?job=`）并在 `localStorage` 留底；刷新后自动重连 SSE；若 SSE 不可用，每 3 秒轮询 run 详情兜底。
- 错误显示失败阶段与可执行动作（重试/换版本/检查路径）。

### 10.3 评审页

- 顶部只读横幅改为“裁决模式”横幅：写操作按钮只对本次明确点名的行生效。
- 表格列：key、类别、英文、官方中文、主文件、AI 建议（结论 + 值）、当前裁决、校验徽标、术语徽标。
- 筛选新增：裁决状态、校验状态、AI 结论、批次。
- 行详情抽屉（编辑器）：
  - 三段：AI 建议（结论/值/旁证/自评分/风险/是否缓存）、当前值（主/`sfw`/`sfc`/基线）、校验问题（逐层）。
  - 操作：`跟官方`、`改写`（文本框）、`跳过`、`打回`、`套用术语`、`存为术语`。
  - 保存前显示“将写入主文件的值”；抽屉里可打开“裁决修订史”（`decision_revisions`）。
- 批量条：勾选筛选结果后显示“接受 KEEP（N 条）”，必须先点“点名这一批”，再确认；执行后显示 accepted/skipped 原因与“撤回这一批”。
- 空状态：没有术语 → 链到术语表；没有候选 → 链到总览生成；全部裁完 → 链到校验/写回。

### 10.4 校验页

- 三组：严重（error）/ 警告（warn）/ 提示（info），每组计数与列表。
- 每条：key、层级、规则、期望、实际、修正建议；可跳转回评审行。
- 术语类问题提供“套用术语”；占位符类 M2 只提供“复制期望值”，自动补回留 M3。

### 10.5 写回页

- 预演报告：三层 added/changed/kept/removed、翻旧账统计、阻断列表、警告列表（`overlay_kept` / `files_changed_since_diff`）、即将改动的键样例。
- 报告导出：写回+复查报告、本轮汇总都可下载 Markdown / JSON。
- 阻断时按钮禁用，并逐条给出“去处理”的链接（待办/校验/修正冲突）。
- 写回确认对话框：列出三个文件路径、备份位置、影响条数；必须输入/勾选确认。
- 写回后：审计结果、备份位置、撤回按钮；审计 issue 逐条展示。
- 撤回确认：说明会恢复三个文件，翻旧账修正回到草稿。

### 10.6 翻旧账页

- 搜索框 + 层筛选 + 分页；结果表：层、key、当前值、是否在本轮、是否有裁决。
- 行内编辑 → 保存为修正（草稿）；备注必填可空。
- 草稿列表：层级、键、旧值→新值、备注、校验徽标（即时结果）、丢弃按钮。
- 顶部提示：“这些修正会随本轮写回一起生效，并压过同一键的本轮裁决。”

### 10.7 打包页

- 显示前置条件（脚本/依赖/审计状态），缺失时给出具体路径。
- “开始打包”确认后显示流式日志、耗时、8 个产物（路径/大小/时间）。
- 失败保留日志末尾，不冒充成功。

### 10.8 术语页

- 列表与编辑沿用 M1；新增“影响面”按钮：
  - 调 `GET /api/glossary/:id/impact`，展示主文件、`sfw`、`sfc`、本轮候选、已裁决各命中多少条；
  - 改值/批准前先看影响面，避免“改一个词，以为只动几条”。

### 10.9 设置

- LLM：base URL、模型、Key（密码框，占位显示“已保存/未设置”）、温度、maxTokens、批次大小、预算、计价、超时、格式档位（auto / responses / chat / object）；“试连”与“重新探测”按钮。
- 能力矩阵：按 endpoint+model 展示 Responses schema / Chat schema / Chat object 是否可用、最近探测时间与错误；“重新探测”会清空缓存后重试。
- 校验：长度比上下限、绝对长度上限。
- 安全词：显示 `safe-words.json` 路径、条数；增删改与历史在独立「安全词」页，写 `safe_word_revisions`。
- 路径与能力状态沿用 M1。

---

## 11. 测试与验收

### 11.1 自动化测试

| 文件 | 覆盖 |
|---|---|
| `llm.test.ts` | 假 OpenAI 服务：分批/前缀分组、Responses 与 Chat 两套解析、三档降级（schema→object→none）、能力缓存命中后不再发 4xx、401/429 不降级、缓存命中不计费、预算停止、非法 JSON 失败、证据过滤、MODIFY 无旁证降级 REVIEW、Key 不出现在日志/响应 |
| `decision.test.ts` | keep 解析官方值、modify 必填、skip、revision 冲突、打回、批量护栏/幂等/撤回、apply-term（浮冰→商 品 冰）、`decision_revisions` 记录 before/after/候选快照 |
| `validation.test.ts` | `%s/%d/%1$s/%%` 类型/数量/顺序、`§` 序列、换行位置、首尾空格、NBSP、长度比、术语逐层、严重度聚合、skip、阈值/安全词变化后 `inputs_hash` 失效重算 |
| `writeback.test.ts` | 主文件保序/新增插入/不删除历史键、**已有覆盖值一律保留**、无值键派生顺序、`overlay_kept` 警告、统计、预演指纹（含 safeWordsHash）、apply 原子写、备份、幂等、外部改动冲突、撤回 |
| `audit.test.ts` | 重复键、键数减少、格式/缩进/尾换行、无关键改动、再预演零变化 |
| `legacy.test.ts` | 三层搜索、修正压过裁决、beforeValue 冲突、修正即时校验、撤回后回草稿 |
| `build.test.ts` | 前置检查、假 spawn、日志捕获、产物扫描、mapping.json 恢复 |
| `api.test.ts`（扩展） | 新增端点、错误码、SSE、Origin、乐观锁、写回阻断/成功/撤回、报告导出、术语影响面、能力矩阵/重新探测 |

测试全部用临时目录与假 HTTP/spawn，不访问真实模型、不写仓库语言文件（用 fixture 仓库副本）。

### 11.2 手动验收（26.4-rc-1）

前置：`26.4-pre-3` 作为基线；术语表有已批准的 `Packed Ice → 商 品 冰`（`zhCn=浮冰`、`severity=error`）；LLM 配好可用端点（没有端点时走全人工分支也要能完成）。

```text
1. 总览归档 26.4-pre-3 为基线 → 创建 26.4-rc-1 run → 抓取并计算差异
   预期：五类均为具体数字；层计数 8654 / 221 / 878；基线与层信息可见

2. 生成建议（可限定 block/item 前缀先试一批）
   预期：批次进度、tokens、花费可见；失败批次有标记且可重试

3. 评审
   · 术语页先看 Packed Ice 的影响面：主文件 / sfw / sfc / 本轮候选各多少条
   · 按“术语未译/违约”筛 → Packed Ice 相关 5 条显示命中
   · 逐条“套用术语” → 值变成“商 品 冰…”（如“商 品 冰砖”）
   · 批量接受 KEEP（先点名这一批）→ 剩余低风险行清零
   · 抽查 MODIFY 行：确认改写字句；跳过纯技术键
   · 处理 2 条英文值为空串的 en_only（skip 或手工填值），否则 empty 规则会一直报 error
   预期：待办=0；校验 error=0、warn 可解释

4. 写回
   · 预演：主文件与覆盖层 added/changed 数量、翻旧账统计、overlay_kept 警告
   · 确认写回 → 备份生成 → 审计 ok
   · 再预演一次 → “零变化”（幂等）
   · 导出写回+复查报告与本轮汇总（md/json）
   预期：zh_meme 中 5 个 Packed Ice 键为“商 品 冰…”；**原本已有值的 sfc/sfw 不变**；没有值的键才按变体/安全词派生；历史兼容键仍在

5. 翻旧账
   · 搜“浮冰”定位一条历史旧文本 → 改成“商 品 冰”
   · 预演/写回/审计 → 修正状态 applied
   预期：审计记录“翻旧账修正”；撤回写回后修正回到 draft

6. 打包
   · 审计通过后点打包 → 8 个 zip 出现在 builds/；mappings/mapping.json 恢复原状
   预期：日志完整、产物路径可见

7. 负向
   · 把某条译文的 %s 删掉 → 校验 error → 写回被 PENDING/VALIDATION_ERRORS 拦住
   · 模型返回坏 JSON → 该批 failed，其余批照常
   · 上游拒绝 Responses schema → 自动降到 Chat schema/object；第二次生成不再打被拒的档位（能力缓存）
   · 手工改一条已有 sfc 值对应键的主文件 → 预演提示 overlay_kept，写回后 sfc 旧值仍在
   · 预算设 $0.01 → 跑到上限停止，剩余批次标 skipped_budget
   · 写回后手工改 zh_meme 再撤回 → FILE_CHANGED
```

### 11.3 M2 完成定义

- `pnpm test` 全绿（预计 100+ 用例）；`pnpm typecheck` 通过；`pnpm build && pnpm start` 可运行。
- 26.4-rc-1 全流程走通，Packed Ice 5 条术语违约可一键修正并写回。
- 写回前零待办、零 error；写回后可复查、可撤回、幂等；已有覆盖值不被覆盖，`overlay_kept` 警告可见。
- 写回+复查报告与本轮汇总可导出 Markdown/JSON；术语页可查影响面。
- Responses/Chat 三档能力链生效：被拒的档位不再重复发 4xx；401/403/429 不被误降级。
- 翻旧账能搜索、修改、随写回生效、审计留痕。
- 打包产出 8 个 zip，且不留下 `mappings/mapping.json` 等工具中间文件。
- Key 不出现在界面、日志、导出、审计里。
- 前端步骤条能明确告诉用户“下一步做什么”，刷新后不丢任务进度。

---

## 12. M3 待办（明确不在 M2）

1. **全局三层搜索/替换**：候选 + 主文件 + `sfw`/`sfc` 一次搜、预览、勾选、确认、幂等；批量套用术语。
2. **术语候选**：高频词、同词根、同后缀、现有译法冲突 → 只提 draft。
3. **导入旧 3 份人工产物**：250 条裁决、术语种子、覆盖层对照表。
4. **历史全量清理**：按术语表扫整个已发布包，批量修正并审计。
5. **校验细化**：按 key 类型分档的长度阈值、自动补占位符、`§` 位置修复。
6. **多人/第二审核人、Electron、云同步、启动游戏、构建子目标筛选、成本历史报表**。

---

## 13. 默认参数与可调项

| 项 | 默认 | 位置 |
|---|---|---|
| 批次大小 | 40 | 设置页 |
| 单轮预算 | $1.00 | 设置页（0 = 不限） |
| 输入/输出单价 | 0 / 0 | 设置页；未配置时只统计 tokens |
| 温度 | 0.3 | 设置页 |
| 最大输出 tokens | 2048 | 设置页 |
| 请求超时 | 120s | 设置页 |
| 格式档位 | `auto`（Responses schema → Chat schema → Chat object） | 设置页；强制档位用于排障 |
| 能力缓存 | 按 endpoint+model+标识持久化，无自动过期 | 设置页“重新探测”清空 |
| 每批旁证 | 3 条 | 代码常量（M3 可调） |
| prompt 版本 | `memify-v1` | 设置页；改提示词必须升版本 |
| 长度比 | 0.2 – 2.0 | 设置页 |
| 绝对长度 | 200 字符 | 设置页 |
| 批量接受上限 | 200（硬上限 500） | 请求参数 |
| 备份保留 | 全部保留 | `data/backups/`，M3 再做清理 |
| 安全词文件 | `<包>/safe-words.json` | 设置页可改路径；网页可编辑，文件仍是运行态来源 |

`safe-words.json` 初始结构：

```json
{
  "schemaVersion": 1,
  "updatedAt": "2026-12-06T00:00:00.000Z",
  "replacements": []
}
```

---

## 14. 实施顺序

1. **迁移与设置**：`0002` 迁移、LLM/阈值/格式档位设置（Key 打码）、`llm_capabilities`、`safe-words.json`、能力状态更新。
2. **校验引擎**：六类规则 + 聚合 + `inputs_hash` + 测试（可独立于 AI 先做）。
3. **裁决与批量**：单条裁决/打回/套用术语、`decision_revisions`、批量护栏/撤回、队列读模型扩展、前端评审编辑器。
4. **AI 提案**：两套 API、三档能力链与缓存、分批、提示词、旁证、提案缓存、预算、失败降级、SSE、成本展示。
5. **写回**：计划/合并/覆盖层保留旧值/预演（含 warnings）/apply/备份/撤回/审计。
6. **翻旧账**：搜索、修正 CRUD、即时校验、并入写回、审计。
7. **审计与报告**：裁决修订史查看、写回/复查/本轮汇总导出、术语影响面。
8. **打包**：调用 `preset_build.js`、日志、产物、`mapping.json` 恢复。
9. **前端引导**：步骤条、下一步按钮、任务恢复、能力矩阵、M1 遗留体验修复。
10. **验收**：26.4-rc-1 全流程、负向用例、README 更新、设计文档标记实现。

每完成 2–3 步跑一次 `pnpm test` + `pnpm typecheck`，避免最后一次性收账。

---

## 15. 待确认的默认

以下按“默认采用”写进草案；确认时若不同意，请指出：

1. **AI 默认不配置也能用**：没填模型时所有人工流程（裁决/校验/写回/打包）照常可用；只有点“生成建议”才报 `LLM_NOT_CONFIGURED`。
2. **候选只保留最新一份**：重新生成覆盖 `candidates`；历史批次与成本留在 `llm_batches`，不提供“候选版本回滚”。
3. **写回是同步请求**：三文件各约 1 MB，备份+写+审计在请求内完成；打包/生成/全量校验才是异步任务。
4. **覆盖层旧值**：见 §5.5——已有值一律保留；只给没有值的键派生；主文件变了但覆盖层保留旧值时预演警告。
5. **打包一次全量**：不提供单独选某个 zip 的能力，因为 `preset_build.js` 一次就产 8 个。
6. **翻旧账修正不能删键**：只能改值；空值是否允许按上游语言文件规则处理（M2 允许空串，但不新增空值键）。
7. **模型输出按能力链降级**：Responses `json_schema` → Chat `json_schema` → Chat `json_object`；三档都不支持时批次失败，不无限重试。
8. **审计、报告、影响面**：裁决修订史永久保留；写回/复查/本轮汇总可导出；术语页可查影响面。
