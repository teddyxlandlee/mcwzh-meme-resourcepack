# 语言更新工作台（里程碑 1）

一个只跑在本机 `127.0.0.1` 的语言更新工作台：抓取 Mojang 官方语言文件，算出五类版本差异，维护项目术语表，并把“术语是否被遵守”摆到只读评审队列里。

本目录是独立包：自带 `package.json` / `pnpm-lock.yaml`，不入仓库根 workspace，也不改根目录配置。

- 设计契约：[`docs/milestone-1-design.md`](./docs/milestone-1-design.md)
- 产品流程：[`docs/lang-update-workbench-design.md`](./docs/lang-update-workbench-design.md)
- 约束与验收来源：[`docs/lang-update-spa-handoff.md`](./docs/lang-update-spa-handoff.md)

> **里程碑 1 明确只读。** 评审队列没有裁决写入、批量接受、搜索替换；LLM、写回、构建只有接口与 `501 NOT_IMPLEMENTED` 占位。这些属于下一里程碑。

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
| `pnpm test` | Vitest（diff / matcher / glossary / queue / fetch / api） |
| `pnpm typecheck` | 服务端 + 前端严格 TypeScript 检查 |
| `pnpm clean` | 删除 `dist/` 与 `data/` |

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `43779` | 生产端口；Vite 代理目标也读取它 |
| `HOST` | `127.0.0.1` | 只建议保持 loopback |
| `REPO_ROOT` | 从 cwd 向上探测 | 资源包仓库根 |
| `DATA_DIR` | `<包>/data` | SQLite、缓存、基线、临时文件 |
| `OPEN_BROWSER` | `1` | 设为 `0` 不自动打开浏览器 |
| `LANG_UPDATE_ORIGINS` | 空 | 额外允许的非 GET `Origin`，逗号分隔 |
| `MANIFEST_URL` | Mojang 官方清单 | 测试/镜像可覆盖 |
| `RESOURCES_BASE_URL` | `https://resources.download.minecraft.net` | 官方资源 CDN |
| `LOG_LEVEL` | `info` | Fastify 日志级别 |

`node:sqlite` 在 Node 22 会打印一次 `ExperimentalWarning`；`pnpm start` 已用
`--disable-warning=ExperimentalWarning` 关闭。开发态保留该提示，属正常现象。

## 目录与运行态

```text
tools/lang_update/
├── src/shared/          前后端共用类型、Zod schema、错误码
├── src/server/          Fastify 5 + node:sqlite 服务
├── src/web/             React 19 + Vite SPA
├── tests/               Vitest；fixtures 由测试内生成
├── data/                git 忽略：SQLite（WAL）、版本缓存、基线、tmp
├── glossary.json        提交：可读、可共享的术语表快照
└── dist/                git 忽略：构建产物
```

- `data/workbench.sqlite` 是运行态主库（WAL 同目录）。删除 `data/` 会丢掉 run、任务与基线；术语表可由 `glossary.json` 在空库时重新导入。
- `data/cache/versions/<id>/` 保留 `version.json`、`en_us.json`、`zh_cn.json`、`asset_index.json`，断网仍可重算差异。`client.jar` 下载后立即删除，不长期保留。
- `data/baselines/<id>/` 只保存显式归档的基线快照。
- 术语表每次变更都会原子重写 `glossary.json`；写失败只记日志并在健康检查里显示 `glossaryFile: "stale"`，不阻断主流程。

## 里程碑 1 能力

- **精确版本抓取**：Mojang 版本清单（缓存 1 小时，可强制刷新，断网时允许 `stale` 缓存）→ 版本元数据 → `client.jar` 内 `en_us.json`（只解压该条目）→ asset index → `zh_cn.json`。全程校验 sha1 与大小。版本号逐字匹配，**绝不回退 latest**；不存在时返回 404 与最多 10 个相近版本。
- **五类差异**：`new` / `changed_zh` / `changed_en` / `removed` / `en_only`。`removed` 入表但不入队列。没有显式归档基线时，`changed_zh` / `changed_en` / `removed` / `unchanged` 返回 `null`（未知），不填 0；UI 显示“未知（未归档基线）”。
- **基线**：只有 `POST /api/baselines` 显式归档的版本才进入基线表；差异使用 `release_time` 早于目标版本的最新基线。
- **术语表**：SQLite 运行时主库 + `glossary.json` 可提交快照。新建/导入一律 `draft`，批准是独立动作；支持别名、乐观锁、修订史、审计日志、`approved_hash` 缓存失效键。v1 只注册 `exact` 匹配器（大小写不敏感 + Unicode 词边界），注册表留扩展点。
- **只读评审队列**：服务端筛选（类别、术语状态、关键词）、分页（上限 200）、全量计数；行详情展示三层现值、基线值、flags 解释与逐层术语合规。术语表哈希变化后自动惰性重算命中。
- **只读边界**：不存在裁决写入、批量接受、搜索替换、存为术语等写接口；前端明确标注。

## HTTP API 一览

前缀 `/api`，JSON；错误统一为 `{ error: { code, message, details? } }`。非 GET 请求校验 `Origin`（本机端口与 Vite 源）；无 `Origin` 的本地 CLI/测试放行。

| Method | Path | 说明 |
|---|---|---|
| GET | `/health` | 进程、DB、三个已发布文件、`glossary.json` 状态 |
| GET | `/capabilities` | 能力状态与已注册 matcher |
| GET/PATCH | `/settings` | 署名（写入 created_by / approved_by / 审计） |
| GET | `/versions?query=&limit=` | 清单查询（必要时刷新，失败可用 stale 缓存） |
| POST | `/manifest/refresh` | 强制刷新清单 |
| GET | `/versions/:id` | 精确版本详情 + 本地缓存状态 |
| POST | `/runs` | 按精确版本创建/复用 run |
| GET | `/runs`、`/runs/:id` | run 列表 / 详情 |
| POST | `/runs/:id/fetch` | 抓取（缓存可复用）+ diff，异步 job |
| POST | `/runs/:id/diff` | 只用本地缓存重算 diff |
| GET | `/runs/:id/entries` | 只读队列（筛选/分页） |
| GET | `/runs/:id/entries/:key` | 单条详情 |
| GET/POST/DELETE | `/baselines` | 归档基线（异步）/ 删除 |
| GET | `/jobs/:id`、`/jobs/:id/events` | 任务快照 / SSE 进度（15 秒心跳） |
| GET/POST | `/glossary` | 列表 / 新建（强制 draft） |
| GET/PATCH/DELETE | `/glossary/:id` | 详情 / 更新（乐观锁）/ 删除 |
| POST | `/glossary/:id/approve`、`/deprecate` | 批准 / 弃用 |
| GET | `/glossary/:id/revisions` | 修订史 |
| GET | `/glossary/export` | 下载当前 `glossary.json` |
| POST | `/term-match/preview` | 对任意文本试匹配（可含 draft） |
| POST | `/runs/:id/generate` 等 | LLM / 写回 / 构建 → `501 NOT_IMPLEMENTED` |

## 测试与验收

```bash
pnpm test        # 45 个用例
pnpm typecheck
```

自动化测试覆盖：

| 文件 | 覆盖 |
|---|---|
| `tests/diff.test.ts` | 无基线 null；有基线五类；优先级；`removed` 不排队；flags |
| `tests/matcher.test.ts` | 大小写、Unicode 词边界、多词、别名、重叠排序、未知模式 422 |
| `tests/glossary.test.ts` | 强制 draft、批准、hash 变化、乐观锁、冲突、删除规则、修订史、快照导入 |
| `tests/queue.test.ts` | 惰性重算、筛选/分页、violation、单条详情 |
| `tests/fetch.test.ts` | 假 HTTP + 小 zip：sha1/大小校验、只解压 `en_us`、asset index 取 `zh_cn`、缓存复用、失败阶段 |
| `tests/api.test.ts` | Fastify inject：精确/相近版本、run 创建复用、Origin、队列只读、SSE、基线前后 changed_*、501 |

### 手动验收（26.4-rc-1）

> 以下数字在 2026-12-06 的真实 Mojang 数据上核验过，并与设计文档第 1 节一致。

```bash
cd tools/lang_update
pnpm install
pnpm dev
# 浏览器打开 http://127.0.0.1:38204

# 1. 输入 26.4-rc-1 → 创建 / 打开 run → 抓取并计算差异
#    预期：状态 diffed；层计数 8654 / 221 / 878
#    预期统计：new=250，en_only=2，changed_zh/changed_en/removed=未知
#    预期提示：99 个主文件历史兼容键不在官方清单

# 2. 术语表新建 Packed Ice → 商 品 冰（severity=error）并批准
#    回到评审队列，筛选“有命中”
#    预期：5 条命中（chiseled_packed_ice 与 4 个 packed_ice_brick_*）
#    它们此时应显示“命中·未译”（主文件还没有值）

# 3. 输入不存在的 26.4-rc-2
#    预期：404 + 相近版本（26.4-rc-1 等），绝不回退 latest

# 4. 停止进程后重启
#    预期：run、术语、命中都在；SSE 无残留 running job

# 5. 构建形态
pnpm build && pnpm start
#    单进程 127.0.0.1:43779 同时提供 API 与 SPA
```

可选（验证 `changed_*`）：在总览页把 `26.4-pre-3` 显式归档为基线，再点“只用缓存重算差异”，`changed_zh` / `changed_en` / `removed` 会从“未知”变成具体数字。**默认演示不做这一步**，以符合“没有基线就老实显示不清楚”。

## 常见问题

- **`REPO_FILES_MISSING`**：从仓库根以外的目录启动。用 `REPO_ROOT=/path/to/repo pnpm dev`，或 `cd` 到仓库内再启动。
- **`ARTIFACTS_MISSING`**：想只用缓存重算差异，但 `data/cache/versions/<id>/` 不完整。先执行一次抓取。
- **`VERSION_NOT_FOUND`**：版本号必须逐字匹配 Mojang 清单；响应里的 `suggestions` 是相近版本，不会自动替代。
- **端口被占用**：`PORT=43780 pnpm start`；开发时 Vite 代理会跟随 `PORT`。
- **pnpm 报 `ERR_PNPM_IGNORED_BUILDS`**：执行 `pnpm install --allow-build=esbuild`。
- **前端 404（生产）**：先 `pnpm build`；`dist/web` 不存在时后端只提供 API。
- **术语快照显示 stale**：`glossary.json` 与数据库 revision/hash 不一致；任一术语变更会重写它，或手动 `GET /api/glossary/export` 覆盖文件。

## 里程碑 1 不做

裁决写入、批量接受、搜索/替换、翻旧账、存为术语；确定性校验的完整实现与 ERROR 阻断；LLM 调用与成本控制；写回主文件/覆盖层、审计、构建；术语候选算法与旧人工产物导入；历史全量清理、多人协作、Electron、启动游戏。

## 设计文档状态

里程碑 1 已按 `docs/milestone-1-design.md` 实现。该文档保留为 ADR / 历史设计记录；行为以本 README 与代码为准。
