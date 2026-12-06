# 真实电商项目只读扫描与图重建验收（T-108 / SCAN-06）

- 任务：T-108（M13 / SCAN-06）
- 日期：2026-11-23
- 执行者：单一子代理（只读验收，未调用任何 pm-mcp 工具）
- 对象：`D:/电商表格工具`（只读）
- 机器可读证据：`docs/evidence/scan-ecommerce-project.json`
- 结论：**真实项目只读验收通过（pass_with_gaps）**；`brief`/`explore` 在同配置临时副本上可用，图含真实源码文件（files 1171 / symbols 17231），PM 计数来源正确（仓库根 `.pm`），排除目录不进指纹，耗时与超时如实。
- 接管入口结论：**入口 = 仓库根 `D:/电商表格工具`（Git 根 = PM 根）；不自动接管。**

---

## 1. 结论

| 验收项 | 结果 | 说明 |
|---|---|---|
| 图 files/symbols > 0 | 通过 | 同配置 temp 副本：files 1171、symbols 17231、edges 5997、calls 22431（status=ok，cache=miss，build 2439ms） |
| explore 可用 | 通过（副本） | `explore("crawler")` 命中 32、返回 20、status=ok、cache=hit、freshness=fresh、877ms |
| PM 计数正确 | 通过（来源正确） | 来源为仓库根 `.pm/tasks.json`（seq 338 / total 338）；`server/.pm` 无 `tasks.json`，不可能是来源 |
| 排除目录不进指纹 | 通过 | 1352 条指纹路径中命中排除谓词泄漏 **0** 条；`server/data/**`、模型权重、profile、logs、exports、node_modules、scheduler-tool 全部排除 |
| 耗时与超时如实 | 通过 | 50s 预算实测 1067ms（未超时）；1ms 预算实测 1~3ms 即 `timeout`+`partial`+`stale`，未用 `files=0` 冒充 ok |
| 真实项目零写入 | 通过 | 无 `.ano/`、未创建/修改/删除项目内任何文件、未删链接、未 takeover、未改配置 |

**部分未达成（逐项）**

1. **真实项目内未实际执行 `brief`/`explore`/`rebuildGraph`**：`GraphStore.open` 无条件 `mkdir <root>/.ano/cache`（`src/structure/store.ts:212`），`Ledger.open` 写 `<root>/.ano/ledger`；在真实项目执行即写入项目内 `.ano/`，与本次只读边界冲突。改用**同配置临时副本**（相同 `scan_ignore`、相同排除谓词、真实源码文件）验证可用性。
2. **文档 `333/51` 与实测不符**：实测 338 任务 / 54 活跃（更早一次 338/56）。计数来源正确，差异为文档快照过期 + 项目并发漂移（详见 §4.2）。

**接管入口结论**：真实入口是仓库根 `D:/电商表格工具`（Git 根 = PM 根，`.pm` 在此）。从 `server/` 等源码根进入也会被解析到同一 `pmRoot`（Git 根），并把 `server/.pm` 记入 `ignoredPmRoots`，不会把源码根当 PM 根。是否接管仍是具名人工动作，本任务不自动接管。

---

## 2. 只读观测事实表

| 事实 | 观测（2026-11-23，只读） |
|---|---|
| 仓库根 `package.json` | **不存在** |
| 含 `package.json` 的嵌套目录 | `client`、`scheduler-tool`、`server`、`workbench`（均 depth 1） |
| Git 根 | `D:/电商表格工具`（`git rev-parse --show-toplevel`） |
| 分支 | `chore/knowledge-batch20-20261119` |
| 仓库根 `.pm` | 有 `project.json` + `tasks.json`；`scan_ignore` 共 **48** 条 |
| `server/.pm` | 仅 `.gitignore` + `.runtime/`，**无 `tasks.json`** |
| 项目规模 | 三源根实测指纹 1352 文件 / 81,371,547 字节（受支持扩展名 1197 文件） |
| 模型权重 | `server/data/llm-local/**` 下 33 个模型文件，合计 **7.83 GiB**（safetensors 5375.7 MiB×7、pt 1152.6 MiB×18、gguf 1489.0 MiB×1、pth 0.1 MiB×7）；最大单文件 `base-2b/model-00000-of-00001.safetensors` = **4800.4 MiB / 5,033,557,096 字节**，`lstat` 显示非符号链接，mtime 2026-11-14T07:09:24.330Z |
| 符号链接 | 三源根扫描树内 **0** 个；`server/data/llm-local/**` 内 **0** 个（`lstat` 全遍历） |
| 真实项目写入 | `.ano` 不存在；未创建/修改/删除任何文件（`git status` 的 644 个脏文件为该项目自身并发会话产生） |

`scan_ignore` 实际内容（48 条，节选）：`node_modules/**`、`server/node_modules/**`、`client/node_modules/**`、`data/**`、`server/data/**`、`workbench/data/**`、`logs/**`、`server/logs/**`、`exports/**`、`server/exports/**`、`chrome-cdp-profile/**`、`server/chrome-cdp-profile/**`、`scheduler-tool/**`、`client/dist*/**`、`client/dev/**`、`*.log`、`*.tmp`、`*.xlsx`、`.pm/**`、`PROJECT.md`、`**/.env`、`**/*.env`、`server/tools/tmp/**` 等。

---

## 3. 扫描解析与排除验证结果

### 3.1 三根解析（`resolveProjectScan`，只读）

| 字段 | 值 |
|---|---|
| `inputRoot` | `D:/电商表格工具` |
| `gitRoot` | `D:/电商表格工具` |
| `pmRoot` | `D:/电商表格工具`（= Git 根，**不是** `server`） |
| `sourceRoots` | `client`、`server`、`workbench`（按绝对路径 Buffer 字典序） |
| `ignoredPmRoots` | `["D:/电商表格工具/server"]` |
| `discovery.ambiguous` | `true`（depth 1 三候选） |
| `discovery.truncated` | `true`（达到 `maxDiscoverDepth=3`） |
| `discovery.overridden` | `false` |
| 配置来源 | 默认集 76 + `scan_ignore` 48 → 合并排除 glob **124**；`.ano/project.json` 不存在 |

**`scheduler-tool` 未进 `sourceRoots`**：用户 `scan_ignore` 声明了 `scheduler-tool/**`，发现阶段即跳过该目录（候选仅 3 个）。这直接证明「只读复用 `scan_ignore` 且优先于默认集」生效。

### 3.2 嵌套根与冲突用例

| 场景 | 结果 |
|---|---|
| `startRoot=server` | `gitRoot`=仓库根、`pmRoot`=仓库根、`sourceRoots`=3、`ignoredPmRoots`=[server] —— **核心修复生效** |
| `startRoot=client` | 同上 |
| `startRoot=server, pmRoot=server` | `ROOT_ROLE_CONFLICT`（拒绝同一根兼两角色） |
| `onAmbiguity=error` | `AMBIGUOUS_SOURCE_ROOTS`（depth 1: client, server, workbench） |
| `maxDiscoverDepth=0` | `NO_NODE_PACKAGE` |
| 显式绝对 `sourceRoots=[server]` | 通过，`overridden=true`，`pmRoot` 仍为仓库根 |
| `sourceRoots` 越出 Git 根 | `SOURCE_ROOT_OUTSIDE_GIT_ROOT` |
| 显式 `pmRoot` 不存在 | `CONFIG_INVALID`（Project root does not exist） |
| `sourceRoots=[]` | `CONFIG_INVALID` |

### 3.3 排除判定验证（只读谓词 + 全量输出复核）

对真实项目路径逐一调用 `scan.excludes()`（同时匹配相对 `gitRoot` 与相对 `sourceRoot` 两种基准）：

| 路径 | excluded |
|---|---|
| `server/data/llm-local/base-2b/model-00000-of-00001.safetensors` | true |
| `server/data/llm-local/models/MiniCPM5-2B-Q4_K_M.gguf` | true |
| `server/data/llm-local/runs/x/checkpoint-100/optimizer.pt` | true |
| `server/chrome-cdp-profile/Default/Cookies` | true |
| `server/logs/app.log` / `server/exports/report.xlsx` | true |
| `server/node_modules/express/index.js` / `client/node_modules/react/index.js` | true |
| `scheduler-tool/index.js` | true |
| `.pm/tasks.json` / `PROJECT.md` / `.env` / `server/.env` / `server/src/.env` | true |
| `server/src/secrets/x.js` / `server/src/keys/id_rsa` | true（秘密路径不可被 `include` 重新纳入） |
| `chrome-cdp-profile/x` / `client/dist/assets/app.js` / `client/dev/x.js` / `NVIDIA Corporation/x` | true |
| `server/src/index.js` / `client/src/App.jsx` / `workbench/src/main.js` / `server/package.json` | **false**（真实源码保留） |

**全量输出复核**：对真实项目执行只读 `fingerprintSourceRoots`（50s 预算），得 1352 文件；用同一谓词复判这 1352 条路径，**命中排除集泄漏 0 条**；`degraded=0`、`skippedLinks=0`。

说明（非缺陷）：
- `server/tools/_recon/x.js` 未被排除——`scan_ignore` 只声明了 `server/_recon_out/**` 与 `server/tools/_*`，未覆盖该路径，属用户声明范围。
- `server/.venv-scrapling/**`（20 文件 / 305,333 字节，0 个受支持扩展名）被扫描：默认集只含 `.venv`/`venv`，用户未声明 `.venv-scrapling`，按 ADR-009 §5.2「未声明即不排除」处理，不计为泄漏。

---

## 4. 图与 PM 计数核对结果

### 4.1 图（是否落盘的说明）

**真实项目内未落盘**：`GraphStore.open` 无条件 `mkdir <root>/.ano/cache`，在真实项目执行会写入 `.ano/`，违反本次只读边界；真实项目当前无 `.ano/`。

**同配置临时副本验证**（`D:/Temp/t108-graphcopy`）：仅复制 `scan.excludes()` 判定为非排除的 1352 个真实文件（`client`/`server`/`workbench`）+ `.pm/project.json` + 空 `.pm/tasks.json` + 真实 `git init`。真实项目零写入。

| 指标 | 值 |
|---|---|
| build status | `ok`（partial=false, cache=miss, stale=false） |
| **files** | **1171** |
| **symbols** | **17231** |
| edges / calls | 5997 / 22431 |
| 指纹 files / bytes | 1324 / 79,736,186（elapsedMs 944） |
| build 耗时 | 2439ms |
| `checkFreshness()` | `fresh`，stale=0，482ms |
| `explore("crawler")` | total 32、返回 20、status=ok、cache=hit、freshness=fresh、877ms |
| `brief()` | files 1171 / symbols 17231 / status=ok / cache=hit / freshness=fresh / 1234ms；tasks=0（fixture 空任务表） |

> fixture 指纹文件数 1324 与真实项目同口径 1352 的差异，来自**复制时刻不同 + 真实项目并发修改**，不是排除逻辑差异（见 §5.3）。

### 4.2 PM 计数核对

| 来源 | 实测 |
|---|---|
| 文档（`docs/project-scan-configuration.md §7` / ADR-009 §10，T-104 时点） | 333 任务 / 活跃 51 |
| 本次实测 2026-11-23T10:17:47.627Z，`D:/电商表格工具/.pm/tasks.json` | seq **338**、total **338**；done 282 / cancelled 2 / in_progress 14 / blocked 10 / backlog 21 / todo 9；活跃（非 done/cancelled）**54** |
| 更早一次读取（约 10:05Z） | total 338、活跃 **56**、in_progress 16 |

**计数来源正确性（核心验收点）**：
- 仓库根 `.pm/tasks.json` 存在且为 338 条（id 唯一、无重复）；
- `server/.pm` **无 `tasks.json`**（仅 `.gitignore`、`.runtime`），因此计数不可能取自 `server/.pm`；
- `resolveProjectScan({startRoot:'…/server'})` 返回 `pmRoot=仓库根`，`ignoredPmRoots=[server]`；
- `resolveProjectScan({startRoot:'…/server', pmRoot:'…/server'})` 报 `ROOT_ROLE_CONFLICT`。

**结论**：计数来源确为仓库根 `.pm`，**不是** `server/.pm`。文档 `333/51` 与实测 `338/54`（及 338/56）不一致，判定为**文档快照过期 + 项目并发漂移**（活跃数在两次读取间 56→54），非计数来源错误；建议 T-110 收口时刷新文档数值。

---

## 5. 真实耗时与超时状态

### 5.1 预算口径

ADR-009 §8.1：`timeoutMs` 默认 50,000ms（< MCP 60s），`maxFiles` 默认 200,000，二者共享同一 `deadline`；超时必须返回 `status='timeout'` + `partial=true` + `completed{files,bytes,elapsedMs}`，禁止 `files=0` 冒充 `ok`。

### 5.2 实测

| 测量 | 预算 | 实测耗时 | 状态 |
|---|---|---|---|
| `resolveProjectScan` | — | 251ms | — |
| 真实项目全树指纹 | 50,000ms | **1067ms**（wall） | `ok`，1352 文件，partial=false，**未触及超时** |
| 真实项目指纹 | 1ms | 1ms | `timeout`，files 0，partial=true，reason=`scan-budget-exceeded` |
| 副本图构建（含解析） | 50,000ms | build 2439ms / 全链 2759ms | `ok`，files 1171 |
| 副本图重建超时 | 1ms | 3ms | `timeout`，partial=true，**stale=true**，保留旧快照 1171 文件 / 17231 符号，freshness=`stale`(1171) |
| 流式哈希（合成 72 MiB） | — | 54ms | `streamed=true`，与整读 sha256 **一致**，块 4 MiB |

### 5.3 诚实性说明

- 50s 预算实测仅用约 1.1s（真实源码树只有 1352 个非排除文件，远小于文档所述「约 11.5 万文件」的含排除总量）；未为达标缩短口径。
- 1ms 预算下指纹与图构建均在 1~3ms 内明确返回 `timeout`，图构建保留旧快照，未返回空快照。
- 真实大模型文件**未参与哈希**：`server/data/**` 由 `scan_ignore` 排除，且 `*.safetensors/*.gguf/*.pt/*.pth` 在默认排除集，未发生整读；流式哈希路径用合成 72 MiB 文件独立验证通过。
- 同口径复测 tree_hash 由 `50321fcd…` 变为 `e6d9b7e7…`，源于真实项目在验收期间被并发会话修改，非扫描不确定性；所有数值均标注测量时刻。

---

## 6. 明确未执行的破坏性动作清单

- 未对 `D:/电商表格工具` 执行 `takeover apply` / `grant` / `revoke` / `disable` / `recover`
- 未执行迁移 `migrate plan` / `apply` / `reconcile` / `backup` / `restore`
- 未在 `D:/电商表格工具` 写入 `.ano/`（无 `cache/graph.db`、无 ledger）
- 未在 `D:/电商表格工具` 写入 `.pm/`（未 `add_task`/`update_task`/`log_session`/`record_decision`）
- 未删除或修改 `D:/电商表格工具` 内任何符号链接 / junction
- 未修改 `D:/电商表格工具` 内任何业务数据、客户端配置、项目配置
- 未修改用户级 MCP 配置（`C:/Users/Administrator/.zcode/cli/config.json` 未读未写）
- **未自动接管该项目**
- 未在真实项目上执行 `brief`/`explore`/`rebuildGraph`（会写 `.ano/cache`，违反只读边界）
- 未运行 `run_quality_matrix`、未运行 `npm test` 全量、未运行 `build`
- 未调用任何 `mcp__pm-mcp__*` 工具（PM 簿记由主控负责）

临时脚本位于 `D:/Temp/t108-probe/`，未留在仓库内。

---

## 7. 证据文件路径

- `F:\Agent Nihil Obstat\docs\evidence\scan-ecommerce-project.md`（本文件）
- `F:\Agent Nihil Obstat\docs\evidence\scan-ecommerce-project.json`（机器可读，schema `ano.scan-ecommerce-acceptance/1`）

---

## 8. 未达成项与偏差（汇总）

| ID | 级别 | 项 | 影响 |
|---|---|---|---|
| G1 | info | 真实项目内未实际执行 brief/explore（会写 `.ano/cache`），以同配置副本验证 | 验收标准「explore 可用」由副本证据达成 |
| G2 | low | 文档 `333/51` 与实测 `338/54` 不一致（计数来源正确） | 建议 T-110 刷新文档数值 |
| G3 | low | 显式 `pmRoot=server` 被接受（`server/.pm` 无任务数据），未报 `PM_ROOT_WITHOUT_PM`；且此时 `scan_ignore` 丢失、`scheduler-tool` 重新入候选 | 默认路径不受影响；建议 T-109/T-110 复核误配 fail-closed 强度 |
| G4 | info | `server/.venv-scrapling/**` 被扫描（用户未声明） | 轻微抬高文件计数，不影响验收 |
| G5 | info | 真实项目为并发活跃树，测量值漂移（56→54、tree_hash 变化、1352→1324） | 数值为时点值，不改变结论 |
