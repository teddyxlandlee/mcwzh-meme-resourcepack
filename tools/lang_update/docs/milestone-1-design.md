# 里程碑 1 设计草案：版本抓取 / 五类差异 / 术语表 / 只读评审队列

> 状态：**已实现并通过里程碑 1 验收（2026-12-06）；行为以代码与 [README](../README.md) 为准。**
>
> 文档生命周期：本文是 M1 的设计契约，现已实现并验收，保留为 ADR/历史设计记录，不立即删除。若以后确需删除，先把验收用例迁入自动化测试、把关键决策（schema/API/基线/术语匹配口径）迁入 README 或独立 ADR。
>
> 依据：
> - [`lang-update-spa-handoff.md`](./lang-update-spa-handoff.md)（约束与验收来源）
> - [`lang-update-workbench-design.md`](./lang-update-workbench-design.md)（产品流程与行为约束）
>
> 本文只回答三件事：**目录怎么分、SQLite 里有什么、HTTP/TS 接口长什么样**，以及少量必须提前定死的领域语义。第一里程碑范围之外的能力只留接口，不做假实现。

---

## 0. 结论先行

| 决策 | 草案 |
|---|---|
| 包位置 | `tools/lang_update/` 直接作为独立包根目录；自带 `package.json` / `pnpm-lock.yaml`，不建 `pnpm-workspace.yaml`，不改根目录配置 |
| 前端 | React + Vite + TypeScript，纯 SPA，无 SSR |
| 后端 | Node.js + Fastify 5 + TypeScript，单进程同时提供 `/api` 与构建后的前端静态资源 |
| 存储 | `node:sqlite`（Node 22.5+ 内置，无原生依赖），WAL，迁移用 SQL 文件 |
| 抓取 | Mojang version manifest（精确 ID）→ `client.jar` 内 `assets/minecraft/lang/en_us.json`；asset index → `zh_cn.json` |
| 差异 | `new` / `changed_zh` / `changed_en` / `removed` / `en_only`；无归档基线时后三类诚实地返回 `null`（未知），不填 0 |
| 术语 | SQLite 为运行态主库；`glossary.json` 为仓库内可提交、人类可读的快照，每次术语变更后重写，库为空时启动导入 |
| 术语匹配 | v1 只实现 `exact`（大小写不敏感、词边界保护）+ 别名；匹配器注册表留扩展点 |
| 评审队列 | 只读列表 + 筛选 + 分页 + 行详情；不提供裁决写入 |
| LLM / 写回 / 构建 | 只留 TS 接口与返回 `501 NOT_IMPLEMENTED` 的路由；前端显示为“下一里程碑” |
| 26.4-rc-1 的预期 | 无基线时：`new=250`、`en_only=2`、其余三类未知；其中 5 个 Packed Ice 新键可被已批准术语命中 |

---

## 1. 已核实的 26.4-rc-1 数据（2026-12-06）

这些数字来自实际下载与解析，不是估算：

| 项 | 值 |
|---|---|
| manifest `latest` | `release=26.3`，`snapshot=26.4-rc-1` |
| 版本类型 | `snapshot` |
| `releaseTime` | `2026-12-03T12:29:10+00:00` |
| `client.jar` | `42,627,106` bytes，sha1 `b8967e09…` |
| jar 内 `en_us.json` | `565,097` bytes，**8805** 个键 |
| asset index | id `36`，`626,816` bytes，5404 个对象 |
| `zh_cn.json` | `572,710` bytes，**8803** 个键，sha1 `a89aca01…` |
| 当前主文件 `zh_meme.json` | **8654** 个键，4 空格缩进、无尾随换行、UTF-8 |
| `lang_sfw/add.json` | **221** 个键 |
| `lang_sfc/add.json` | **878** 个键 |

集合关系：

- 英文有、中文无：**2** 个键（`potion.potency.0`、`selectWorld.gameMode.spectator.line2`，两者的英文值都是空串；主文件中已存在且值为空）
- 中文有、英文无：**0**
- 英文有、主文件无：**250** 个键（其中 45 个带 `%s`/`%d` 占位符）
- 主文件有、当前官方英文无：**99** 个键（历史兼容键；**不等同于本版本的 `removed`**，没有基线时不能把它们算成被官方删除）

Packed Ice 相关（这是验收关键）：

| 键 | 英文 | 官方中文 | 主文件 |
|---|---|---|---|
| `block.minecraft.packed_ice` | Packed Ice | 浮冰 | **商 品 冰**（已发布） |
| `block.minecraft.chiseled_packed_ice` | Chiseled Packed Ice | 雕纹浮冰 | 无（250 之一） |
| `block.minecraft.packed_ice_brick_slab` | Packed Ice Brick Slab | 浮冰砖台阶 | 无（250 之一） |
| `block.minecraft.packed_ice_brick_stairs` | Packed Ice Brick Stairs | 浮冰砖楼梯 | 无（250 之一） |
| `block.minecraft.packed_ice_brick_wall` | Packed Ice Brick Wall | 浮冰砖墙 | 无（250 之一） |
| `block.minecraft.packed_ice_bricks` | Packed Ice Bricks | 浮冰砖 | 无（250 之一） |

结论：验收里说的“5 个键被译成浮冰”正好是上表后 5 行；`block.minecraft.packed_ice` 已在主文件里是“商 品 冰”。只要术语表里有一条已批准的 `Packed Ice → 商 品 冰`，这 5 条就会在只读队列里被命中。

---

## 2. 目录结构

```text
tools/lang_update/
├── README.md                      # 启动方式、M1 范围、验收步骤
├── package.json                   # 独立包，独立依赖
├── pnpm-lock.yaml                 # 独立锁文件（pnpm install 生成）
├── .gitignore                     # data/ dist/ node_modules/ 等
├── tsconfig.base.json             # 严格 TS 基础配置
├── tsconfig.server.json           # 服务端类型检查（noEmit）
├── tsconfig.web.json              # 前端类型检查（noEmit）
├── tsup.config.ts                 # 服务端打包到 dist/server
├── vite.config.ts                 # 前端 dev server + /api 代理 + 构建到 dist/web
├── index.html                     # Vite 入口
├── glossary.json                  # 术语表可提交快照（首次变更后生成）
├── docs/
│   ├── lang-update-spa-handoff.md
│   ├── lang-update-workbench-design.md
│   └── milestone-1-design.md      # 本文
├── scripts/
│   └── copy-migrations.mjs        # 构建时复制 SQL 迁移
├── data/                          # 运行态，git 忽略
│   ├── workbench.sqlite           # 主状态库（WAL 文件也在同目录）
│   ├── cache/versions/<id>/       # version.json / en_us.json / zh_cn.json / asset_index.json
│   ├── baselines/<id>/            # 显式归档的基线快照
│   └── tmp/                       # client.jar 临时文件，启动时清理
├── src/
│   ├── shared/                    # 前后端共用，只放类型/纯函数，不 import Node API
│   │   ├── domain.ts              # Category / Severity / GlossaryStatus / TermStatus / Layer
│   │   ├── api.ts                 # 请求/响应 DTO
│   │   ├── glossary.ts            # Zod schema + 字段约束
│   │   └── errors.ts              # ApiError 结构 + 错误码
│   ├── server/
│   │   ├── index.ts               # 配置、迁移、建 app、监听、打开浏览器、优雅退出
│   │   ├── app.ts                 # buildApp(deps)：可被测试 inject 的 Fastify 实例
│   │   ├── config.ts              # 端口、repo root、data dir、Origin 白名单
│   │   ├── db/
│   │   │   ├── database.ts        # DatabaseSync 包装、事务、PRAGMA
│   │   │   ├── migrate.ts         # schema_migrations + 顺序执行 SQL
│   │   │   └── migrations/
│   │   │       └── 0001_init.sql
│   │   ├── lib/
│   │   │   ├── http.ts            # AppError、Zod 校验、统一错误响应
│   │   │   ├── ids.ts             # randomUUID
│   │   │   ├── time.ts            # ISO UTC
│   │   │   ├── hash.ts            # sha1 / sha256
│   │   │   ├── json.ts            # JSON 列读写
│   │   │   └── paths.ts           # repo root 探测、安全相对路径、原子写
│   │   ├── domain/
│   │   │   ├── versions/
│   │   │   │   ├── manifest.ts    # 清单抓取/缓存/精确 ID/相近版本
│   │   │   │   ├── fetch.ts       # 版本元数据、jar、en_us、asset index、zh_cn
│   │   │   │   ├── artifacts.ts   # 缓存读写、sha1/大小校验
│   │   │   │   ├── baselines.ts   # 显式归档、列表、选择
│   │   │   │   └── types.ts
│   │   │   ├── published/
│   │   │   │   └── layers.ts      # 读取 zh_meme / sfw / sfc，sha1 + 计数
│   │   │   ├── diff/
│   │   │   │   ├── engine.ts      # 五类分类纯函数
│   │   │   │   ├── persist.ts     # 替换 run 的 diff_entries / run_layers
│   │   │   │   └── types.ts
│   │   │   ├── glossary/
│   │   │   │   ├── service.ts     # CRUD / 批准 / 弃用 / 修订 / revision+hash
│   │   │   │   ├── matcher.ts     # MatcherRegistry + exact 匹配器
│   │   │   │   ├── term-check.ts  # 命中 + 三层合规检查
│   │   │   │   ├── snapshot.ts    # glossary.json 导入/导出
│   │   │   │   └── types.ts
│   │   │   ├── review/
│   │   │   │   └── queue.ts       # 只读读模型：筛选/分页/惰性刷新术语命中
│   │   │   └── runs/
│   │   │       └── service.ts     # 创建/复用/状态推进/查询
│   │   ├── jobs/
│   │   │   ├── runner.ts          # 任务生命周期、进度、串行执行、崩溃恢复
│   │   │   ├── events.ts          # 进程内 EventEmitter + SSE
│   │   │   └── types.ts
│   │   ├── integrations/          # 只有接口与 NotImplemented 实现
│   │   │   ├── llm/provider.ts
│   │   │   ├── writeback/service.ts
│   │   │   └── build/service.ts
│   │   └── routes/
│   │       ├── system.ts          # health / capabilities / settings
│   │       ├── versions.ts        # manifest 查询
│   │       ├── baselines.ts
│   │       ├── runs.ts            # 创建 / fetch / diff / 详情
│   │       ├── entries.ts         # 只读队列
│   │       ├── glossary.ts
│   │       ├── jobs.ts
│   │       └── stubs.ts           # 501
│   └── web/
│       ├── main.tsx
│       ├── App.tsx                # 路由 + Layout
│       ├── api/client.ts          # fetch 封装、错误展示
│       ├── hooks/                 # useJobStream / useApi
│       ├── styles.css
│       ├── components/
│       │   ├── Layout.tsx
│       │   ├── StatusBadge.tsx
│       │   ├── ProgressBar.tsx
│       │   ├── VersionPicker.tsx
│       │   ├── QueueTable.tsx
│       │   ├── EntryDrawer.tsx
│       │   ├── GlossaryForm.tsx
│       │   └── ConfirmDialog.tsx
│       └── pages/
│           ├── OverviewPage.tsx   # 版本、抓取、五类统计、基线、层信息
│           ├── ReviewPage.tsx     # 只读队列
│           ├── GlossaryPage.tsx   # 术语 CRUD / 批准 / 弃用
│           └── SettingsPage.tsx   # 署名、路径、能力状态
└── tests/
    ├── fixtures/                  # 小型 en_us/zh_cn/layers/manifest + 测试 zip
    ├── diff.test.ts
    ├── matcher.test.ts
    ├── glossary.test.ts
    ├── queue.test.ts
    ├── fetch.test.ts
    └── api.test.ts
```

### 2.1 独立包边界

- `tools/lang_update/package.json` 自带 `"private": true`、`"type": "module"`、脚本与依赖；`pnpm install` 只在该目录生成 `node_modules/` 和 `pnpm-lock.yaml`。
- 不创建 `pnpm-workspace.yaml`；仓库根没有 workspaces 声明，因此嵌套安装不会复用根锁文件。
- 不引用根目录的 `prettier.config.js`、脚本或依赖；需要格式化时在本包内单独配置。
- 根目录只新增 `tools/lang_update/**` 下的文件；不改根 `package.json`、`pnpm-lock.yaml`、`.gitignore`、打包配置。
- `data/` 是运行态，忽略；`glossary.json` 是共享数据，**提交**。

### 2.2 运行形态

```text
pnpm install
pnpm dev          # api: tsx watch src/server/index.ts; web: vite (51730, /api 代理到 45170)
pnpm build        # vite build → dist/web; tsup → dist/server
pnpm start        # 单进程 node dist/server/index.js，127.0.0.1:45170，同时服务 API + 前端
```

开发时浏览器打开 `http://127.0.0.1:51730`；生产时打开 `http://127.0.0.1:45170`。服务只绑定 `127.0.0.1`，不监听 `0.0.0.0`。

仓库根探测：从当前工作目录向上查找 `modules/meme_resourcepack/assets/minecraft/lang/zh_meme.json`；找到即作为 `repoRoot`，也允许 `REPO_ROOT` 显式覆盖。三个已发布语言文件缺失时，服务仍能启动并展示错误，但创建 diff 会返回 `REPO_FILES_MISSING`，提示“请从仓库目录启动”。

---

## 3. 技术选型说明（不是强约束，但建议按此开工）

| 选择 | 理由 | 备选 |
|---|---|---|
| `node:sqlite` | Node 22.5+ 内置，零原生依赖，`pnpm install` 不会因 node-gyp 失败；同步 API 与单进程事务模型匹配 | `better-sqlite3`（更成熟，但需要预编译/构建工具）；用 `db/database.ts` 隔离，后续可换 |
| Fastify 5 | TS 友好、插件少、SSE 可直接写 `reply.raw`、`app.inject()` 便于测试 | Express / Hono |
| React + Vite | 纯 SPA、无 SSR；Vite 代理 `/api` 和 SSE 简单 | Svelte / Vue |
| Zod | 请求校验与共享 DTO 类型；服务端和测试共用 | 手写校验 |
| `tsup` 打包服务端 | 本地代码与 `shared` 打成一个 ESM 入口，避免 Node ESM 扩展名问题；依赖保持 external | `tsc` + 显式 `.js` 后缀 |
| Vitest | 与 Vite/TS 一致；纯函数、SQLite、Fastify inject 都能测 | Node test runner |

`node:sqlite` 在 Node 22 会打印一次 `ExperimentalWarning`。若在意日志干净，可在 `start` 脚本加 `--disable-warning=ExperimentalWarning`；不建议全局禁用警告。Node 24+ 可直接使用。

依赖草案（全部为纯 JS/TS，无原生模块）：

| 类型 | 包 |
|---|---|
| runtime | `fastify`、`@fastify/static`、`zod`、`fflate`、`react`、`react-dom`、`react-router-dom` |
| dev | `typescript`、`vite`、`@vitejs/plugin-react`、`tsx`、`tsup`、`vitest`、`concurrently`、`rimraf`、`@types/node`、`@types/react`、`@types/react-dom` |

`fflate` 只用来从 `client.jar` 里解压单个 `en_us.json`（`unzipSync(buf, { filter })`），不把整个 jar 展开到内存中的多个文件。

---

## 4. SQLite schema（`0001_init.sql`）

约定：

- 所有时间均为 UTC ISO 8601 字符串（`2026-12-06T08:00:00.000Z`），可直接字典序比较。
- 布尔用 `INTEGER 0/1`；JSON 列统一 `*_json TEXT`，由服务层 `JSON.parse/stringify`。
- 迁移按文件名升序执行，记录在 `schema_migrations`；每个迁移在事务内执行。
- `PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;`
- 表使用 `STRICT`，尽早暴露类型错误。

```sql
CREATE TABLE IF NOT EXISTS schema_migrations (
  version    INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  applied_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

-- Mojang 版本清单整体缓存；单行表
CREATE TABLE IF NOT EXISTS manifest_meta (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  source_url      TEXT NOT NULL,
  fetched_at      TEXT NOT NULL,
  latest_release  TEXT,
  latest_snapshot TEXT,
  etag            TEXT,
  raw_sha1        TEXT NOT NULL
) STRICT;

-- 清单里的每个版本；精确 ID 校验与“相近版本”提示都查这里
CREATE TABLE IF NOT EXISTS manifest_versions (
  id               TEXT PRIMARY KEY,
  type             TEXT NOT NULL,
  url              TEXT NOT NULL,
  time             TEXT NOT NULL,
  release_time     TEXT NOT NULL,
  sha1             TEXT NOT NULL,
  compliance_level INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS ix_manifest_versions_release
  ON manifest_versions(release_time DESC);

-- 已抓取详情的版本（client.jar / asset index 元数据）
CREATE TABLE IF NOT EXISTS versions (
  id               TEXT PRIMARY KEY,
  type             TEXT NOT NULL,
  release_time     TEXT NOT NULL,
  meta_url         TEXT NOT NULL,
  client_url       TEXT,
  client_sha1      TEXT,
  client_size      INTEGER,
  asset_index_id   TEXT,
  asset_index_url  TEXT,
  asset_index_sha1 TEXT,
  asset_index_size INTEGER,
  metadata_json    TEXT NOT NULL,
  fetched_at       TEXT NOT NULL
) STRICT;

-- 本地缓存文件；rel_path 相对于 data/
CREATE TABLE IF NOT EXISTS version_artifacts (
  version_id TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('version_meta','en_us','zh_cn','asset_index')),
  rel_path   TEXT NOT NULL,
  sha1       TEXT NOT NULL,
  size       INTEGER NOT NULL,
  source_url TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (version_id, kind)
) STRICT;

-- 显式归档的基线（不是“任何抓取过的版本”都自动算基线）
CREATE TABLE IF NOT EXISTS baselines (
  version_id    TEXT PRIMARY KEY REFERENCES versions(id) ON DELETE CASCADE,
  en_us_rel_path TEXT NOT NULL,
  zh_cn_rel_path TEXT NOT NULL,
  en_us_sha1    TEXT NOT NULL,
  zh_cn_sha1    TEXT NOT NULL,
  release_time  TEXT NOT NULL,
  archived_at   TEXT NOT NULL,
  archived_by   TEXT,
  note          TEXT
) STRICT;

-- 一轮更新
CREATE TABLE IF NOT EXISTS runs (
  id                  TEXT PRIMARY KEY,
  version_id          TEXT NOT NULL REFERENCES versions(id),
  baseline_version_id TEXT REFERENCES baselines(version_id) ON DELETE SET NULL,
  status              TEXT NOT NULL,
  stats_json          TEXT NOT NULL DEFAULT '{}',
  glossary_revision   INTEGER NOT NULL DEFAULT 0,
  glossary_hash       TEXT NOT NULL DEFAULT '',
  error_json          TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  fetched_at          TEXT,
  diffed_at           TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS ix_runs_version ON runs(version_id, created_at DESC);

-- 本轮读取到的三个已发布文件快照
CREATE TABLE IF NOT EXISTS run_layers (
  run_id      TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  layer       TEXT NOT NULL CHECK (layer IN ('main','sfw','sfc')),
  rel_path    TEXT NOT NULL,
  sha1        TEXT NOT NULL,
  entry_count INTEGER NOT NULL,
  loaded_at   TEXT NOT NULL,
  PRIMARY KEY (run_id, layer)
) STRICT;

-- 差异条目；removed 入表但不入队列（queued=0）
CREATE TABLE IF NOT EXISTS diff_entries (
  run_id             TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  key                TEXT NOT NULL,
  category           TEXT NOT NULL CHECK (category IN ('new','changed_zh','changed_en','removed','en_only')),
  queued             INTEGER NOT NULL DEFAULT 1 CHECK (queued IN (0,1)),
  en_value           TEXT,
  zh_value           TEXT,
  baseline_en_value  TEXT,
  baseline_zh_value  TEXT,
  main_value         TEXT,
  sfw_value          TEXT,
  sfc_value          TEXT,
  flags_json         TEXT NOT NULL DEFAULT '[]',
  term_status        TEXT NOT NULL DEFAULT 'none'
                     CHECK (term_status IN ('none','hit_untranslated','ok','violation')),
  term_hits_json     TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (run_id, key)
) STRICT;
CREATE INDEX IF NOT EXISTS ix_diff_entries_queue
  ON diff_entries(run_id, queued, category);
CREATE INDEX IF NOT EXISTS ix_diff_entries_term
  ON diff_entries(run_id, term_status);

-- 术语表全局计数；revision 任何变更都自增，approved_hash 只随 approved 集合变化
CREATE TABLE IF NOT EXISTS glossary_meta (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  revision      INTEGER NOT NULL DEFAULT 0,
  approved_hash TEXT NOT NULL DEFAULT '',
  updated_at    TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS glossary_entries (
  id          TEXT PRIMARY KEY,
  en          TEXT NOT NULL,
  zh_cn       TEXT,
  zh_meme     TEXT NOT NULL,
  sfw         TEXT,
  sfc         TEXT,
  notes       TEXT,
  severity    TEXT NOT NULL DEFAULT 'warn' CHECK (severity IN ('error','warn','info')),
  status      TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','deprecated')),
  match_mode  TEXT NOT NULL DEFAULT 'exact',
  revision    INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL,
  created_by  TEXT,
  updated_at  TEXT NOT NULL,
  updated_by  TEXT,
  approved_at TEXT,
  approved_by TEXT
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS ux_glossary_entries_en_active
  ON glossary_entries(lower(en)) WHERE status <> 'deprecated';
CREATE INDEX IF NOT EXISTS ix_glossary_entries_status
  ON glossary_entries(status);
CREATE INDEX IF NOT EXISTS ix_glossary_entries_updated
  ON glossary_entries(updated_at DESC);

CREATE TABLE IF NOT EXISTS glossary_aliases (
  id           TEXT PRIMARY KEY,
  glossary_id  TEXT NOT NULL REFERENCES glossary_entries(id) ON DELETE CASCADE,
  alias        TEXT NOT NULL,
  match_mode   TEXT NOT NULL DEFAULT 'exact',
  created_at   TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS ux_glossary_aliases_lower
  ON glossary_aliases(lower(alias));
CREATE INDEX IF NOT EXISTS ix_glossary_aliases_entry
  ON glossary_aliases(glossary_id);

-- 术语修订史：永久保留，术语硬删除也不删历史
CREATE TABLE IF NOT EXISTS glossary_revisions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  glossary_id  TEXT NOT NULL,
  revision     INTEGER NOT NULL,
  action       TEXT NOT NULL,
  before_json  TEXT,
  after_json   TEXT,
  actor        TEXT,
  note         TEXT,
  created_at   TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS ix_glossary_revisions_entry
  ON glossary_revisions(glossary_id, id DESC);

-- 后台任务（抓取、diff、归档基线）
CREATE TABLE IF NOT EXISTS jobs (
  id          TEXT PRIMARY KEY,
  type        TEXT NOT NULL,
  run_id      TEXT REFERENCES runs(id) ON DELETE SET NULL,
  status      TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','canceled')),
  phase       TEXT,
  progress    REAL NOT NULL DEFAULT 0 CHECK (progress >= 0 AND progress <= 1),
  message     TEXT,
  payload_json TEXT NOT NULL,
  result_json TEXT,
  error_json  TEXT,
  created_at  TEXT NOT NULL,
  started_at  TEXT,
  finished_at TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS ix_jobs_created ON jobs(created_at DESC);
CREATE INDEX IF NOT EXISTS ix_jobs_status  ON jobs(status);

-- 长期审计：写入、批准、归档、设置变更
CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL,
  actor       TEXT,
  action      TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id   TEXT,
  detail_json TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS ix_audit_log_at ON audit_log(at DESC);

INSERT OR IGNORE INTO glossary_meta (id, revision, approved_hash, updated_at)
VALUES (1, 0, '', strftime('%Y-%m-%dT%H:%M:%fZ','now'));

INSERT OR IGNORE INTO settings (key, value, updated_at)
VALUES ('actorName', 'local', strftime('%Y-%m-%dT%H:%M:%fZ','now'));
```

### 4.1 关键字段语义

- `runs.status`：M1 只走 `created → fetching → fetched → diffing → diffed`，失败为 `failed`。后续里程碑追加 `generated` / `reviewing` / `validated` / `applied` / `audited` / `built`，不在 SQL 里写死枚举。
- `runs.glossary_hash`：本轮计算术语命中时使用的 `approved_hash`。读取队列时若与 `glossary_meta.approved_hash` 不同，惰性重算所有条目的术语命中。
- `diff_entries.queued`：`removed` 为 0；其余为 1。队列默认只查 `queued=1`。
- `diff_entries.flags_json`：附加事实，不替代 `category`。M1 可能出现的 flag：
  - `official_new`：有基线且基线中不存在该键
  - `main_debt`：有基线但基线中已存在，只是主文件一直没收录
  - `baseline_missing`：本轮没有基线（运行级，也会写到行上便于 UI 解释）
  - `official_zh_changed` / `official_en_changed`：作为 `new` 时同时发生的官方变更
  - `main_empty`：主文件存在但值为空串
- `glossary_entries.severity`：`error` / `warn` / `info`；M1 只展示，不阻断（阻断属于写回阶段）。
- `glossary_entries.match_mode` 与 `glossary_aliases.match_mode`：当前只允许 `exact`；未知模式返回 422。后续注册 `token` / `regex` / `stem` 等无需改表。
- `glossary_meta.approved_hash`：对所有 `approved` 条目（含别名）做规范化 JSON 后 sha256；draft/deprecated 变化不影响它。它既是缓存失效键，也是未来生成缓存的一部分。

### 4.2 状态机（M1 子集）

```text
run:   created → fetching → fetched → diffing → diffed
                 └────────────── failed ──────────────┘
                （重新 fetch/diff 可从 failed 或 diffed 重入）

entry: 全部初始 pending（M1 不提供写入裁决的 API）

glossary: draft → approved → deprecated
          draft/deprecated 可硬删除；approved 必须先弃用
```

---

## 5. 领域流程与算法

### 5.1 版本抓取

```text
manifest
  → 精确 id 命中（trim 后逐字匹配，不接受 latest/snapshot）
  → version meta（校验 manifest 给的 sha1）
  → client.jar（流式下载到 data/tmp，校验 size + sha1）
  → 解压 assets/minecraft/lang/en_us.json（只解压这一个 entry，fflate filter）
  → asset index（校验 sha1/size）
  → 从 asset index 取 minecraft/lang/zh_cn.json 的 hash/size
  → https://resources.download.minecraft.net/<前两位>/<hash>（校验 size + sha1）
  → 解析并校验“对象、键非空、值均为 string”
  → 原子写入 data/cache/versions/<id>/
  → 读取三个已发布层 → 计算差异 → 计算术语命中
```

规则：

- **精确 ID**：manifest 里找不到就返回 404，并给出相近版本（前缀/编辑距离/分词相似，最多 10 个）；绝不回退到 `latest`。
- **缓存**：每次抓取先校验已有文件的 sha1/size；全部有效则跳过下载。`?refresh=true` 强制重下。
- `client.jar` 不长期保留（42MB/版本），解压出 `en_us.json` 后删除临时 jar；`en_us.json`、`zh_cn.json`、`version.json`、`asset_index.json` 保留，断网可重算 diff。
- 下载失败按阶段记录（`manifest` / `version_meta` / `client_jar` / `en_us` / `asset_index` / `zh_cn` / `published_layers` / `diff`），错误信息含阶段和 URL，不含任何密钥。
- 原子写：`*.tmp` → rename；启动时清理 `data/tmp/`。
- 清单缓存 1 小时；过期后刷新失败但本地有缓存时，允许继续使用并标记 `stale: true`；本地无缓存则报错。

### 5.2 基线（`changed_zh` 的前提）

- **只有显式“归档为基线”的版本才进入 `baselines` 表**。抓取一个版本不会自动把它当作历史基线，避免“刚下载的旧版本冒充历史”。
- 差异使用的基线：`release_time < 目标版本 release_time` 中 `release_time` 最新的那一条。
- 没有基线：
  - `changed_zh`、`changed_en`、`removed` 一律返回 `null`（未知），并在 UI 明说“未归档基线，无法判定”。
  - `new`、`en_only` 仍可计算，但 `new` 的语义是“官方当前有、主文件没有”，会在 UI 标注“含历史漏收，无法与官方新增区分”。
- 有基线：三类都返回具体数字；`removed` 入表但 `queued=0`，只用于总览/对照，不进入评审队列。
- 26.4-rc-1 首次跑：默认没有基线，所以预期是 `new=250`、`en_only=2`、其余 `null`。这正好验证“不清楚就说不清楚”。若维护者想演示 `changed_*`，可显式归档 `26.4-pre-3`（它是 26.4-rc-1 的前一个官方快照），再点“重新计算差异”。

### 5.3 五类差异

按以下优先顺序分类（保证一条记录只有一个 `category`，其余事实进 `flags_json`）：

```text
输入：
  en     = 当前版本官方英文（Map<key,string>）
  zh     = 当前版本官方中文
  bEn    = 基线英文（无基线为 null）
  bZh    = 基线中文（无基线为 null）
  main   = 当前发布主文件 zh_meme.json
  sfw    = 当前发布 sfw 覆盖层
  sfc    = 当前发布 sfc 覆盖层

for key in union(en.keys, zh.keys, bEn?.keys):
  1. 若 bEn 存在且 bEn.has(key) 且 !en.has(key):
       category = removed; queued = 0
  2. 否则若 en.has(key) 且 !zh.has(key):
       category = en_only; queued = 1
  2.5 否则若 zh.has(key) 且 !en.has(key):
       category = new; queued = 1
       flags: zh_without_en；若 !main.has(key) 再加 main_missing
  3. 否则若 en.has(key) 且 !main.has(key):
       category = new; queued = 1
       flags: 若有基线 → official_new 或 main_debt；否则 baseline_missing
              若有基线且 zh 变了 → 追加 official_zh_changed
              若有基线且 en 变了 → 追加 official_en_changed
  4. 否则若 bZh 存在且 bZh.has(key) 且 zh.get(key) !== bZh.get(key):
       category = changed_zh; queued = 1
       flags: 若 en 也变了 → official_en_changed
  5. 否则若 bEn 存在且 bEn.has(key) 且 en.get(key) !== bEn.get(key):
       category = changed_en; queued = 1
  6. 否则 unchanged（不落 diff_entries，只计数）
```

补充：

- `zh` 有、`en` 无（当前数据为 0）视为异常：落 `new` 并加 `zh_without_en`；不阻塞流程。
- `en_only` 且主文件也缺时，按 `en_only` 归类（更具体），但加 `main_missing` flag；统计上会让 `new` 少一条，这是有意的优先级。
- `new` 的基线缺失情况下，250 条里既有官方 26.4 新增，也有历史漏收；M1 不假装能区分。
- 统计 JSON：

```json
{
  "categories": {
    "new": 250,
    "en_only": 2,
    "changed_zh": null,
    "changed_en": null,
    "removed": null,
    "unchanged": null
  },
  "unknownCategories": ["changed_zh", "changed_en", "removed"],
  "baselineMissing": true,
  "extras": { "publishedOnlyKeys": 99 }
}
```

有基线时 `unknownCategories` 为空，`unchanged` 为具体数字。

### 5.4 术语匹配（v1：精确 + 别名，留扩展点）

**匹配对象**：已批准（`approved`）术语的 `en` 与全部 `alias`。draft/deprecated 不参与默认匹配；预览接口可显式 `includeDraft=true`。

**`exact` 的定义**：

- 大小写不敏感；
- 整词/整短语边界：前后不能紧邻 Unicode 字母、数字或下划线（`(?<![\p{L}\p{N}_])` / `(?![\p{L}\p{N}_])`，`u` + `i`）；
- 所以 `Packed Ice` 命中 `Packed Ice Bricks`、`Chiseled Packed Ice`，但 `Ice` 不命中 `Nice`。

**扩展点**：

```ts
export interface TermMatcher {
  readonly id: string; // 'exact'
  match(text: string, phrase: string): MatchSpan[];
}

export class MatcherRegistry {
  register(matcher: TermMatcher): void;
  get(id: string): TermMatcher; // 未知 id 抛 422
  matchAll(text: string, phrases: TermPhrase[]): TermHit[];
}
```

术语/别名的 `match_mode` 决定用哪个 matcher；v1 只注册 `exact`。未来新增 `token`、`regex`、`stem` 时只注册新 matcher，不改表结构。

**命中后的合规检查（只读展示，不写回）**：

- 对条目英文值跑匹配，得到命中列表；
- 对每一层已有值检查是否包含该术语对应译法：
  - main → `zh_meme`
  - sfw → `sfw ?? zh_meme`
  - sfc → `sfc ?? sfw ?? zh_meme`
- 汇总 `term_status`：
  - 无命中 → `none`
  - 有命中、且所有非空层值都包含期望译法 → `ok`
  - 有命中、且某层非空值不包含 → `violation`
  - 有命中、但没有任何层值（新条目；空串也按“无值”处理）→ `hit_untranslated`
- 命中多个术语时，任一违约即 `violation`；展示全部命中，按位置排序，同位置长词优先。
- `severity` 参与展示，不参与 M1 的阻断（写回阶段才阻断）。

### 5.5 评审队列（只读）

- 数据源：`diff_entries`，默认 `queued=1`。
- 排序默认 `category` 优先级（`new` → `en_only` → `changed_zh` → `changed_en`）再按 key；可由 `sort=key|category|term` 覆盖。
- 服务端筛选：`category`、`term`、`q`（key/英文/官方中文/主文件值 LIKE，转义 `%`/`_`）、`page`/`pageSize`（上限 200）。
  - `term=none|hit|violation|untranslated`；`hit` 等价于 `term_status IN ('hit_untranslated','ok','violation')`。
  - `counts` 始终按该 run 全量统计（不受当前筛选影响），便于 UI 显示徽标。
- 每次读取前执行 `ensureTermHits(runId)`：若 `run.glossary_hash !== glossary_meta.approved_hash`，在单个事务里重算该 run 所有 `diff_entries` 的命中并更新 `runs.glossary_hash/revision`。M1 数据量（数百行）足够，不需要缓存表。
- **不提供**任何 `PATCH/POST` 裁决、批量接受、搜索替换、存为术语的写接口；前端明确显示“第一里程碑只读，裁决在下一里程碑开放”。
- 行详情展示：英文、官方中文、基线中文（无则“不清楚”）、主文件、sfw、sfc、flags、术语命中与逐层合规、本轮类别解释。

### 5.6 术语表与批准

- 新建/导入一律 `draft`；API 不接受创建时直接 `approved`。
- 批准是独立动作：`POST /approve`，要求 `expectedRevision` 匹配，记录 `approved_by/approved_at`。
- 批准校验：`en` 非空、`zh_meme` 非空、至少一个匹配短语、`match_mode` 已注册、无语义冲突。
- 编辑 `approved` 条目：页面上必须二次确认（“修改已批准术语，将影响本轮命中”），确认即视为人的签字；状态保持 `approved`，但 `revision++`、`approved_hash` 变化、`glossary_meta.revision++`，并写修订史。UI 明确提示“已批准术语已变更，本轮命中/生成缓存将失效”。
- 弃用：`approved|draft → deprecated`；弃用后不参与匹配，历史记录保留。
- 删除：仅 `draft` 和 `deprecated` 可硬删除；`approved` 返回 409，必须先弃用。删除也写一条 `glossary_revisions`（`action=deleted`，保留 `before_json`）。
- 别名冲突：同一 active 术语内去重；跨术语的 canonical/alias 冲突在服务层校验并返回 409。数据库对 `lower(alias)` 做全局唯一，deprecated 的别名会占位，需先删除/改写。
- 每次变更在同一事务内更新 `glossary_meta` 并写 `audit_log`。

### 5.7 `glossary.json`：可提交的共享快照

- 路径：`tools/lang_update/glossary.json`（**不忽略**）。
- 结构：

```json
{
  "schemaVersion": 1,
  "revision": 7,
  "approvedHash": "sha256:…",
  "updatedAt": "2026-12-06T08:00:00.000Z",
  "entries": [
    {
      "id": "…",
      "en": "Packed Ice",
      "aliases": ["Packed Ice Block"],
      "zhCn": "浮冰",
      "zhMeme": "商 品 冰",
      "sfw": null,
      "sfc": null,
      "notes": "复合词写作“商 品 冰砖”",
      "severity": "error",
      "status": "approved",
      "matchMode": "exact",
      "revision": 3,
      "createdAt": "…",
      "createdBy": "local",
      "updatedAt": "…",
      "updatedBy": "local",
      "approvedAt": "…",
      "approvedBy": "local"
    }
  ]
}
```

- 每次术语变更（含批准/弃用/删除/别名）提交后，原子重写该文件；写失败只记日志并在健康检查里标 `glossaryFile: "stale"`，不阻断主流程。
- 启动时若术语表从未初始化（`glossary_meta.revision = 0` 且无任何条目）且文件存在：按文件内容导入（保留 id/状态/时间戳），并记录 `action=imported` 的修订史。若库已初始化，以库为准，不自动合并。
- 该文件让术语表能随仓库共享；运行态（runs/diff/jobs）仍只在 `data/workbench.sqlite`。

---

## 6. HTTP API 草案

约定：

- 前缀 `/api`；请求/响应 JSON（SSE 除外）；字段 camelCase，DB snake_case。
- 成功：`2xx` 直接返回资源；列表返回 `{ items, total, page, pageSize, ... }`。
- 失败统一：

```json
{
  "error": {
    "code": "VERSION_NOT_FOUND",
    "message": "26.4-rc-2 不在 Mojang 版本清单中",
    "details": { "suggestions": ["26.4-rc-1", "26.4-pre-3"] }
  }
}
```

- 所有非 GET 请求校验 `Origin`（允许 `http://127.0.0.1:<port>`、`http://localhost:<port>`，dev 加 Vite 源）；无 Origin 的本地 CLI/测试放行。只监听 loopback。
- 服务端校验，不依赖前端隐藏按钮。

### 6.1 端点总表

| Method | Path | 用途 | M1 状态 |
|---|---|---|---|
| GET | `/api/health` | 进程、DB、repo 三文件、数据目录 | ✅ |
| GET | `/api/capabilities` | 能力/占位状态、可用 matcher | ✅ |
| GET | `/api/settings` | 读取署名、路径 | ✅ |
| PATCH | `/api/settings` | 改署名（`actorName`） | ✅ |
| GET | `/api/versions?query=&limit=` | 清单查询/相近版本；必要时刷新 | ✅ |
| POST | `/api/manifest/refresh` | 强制刷新清单 | ✅ |
| GET | `/api/versions/:id` | 精确版本详情 + 本地缓存状态 | ✅ |
| POST | `/api/runs` | 按精确版本创建/复用 run | ✅ |
| GET | `/api/runs` | 最近 run 列表 | ✅ |
| GET | `/api/runs/:id` | run 详情 + 五类统计 + 层快照 + 基线 | ✅ |
| POST | `/api/runs/:id/fetch` | 抓取（有缓存则复用）+ diff，异步 job | ✅ |
| POST | `/api/runs/:id/diff` | 只用缓存重算 diff（重读三层） | ✅ |
| GET | `/api/runs/:id/entries` | 只读队列：筛选/分页 | ✅ |
| GET | `/api/runs/:id/entries/:key` | 单条详情 | ✅ |
| GET | `/api/baselines` | 已归档基线 | ✅ |
| POST | `/api/baselines` | 抓取并显式归档基线（异步） | ✅ |
| DELETE | `/api/baselines/:versionId` | 删除基线 | ✅ |
| GET | `/api/jobs/:id` | 任务快照 | ✅ |
| GET | `/api/jobs/:id/events` | SSE 进度 | ✅ |
| GET | `/api/glossary` | 术语列表（status/q/分页） | ✅ |
| POST | `/api/glossary` | 新建（强制 draft） | ✅ |
| GET | `/api/glossary/:id` | 详情 + 别名 + 修订摘要 | ✅ |
| PATCH | `/api/glossary/:id` | 更新（乐观锁 revision） | ✅ |
| POST | `/api/glossary/:id/approve` | 批准 | ✅ |
| POST | `/api/glossary/:id/deprecate` | 弃用 | ✅ |
| DELETE | `/api/glossary/:id` | 删除 draft/deprecated | ✅ |
| GET | `/api/glossary/:id/revisions` | 修订史 | ✅ |
| GET | `/api/glossary/export` | 下载 `glossary.json` 当前快照 | ✅ |
| POST | `/api/term-match/preview` | 对任意文本试匹配（含 draft 可选） | ✅ |
| POST | `/api/runs/:id/generate` | LLM 生成 | 501 stub |
| POST | `/api/runs/:id/writeback/preview` | 写回预演 | 501 stub |
| POST | `/api/runs/:id/writeback/apply` | 写回 | 501 stub |
| POST | `/api/runs/:id/writeback/rollback` | 撤回写回 | 501 stub |
| POST | `/api/runs/:id/build` | 构建资源包 | 501 stub |

### 6.2 关键请求/响应示例

**创建 run**

```http
POST /api/runs
Content-Type: application/json

{ "versionId": "26.4-rc-1" }
```

`201`（若同版本已有 run，返回 `200` 与同一个 run，`created:false`）：

```json
{
  "created": true,
  "run": {
    "id": "c1b2…",
    "versionId": "26.4-rc-1",
    "status": "created",
    "baseline": null,
    "stats": null,
    "createdAt": "2026-12-06T08:00:00.000Z"
  }
}
```

**抓取**

```http
POST /api/runs/c1b2…/fetch
```

`202`：

```json
{ "jobId": "8f3a…" }
```

**run 详情（无基线，26.4-rc-1 的预期）**

```json
{
  "id": "c1b2…",
  "version": {
    "id": "26.4-rc-1",
    "type": "snapshot",
    "releaseTime": "2026-12-03T12:29:10.000Z"
  },
  "status": "diffed",
  "baseline": null,
  "stats": {
    "categories": {
      "new": 250,
      "en_only": 2,
      "changed_zh": null,
      "changed_en": null,
      "removed": null,
      "unchanged": null
    },
    "unknownCategories": ["changed_zh", "changed_en", "removed"],
    "baselineMissing": true,
    "extras": { "publishedOnlyKeys": 99 }
  },
  "layers": [
    {
      "layer": "main",
      "path": "modules/meme_resourcepack/assets/minecraft/lang/zh_meme.json",
      "sha1": "…",
      "entryCount": 8654
    },
    {
      "layer": "sfw",
      "path": "modules/lang_sfw/add.json",
      "sha1": "…",
      "entryCount": 221
    },
    {
      "layer": "sfc",
      "path": "modules/lang_sfc/add.json",
      "sha1": "…",
      "entryCount": 878
    }
  ],
  "glossary": { "revision": 3, "approvedHash": "sha256:…" },
  "createdAt": "…",
  "fetchedAt": "…",
  "diffedAt": "…"
}
```

**只读队列**

```http
GET /api/runs/c1b2…/entries?category=new&term=hit&q=packed&page=1&pageSize=50
```

```json
{
  "total": 5,
  "page": 1,
  "pageSize": 50,
  "counts": {
    "byCategory": { "new": 250, "en_only": 2 },
    "byTermStatus": {
      "none": 247,
      "hit_untranslated": 5,
      "ok": 0,
      "violation": 0
    }
  },
  "items": [
    {
      "key": "block.minecraft.packed_ice_bricks",
      "category": "new",
      "queued": true,
      "en": "Packed Ice Bricks",
      "zh": "浮冰砖",
      "baselineEn": null,
      "baselineZh": null,
      "values": { "main": null, "sfw": null, "sfc": null },
      "flags": ["baseline_missing"],
      "term": {
        "status": "hit_untranslated",
        "hits": [
          {
            "glossaryId": "g1…",
            "en": "Packed Ice",
            "matchedText": "Packed Ice",
            "source": "en",
            "start": 0,
            "end": 10,
            "severity": "error",
            "expected": {
              "main": "商 品 冰",
              "sfw": "商 品 冰",
              "sfc": "商 品 冰"
            },
            "checks": {
              "main": "no_value",
              "sfw": "no_value",
              "sfc": "no_value"
            }
          }
        ]
      }
    }
  ]
}
```

**新建术语**

```http
POST /api/glossary
Content-Type: application/json

{
  "en": "Packed Ice",
  "aliases": ["Packed Ice Block"],
  "zhCn": "浮冰",
  "zhMeme": "商 品 冰",
  "sfw": null,
  "sfc": null,
  "notes": "复合词写作“商 品 冰砖”",
  "severity": "error",
  "matchMode": "exact"
}
```

`201`（`status` 必然是 `draft`）：

```json
{
  "entry": {
    "id": "g1…",
    "en": "Packed Ice",
    "aliases": ["Packed Ice Block"],
    "zhCn": "浮冰",
    "zhMeme": "商 品 冰",
    "sfw": null,
    "sfc": null,
    "notes": "复合词写作“商 品 冰砖”",
    "severity": "error",
    "status": "draft",
    "matchMode": "exact",
    "revision": 1,
    "createdAt": "…",
    "updatedAt": "…",
    "approvedAt": null,
    "approvedBy": null
  },
  "glossary": { "revision": 1, "approvedHash": "sha256:…" }
}
```

**批准**

```http
POST /api/glossary/g1…/approve
{ "expectedRevision": 1, "note": "26.4 验收术语" }
```

`200` 返回 `entry.status = "approved"`、`glossary` 新 revision/hash。若已批准则幂等返回 200；`expectedRevision` 不匹配返回 409 `REVISION_CONFLICT`，`details.currentRevision` 给出当前值。

**SSE**

```http
GET /api/jobs/8f3a…/events
Accept: text/event-stream
```

```text
event: snapshot
data: {"id":"8f3a…","status":"running","phase":"client_jar","progress":0.32,"message":"下载 client.jar 13.6/42.6 MB"}

event: progress
data: {"phase":"zh_cn","progress":0.78,"message":"下载 zh_cn.json 572 KB"}

event: done
data: {"status":"succeeded","result":{"runId":"c1b2…","stats":{...}}}
```

- 连接即推 `snapshot`；之后 `progress` / `log` / `done` / `error`；15 秒心跳注释行。
- 任务已结束则推 `snapshot` + `done` 后关闭。

### 6.3 错误码

| HTTP | code | 说明 |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Zod/参数错误，`details.issues` |
| 404 | `VERSION_NOT_FOUND` | 精确 ID 不存在，`details.suggestions` |
| 404 | `RUN_NOT_FOUND` / `GLOSSARY_NOT_FOUND` / `JOB_NOT_FOUND` | 资源不存在 |
| 409 | `RUN_BUSY` | 同一 run 已有 queued/running job，`details.jobId` |
| 409 | `REVISION_CONFLICT` | 术语乐观锁冲突 |
| 409 | `GLOSSARY_CONFLICT` | en/alias 与现有 active 术语冲突 |
| 409 | `APPROVED_MUST_DEPRECATE` | 试图删除 approved 术语 |
| 409 | `REPO_FILES_MISSING` | 三个已发布语言文件缺失 |
| 409 | `ARTIFACTS_MISSING` | 请求重算 diff，但本地没有完整的 en_us/zh_cn 缓存 |
| 422 | `UNKNOWN_MATCH_MODE` | 未注册的 matcher |
| 501 | `NOT_IMPLEMENTED` | LLM/写回/构建 stub，`details.capability/plannedIn` |
| 502 | `UPSTREAM_ERROR` | Mojang 网络/格式失败，`details.phase` |
| 500 | `INTERNAL_ERROR` | 未预期错误（日志留栈，响应不泄露路径以外的敏感信息） |

---

## 7. TypeScript 接口草案

### 7.1 共享领域类型（`src/shared/domain.ts`）

```ts
export const CATEGORIES = ['new', 'changed_zh', 'changed_en', 'removed', 'en_only'] as const;
export type Category = (typeof CATEGORIES)[number];

export type Severity = 'error' | 'warn' | 'info';
export type GlossaryStatus = 'draft' | 'approved' | 'deprecated';
export type TermStatus = 'none' | 'hit_untranslated' | 'ok' | 'violation';
export type Layer = 'main' | 'sfw' | 'sfc';
export type RunStatus =
  | 'created'
  | 'fetching'
  | 'fetched'
  | 'diffing'
  | 'diffed'
  | 'failed';

export interface CategoryStats {
  new: number;
  en_only: number;
  changed_zh: number | null;
  changed_en: number | null;
  removed: number | null;
  unchanged: number | null;
}

export interface RunStats {
  categories: CategoryStats;
  unknownCategories: Category[];
  baselineMissing: boolean;
  extras: { publishedOnlyKeys: number };
}

export interface TermHit {
  glossaryId: string;
  en: string;
  matchedText: string;
  source: 'en' | 'alias';
  start: number;
  end: number;
  severity: Severity;
  expected: Record<Layer, string>;
  checks: Record<Layer, 'ok' | 'violation' | 'no_value'>;
}

export interface QueueItem {
  key: string;
  category: Category;
  queued: boolean;
  en: string | null;
  zh: string | null;
  baselineEn: string | null;
  baselineZh: string | null;
  values: { main: string | null; sfw: string | null; sfc: string | null };
  flags: string[];
  term: { status: TermStatus; hits: TermHit[] };
}

export interface GlossaryEntryDto {
  id: string;
  en: string;
  aliases: string[];
  zhCn: string | null;
  zhMeme: string;
  sfw: string | null;
  sfc: string | null;
  notes: string | null;
  severity: Severity;
  status: GlossaryStatus;
  matchMode: string;
  revision: number;
  createdAt: string;
  createdBy: string | null;
  updatedAt: string;
  updatedBy: string | null;
  approvedAt: string | null;
  approvedBy: string | null;
}
```

### 7.2 匹配器扩展点（`src/server/domain/glossary/matcher.ts`）

```ts
export interface MatchSpan {
  start: number;
  end: number;
}

export interface TermMatcher {
  readonly id: string; // v1: 'exact'
  match(text: string, phrase: string): MatchSpan[];
}

export interface TermPhrase {
  glossaryId: string;
  phrase: string;
  source: 'en' | 'alias';
  matchMode: string;
  severity: Severity;
  zhMeme: string;
  sfw: string | null;
  sfc: string | null;
}

export class MatcherRegistry {
  register(matcher: TermMatcher): void;
  matchAll(text: string, phrases: TermPhrase[]): TermHit[];
}
```

未来扩展只新增 `TermMatcher` 实现并 `register`；术语表的 `match_mode` 已经是字符串，不需要迁移。

### 7.3 预留接口（只有契约，没有实现）

```ts
// src/server/integrations/llm/provider.ts
export interface LlmBatchInput {
  runId: string;
  batchId: string;
  model: string;
  promptVersion: string;
  glossaryHash: string;
  entries: Array<{ key: string; en: string; zh: string | null; main: string | null }>;
  approvedTerms: GlossaryEntryDto[];
}

export interface LlmSuggestion {
  key: string;
  verdict: 'KEEP' | 'MODIFY' | 'REVIEW' | 'SKIP';
  value: string | null;
  evidenceKeys: string[];
  confidence: number | null;
  risks: string[];
}

export interface LlmBatchResult {
  model: string;
  promptVersion: string;
  usage: { inputTokens: number; outputTokens: number; usd: number | null };
  suggestions: LlmSuggestion[];
}

export interface LlmProvider {
  readonly id: string;
  estimate(input: LlmBatchInput): Promise<{ usd: number | null; inputTokens: number }>;
  generate(input: LlmBatchInput, signal: AbortSignal): Promise<LlmBatchResult>;
}

// src/server/integrations/writeback/service.ts
export interface WritebackPreview {
  runId: string;
  main: { added: number; changed: number; kept: number; removed: number };
  sfw: { added: number; changed: number; kept: number };
  sfc: { added: number; changed: number; kept: number };
  termViolations: number;
  idempotent: boolean;
  blockers: Array<{ code: string; message: string; key?: string }>;
}

export interface WritebackService {
  preview(runId: string): Promise<WritebackPreview>;
  apply(runId: string, options: { actor: string; confirm: true }): Promise<{ applyId: string }>;
  rollback(applyId: string): Promise<void>;
}

// src/server/integrations/build/service.ts
export interface BuildTarget {
  id: string;
  label: string;
  description: string;
}

export interface BuildService {
  listTargets(): Promise<BuildTarget[]>;
  build(targetId: string): Promise<{ outputPath: string; log: string }>;
}
```

`stubs.ts` 路由唯一实现：

```json
{
  "error": {
    "code": "NOT_IMPLEMENTED",
    "message": "LLM 生成属于下一里程碑",
    "details": { "capability": "llm", "plannedIn": "milestone-2" }
  }
}
```

---

## 8. 前端页面（M1）

### 8.1 总览 `/`

- 版本输入（精确 ID；输入时查 `/api/versions?query=` 给建议；**不提供“最新版”按钮**）。
- 当前 run 状态、进度条（SSE）、当前阶段、失败原因与重试。
- 五类统计卡片：`new`、`en_only` 数字；`changed_zh`/`changed_en`/`removed` 无基线时显示“未知（未归档基线）”，不显示 0。
- 基线面板：当前使用的基线/“无基线”，归档入口（输入版本 → 确认 → 异步抓取归档）。
- 层信息：三个文件路径、条目数、sha1 短值、读取时间。
- 入口按钮：进入只读评审队列、术语表。
- Packed Ice 场景提示：不做特殊逻辑，只在文档/README 里写验收步骤。

### 8.2 评审 `/runs/:runId/review`

- 顶部只读横幅：“裁决、批量接受、搜索替换将在下一里程碑开放”。
- 筛选：类别、术语状态、关键词、分页。
- 表格列：key、类别、英文、官方中文、主文件、sfw、sfc、术语徽标。
- 行点击右侧抽屉：完整值、基线值（或“不清楚”）、flags 中文解释、术语命中详情（命中词/来源/期望译法/逐层检查）。
- 无写按钮；`term_status=violation` 显示红色徽标。

### 8.3 术语 `/glossary`

- 列表：状态筛选（默认 active：draft+approved）、关键词、修订号、批准信息、别名数。
- 新建/编辑表单：en、aliases（每行一个）、zh_cn、zh_meme、sfw、sfc、notes、severity、match_mode。
- 批准：确认对话框，显示“将作为硬约束参与术语匹配”，提交 `expectedRevision`。
- 弃用/删除：按状态显示；approved 删除按钮禁用并提示先弃用。
- 修订史抽屉：动作、时间、经手人、before/after 摘要。
- 右侧“试匹配”小工具：输入文本 → `/api/term-match/preview` 显示命中。
- 顶部显示 `revision` / `approvedHash`，提示术语变更会让本轮命中失效（队列下次打开自动重算）。

### 8.4 设置 `/settings`

- 署名 `actorName`（写入 created_by/approved_by/audit）。
- 只读路径：repo root、data dir、DB 路径、glossary.json 路径。
- 能力状态：LLM/写回/构建/校验 = “下一里程碑”，不可点击。
- 版本/里程碑信息。

---

## 9. 测试与验收

### 9.1 自动化测试

| 文件 | 覆盖 |
|---|---|
| `diff.test.ts` | 无基线时 `null`；有基线时五类；优先级；`removed` 不排队；`en_only`；`publishedOnlyKeys` |
| `matcher.test.ts` | 大小写、词边界（`Ice` 不命中 `Nice`）、多词、别名、span、重叠排序 |
| `glossary.test.ts` | 创建强制 draft；批准；编辑 approved 改 hash；编辑 draft 不改 hash；revision 冲突；别名冲突；删除规则；修订史；`glossary.json` 导出/首启导入 |
| `queue.test.ts` | 术语 hash 变化后惰性重算；筛选/分页；只读（无写路由） |
| `fetch.test.ts` | 假 HTTP + 小 zip：sha1 校验、只解压 `en_us.json`、asset index 取 `zh_cn`、失败阶段、缓存复用 |
| `api.test.ts` | Fastify inject：精确版本、相近版本、run 创建/复用、501 stubs、错误结构、Origin 校验 |

### 9.2 手动验收（26.4-rc-1）

```bash
cd tools/lang_update
pnpm install
pnpm dev
# 浏览器打开 http://127.0.0.1:51730

# 1. 输入 26.4-rc-1 → 抓取
#    预期：状态 diffed；层计数 8654 / 221 / 878
#    预期统计：new=250，en_only=2，changed_zh/changed_en/removed=未知
#    预期提示：99 个主文件历史兼容键不在官方清单

# 2. 术语表新建 Packed Ice → 商 品 冰，severity=error，批准
#    回到评审队列，筛选 term=hit
#    预期：5 条命中（chiseled_packed_ice 与 4 个 packed_ice_brick_*）

# 3. 输入不存在的 26.4-rc-2
#    预期：404 + suggestions，绝不回退到 latest

# 4. 停止进程后重启
#    预期：run、术语、命中都在；SSE 无残留 running job

# 5. 构建形态
pnpm build && pnpm start
#    单进程 127.0.0.1:45170 同时提供 API 与 SPA
```

可选（验证 `changed_*`）：显式归档 `26.4-pre-3` 为基线，再对 26.4-rc-1 点“重新计算差异”，`changed_zh/changed_en/removed` 应从 `null` 变成具体数字。**默认演示不做这一步**，以符合“没有基线就老实显示不清楚”。

### 9.3 M1 完成定义

- 独立 `pnpm-lock.yaml` 存在，根锁文件与根配置未变。
- `pnpm dev` / `pnpm build && pnpm start` 均可运行。
- 26.4-rc-1 抓取成功，五类统计与上述预期一致。
- 术语 CRUD/批准/弃用/删除、修订史、`glossary.json` 快照可用。
- 只读队列可筛选/分页；Packed Ice 5 条命中可见。
- LLM/写回/构建路由返回 501，前端标注“下一里程碑”。
- `pnpm test` 全绿；`pnpm typecheck` 通过。

---

## 10. M1 明确不做

- 裁决写入、批量接受、搜索/替换、翻旧账、存为术语（只读队列之外）。
- 确定性校验（占位符/`§`/换行/长度/术语模板）的完整实现与 ERROR 阻断；M1 只做术语命中/合规展示。
- LLM 调用、成本、缓存、离线降级。
- 写回主文件/覆盖层、审计、构建。
- 术语候选算法、导入旧的三份人工产物。
- 历史全量清理、多人协作、Electron、启动游戏。

---

## 11. 待确认的默认决策

以下按“默认采用”写进草案；若你不同意，请在开工前指出：

1. **包根目录**：`tools/lang_update/` 直接作为独立包（文档保留在 `docs/`），而不是再套一层 `workbench/`。
2. **基线**：M1 包含“显式归档基线”能力；26.4-rc-1 默认无基线、三类显示未知。这样五类逻辑可测，又不违反“不拿旧版本冒充历史”。
3. **术语共享**：M1 包含 `glossary.json` 自动导出 + 空库首启导入；`data/workbench.sqlite` 仍是被忽略的运行态。
4. **队列范围**：默认队列 = `new` + `en_only` +（有基线时的 `changed_zh`/`changed_en`）；`removed` 入表但不入队列；2 条空文本 `en_only` 保留并标注。
5. **技术栈**：React + Vite + Fastify + `node:sqlite`；Node 引擎 `>=22.5`（本机 22.22.1 可用）。若你更希望 `better-sqlite3` 或别的框架，请在确认时说明。

确认后按以下顺序实现：

1. 独立包脚手架、配置、DB 迁移、健康检查；
2. 术语表（服务 + API + UI + `glossary.json`）；
3. manifest / 抓取 / 缓存 / 基线；
4. 五类 diff + 只读队列（API + UI）；
5. 测试、26.4-rc-1 实跑、`pnpm build && pnpm start` 验收；
6. stub 路由与 README 收尾。
