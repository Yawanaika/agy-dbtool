# agy-dbtool · Antigravity (AGY) 安全多数据库 MCP 插件与交互式控制台

[English](README.md) | 中文

[![npm version](https://img.shields.io/npm/v/agy-dbtool.svg)](https://www.npmjs.com/package/agy-dbtool)
[![npm downloads](https://img.shields.io/npm/dm/agy-dbtool.svg)](https://www.npmjs.com/package/agy-dbtool)
[![CI](https://github.com/Yawanaika/agy-dbtool/actions/workflows/ci.yml/badge.svg)](https://github.com/Yawanaika/agy-dbtool/actions/workflows/ci.yml)
[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-blue.svg)](LICENSE)
[![Node.js >= 22.5](https://img.shields.io/badge/node-%3E%3D22.5.0-brightgreen.svg)](https://nodejs.org)
[![MCP App SEP-1865](https://img.shields.io/badge/MCP%20App-SEP--1865-0ea5e9.svg)](https://github.com/modelcontextprotocol/ext-apps)
[![M8ven_Score](https://m8ven.ai/badge/mcp/yawanaika/agy-dbtool)](https://m8ven.ai/mcp/yawanaika/agy-dbtool?s=readme)

专用于 **Google Antigravity (AGY)** 的安全多数据库插件、MCP 服务端与原生 **SEP-1865 MCP App** 可视化控制台 —— 支持 **MySQL、PostgreSQL、SQLite、Redis 与 MongoDB**，提供项目级 `ro`/`rw` 授权、SHA-256 一次性危险操作确认、全量审计日志、Navicat 式多页签数据浏览、CodeMirror 6 SQL 控制台与跨库数据传输（零本地 HTTP 端口）。

---

## 控制台预览

**Navicat 式多页签数据浏览与树形导航** — 统一浏览 MySQL、PostgreSQL、SQLite、Redis 与 MongoDB，支持可视化筛选与一键 `@` 上下文注入：

![AGY DB Tool — 多页签数据浏览](https://raw.githubusercontent.com/Yawanaika/agy-dbtool/main/docs/images/screenshot-browse.png)

**CodeMirror 6 SQL 控制台** — 按方言自动高亮、表/列元数据补全、粘性事务控制与结果排序/导出：

![AGY DB Tool — CodeMirror 6 SQL 控制台](https://raw.githubusercontent.com/Yawanaika/agy-dbtool/main/docs/images/screenshot-console.png)

---

## 支持的数据库（核心 5 种）

| 类别 | 数据库 | 驱动 | 说明 |
| :--- | :--- | :--- | :--- |
| 关系型 | **MySQL** | `mysql2` | 完整查询、结构浏览、筛选、事务、传输 |
| 关系型 | **PostgreSQL** | `pg` | 支持多 Schema、结构浏览、筛选、事务、传输 |
| 关系型 | **SQLite** | Node 内置 `node:sqlite` | 免原生编译开箱即用（同时兼容 `better-sqlite3` 回退） |
| NoSQL | **Redis** | `redis` (v5) | 键空间浏览、命令执行、通过 `__redis_keys` envelope 参与传输 |
| NoSQL | **MongoDB** | `mongodb` | 原生 ESM 直连、集合浏览、聚合与 CRUD、跨库传输 |

方言差异统一收敛在适配器内部，对上层暴露一致的 `?` 参数占位符与标准结果结构。

---

## 快速安装

### 方式一：一键安装为 Antigravity 插件（推荐）

要求 Node.js `>= 22.5.0`。运行以下命令即可自动部署完整 AGY 插件包（包含 `plugin.json`、`mcp_config.json`、`rules/AGENTS.md`、`skills/db-admin`、MCP 服务端与单文件 MCP App UI）至 `~/.gemini/config/plugins/agy-dbtool`：

```bash
npx -y agy-dbtool install
```

安装完成后，在 Antigravity 的 **Customizations / Plugins** 页面即可看到 **AGY DB Tool**（自动生效或刷新 MCP Servers 后启用）。

常用 CLI 命令：

```bash
npx -y agy-dbtool status      # 查看安装状态与数据目录
npx -y agy-dbtool uninstall   # 卸载插件（自动保留用户连接与审计数据）
```

### 方式二：作为独立 MCP Server 使用

如果你只需要在支持 MCP / MCP App（SEP-1865）的宿主中单独挂载服务端，可直接配置：

```json
{
  "mcpServers": {
    "agy-dbtool": {
      "command": "npx",
      "args": ["-y", "agy-dbtool", "serve"]
    }
  }
}
```

可通过 `--data-dir=/path/to/data` 或环境变量 `AGY_DBTOOL_DATA_DIR` 指定数据持久化目录。

### 方式三：从源码开发安装

```bash
git clone https://github.com/Yawanaika/agy-dbtool.git
cd agy-dbtool
npm install
npm run build
node bin/cli.mjs install --link
```

---

## 核心特性

### 1. 原生 MCP 服务端（`agy-dbtool_dbtool`）

对模型暴露 **3 个读写分离的原生工具**，内置 Zod 严格入参校验、完整 MCP 工具注解（`readOnlyHint` / `destructiveHint`）与 64 KiB UTF-8 安全输出预算控制：

| 工具 | 注解 | 作用 |
| :--- | :--- | :--- |
| `db_query` | `readOnlyHint: true`, `destructiveHint: false` | 只读操作：`list_connections` / `schema` / `preview` / `query`（默认上限 500 行） |
| `db_execute` | `readOnlyHint: false`, `destructiveHint: true` | 写操作与沙箱脚本（需 `rw` 授权）：`execute` / `run_script` |
| `open_db_console` | `readOnlyHint: true`, `destructiveHint: false` | 打开交互式 DB Tool 面板，提供 `aux_pane`（侧边栏）与 `global`（左侧导航全局页）双入口 |

另外内置 6 个 App 专用工具（`_meta.ui.visibility: ["app"]`：`app_state`、`app_connections`、`app_grants`、`app_browse`、`app_console`、`app_transfer`），供内置 MCP App 通过标准 MCP 通道直接调用，**无需开放本地 HTTP 端口**，零 CORS/CSRF 暴露面。

### 2. 原生 MCP App 可视化控制台（SEP-1865）

单文件内置 UI，自动跟随 Antigravity 亮/暗主题与宿主 CSS 变量，支持中英双语切换，控制台标签与历史由服务端持久落盘：

- **连接管理**：按数据库类型分组卡片、表单/URL 双模式编辑、单连接与一键连通性测试、`scrypt` + AES-256-GCM 加密导出与导入。
- **项目授权（`ro` / `rw`）**：按工作区路径精细授权，并支持可选全局通配符 `*` 回退（显式项目配置优先覆盖 `*`）；权限变更或降级实时作废旧连接与活动事务。
- **数据浏览**：
  - 树形展开（连接 → 库 → Schema → 表/视图）与跨库表名搜索。
  - Navicat 式**多页签**浏览：每个页签独立保存筛选条件、分页与数据，切换不丢状态。
  - 20 种操作符的 AND/OR 筛选构建器（支持取反、区间、列表、空值判断），全部参数化绑定。
  - 单元格详情栏支持多行完整展开与一键复制；通过 MCP App `updateModelContext` 支持多条叠加的 `@database` / `@db` / `@col` / `@row` 上下文胶囊注入。
- **SQL 控制台**：
  - CodeMirror 6 多标签编辑器，支持暗/亮主题自适应高亮、当前库表元数据补全、`Compartment` 无损重配与 `sql-formatter` 一键格式化。
  - 查询报错与慢查询支持一键 **发送给 AI 诊断**（基于 MCP App `sendMessage`）。
  - 结果三态排序、分页、CSV / JSON 导出与历史回填。
  - `rw` 授权下支持粘性连接事务（`BEGIN` / `COMMIT` / `ROLLBACK`，关闭页签自动回滚、空闲 5 分钟自动回滚并记入审计）。
  - 支持直接运行受控沙箱脚本（`run_script`）。
- **跨库数据传输**：
  - 支持 5 种数据库间表级迁移，提供 `insert` / `ignore` / `replace` / `truncate` 四种写入模式。
  - 统一中间类型模型、目标表自动建表（DDL 生成）、外键依赖拓扑排序（Tarjan SCC + Kahn）。
  - Redis 通过固定 `__redis_keys` envelope 表降级参与导入导出。
  - 实时进度轮询、任务取消与按项目隔离的传输历史/日志。
- **全量审计**：每次操作（含只读查询、写入、待确认与拒绝）均追加写入 `audit.jsonl`，面板支持按结果/危险级别实时筛选。

### 3. 纵深安全模型（基于 `agy-plugin-kit` 共享底座）

- **AES-256-GCM 静态加密凭据库**：`secrets.json` 经 `FileSecretVault` 做 AES-256-GCM 加密落盘（`0600` `.master.key` 或 `AGY_DBTOOL_MASTER_KEY` 环境变量覆盖，并透明兼容迁移旧版明文文件）；`grants.json`、`transfer-config.json`、`ui-state.json` 均以 `0600` 权限原子落盘，密码与敏感连接串永不返回给模型或前端 UI。
- **项目级与祖先目录隔离**：未授权工作区默认拒绝访问，支持最深祖先目录匹配、精确项目覆盖与可选全局 `*` 回退；MCP Roots 收敛防止跨工作区越权伪造。
- **词法级 SQL 守卫与一次性危险确认**：内置轻量 SQL 词法分析器，准确区分单/双引号与 PostgreSQL `$tag$...$tag$` 美元引号并保留 MySQL 条件注释（`/*!...*/`）正文，杜绝字面量误报，同时拦截全类型顶层多语句、`ro` 连接的 `SET`/`USE` 提权、SQLite `PRAGMA name(val)` / `PRAGMA name = val`、无 `WHERE` 的 `DELETE`/`UPDATE` 及危险内置函数（`pg_read_file`、`lo_import`、`load_extension`、`COPY ... PROGRAM`）。高危操作强制返回 `NEEDS_CONFIRMATION` 与常时间比对 SHA-256 作用域绑定 `challengeId`（5 分钟有效、用后即废）。
- **加固脚本沙箱**：`run_script` 运行在独立子进程 + Node `--permission`/`--experimental-permission`（禁文件系统）+ `--max-old-space-size=256` + 零原型 `node:vm`（禁 wasm、沙箱内冻结代理防原型链逃逸）中，绑定独立会话连接并在 60 秒 `SIGKILL` 超时时立即断开连接。
- **自动脱敏轮转审计**：`audit.jsonl`（`0600` 权限、10 MiB 自动轮转）写入前自动脱敏密码/Token/连接串，并支持按项目倒序过滤尾读。

---

## 插件目录结构

```text
agy-dbtool/
├── plugin.json             # Antigravity 插件清单
├── mcp_config.json         # MCP 服务端启动配置（使用 ${PLUGIN_ROOT} / ${PLUGIN_DATA}）
├── assets/logo.svg         # 插件图标
├── rules/AGENTS.md         # Antigravity 行为规范（自动注入代理上下文）
├── skills/db-admin/        # 数据库管理 Skill（db-admin）
├── bin/cli.mjs             # CLI 入口（install / uninstall / status / serve）
├── src/
│   ├── adapters/           # MySQL / PostgreSQL / SQLite / Redis / MongoDB 适配器与传输实现
│   ├── app/                # React + CodeMirror 6 单文件 MCP App UI
│   ├── guard/              # 语句风险分级与一次性确认挑战
│   ├── mcp/                # 原生 MCP 服务端（stdio）
│   ├── script/             # run_script 隔离沙箱执行器
│   ├── store/              # 0600 持久化存储、加密导入导出、审计与状态管理
│   ├── manager.ts          # 核心服务编排与工具路由
│   └── transfer.ts         # 跨库数据传输引擎
└── tests/                  # Vitest 核心与 MCP 契约测试
```

---

## 数据目录

Antigravity 运行时默认将数据保存在 `${PLUGIN_DATA}`（通常为 `~/.gemini/antigravity/plugin_data/agy-dbtool`），也可通过 `--data-dir` 或 `AGY_DBTOOL_DATA_DIR` 覆盖：

- `connections.json` — 脱敏连接元数据
- `secrets.json` (`0600`) — AES-256-GCM 静态加密的密码与完整连接串（由 `.master.key` 或 `AGY_DBTOOL_MASTER_KEY` 保护）
- `grants.json` (`0600`) — 项目级、祖先目录与全局 `ro`/`rw` 授权
- `transfer-config.json` (`0600`) — 项目级数据传输配置
- `ui-state.json` (`0600`) — 控制台多标签、历史与语言偏好
- `audit.jsonl` (`0600`) — 自动脱敏、10 MiB 轮转的全量操作审计日志
- `transfer-log.jsonl` — 数据传输过程与历史日志

---

## 本地开发与验证

```bash
npm install
npm run typecheck   # 校验服务端与前端双 tsconfig
npm run build       # 构建 dist/mcp/server.js、dist/script/worker.cjs 与 dist/app/index.html
npm test            # 运行 Vitest 自动化测试
```

---

## 相关 AGY 插件

- **[agy-sshtool](https://github.com/Yawanaika/agy-sshtool)** — 专用于 Antigravity (AGY) 的原生 SSH & SFTP MCP 服务端与纯 MCP 通道 `xterm.js` 终端、端口转发隧道、集群运维控制台。

---

## 致谢与协议

- 架构与交互灵感参考自开源项目 [dsh-db-tool](https://github.com/mengqi1436/dsh-db-tool)，并面向 Antigravity 原生插件体系与 SEP-1865 MCP App 协议进行了全面重构。
- 本项目基于 [MIT + No Capture License (MITNC-1.1)](LICENSE)（`SPDX: LicenseRef-MITNC-1.1`）发布。
