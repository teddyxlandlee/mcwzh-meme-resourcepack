# 语言更新工作台（里程碑 2）

一个只跑在本机 `127.0.0.1` 的语言更新工作台：抓取 Mojang 官方语言文件，算出五类版本差异，维护项目术语表，用 AI 提案 + 人工裁决产出最终译文，做确定性校验，再安全地写回 `zh_meme` / `sfw` / `sfc` 三个文件，最后调用仓库现有脚本打包。

本目录是独立包：自带 `package.json` / `pnpm-lock.yaml`，不入仓库根 workspace，也不改根目录配置。

- 设计契约：[`docs/milestone-2-design.md`](./docs/milestone-2-design.md)
- 产品流程：[`docs/lang-update-workbench-design.md`](./docs/lang-update-workbench-design.md)
- 约束与验收来源：[`docs/lang-update-spa-handoff.md`](./docs/lang-update-spa-handoff.md)
- 里程碑 1 设计：[`docs/milestone-1-design.md`](./docs/milestone-1-design.md)

> **里程碑 2 是完整闭环**：AI 提案 → 人工裁决 → 校验 → 写回 → 复查 → 打包，并包含翻旧账修正。全局三层搜索/替换、术语候选算法、旧人工产物导入与历史全量清理仍属于 M3。

## 快速开始

要求：**Node.js ≥ 22.5**（使用内置 `node:sqlite`）与 **pnpm**。仓库根需包含三个已发布语言文件：

```text
modules/meme_resourcepack/assets/minecraft/lang/zh_meme.json
modules/lang_sfw/add.json
modules/lang_sfc/add.json
```

```bash
cd tools/lang_update
pnpm install
pnpm dev            # API: http://127.0.0.1:43779，前端: http://127.0.0.1:38204
```

开发时浏览器打开 `http://127.0.0.1:38204`（Vite，`/api` 代理到 43779）。

生产形态：

```bash
pnpm build          # Vite → dist/web；tsup → dist/server（含 SQL 迁移）
pnpm start          # 单进程 http://127.0.0.1:43779，同时提供 API 与 SPA
```

> 使用 pnpm 12 时，首次安装需要允许 esbuild 的构建脚本：
> `pnpm install --allow-build=esbuild`。pnpm 10 / 11 会读取 `package.json` 的
> `pnpm.onlyBuiltDependencies`，可直接 `pnpm install`。

常用脚本：

| 命令 | 作用 |
|---|---|
| `pnpm dev` | 同时启动 API（tsx watch）与 Vite |
| `pnpm build` | 构建前端与服务端 |
| `pnpm start` | 启动生产进程（默认 `127.0.0.1:43779`） |
| `pnpm test` | Vitest（137 个用例） |
| `pnpm typecheck` | 服务端 + 前端严格 TypeScript 检查 |
| `pnpm clean` | 删除 `dist/` 与 `data/` |

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `43779` | 生产端口；Vite 代理目标也读取它 |
| `HOST` | `127.0.0.1` | 只建议保持 loopback |
| `REPO_ROOT` | 从 cwd / 包根向上探测 | 资源包仓库根 |
| `DATA_DIR` | `<包>/data` | SQLite、缓存、基线、备份、临时文件 |
| `OPEN_BROWSER` | `1` | 设为 `0` 不自动打开浏览器 |
| `LLM_API_KEY` | 空 | API Key 环境变量后备；设置页保存的值优先 |
| `LANG_UPDATE_ORIGINS` | 空 | 额外允许的非 GET `Origin`，逗号分隔 |
| `MANIFEST_URL` | Mojang 官方清单 | 测试/镜像可覆盖 |
| `RESOURCES_BASE_URL` | `https://resources.download.minecraft.net` | 官方资源 CDN |
| `LOG_LEVEL` | `info` | Fastify 日志级别 |

`node:sqlite` 在 Node 22 会打印一次 `ExperimentalWarning`；`pnpm start` 已用
`--disable-warning=ExperimentalWarning` 关闭。开发态保留该提示，属正常现象。

## 配置 AI（可选）

没有配置模型时，**所有人工流程照常可用**：裁决、批量接受、校验、写回、翻旧账、打包都不依赖 LLM；只有点“生成建议”才报 `LLM_NOT_CONFIGURED`。

在设置页填写：

| 项 | 默认 | 说明 |
|---|---|---|
| Base URL | 空 | OpenAI 兼容端点，例如 `https://api.deepseek.com/v1` |
| 模型 | 空 | 例如 `deepseek-chat` |
| API Key | 空 | 只写不读；接口只返回 `apiKeySet`；日志/导出/审计永不出现 |
| 格式档位 | `auto` | Responses `json_schema` → Chat `json_schema` → Chat `json_object` 逐级降级 |
| 温度 / 每请求最低输出预算 | 0.3 / 2048 | 实际预算按 400 tokens/条放大，上限 32768 |
| 每批条目 | 40 | 按 key 顶层前缀分组后先切片，再按输出预算切 |
| 计价方式 | 自动 | 自动使用内置 DeepSeek 峰谷价；也可切“自定义单价” |
| 单轮预算 | ¥1.00 | 0 = 不限；自动/自定义计价不可用时只统计 tokens、不拦预算 |
| 输入/输出单价 | 0 / 0 | 仅自定义模式使用，按所选币种 / 百万 tokens |
| 请求超时 | 120000 ms | |
| 推理强度 | 关闭 | `off/low/high/max`；关闭时显式发送 `thinking.type=disabled` / `reasoning.effort=none` |
| 网络重试 | 2 | 429/5xx/网络错误指数退避 |
| 坏 JSON 重试 | 2 | 每个格式档位内重试，再降级到下一档 |
| Prompt 版本 | `memify-v1` | 改提示词必须改版本，提案缓存随之失效 |

能力矩阵会记录每个 `endpoint + model` 的三种结构化输出档位是否被接受；被拒的档位不再重复打 4xx。`401 / 403 / 429 / 5xx` 不会被当成格式问题降级（429 与 5xx 按指数退避重试）。

**成本**：自动官方价只对 `https://api.deepseek.com`（含 `/v1`）生效（`deepseek-flash` / `deepseek-v4-pro`，缓存命中/未命中分开计）；第三方端点或模型不在内置价目表时显示“消费未知”，不会显示成 0。失败请求的 token 也计入。tokens 使用千分位并排在费用前，金额统一标“估算”。每个批次的每次 HTTP 调用（含 429 重试、降级、坏 JSON 重试）都会单独落库，评审页可点“调用日志”查看完整请求体、原始响应、截断原因与时间戳。

## 通用安全词

`tools/lang_update/safe-words.json` 用于 `sfw` / `sfc` 覆盖层。网页「安全词」页可增删改，每次变更记 `safe_word_revisions`（before/after、经手人、备注、时间）；顺序模式与手动重排记 `safe_word_order_revisions`。文件仍是运行态来源，也可以手工编辑。

```json
{
  "schemaVersion": 1,
  "updatedAt": "2026-12-06T00:00:00.000Z",
  "replacements": [
    { "from": "示例脏话", "to": { "sfw": "示例安全词", "sfc": "更安全版本" } }
  ]
}
```

写回覆盖层的派生顺序：**显式翻旧账修正 > 已有值（一律保留） > 术语安全版 > 通用安全词 > 回退主文件（不建条目）**。术语缺某层变体时跳过该术语、继续安全词替换。

安全词默认 `orderMode=auto`：按原文长度从长到短应用，避免「死」抢先替换「啊我死了」。切到 `manual` 后按文件/列表顺序应用，可用 ↑ / ↓ 重排；切回 auto 会重新按长度排序。顺序模式与重排都记历史。

`safe-words.json` 里 `to.sfw` / `to.sfc` 的 `null` 表示“该层不替换”，`""` 表示“替换为空串（删除命中的原文）”。网页表单用“替换为空”复选框区分两者；留空且不勾选是 `null`，勾选后是 `""`。

网页「安全词」页同时显示词条变更、顺序/模式变更和单个词条的历史；只有通过工作台发生的修改才进历史，外部手改文件不会自动补记。

## 目录与运行态

```text
tools/lang_update/
├── src/shared/          前后端共用类型、Zod schema、错误码
├── src/server/          Fastify 5 + node:sqlite 服务
│   ├── domain/llm/      OpenAI 兼容 provider、能力缓存、分批、提示词、旁证、成本
│   ├── domain/review/   裁决、批量接受、队列读模型
│   ├── domain/validation/ 六类规则、聚合、inputs_hash、重算
│   ├── domain/writeback/  预演、合并、覆盖层、应用、复查、撤回、报告
│   ├── domain/legacy/     翻旧账搜索与修正
│   └── domain/build/      preset_build.js 调用与产物扫描
├── src/web/             React 19 + Vite SPA
├── tests/               Vitest；假 HTTP / 假 spawn / 临时 fixture 仓库
├── data/                git 忽略：SQLite（WAL）、版本缓存、基线、备份、tmp
├── glossary.json        提交：可读、可共享的术语表快照
├── safe-words.json      提交：通用安全词对照
└── dist/                git 忽略：构建产物
```

- `data/workbench.sqlite` 是运行态主库（WAL 同目录）。迁移 `0001_init.sql` / `0002_m2_pipeline.sql` / `0003_llm_telemetry_cost.sql` / `0004_llm_thinking.sql` / `0005_m21_stability_pricing.sql` / `0006_candidate_evidence_snapshot.sql` / `0007_decision_overlay_overrides.sql` / `0008_safe_word_revisions.sql` / `0009_safe_word_order_revisions.sql` 在事务内执行。
- `data/cache/versions/<id>/` 保留 `version.json`、`en_us.json`、`zh_cn.json`、`asset_index.json`，断网仍可重算差异。
- `data/baselines/<id>/` 只保存显式归档的基线快照。
- `data/backups/<writebackId>/` 保存每次写回前的三文件与 `manifest.json`（路径、sha1、大小）；撤回只允许最新一次写回，且文件 sha1 必须与写回输出一致。
- 术语表每次变更都会原子重写 `glossary.json`；写失败只记日志并在健康检查里显示 `glossaryFile: "stale"`。

## 里程碑 2 能力

- **精确版本抓取 / 五类差异 / 基线**：沿用 M1；没有归档基线时后三类诚实返回 `null`。
- **AI 提案**：按 `key` 顶层前缀分组，先按 `llm.batchSize` 切批，再按 `400 tokens/条` 的输出预算和 prompt 大小切；旁证检索按 key 分段 / 英文词 / 末段做确定性打分，只把“可引用的键”交给模型；服务端强制归一化（多余 key 丢弃、缺失补 `REVIEW`、MODIFY 无值/无旁证降级 `REVIEW`）。缓存命中不计费并标“旧结果”；预算到上限后剩余批次标 `skipped_budget`。
- **生成稳定性**：`finish_reason=length` / `incomplete=max_output_tokens` 明确报 `LLM_OUTPUT_TRUNCATED`，不再伪装成“不是合法 JSON”；截断不按坏 JSON 重试，超过输出预算会切批。
- **推理默认关闭**：`llm.reasoningEffort` 默认 `off`，不按模型名判断；关闭时 Chat 发 `thinking.type=disabled`、Responses 发 `reasoning.effort=none`，用户可手动选 `low/high/max`。
- **人工裁决**：逐条 `keep / modify / skip`、行内改值、备注、打回、`套用术语`、`存为术语`（评审页内弹窗完成，不丢当前筛选/分页/抽屉；先落 draft，批准后参与匹配）；每条裁决写 `decision_revisions`（before/after + 候选快照 + 旁证 + 经手人）。
- **评审翻页**：页码导航按 `1, 2, i-1, i, i+1, n-1, n` 展示，中间用省略号折叠；保留上一页/下一页和每页 20/50/100。
- **AI 建议快收**：评审表 AI 建议文本后有小的 ✓ 按钮，可一键采纳 `KEEP` / `MODIFY` / `SKIP`；`REVIEW` 和已裁决行不显示，hover 会写清将保存的结论，保存后仍可在抽屉里修改或打回。
- **单键覆盖层**：`keep` / `modify` 时可给该 key 显式填 sfw/sfc（留空 = 保留已发布值，否则按术语/安全词自动派生）；翻旧账修正仍压过裁决覆盖，两者不同时预演 `decision_overlay_conflict` 警告里点名并采用翻旧账值；skip 会清空覆盖值。
- **旁证可查**：候选落库时同时保存生成时给模型的旁证快照（key、值、为什么选中、是否被引用），抽屉里点 key 看当前 main/sfw/sfc 值；“为什么是这几条”默认折叠，不抢正文。
- **评审筛选**：关键词可限定在条目名 / 英文 / 官方中文 / AI 候选 / 我的裁决 / 当前值，或一次搜全部字段；按中文或英文搜一个核心词，能把被 key 字母序打散的派生词收拢到同一页。每页可选 20 / 50 / 100 条，偏好存在浏览器本地。
- **查已发布**：评审页与抽屉里可直接搜当前已发布 main/sfw/sfc（宽弹窗，不丢评审状态），不用离开浏览器 grep；需要改值时再跳翻旧账页。
- **批量接受 KEEP**：服务端逐条重算护栏（未裁决、候选 KEEP 或纯人工模式、非 error、覆盖层无值、非 `zh_without_en`），可整批撤回；重复执行幂等。
- **确定性校验**：占位符、`§` 格式码、换行、空白、长度、术语逐层 + 空串（英文非空时）；聚合 `error > warn > info > ok`，`error` 默认阻断写回。占位符只比较数量、类型和参数位置，中文语序不同（如 `%2$s %1$s` 对应 `%s %s`）不报错；`%s`/`%d` 类型错位仍报错。术语/阈值/安全词变化或校验规则版本升级用 `inputs_hash` 让旧校验失效。
- **写回**：预演只读并列出全部阻断/警告/统计/输入指纹；确认后备份 → 合并主文件（保序、新键插到同前缀之后、不删历史键）→ 重搭覆盖层（已有值一律保留）→ 原子写 → 立即复查（9 项检查）→ 可撤回。校验 `error` 默认阻断；临时逃生阀是写回页显式勾选“忽略校验 error”，只放行 `VALIDATION_ERRORS`（待办、修正冲突等仍阻断），并在写回警告、报告和 `audit_log` 里留痕；复查的 `term_checks` 会标注“已由人工显式忽略”。
- **翻旧账**：搜索当前已发布三层，行内改值保存为草稿修正，即时校验，随本轮写回生效并压过同一键裁决；写回后 applied，撤回后回到 draft。
- **报告**：写回 + 复查报告、本轮汇总支持 Markdown / JSON 下载。
- **术语影响面**：主文件 / sfw / sfc / 本轮候选 / 已裁决各命中多少条。
- **打包**：调用仓库现有 `preset_build.js`（一次 8 个 zip），前置检查、日志捕获、产物扫描；跑完恢复被脚本改写的 `mappings/mapping.json`（原本不存在则删除）。
- **调用日志与成本**：每次 LLM HTTP 调用落 `llm_attempts`（请求/原始响应/状态/tokens/费用/截断原因/时间戳）；失败/预算跳过批可“重跑失败/预算跳过”，旧批会按当前 batchSize 重切；预算未提高时预算跳过批会再次跳过。自动官方价只对 `https://api.deepseek.com`（含 `/v1`）生效；其他端点/未知模型显示“消费未知”，不 fallback 0。token 用千分位并排在费用前，金额统一标“估算”。
- **前端引导**：步骤条与“下一步做什么”、任务可恢复（URL `?job=` + localStorage + SSE/轮询兜底）、基线入口常驻、写回阻断原因、成本可见。

## HTTP API 一览

前缀 `/api`，JSON；错误统一为 `{ error: { code, message, details? } }`。非 GET 请求校验 `Origin`（本机端口与 Vite 源）；无 `Origin` 的本地 CLI/测试放行。

| Method | Path | 说明 |
|---|---|---|
| GET | `/health` | 进程、DB、三个已发布文件、`glossary.json` 状态 |
| GET | `/capabilities` | 能力状态与已注册 matcher |
| GET/PATCH | `/settings` | 署名、LLM（Key 打码）、校验阈值、安全词路径、打包前置 |
| POST | `/settings/llm/test` | 试连模型 |
| GET/DELETE | `/settings/llm/capabilities` | 格式能力矩阵 / 清空重新探测 |
| GET | `/versions?query=&limit=` | 清单查询（必要时刷新，失败可用 stale 缓存） |
| POST | `/manifest/refresh` | 强制刷新清单 |
| GET | `/versions/:id` | 精确版本详情 + 本地缓存状态 |
| POST | `/runs` | 按精确版本创建/复用 run |
| GET | `/runs`、`/runs/:id` | run 列表 / 详情 |
| POST | `/runs/:id/fetch` | 抓取（缓存可复用）+ diff，异步 job |
| POST | `/runs/:id/diff` | 只用本地缓存重算 diff |
| GET | `/runs/:id/entries` | 评审队列（含候选/裁决/校验；可按裁决、校验、AI 结论、`q`+`qField` 字段关键词筛选） |
| GET | `/runs/:id/entries/:key` | 单条详情 |
| GET | `/runs/:id/published?keys=` | 按精确 key 批量查当前已发布 main/sfw/sfc 值（旁证展开） |
| GET | `/safe-words` | 安全词列表（按应用顺序） |
| POST | `/safe-words` | 新增安全词 |
| POST | `/safe-words/update` | 修改/重命名安全词 |
| POST | `/safe-words/delete` | 删除安全词 |
| POST | `/safe-words/mode` | 切换自动 / 手动排序 |
| POST | `/safe-words/reorder` | 手动模式下重排（提交完整 from 顺序） |
| GET | `/safe-words/revisions?from=` | 安全词变更历史（含旧名链） |
| GET | `/safe-words/order-revisions` | 顺序模式 / 重排历史 |
| PATCH | `/runs/:id/entries/:key` | 单条裁决（乐观锁 `expectedRevision`；可选 `sfwValue` / `sfcValue` 单键覆盖层） |
| POST | `/runs/:id/entries/:key/rework` | 打回待办 |
| POST | `/runs/:id/entries/:key/apply-term` | 套用术语，返回建议值 |
| GET | `/runs/:id/entries/:key/revisions` | 裁决修订史 |
| POST | `/runs/:id/entries/bulk-accept` | 批量接受 KEEP（护栏 + `confirm:true`） |
| GET | `/runs/:id/entries/bulk-accept` | 批量接受历史 |
| POST | `/runs/:id/entries/bulk-accept/:batchId/undo` | 撤回该批 |
| POST | `/runs/:id/generate` | 生成提案（异步 job） |
| GET | `/runs/:id/batches` | 批次与成本汇总 |
| POST | `/runs/:id/batches/retry-failed` | 重跑本轮全部失败批 |
| GET | `/runs/:id/batches/:batchId/attempts` | 该批每次 LLM 调用的完整请求/响应日志 |
| POST | `/runs/:id/batches/:batchId/retry` | 重跑单批 |
| GET | `/runs/:id/candidates` | 候选列表 |
| POST | `/runs/:id/validate` | 全量校验（异步 job） |
| GET | `/runs/:id/validations` | 校验清单（状态/关键词/分页） |
| POST | `/runs/:id/writeback/preview` | 写回预演（统计/阻断/警告/指纹） |
| POST | `/runs/:id/writeback/apply` | 正式写回（`confirm:true`；可选 `ignoreValidationErrors:true` 显式忽略校验 error） |
| POST | `/runs/:id/writeback/rollback` | 撤回最新写回（`confirm:true`） |
| GET | `/runs/:id/writeback` | 最近写回与历史 |
| GET | `/runs/:id/writeback/:writebackId` | 单次写回 |
| GET | `/runs/:id/writeback/:writebackId/report` | 写回 + 复查报告（`?format=md\|json`） |
| GET | `/runs/:id/report` | 本轮汇总（`?format=md\|json`） |
| GET | `/runs/:id/legacy` | 翻旧账搜索（`q` / `layer` / 分页） |
| POST | `/runs/:id/legacy` | 新建/覆盖草稿修正 |
| GET | `/runs/:id/legacy/corrections` | 修正列表 |
| GET/PATCH/DELETE | `/runs/:id/legacy/:correctionId` | 读取 / 改值 / 丢弃草稿 |
| GET/POST/DELETE | `/baselines` | 归档基线（异步）/ 删除 |
| GET | `/jobs/:id`、`/jobs/:id/events` | 任务快照 / SSE 进度（15 秒心跳） |
| GET/POST | `/glossary` | 列表 / 新建（强制 draft） |
| GET/PATCH/DELETE | `/glossary/:id` | 详情 / 更新（乐观锁）/ 删除 |
| POST | `/glossary/:id/approve`、`/deprecate` | 批准 / 弃用 |
| GET | `/glossary/:id/impact` | 术语影响面（默认最新 run，可 `?runId=`） |
| GET | `/glossary/:id/revisions` | 修订史 |
| GET | `/glossary/export` | 下载当前 `glossary.json` |
| POST | `/term-match/preview` | 对任意文本试匹配（可含 draft） |
| POST | `/runs/:id/build` | 打包（异步 job；要求最近写回 audited） |
| GET | `/runs/:id/builds`、`/builds`、`/builds/:id` | 打包记录与产物 |

## 测试与验收

```bash
pnpm test        # 137 个用例
pnpm typecheck
pnpm build && pnpm start
```

自动化测试覆盖（当前 137 项）：

| 文件 | 覆盖 |
|---|---|
| `tests/diff.test.ts` | 无基线 null；有基线五类；优先级；`removed` 不排队；flags |
| `tests/matcher.test.ts` | 大小写、Unicode 词边界、多词、别名、重叠排序、未知模式 |
| `tests/glossary.test.ts` | 强制 draft、批准、hash 变化、乐观锁、冲突、删除规则、修订史、快照导入 |
| `tests/queue.test.ts` | 惰性重算、筛选/分页、按键/英/中/候选/裁决/值选字段、violation、候选/裁决/校验读模型与三类计数 |
| `tests/fetch.test.ts` | 假 HTTP + 小 zip：sha1/大小校验、只解压 `en_us`、asset index 取 `zh_cn`、缓存复用、失败阶段 |
| `tests/validation.test.ts` | 占位符类型/数量/编号（顺序可不同）、`§` 序列、换行位置、首尾空格、NBSP、长度比、术语逐层、聚合、`inputs_hash` 失效 |
| `tests/decision.test.ts` | keep 解析、modify 必填、skip、乐观锁、打回、套用术语（浮冰→商 品 冰）、单键 sfw/sfc 覆盖、修订史候选快照、批量护栏/幂等/撤回、纯人工模式 |
| `tests/llm.test.ts` | 三档降级与能力缓存、401 不降级、429 重试、坏 JSON 重试、batchSize/输出预算、截断识别、reasoning 默认关闭、官方/非官方计价、调用日志落库、失败批计费、失败批重切、缓存兼容、并发上限、旁证过滤/依据、旁证快照、缓存不计费、预算跳过、Key 脱敏 |
| `tests/pricing.test.ts` | 官方端点白名单、第三方/别名不自动计价、峰谷时间 |
| `tests/format.test.ts` | token 千分位、金额“估算/消费未知” |
| `tests/pagination.test.ts` | 搜索式页码：少量全列、中间/首尾省略号、越界夹取 |
| `tests/writeback.test.ts` | 保序/新键插入/不删历史键、已有覆盖值保留、裁决级 sfw/sfc 覆盖、覆盖冲突警告、术语→安全词派生、缺层变体跳过、阻断、校验 error 显式忽略与留痕、备份、审计、幂等、PREVIEW_STALE、FILE_CHANGED、修正压过裁决 |
| `tests/audit.test.ts` | 重复键扫描、非法 JSON、CRLF、键数减少、无关键被改、九项检查全通过 |
| `tests/legacy.test.ts` | 三层搜索、修正旧值冲突、即时校验、丢弃/重建、写回 applied、撤回回 draft |
| `tests/build.test.ts` | 前置检查、假 spawn、日志、产物扫描、mapping.json 恢复/删除、失败不冒充成功、审计门槛 |
| `tests/api.test.ts` | Fastify inject：M1 全量 + M2 端点、错误码、队列读模型、批量/撤回、裁决覆盖层回读、安全词 CRUD/历史、校验任务、预演/报告、翻旧账 CRUD、已发布值查询、影响面、设置、打包前置 |
| `tests/safe-words.test.ts` | 增删改、文件写回、自动长词优先、手动重排、模式切换、重命名历史链、null 与空串目标区分、重复/双 null 拒绝 |

测试全部用临时目录与假 HTTP / 假 spawn，不访问真实模型，也不写仓库语言文件（用 fixture 仓库副本）。

### 手动验收（26.4-rc-1）

前置：`26.4-pre-3`（或 `26.3`）作为基线；术语表有已批准的 `Packed Ice → 商 品 冰`（`zhCn=浮冰`、`severity=error`）；LLM 可配好端点，没有端点时走全人工分支也要能完成。

```text
1. 总览归档基线 → 创建 26.4-rc-1 run → 抓取并计算差异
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
   · 预演：三层 added/changed、翻旧账统计、overlay_kept 警告
   · 确认写回 → 备份生成 → 审计 ok
   · 再预演一次 → “零变化”（幂等）
   · 导出写回+复查报告与本轮汇总（md/json）
   预期：zh_meme 中 5 个 Packed Ice 键为“商 品 冰…”；原本已有值的 sfc/sfw 不变；没有值的键才派生；历史兼容键仍在

5. 翻旧账
   · 搜一条历史旧文本 → 改成“商 品 冰” → 预演/写回/审计 → 修正 applied
   预期：审计记录翻旧账修正；撤回写回后修正回到 draft

6. 打包
   · 审计通过后点打包 → 8 个 zip 出现在 builds/；mappings/mapping.json 恢复原状
   预期：日志完整、产物路径可见

7. 负向
   · 把某条译文的 %s 删掉 → 校验 error → 写回被 PENDING/VALIDATION_ERRORS 拦住
   · 模型返回坏 JSON → 该批 failed，其余批照常
   · 上游拒绝 Responses schema → 自动降到 Chat schema/object；第二次生成不再打被拒档位
   · 手工改一条已有 sfc 值对应键的主文件 → 预演提示 overlay_kept，写回后 sfc 旧值仍在
   · 预算设 $0.01 → 跑到上限停止，剩余批次标 skipped_budget
   · 写回后手工改 zh_meme 再撤回 → FILE_CHANGED
```

## 常见问题

- **`REPO_FILES_MISSING`**：从仓库根以外的目录启动。用 `REPO_ROOT=/path/to/repo pnpm dev`，或 `cd` 到仓库内再启动。
- **`ARTIFACTS_MISSING`**：想只用缓存重算差异，但 `data/cache/versions/<id>/` 不完整。先执行一次抓取。
- **`VERSION_NOT_FOUND`**：版本号必须逐字匹配 Mojang 清单；响应里的 `suggestions` 是相近版本，不会自动替代。
- **`LLM_NOT_CONFIGURED`**：设置页没填 Base URL / 模型 / Key；也可用 `LLM_API_KEY`。纯人工流程不需要它。
- **`LLM_FORMAT_UNSUPPORTED`**：上游三档结构化输出都不接受。换模型或强制 `object` 档位；能力矩阵可看探测结果。
- **成本显示“消费未知”**：自动价只对官方 `https://api.deepseek.com`（含 `/v1`）生效；第三方端点或模型不在内置价目表时不会猜价。点批次“调用日志”可看 tokens 与原始响应。
- **`LLM_BUDGET_EXCEEDED`**：开始生成时本轮预算已用尽。提高预算，或把计价方式切到不支持的模型/单价 0 关闭拦截。
- **`PENDING_ENTRIES` / `VALIDATION_ERRORS`**：写回前仍有待办或 error；按预演里的链接去评审/校验页处理。
- **`PREVIEW_STALE`**：预演后裁决/修正/文件变了；重新预演。
- **`FILE_CHANGED`**：写回后文件被外部改动，撤回会用这个错误拒绝覆盖。
- **`CORRECTION_CONFLICT`**：翻旧账修正的 beforeValue 与当前文件不一致；重新保存该修正。
- **`BUILD_PREREQUISITE`**：缺 `preset_build.js`、`node_modules/memepack-builder`、`mappings/all_mappings` 或 `modules/priority.txt`，或最近写回未 audited。先在仓库根 `pnpm install`。
- **端口被占用**：`PORT=43780 pnpm start`；开发时 Vite 代理会跟随 `PORT`。
- **pnpm 报 `ERR_PNPM_IGNORED_BUILDS`**：执行 `pnpm install --allow-build=esbuild`。
- **前端 404（生产）**：先 `pnpm build`；`dist/web` 不存在时后端只提供 API。
- **术语快照显示 stale**：`glossary.json` 与数据库 revision/hash 不一致；任一术语变更会重写它，或手动 `GET /api/glossary/export` 覆盖文件。
- **想彻底重置 run / 缓存**：先停进程，再删除 `tools/lang_update/data/`。SQLite、版本缓存、基线、备份与 tmp 都会在下次启动时重建；`glossary.json`、`safe-words.json` 与 `builds/` 不受影响。新库会自动应用 `0001` + `0002` + `0003` + `0004` + `0005` 迁移。M1 的数据理论上可被 `0002` 增量迁移，但清空后从空库开始最干净。
- **Key 会出现在哪里？** 只在 SQLite `settings` 表的 `llm.apiKey`（或环境变量）与上游 `Authorization` 头；接口、日志、审计、导出、调用日志都只出现 `apiKeySet` 或 `[REDACTED]`。

## 里程碑 3（明确不做）

全局三层搜索/替换（候选 + 主文件 + sfw/sfc 一次搜、预览、勾选、确认、幂等）；术语候选算法；导入旧 3 份人工产物（250 条裁决、术语种子、覆盖层对照表）；按术语表全量清理历史包；按 key 类型分档的长度阈值、自动补占位符、§ 位置修复；多人协作/第二审核人、Electron、云同步、启动游戏、构建子目标筛选、成本历史报表。

## 设计文档状态

里程碑 2 已按 `docs/milestone-2-design.md` 实现（2026-12-06）；M2.1 按 `docs/milestone-2.1-design.md` 实现（2026-12-07）。设计文档保留为 ADR / 历史记录；行为以本 README 与代码为准。实现过程中确认/细化的点记录在设计文档顶部的“实现说明”。
