# Agent Nihil Obstat (ANO)

**Evidence-bound task and release verdicts for agent work.**

> ANO v0.1.0 是公开的 pre-1.0 早期预览版。发布制品只通过 GitHub Release 分发；npm registry 尚未发布（ADR-017）。不宣称生产级就绪、服务等级承诺、真实项目切换。0.1.0 安装包不含 M39–M43；这些能力已由 #33 合入 `main`，从 0.1.1 起包含。1.0 的范围与门槛见 [ADR-018](docs/adr/ADR-018-production-readiness.md)。

## 项目看板

| 项目 | 当前状态 |
|---|---|
| 版本 / 发布 | `0.1.0` · [GitHub Release v0.1.0](https://github.com/happy520ai/agent-nihil-obstat/releases/tag/v0.1.0) · 2026-12-29 |
| 发布提交 | `ff8e54fb`（v0.1.0 标签目标）· 注解标签 `v0.1.0` |
| 发布制品 | `agent-nihil-obstat-0.1.0.tgz` · 1,355,758 bytes · SHA-256 `b5fa6ae7…fee09ed` |
| 任务 / 债务 | 304 项任务已完成 · 0 未清债务 |
| 里程碑 | M44 Go 语言包 5/5 · M45 合成自进化 10/10 · M46 只读影子 5/5 |
| 测试 | 3,260/3,260 通过 · 0 fail / 0 skip / 0 todo |
| 托管 CI | 6/6 通过（Ubuntu / Windows / macOS × Node.js 22.18 / 24） |
| MCP | 7 个工具不变 |
| 默认关闭 | M45 合成试点 · M46 RepositoryShadow；无生产流量、在线训练或业务写入 |
| npm | 暂缓发布；安装使用 GitHub Release tarball |

ANO 的目标是：agent 可以描述工作，但任务完成和发布条件由账本、源码指纹、代码图与外部执行证据计算。最终发布批准永远属于具名的人。

### 0.1.0 包含什么

- **M44 Go language pack**：单根 `go.mod` 的 L0/L1 结构发现、导入边与 fail-closed 原生 Go 测试证据；T1 需要 `windows/amd64`、`linux/amd64`、`darwin/arm64` 三份有效证据。
- **M45 证据驱动自进化**：合成观察、独立归因、可反证候选、冻结回放、分层只读调权、影子路由与本地灰度回滚；仅合成数据，不改变权限或 Gate。
- **M46 只读 RepositoryShadow**：默认关闭、显式接入、无工具派发/审批/Gate 权限；用于本仓非正文运行元数据和独立质量结果的前瞻验证。
- **7 个 MCP 工具不变**：`brief`、`explore`、`recall`、`track`、`note`、`verify`、`audit`。
- **发布边界**：0.1.0 未包含 M39–M43 独立集成分支；Python 仍为 fixture-only，Go 仅支持受支持的单模块布局；npm 未发布。详见[发布记录](docs/evidence/0.1.0-release.md)与[M45/M46 运行边界](docs/evolution.md)。

**停止扩展契约**：ADR-013 单独授权 M19–M22；ADR-014 独立授权 M23（仅 pytest 证据与 Python L0/L1），按 `supported-fixture-only` 收口。M22 与 M23 都已关闭，当时的停止扩展契约为：M23 为最后一个产品里程碑，此后仅允许缺陷修复、环境适配与文档更新，新里程碑需具名人工批准。M44、M45、M46 均由单独授权推进，不改变这一审批要求。生产发布、真实项目接管和切换均需独立证据及人工授权。

## 环境

- Node.js ≥22.18
- TypeScript / ESM
- SQLite 使用 Node 内置 `node:sqlite`
- 包名 `agent-nihil-obstat`；CLI 名 `ano`

### 安装公开预览版（GitHub Release）

```sh
npm install --global https://github.com/happy520ai/agent-nihil-obstat/releases/download/v0.1.0/agent-nihil-obstat-0.1.0.tgz
ano --version
ano --help
```

Node.js 要求为 **22.18 或更高版本**。npm registry 尚无 `0.1.0`，不要执行 `npm install agent-nihil-obstat@0.1.0`；恢复 npm 发布需要新的具名决定（ADR-017）。这是 pre-1.0 早期预览：MCP 仍为七个工具，生产就绪、真实项目验收与服务等级承诺不在此版本声明范围内。

### 从源码构建

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run gen-docs
npm run check-docs
```

当前 CLI 支持 `brief`、`explore`、`track create`、`connect`、`verify task/release/context`、`audit`、`doctor`、`rebuild graph`、`export`、`ui`、`baseline list/verify/draft/approve`、`note`（含 `note revise`/`note relate` 显式治理分支）、`recall`（含 `--mode probe` 只读 AnchorProbe）、`takeover grant/apply/status/recover/disable/revoke`（强制接管，显式授权且 `apply`/`recover`/`disable`/`revoke` 必须 `--confirm`）；MCP 仍为 7 个工具。`recall --source connected` 查询显式接入的 PM 历史，`recall --mode probe` 只读检索版本化 Memory 投影、不冻结 manifest、不写账本；`verify context` 从 JSON 文件读入 draft 并只校验不执行其中内容，跨项目或过期 context 明确失败；release verify 不是人工批准。attest、sync、push 仍未接通，明确返回“未实现”。

## 个人模式与 setup（M21）

```sh
# 非 TTY / CI：只输出完整计划，零写入
ano setup --root "/absolute/path/to/project" --client zcode --yes-dry-run

# 在真实 TTY 中运行：输入具名授权人，并逐步确认每个写步骤
ano setup --root "/absolute/path/to/project" --client zcode

# personal 默认只显示核心命令；完整能力与客户端目录仍可显式展开
ano help --all
ano doctor clients --all
```

已有项目没有 `.ano/config.toml` 时继续保持 `full`，不会自动迁移。setup 对已有 `.pm` 的项目先展示 grant，再要求第二次确认 apply；hooks 与 personal 配置也分别确认。非 TTY 永远只输出计划，真实项目接管和关闭仍需具名人工。

## 一键接入现有 PM-mcp 项目

```sh
ano connect ui --root "/absolute/path/to/project"
# 或使用非交互入口，自动预检、接入、对账：
ano connect --root "/absolute/path/to/project"
```

首次开发构建后也可用 `node dist/surface/cli.js connect ui --root <path>`。向导打印仅本机可用的授权地址；打开后点击“开始使用”。不要求目标项目含 `package.json` 或 Git，不修改原 `.pm/`、MCP 配置或 `AGENTS.md`。

- 原 `done` 显示为业务已完成、ANO 未验证，不会伪造 Gate 证明。
- 来源快照按版本保留，重复接入不产生重复记录；接入中断可重跑恢复。
- 历史归档可查询、导出；已知可重建索引缓存明确列为排除项，不静默忽略。
- 当前只接入本地 PM-mcp；默认不自动同步，显式运行 `ano connect watch` 时仅在前台刷新只读快照，不写回 `.pm/`。Connect 接入本身仍是只读，不等于强制接管；强制接管是单独的显式授权流程，见下节。
- 导入历史与退出包可包含敏感信息，默认仅留本地，不应提交版本库或发送到外部服务。

完整边界与命令见 [Connect 使用说明](docs/connect.md)。

## 强制接管现有 PM-mcp 项目（M10 / ADR-006）

强制接管把**已授权项目**的旧 PM-mcp 降为只读角色，由 ANO 主写任务、记忆、验收与 DAG。它是一次显式授权 + 六阶段事务（备份→迁移→对账→核验→受管段→切换）+ 三态可恢复状态机，不是默认行为。接管**不绕过宿主权限**、不自动批准、不自动发布、不读取秘密；宿主无输出拦截/自动启动/自动批准接口，能力层级固定为 `degraded`，权限仍需具名人工在宿主处理。完整语义见 [接管协议](docs/takeover.md)，使用步骤见 [使用说明](docs/usage.md)。

```sh
ano takeover grant  --root "/absolute/path/to/project" --scope tasks,memory,acceptance,dag --granted-by "具名人工" --role "角色" --statement "授权 ANO 接管本项目"
ano takeover apply  --root "/absolute/path/to/project" --authorization-id <64位sha256> --confirm
ano takeover status --root "/absolute/path/to/project"
ano takeover disable --root "/absolute/path/to/project" --confirm   # enforced → recovery
ano takeover recover --root "/absolute/path/to/project" --confirm   # recovery → disabled（校验备份回退）
ano takeover revoke --root "/absolute/path/to/project" --confirm    # 授权永久失效
```

`grant` 只写 `.ano/takeover/authorization.json`；`apply` 需要 `grant` 返回的 `authorizationId` 与显式 `--confirm`，并要求四个 scope 全部授权。`status` 报告持久化状态与漂移；策略损坏时返回 `unknown`，不猜作 `disabled`。

```sh
node --experimental-strip-types src/surface/cli.ts --help
```

## ZCode 用户级接入

用户级配置 `~/.zcode/cli/config.json` 的 `mcp.servers.ano` 以绝对 Node 路径启动无空格 wrapper `~/.zcode/ano-mcp.mjs`，注册恰好 7 个工具。本仓库只在用户级登记一次，工作区 `.zcode/config.json` 保持空 `mcp.servers`，不重复声明 `ano`。不设置固定 `ANO_ROOT`：不传 `root` 时使用当前工作目录，传 `root` 时明确选择其他 Git 项目，各自使用项目内 `.ano/`。修改配置后需在 **Settings → MCP** 重启/重连 `ano`（必要时重启客户端）。

```sh
npm run build
node scripts/verify-zcode-mcp.ts              # 真实 stdio 连接 + 恰 7 工具 + 写证据
node --test test/integration/zcode-config.test.ts
```

完整接入步骤、平台路径注意、七工具边界与排障见 [docs/zcode-integration.md](docs/zcode-integration.md)。

## 多客户端自适应接入（M11 / ADR-007）

`ano` 用统一能力探针按宿主真实能力分层报告并自动降级：默认**只读探测**，不修改任何真实客户端配置；写配置必须显式授权 + `--confirm`，并做内容哈希备份与可恢复安装。MCP 仍为 7 个工具，客户端接入只经 CLI 暴露。

```sh
# 只读探测：八客户端九层能力（零写）
ano doctor clients
ano doctor client claude-code          # 单客户端；cloudcode 解析为 claude-code
ano doctor clients --json              # 机器可读 ano.client-doctor-report/1

# 授权接入（默认 dry-run，零写；显式 --confirm 才写）
ano clients install claude-code --root "/绝对/项目路径" \
  --granted-by "具名人工" --statement "授权 ANO 接入本项目" \
  --scope config,install --confirm
ano clients install codex --root "/绝对/项目路径" --config-scope user \
  --granted-by "具名人工" --statement "授权 ANO 接入本项目" \
  --scope config,install --confirm

# 恢复（只接受校验通过且绑定同一目标的备份）
ano clients restore claude-code --root "/绝对/项目路径" --backup-id <id> \
  --granted-by "具名人工" --statement "授权恢复本项目客户端配置" \
  --scope restore --confirm
```

- 默认 `--dry-run` 零写；`--confirm` 才写，且 `--scope` 必须含 `config,install`（`restore` 必须含 `restore`）。
- 写入前做内容哈希备份、`beforeHash` 漂移检查、原子合并（保留其他 MCP 服务与未知字段），并写安装记录。
- 真实支持状态：**ZCode** 限「可配置 + 七工具」为 `validated`；**Claude Code/Codex** 为 `degraded`（本机无可执行，未实测）；**Cursor/OpenCode** 本机未安装为 `unavailable`；**Qoder** `degraded`；**DSH/Pi** 身份未知全层 `unavailable`。规则接管上限 `degraded`，DAG 为显式工作流 `degraded`，历史与输出拦截全客户端 `unavailable`。完整矩阵见 [docs/client-compatibility.md](docs/client-compatibility.md) 与 [docs/evidence/client-support-matrix.json](docs/evidence/client-support-matrix.json)。

## 全 24 工具接入 / 恢复（M12 / ADR-008）

M12 把目录扩展到 **24 个客户端**（ADR-008 的 21 个编码工具 + M11 既有的 `opencode`/`pi`/`zcode`），接入方式与授权模型不变：**默认只读 + dry-run**，写配置必须显式 `--confirm` + `--granted-by`/`--statement`/`--scope`。

```sh
# 只读探测：24 客户端目录 + 单客户端四列 + 统一接入计划（零写）
ano doctor clients [--plan]
ano doctor client claude-code
ano clients plan

# 授权接入（默认 dry-run，零写；显式 --confirm 才写）
ano clients install claude-code --root "/绝对/项目路径" \
  --granted-by "具名人工" --statement "授权 ANO 接入本项目" \
  --scope config,install --confirm

# 恢复（只接受校验通过且绑定同一目标的备份）
ano clients restore claude-code --root "/绝对/项目路径" --backup-id <id> \
  --granted-by "具名人工" --statement "授权恢复本项目客户端配置" \
  --scope restore --confirm
```

- 接入计划路线：`mcp` 14 / `rules` 1 / `cli` 1 / `explicit-workflow` 2 / `skip` 6；`cloudcode`→`claude-code`、`dsh`→`deepseek-harness`；未知 id 拒绝。
- 写入前做内容哈希备份、`beforeHash` 漂移检查、原子合并（保留其他 MCP 服务与未知字段），失败回滚；`restore` 只恢复 hash 绑定且 `targetPath` 一致的备份。
- **全适配 ≠ 全部 `validated`**：24 行矩阵中仅 `zcode` 为 `validated`（真实 stdio 七工具握手）；21 个 ADR-008 工具（`catalog=adr-008-21`）全部为 `unvalidated`（`unavailable`/`unverified`/`absent`）。
- **不自动修改真实客户端配置、不读取真实会话或秘密**；除 ZCode 外无真实客户端安装，`history` 与输出拦截全层 `unavailable`。完整矩阵与命令一致性核对表见 [docs/client-compatibility.md](docs/client-compatibility.md) §12/§13 与 [docs/usage.md](docs/usage.md)。

## 真实项目扫描根与健壮扫描（M13 / ADR-009）

扫描把「项目根」拆成三个独立语义，不再要求仓库根有 `package.json`：

- **Git 根** `gitRoot`：版本控制根，`.ano/` 存储位置，源码扫描边界。
- **PM 根** `pmRoot`：权威 `.pm` 所在，默认 = Git 根；迁移、接管、任务计数只读这里。源码根的 `.pm`（如 `server/.pm`）永远不是主源。
- **源码扫描根** `sourceRoots`：一个或多个待扫描目录，从 Git 根向下有限深度发现含 `package.json` 的目录（默认 `maxDiscoverDepth=3`），必须位于 Git 根内。

```sh
ano brief --root "/绝对/仓库根"          # 仓库根无 package.json 也可用
ano explore crawler --root "/绝对/仓库根"
ano rebuild graph --root "/绝对/仓库根"
ano connect plan --root "/绝对/仓库根"   # 只读预检
```

- 扫描默认**只读**：复用 `.pm/project.json` 的 `scan_ignore`（只读，不改写），符号链接默认不跟随（记 `skipped-link`），大文件（>64 MiB）走分块流式 sha256，超时（默认 50s，< MCP 60s）返回 `timeout` + 部分结果，禁止 `files=0` 冒充正常。
- 从 `server/` 等源码根进入也会解析到仓库根 `pmRoot`，并把 `server/.pm` 记入 `ignoredPmRoots`；显式把同一根同时当 PM 根与源码根报 `ROOT_ROLE_CONFLICT`。
- 配置优先级、字段表、状态枚举与错误码见 [项目扫描配置参考](docs/project-scan-configuration.md)，语义契约见 [ADR-009](docs/adr/ADR-009-project-scan-roots.md)。
- **真实项目未被接管**：对真实项目的扫描验收均为只读；接管仍是具名人工动作，需显式 `takeover grant` + `apply --confirm`。详见 [docs/usage.md](docs/usage.md) 与 [docs/takeover.md](docs/takeover.md)。

## 结构智能与风险驱动验收（M14 / ADR-010）

结构图从「符号检索」升级为「文件级探查留痕 + 覆盖分类 + 风险分级 + Gate 结构证据」，仍不新增第八个 MCP 工具（七工具不变）：

- **文件级 outline/impact**：`structureFileQuery` 对单文件查询并写 `structure.queried` 账本事件（`granularity=file`、`graph_revision`、强制 `idem_key`）；`brief` 的 `exploredFiles` 只由当前 revision 的文件级查询投影推导，符号级搜索不计文件覆盖，revision 变化后旧证据失效并重新告警。
- **九类覆盖分类**：`parsed`/`zero-symbol`/`zero-edge`/`dynamic-only`/`unsupported`/`excluded`/`deleted`/`degraded`/`unknown` 互斥可计算；删除不等于未进图，零符号/未知/不支持计入盲区，排除不计入分母。
- **一次快照批量分析**：`structureAnalysis` 单次 `GraphStore.open`/snapshot 产出全文件指标与风险行；增量缓存按 revision + 输入集合复用，无 N 次 open。
- **提取增强**：CommonJS `module.exports=[对象]`/`{对象}`/`exports.x`/`=fn` 导出与元数据（metadata/executable/unknown 区分），IIFE/嵌套作用域内 require、声明与调用，动态/注册表/反射显式 unknown。
- **风险分级与推荐**：`structureRiskPlan` 输出可解释 riskScore、直接/传递波及、推荐测试（精确到文件/原因）与人工复核清单；服务层 `track` 的 `with_structure_risk:true` 可附带风险计划。
- **opt-in Gate 结构证据**：服务层 `verify` 的 `structure:true` 记录执行覆盖与结构覆盖差集；strict 下未处理的高风险人工复核盲点阻止、advisory 只警告；调用方自报复核只计 `untrustedReviewItems`、不参与判定；结构证据不产生 `evidence_id`、绝不替代真实测试。

**边界**：静态覆盖分类不等于业务语义正确，结构覆盖不等于测试覆盖完整；人工复核「已处理」通道尚未设计（high 文件存在 manual-review 项且开 strict 即阻止）。语义契约见 [ADR-010](docs/adr/ADR-010-structure-intelligence.md) 与 [结构智能实现者参考](docs/structure-intelligence.md)，真实案例数值见 [电商结构智能证据](docs/evidence/structure-ecommerce-intelligence.md)。

## 分布式异步探针检索（M15 / ADR-011）

在既有单主账本与 `ProbeStore` 之上叠加只读副本复制与四种检索模式，不新增第八个 MCP 工具：**无默认启用、无 daemon、无 CLI 开关**，只经库级 API 显式调用。

- **单主写入 + ≥2 独立本地只读副本**：primary 唯一写权威账本；副本是真实 `child_process` 子进程，各自独立存储 `<root>/.ano/replicas/<replicaId>/`，只接收已提交事件并重建只读投影，永不写主账本。
- **四模式**：`LOCAL`（只用本地 store，不依赖副本）、`AS_OF`（绑定目标提交点 `C*` 且副本视图摘要与主写一致）、`COMMITTED`（主写已提交且 ≥1 副本追平同提交点）、`QUORUM`（≥ `ceil((N+1)/2)` 个副本在同一提交点且 `evidence_digest` 全等）。任一条件不满足返回 `PARTIAL`/`UNKNOWN`，禁止报全量健康。
- **异步七项**：scatter 并行（单节点超时不阻塞其他节点）、gather 按 `record_ref + content_hash` 去重并稳定归并、deadline 有界（默认 50s < MCP 60s）、`AbortSignal` 取消并释放句柄、同 `event.id`/候选键去重、版本冲突显式 `unresolved` 不选最新、partial 必带覆盖度/`gaps`/`failed_nodes`/`stop_reason`。
- **降级与复核**：副本不可用时降级本地 `ProbeStore`（`mode=LOCAL`、`degraded=true`）；用于当前执行依据的结论必须由本地或主写重新采样 `current_snapshot` 复核。远程副本证据与 M14 结构证据均不产生 `evidence_id`、绝不进 Gate。
- **启用/关闭/恢复（库级 API）**：`new ChildProcessReplicaTransport().start({ root, replicaId, projectScope, clusterEpoch, snapshot })` → `transport.apply(handle, committedEnvelopes, { projectScope })` → `distributedProbe(request, { localStore, replicas, mode, primaryCommitIndex })`；关闭用 `transport.stop(handle)`；副本派生数据可经 `cleanupReplica(root, replicaId, policy)`（须先 `revokeReplica`）或直接删除 `.ano/replicas/<id>` 清理，**主账本不受影响**；进程崩溃后 `transport.restart(handle)` 从持久化 cursor 续传（`events.jsonl` + `cursor.json`）。

**边界**：副本是同一台机器上的 stdio 子进程，不是真网络；跨机传输仅预留接口、未实现。不支持多主写、混合 commit、远程证据进 Gate；默认不外发、无监听端口。性能数字为单机 smoke/M 档实测（同语义等价成立；M 档 distributed-committed P50 52.36ms，约为本地投影 20.705ms 的 2.53x；复制 1000 事件到 2 副本并追平 659.707ms、磁盘 1,132,244B），不承诺十倍、线性或跨机收益。语义契约见 [ADR-011](docs/adr/ADR-011-distributed-probe.md) 与 [分布式探针实现者参考](docs/distributed-probe.md)，实测见 [分布式探针对照基准证据](docs/evidence/distributed-probe-benchmark.md)。

## 多主安全协议与本地高可用验证（M16 / ADR-012）

在既有单主账本与 M15 只读副本之上叠加一个**可选、默认不启用**的多主协议层，且只在本地 loopback TCP 上验证语义；不新增第八个 MCP 工具：**无默认启用、无 daemon、无 CLI 开关**，以库内模块 API（`src/memory/*`，构建到 `dist/memory/*`）显式调用。

- **协议优先**：quorum 由非观察者成员数 N 派生 `floor(N/2)+1`，2-2 对称分区两侧均不提交；事件身份 `(writer_id, epoch, term, local_seq, ledger_event_hash)` 绑定既有 `hashEvent`，同槽异 hash 判 conflict、绝不 LWW。
- **真实传输 + 认证**：`tcp-transport.ts` 用真实 `node:net`/`node:tls` 长度前缀帧与 HMAC-SHA256 hello/challenge-response 节点认证（重放 nonce 拒绝）；节点只绑 `127.0.0.1:0`，非 loopback 明文在 bind 前直接拒绝。
- **多主分叉全保留 + 确定性合并 + 显式全分支裁决**：`multi-writer.ts` 保留全部分支，裁决 `branch_hashes` 必须覆盖全部分支（缺一即 `ADJUDICATION_INCOMPLETE`）；投影只按逻辑版本 `(epoch, commit_index, writer_id, local_seq)` 确定性排序。
- **leader 租约 / fencing**：`leader-lease.ts` 多数派租约与 term/epoch fencing；旧 term、旧 leader、同 `(epoch,term)` 双主、epoch 回退、未知 epoch 一律拒绝（`FENCE_STALE_TERM`/`FENCE_SPLIT_BRAIN_SAME_TERM`/`FENCE_EPOCH_ROLLBACK`/`FENCE_UNKNOWN_EPOCH`）。
- **逻辑时钟**：`logical-clock.ts` 中事实顺序只由逻辑版本决定；墙钟观测只产 `rollback/future/jump/skew` 诊断（`diagnostic_only=true`、不影响顺序/版本），把墙钟键放进排序会被 `WALL_CLOCK_FORBIDDEN` 拒绝。
- **故障注入 7 类**：`tcp-fault-proxy.ts` 对经过代理的整帧注入 `delay/drop/duplicate/reorder/disconnect/one-way-partition/bandwidth`，支持 per-direction 规则、固定 seed 可复现。
- **本地真实 TCP 脑裂验证**：`HaCluster` 的 3/4 节点都是真实 `TcpReplicaServer` + HA TCP 端点 + `LeaderLeaseManager` + `MultiWriterLog`，每对节点一条真实 `TcpFaultProxy` 链路；`isolate(groups)` 通过重建有向链路实现套接字级断链——2+1 多数侧可提交，1+1+1 与 2+2 无提交。
- **本地 RTO/RPO 实测**：leader 断链后恢复提交，本次实测 RTO=2050.058 ms、切换窗拒绝率 0.5、RPO（未确认丢失）=1；follower 断链且多数派仍在时故障窗 12/12 提交零拒绝，rejoin 追平 4.559 ms、RPO=0，反复 3 次 kill/restore 后投影与无故障基线一致。基准为 smoke/S 双档、固定种子可复现。
- **M15 child-process 回退保留**：未启用 `mwha.protocol.v1` 时行为完全按 ADR-011；`ChildProcessReplicaTransport`/复制/一致性/策略接口不回退，仍是默认本地承载。

**边界**：本地 loopback TCP + 协议层故障注入 ≠ OS 真分区、≠物理三机部署、≠生产 HA/SLA、≠跨机时钟回拨；wall clock 不参与版本排序；无默认启用、无 daemon（库级 API）。`requestCert` 客户端证书（mTLS）选项存在于传输配置但未做集成测试。语义契约见 [ADR-012](docs/adr/ADR-012-multi-writer-ha.md) 与 [多主高可用实现者参考](docs/multi-writer-ha.md)，实测见 [本地高可用/RTO-RPO 基准证据](docs/evidence/ha-recovery-benchmark.md)。

## 协议覆盖率恢复（M17）

目标：全仓 `src/` 行≥95.37 / 分支≥83.54 / 函数≥95.20；transport/tcp/leader/ha/probe 行≥90 分支≥80；replica-worker 行≥90 分支≥70。结果三项全部达标，且 10 个关键/新模块全部超阈值：

| 指标 | 目标 | 实测 |
|---|---|---|
| 行 | 95.37 | **95.64** |
| 分支 | 83.54 | **84.57** |
| 函数 | 95.20 | **95.36** |

| 模块 | 行% | 分支% |
|---|---|---|
| replica-transport | 98.95 | 91.10 |
| replica-worker（档 70） | 99.38 | 88.83 |
| tcp-transport | 96.96 | 90.39 |
| leader-lease | 99.36~100 | 93.87~94.60 |
| ha-cluster | 97.97 | 86.85 |
| distributed-probe | 95.21 | 92.16 |
| tcp-frame-codec（新） | 100 | 97.37 |
| tcp-connection（新） | 100 | 93.33 |
| leader-state（新） | 98.68 | 89.29 |
| probe-merge（新） | 100 | 83.97 |

- **五真实缺陷修复**：F-6 畸形行冗余数组构建（T-144）；并发 `restart()` 双进程（T-148）；伪造 `(epoch,term)` 洪泛致声明表无界增长（T-148）；稳定性套件自身 tmpdir hook 顺序 EBUSY 泄漏（T-148）；F-1 基线误报经复核不修、记录在案。另 doctor `probePaths` 隔离泄漏为 M16 期间修复（D-0014），归属 M16。
- **四纯模块拆分**：拆出 `tcp-frame-codec`/`tcp-connection`/`leader-state`/`probe-merge`（原三模块 −917 行）；导出面、错误码、事件与结果零改动，保护网 172/172 拆分前后一致，行为零变化。
- 全量 `npm test` 1649 tests / 1648 pass / 0 fail / 1 既有环境条件 skip；未使用 `--test-coverage-exclude` 或 ignore 注释。

**边界**：覆盖 ≠ 无缺陷、≠ 测试充分性；剩余未覆盖 11 处已登记（不可达防御分支、需违反回环测试缝的竞态窗口，另有 `#entries` 既有增长残留），逐条清单见 [M17 最终覆盖与剩余清单](docs/evidence/m17-coverage-final.md)。基线与补测契约见 [M17 覆盖基线](docs/evidence/m17-coverage-baseline.md)，稳定性证据见 [M17 稳定性运行](docs/evidence/m17-stability-runs.md)。

## 文档

- [0.1.0 发布记录](docs/evidence/0.1.0-release.md)
- [0.1.0 迁移说明](docs/migration-0.1.0.md)
- [M45 合成试点与 M46 只读影子](docs/evolution.md)
- [唯一架构基线](ano-architecture-v1.0.md)
- [超级详细执行方案](docs/execution-plan.md)
- [决策门记录](docs/decision-gates.md)
- [名称查重](docs/name-check.md)
- [P1 判定实验报告](docs/phase-1-report.md)
- [阶段报告 P2–P7](docs/phase-2-report.md)
- [交付状态](docs/delivery-status.md)
- [交付说明](docs/delivery.md)
- [使用说明](docs/usage.md)
- [Connect 接入与退出边界](docs/connect.md)
- [强制接管协议（M10）](docs/takeover.md)
- [ZCode 工作区接入](docs/zcode-integration.md)
- [客户端兼容性矩阵（M11）](docs/client-compatibility.md)
- [项目扫描配置参考（M13）](docs/project-scan-configuration.md)
- [ADR-009 项目根/源码扫描根/PM 根分离契约](docs/adr/ADR-009-project-scan-roots.md)
- [ADR-010 结构智能契约](docs/adr/ADR-010-structure-intelligence.md)
- [结构智能实现者参考（M14）](docs/structure-intelligence.md)
- [ADR-011 分布式探针契约](docs/adr/ADR-011-distributed-probe.md)
- [分布式探针实现者参考（M15）](docs/distributed-probe.md)
- [分布式探针对照基准证据（M15）](docs/evidence/distributed-probe-benchmark.md)
- [ADR-012 多主高可用契约](docs/adr/ADR-012-multi-writer-ha.md)
- [多主高可用实现者参考（M16）](docs/multi-writer-ha.md)
- [本地高可用/RTO-RPO 基准证据（M16）](docs/evidence/ha-recovery-benchmark.md)
- [M17 覆盖基线与补测契约](docs/evidence/m17-coverage-baseline.md)
- [M17 最终覆盖与剩余未覆盖清单](docs/evidence/m17-coverage-final.md)
- [M17 稳定性运行与泄漏验收证据](docs/evidence/m17-stability-runs.md)
- [已知限制](docs/limitations.md)
- [生成的工具目录](docs/generated/tools.md)
- `docs/spikes/`：S1–S7 实测记录
- `docs/evidence/`：结构化原始输出

## 范围

覆盖 Node/TypeScript 的账本、指纹、L0/L1/L2 代码图、任务/发布裁决、合成 Memory、本地审计与 Readiness；M44 增加受支持单根 `go.mod` 的 Go L0/L1 结构与 fail-closed 原生 T1 证据，Python 仍为 fixture-only 且结构开关默认关闭。Memory 客户端适配器必须经真实格式验证；未采样、未验证的客户端不标支持。保持 MIT 独立实现，不读取或复制 obelisk 源码，不加载宿主项目的 TypeScript。

本项目不会自行创建远程仓库、push、publish 或采集真实会话；这些动作需要明确授权。0.1.0 的 GitHub Release 与 npm registry 是两条独立发布路径，npm 当前未发布。
