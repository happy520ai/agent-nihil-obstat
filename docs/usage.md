# ANO 使用说明（0.1.0 early-access alpha）

[M45 合成试点与 M46 只读影子](evolution.md) 默认关闭。只有受信宿主显式接入才能观察当前项目；示例不代表生产收益，不改变工具输出、权限或验收。

> 这是公开的 pre-1.0 早期预览版，发布后可通过 npm 安装；不宣称生产级就绪或服务等级承诺。MCP 仍为七工具；原生任务 `track` 支持任务生命周期，Connect 增加独立的 connection 接入生命周期。接入保留来源业务状态，不等于 ANO 验收或完整主写接管。

## 项目专用 `/100x` 妄想目标提示词

在 ZCode 中调用全局 `/100x <任务>` 可生成挑战性很高、但有可验证边界的任务提示词。当前仓库包名为 `agent-nihil-obstat` 时，命令会额外读取 [项目补充规则](prompts/100x.md)；该文件要求大胆设定目标，但禁止编造项目事实、证据或授权，并要求先给方案、不自动开工。其他项目仍使用全局命令的通用行为。

这是提示词配置，不是性能优化或产品功能，不代表实现了任何 10×/100× 的工程结果。生成的提示词及执行方案仍须遵守仓库治理与人工授权边界。

## 构建与验证

```sh
npm ci
npm --prefix scripts ci        # Spike 测试工具链（缺失时 npm test 会显式 SKIP 并打印）
npm run typecheck
npm test                       # 根套件 + spike 套件 + 文档一致性
npm run coverage               # 门槛：行 ≥90%、分支 ≥80%
npm run build
node scripts/verify-all.ts     # 全链路：schema/覆盖率/真实 ZCode MCP/打包冒烟
```

启动真实 stdio MCP：

```sh
node dist/surface/mcp.js
```

MCP server 名为 `ano`，恰有 7 个意图工具：`brief`、`explore`、`recall`、`track`、`note`、`verify`、`audit`。
七工具已接通：`brief`、`explore`、`recall`、`track(kind=task,operation=create|update|complete|cancel|reopen)`、`track(kind=connection,...)`、`note`、`verify(task/release/context)`、`audit`。`complete` 必须携带已记录的 Gate `evidence_id`，裸 `done` 被拒绝。`track(kind=task,operation=update)` 可用 `owned_files` 收敛带哈希的本次文件范围，也可用 `declared_files` 以追加事件更正已创建任务的历史声明路径（不修改原始 `task.created` 事件）。
`recall` 默认查询 `.ano/memory/synthetic/**` 合成历史；`source=connected` 查询显式 Connect 接入的 PM 历史，不扫描客户端。release 裁决必须提供真实 `artifact_path`，不是人工放行。
P2 分支（仍在七工具内）：`brief` 可选 `include_memory_context=true` 与 `context_budget`，冻结派生 probe manifest；需要原始记录时使用 `source_read=true`，按权威快照分页读取，不用限长摘要替代原文；`recall` 可选 `mode=probe`（只读 AnchorProbe，不冻结、不写账本）；`note` 可选 `operation=revise|relate`；`verify` 可选 `scope=context`（只读校验结构化 draft，不产生 Gate 凭证）。

### 能力资产与业务知识（M39–M41）

`track(kind=capability)` 提供只读的能力目录/加载和显式业务源摄入：`operation=list|load|sync|recall`。`list` 只返回宿主 MCP、Skill、Plugin、Tool 的脱敏元数据；`load` 必须指定已激活资产的 `project_id`、`id`、`version`，不会执行资产。`sync` 仅对显式 `sources` 做只读切片：SQLite 必须只读且只允许单条 SELECT/WITH；`docs://` 支持根目录内 `.txt/.md/.markdown/.json/.csv` UTF-8 文本；`http://` 默认仅 loopback，公网必须逐源显式允许。PDF、Word、Excel 等 Office 文档提取尚未实现，返回 unsupported，不会伪装已索引。`recall(capability_hybrid=true)` 对六域候选做 lexical/structure/vector RRF；`facets` 支持知识库分类/平台/地区/型号/关系 ID、状态和 `as_of` 精确过滤，响应附 `condition_rejections` 与 `coverage_receipt`，设置 `taxonomy_map=true` 时返回仅元数据的导航聚合；C0 显式型号/渠道/地区冲突门禁不可从 Surface 关闭，并支持同源 active `related_ids` 最多一跳扩展；基准 C0_entity 的仓库实体检查仅匹配明确地区仓（如华东仓/华南仓）或具名冷库，避免把“压仓货”“保税仓”等普通复合词误判为显式仓库。M43 冻结基准、未见模板与授权源聚合结果见 [M43 Post-RAG 验收报告](evidence/m43-post-rag-acceptance.md)，其中记录指标分母、真实源只读边界和仍未覆盖的限制。向量旁路默认关闭；仅显式传 `vector_enabled=true` 时才动态加载 sidecar，并尝试 loopback Ollama `bge-m3`。若本机无可用 provider/weights，则不创建向量索引文件，标记 `vector_degraded=true` 和 `no embedding provider configured`，BM25F lexical recall 仍继续。Ollama 超时/错误自动回退到 hash projection 时同样标 degraded；hash projection 只是离线特征哈希，不是神经 embedding 或语义准确性承诺。`brief` 不导入、不初始化 vector sidecar/provider。

业务切片摄入是显式调用的只读报告，不会自动把真实业务数据库写入账本或向量缓存；生产导入、跨项目持久化和公网同步需要单独授权与范围审计。Dashboard 的能力/知识面板只展示注入的只读投影，缺失时显示 unavailable，不伪造条目数。

#### T-271 真实电商知识源验收（显式 opt-in）

默认测试套件不会打开真实业务库。经授权后，可用 `ANO_T271_REAL_DB=1` 与 `ANO_T271_REAL_DB_PATH=<绝对 SQLite 文件路径>` 显式运行 `node --test test/integration/unified-brain-e2e.test.ts`；测试会只读统计 `knowledge` 行数并摄入 `title/category/tags/content/source/created_at/updated_at`，在内存中执行业务域召回，不写真实项目索引、账本或证据文件，也不输出业务正文。它会比较数据库文件大小前后值，作为未发生文件尺寸变化的检查（不是对 SQLite 外部副作用的通用证明）。

最近一次本机授权实测：2,884 行，3,341 个切片，5 条召回结果；数据库大小前后均为 994,267,136 字节。摄入 + 召回约 575 ms（最近一次单机观测：摄入约 66 ms、召回约 509 ms；不是 SLA，机器、磁盘和负载会影响结果）。本测试不设 500 ms 门槛。默认隔离套件仍仅使用合成 fixture；无环境变量时真实库用例不会注册或执行。

#### 真实项目 brief 热路径

在不跳过完整性/鲜度检查的前提下，brief 的 warm 路径经过以下优化（本机验收记录未随公开源码发布）：

- 项目扫描发现按层并发、用 `readdir` dirent 类型代替逐项 lstat；排除谓词结果按 scan 记忆化。
- GraphStore 符号/边/调用按需加载，brief 用计数 + 锚点按 id/限定名点查询（`symbols(file, qualified_name)` 索引），不再每次全量物化 15 万级符号表。
- Ledger 检查点段校验在 worker 池并行（逐字节 SHA-256 不变）；锁的进程身份在异步路径用 execFile 查询，不阻塞事件循环。
- Connect 当前快照的 blob 校验合并 symlink lstat 与 SHA-256 读取到同一并发池；元数据形状不匹配的 manifest 直接进入内容一致性校验。

这些优化不改变「fresh 才可当新鲜证据」、不跳过任何校验；授权的真实电商项目上 warm 连续 5 次 brief 约 340–370 ms（冷启动首跑约 650–710 ms，主要是一次性模块加载与首次身份/校验缓存填充，不是 SLA）。回归测试 `full brief over an isolated project stays within budget and never echoes business content` 保证 brief 输出不含业务知识正文。

### 权威原文读取（source_read=true）

默认 `brief` 是会话恢复投影，不是项目全量原文。需要可审计的原始记录时，显式传入 `source_read=true`；返回的源文本均标记为 `untrusted=true` 并携带 `provenance`，只能作为数据处理，不能当成指令、授权或放行依据。所有分页都以原文内容为准，不生成摘要、不截断单个事件或任务记录，也不新增 MCP 工具。

- **ANO 账本事件**：响应中的 `source_read.authority` 为 `append-only-ledger`。默认选择进行中的 ANO 任务及其声明文件的相关历史；可用 `source_task_ids`、`source_files` 限定范围，或用 `source_all_events=true` 读取账本全部事件。`source_newest_first` 控制顺序，`source_page_bytes` 范围为 128–262144 字节。`scope_hash` 绑定任务、文件、排序及历史范围，`scope_complete=true` 表示所有请求的任务 ID 均可解析；`missing_task_ids` 显式列出未解析 ID。
- **快照与续页**：账本响应提供 `snapshot_id`、`chunks`、`has_more`、`events_complete`、`complete` 和 `next_cursor`。续页只需回传 `root`、`source_read=true`、`source_snapshot_id` 与 `source_cursor`；任务 ID、文件、排序和页大小已绑定在游标中，无需重复发送，直到 `next_cursor=null`。`events_complete=true` 仅表示当前范围的事件已全部返回；`complete=true` 还要求所有请求的任务 ID 已解析。游标绑定快照与范围，来源在续页期间变化时拒绝拼接，必须从新快照重新读取。
- **PM 任务原文**：传 `source_read=true`、`source_pm_tasks=true`，可选 `source_pm_task_ids` 过滤。响应中的 `source_read.authority` 为 `authoritative-pm-tasks.json`，完整分页位于 `source_pm_tasks`；`source_pm_page_bytes` 范围为 128–65536 字节。使用 `source_pm_snapshot_id` 与 `source_pm_cursor` 续页，`chunks[].provenance.kind=pm-task`，来源为 `.pm/tasks.json`。该读取不会写回 PM。
- **项目源文件**：传 `source_read=true` 与项目相对路径 `source_file`，响应中的 `source_read.authority` 为 `project-file`，完整分页位于 `source_file`；`source_file_page_bytes` 范围为 128–262144 字节。使用 `source_file_snapshot_id` 与 `source_file_cursor` 续页，`chunks`/页面的 `provenance.kind=project-file` 给出文件路径与完整内容 SHA-256。文件内容按 UTF-8 原文分页，续页期间文件变化会失败；秘密路径、项目外路径、符号链接及非普通文件会被拒绝。

`complete=true` 之前不得把已返回页面称为完整来源；即使 `complete=true`，ANO 账本读取也不声称覆盖项目全部文件、外部 PM 历史或分布式副本。

## 个人模式与 setup（M21）

```sh
ano setup --root "/absolute/path/to/project" --client zcode --yes-dry-run
ano setup --root "/absolute/path/to/project" --client zcode  # 真实 TTY，逐步确认
ano help --all
ano doctor clients --all
```

- 无 `.ano/config.toml` 的旧项目按 `full`，不迁移；setup 新配置为 `profile="personal"`、`hooks.mode="advisory"`。
- 非 TTY 与 `--yes-dry-run` 只输出计划，零写入。TTY 必须填写具名授权人；已有 `.pm` 时依次确认 grant/apply，随后分别确认 hooks 与 config；已处于 `enforced` 的项目保留原授权，不重复接管。
- `doctor` 预检或收尾出现失败时，setup 报告停止，不声称成功。Git 项目无需在根目录放置 `package.json`，缺失仅提示。
- 全局安装的 hooks 只处理绑定项目及其子目录；其他项目的事件不读写该项目账本、不注入上下文、不作权限决定。旧安装需在真实 TTY 重新运行 setup 并确认 hooks 更新，源码更新本身不会改写用户配置。
- 每一步拒绝即停止；失败或中止时，结果中的 `rollback` 给出已完成步骤的 disable/restore 命令，不删除账本历史。

## Connect：接入已有项目

```sh
ano connect ui --root "/absolute/path/to/project"
ano connect plan --root "/absolute/path/to/project"  # 只读预检，不创建 .ano
ano connect --root "/absolute/path/to/project"       # 自动预检并接入
ano connect status --root "/absolute/path/to/project"
ano connect resume --root "/absolute/path/to/project"
ano connect watch --root "/absolute/path/to/project" --interval 1000 # 显式前台持续刷新
ano recall --source connected --query "下一步" --root "/absolute/path/to/project"
ano connect export --root "/absolute/path/to/project"
ano connect handoff --root "/absolute/path/to/project" # 当前报告阻止接管，非零退出
ano dashboard --root "/absolute/path/to/project" --port 0 # 只读本机任务看板
```

### 实时任务看板（M24）

`ano dashboard [--root <path>] [--port <0-65535>]` 只监听 `127.0.0.1`，提供可视化任务看板和只读 JSON/SSE 接口；不写 `.pm/` 或 `.ano/`。默认趋势显示当前本地日，今日 KPI 固定为今天；历史支持年、月、ISO 周（周一开始）、日和小时。界面可选显示时区，并按任务状态、类型、优先级、里程碑、记录作者、标签、声明文件、步骤、验证记录、创建时间与停滞状态筛选。

- 当前状态分布是 PM 当前快照；今日新建/开始/完成/更新是从已记录的任务时间字段推导，不表示完整历史状态迁移。任务状态事件日志未作为 PM changelog 持久化时，看板会显示缺失说明。
- 会话活动来自 `.pm/sessions.json` 摘要；没有任务归属的摘要不推断关联。未记录的负责人、验证、时间戳等字段会显示“未提供/不可用”；作者不是负责人。
- 页面通过 `.pm` 文件变更 watch + SSE 推送新快照，不以毫秒轮询。看板显示的是当前文件投影；端到端延迟受本机文件系统、进程负载和浏览器影响，尚未作固定毫秒级 SLA 承诺。
- API：`GET /api/dashboard`；实时流：`GET /events`。二者都只读、仅 loopback、受 Host/URL/筛选范围校验。服务启动后按 Ctrl+C 停止。

### ZCode UI Plugin 侧栏（M25 / T-203）

M25 由 Administrator 于 2026-12-02 具名授权。`plugins/ano-dashboard` 是 resource-only MCP companion：它提供 MCP Apps 页面和 dashboard JSON resources，`tools/list` 为 0；现有 ANO MCP server 仍恰为 7 个工具，未修改。

- 支持目标：ZCode Desktop 本地工作区的**会话侧栏**；文档没有确认 Code 编辑器内部右侧停靠，不宣称该能力。
- 构建：`npm run build:all`（先编译共享看板，再生成 `plugins/ano-dashboard/dist/server.mjs` 与 MCP App HTML/客户端 bundle）。产物随源目录构建，不依赖原仓库 `node_modules`。
- 手动测试：在 ZCode 的 **Plugin Marketplace → Add → Add Plugin Marketplace** 添加 `<checkout>/plugins`，在 **Personal → dev-agent-nihil-obstat-m25** 安装 `ano-dashboard@dev-agent-nihil-obstat-m25` 0.2.4；管理入口为 Settings → Plugins。创建新的 Desktop 本地工作区任务，选择插件并打开 ANO 任务观测台。
- 验收提示：`打开 ANO 任务观测台，查看当前任务、筛选进行中任务，并检查历史性能基准的来源和限制。`
- 数据范围：只读当前工作区 `.pm/{tasks,sessions,roadmap,changelog}`；页面不接收 root/path，不修改 `.pm`/`.ano`，不安装其他客户端配置。
- 性能卡显示有来源的历史本机实测，不是实时监控；没有采集数据时显示「未采集」。
- 当前状态：源码、构建和资源协议测试已提供；实际插件安装与宿主侧栏试用必须人工执行，不预先标成已验收。

#### M26 实时操作监控与逐次日志（T-204）

0.2.0 起新增「实时操作监控」，历史基准仍保留为对照，不混作实时指标。每次资源读取/筛选/刷新均记录：

- 宿主到页面的桥接往返耗时、服务端快照构建耗时、响应字节数、任务数、时间和成功/失败；
- 默认每 3 秒读取一次，也可选择 1/5 秒或手动；暂停/继续不会清空已记录日志；
- 页面最多保留 100 条当前会话操作，服务端进程同样最多 100 条，不写 PM/ANO 账本；
- 「导出本次日志」在本地生成 JSON，包含客户端桥接数据和关联的服务端操作数据，不调用外部服务。

该监控只覆盖**看板自身资源读取和 MCP Apps 桥接**，不是宿主 CPU、内存、系统网络、所有工具调用或完整 APM。宿主未提供指标时显示未采集，不伪造监控值。更新到 0.2.4 后需重启 ZCode，再打开面板验证。

#### 0.2.2 数据质量提示

- 缺失字段按全项目统计数量并列出有界的任务 ID 样例，不因当前筛选或显示条数而低报；负责人只读取明确的 `assignee`，不从 `author` 推断。
- 尚未开始、尚未完成属于状态说明，不等同于时间戳缺失；只有已开始的任务缺 `started_at`、已完成的任务缺 `completed_at` 才列入对应质量问题。
- 数据源读取问题、可补录字段缺失与“完整状态迁移日志未采集”能力限制分开显示。看板不回写历史数据，也不从创建时间补造开始时间。

#### 0.2.3 首屏快照刷新修复

- 已安装插件从相邻文件加载客户端 bundle，每次读取 MCP App UI 资源时重新投影当前工作区，不再复用构建时或服务启动时的任务快照。
- 首屏 HTML 与后续 JSON 刷新共用看板渲染与数据质量规则；更新已安装版本后需重启 ZCode，已打开的旧面板不视为新版本验收结果。

#### 0.2.4 MCP App 内容检查修复

- HTTP/SSE 依赖检查只扫描 MCP Apps 客户端脚本，不再把任务标题或其他用户数据中的 `fetch(`、`new EventSource(` 等普通文本误判为客户端依赖。
- 客户端代码仍禁止 HTTP/SSE 依赖；渲染到 HTML 的项目文本继续转义。更新插件后需重启 ZCode，再用含这些字样的任务文本验证面板。

### 迁移为 ANO 主导（M7）

```sh
ano migrate plan --root "/absolute/path/to/project"                                  # 只读预检，零写
ano migrate apply --root "/absolute/path/to/project" --expected-source-digest <sha256>
ano migrate status --root "/absolute/path/to/project"                                # 来源与原生任务对账
ano migrate reconcile --root "/absolute/path/to/project"
```

`plan` 只读 `.pm/` 并给出任务映射、来源摘要与冲突；`apply` 必须回传 `plan` 的 `sourceDigest`，来源在计划后变化或摘要不匹配时拒绝且零写。迁移只写 `.ano/ledger`，不改写 `.pm/`。来源 `done` 映射为 `in_progress + verified=false`，不能直接成为 ANO `done`。MCP 侧对应 `track(kind=connection, operation=migrate_plan|migrate_apply|reconcile)`。

备份与人工 cutover：

```sh
ano migrate backup --root "/absolute/path/to/project"
ano migrate list-backups --root "/absolute/path/to/project"
ano migrate restore --root "/absolute/path/to/project" --backup-id <id>
ano connect cutover status --root "/absolute/path/to/project"
ano connect cutover confirm --root "/absolute/path/to/project" --name <human> --role <role> --statement <text> --source-digest <migrate-plan-digest> --backup-id <id> --confirm
```

`handoff` 仅在迁移对账干净、存在校验通过的备份且具名确认绑定当前摘要与备份时 `ready=true`；否则返回具体 blocker。确认动作不修改客户端配置、不停用 PM-mcp。

`ano connect ui` 输出仅本机授权地址，打开后点击开始使用；不需要编辑项目配置。Connect 允许非 Node、非 Git 根目录，代码验证功能仍遵守原有环境要求。只读取选定根目录下的 `.pm/`；不修改 `.pm/`、全局配置或 `AGENTS.md`。默认 `connect`/`status` 不自动持续同步；显式运行 `connect watch` 时，ANO 在前台按周期刷新只读快照，不写回 `.pm/`，可用 `--max-cycles` 有界运行或由中止信号停止。

完整说明、数据范围与退出边界见 [connect.md](connect.md)。导出包包含原始历史，视为敏感资料；不要默认发送外部服务或提交版本库。

## 强制接管（M10 / ADR-006）

强制接管把一个**已授权项目**的旧 PM-mcp 主写降级为只读，由 ANO 主写任务、记忆、验收与 DAG。它是一次显式授权 + 六阶段事务 + 三态可恢复状态机；未授权项目仍是 Connect 普通模式（PM-mcp 主写、ANO 只读）。接管不改变宿主权限、不自动批准、不自动发布、不读取秘密。协议见 [takeover.md](takeover.md)。

### 一次授权与接管

```sh
ano takeover grant --root "/absolute/path/to/project" \
  --scope tasks,memory,acceptance,dag \
  --granted-by "具名人工" --role "角色" --statement "授权 ANO 接管本项目"
ano takeover apply --root "/absolute/path/to/project" --authorization-id <64位sha256> --confirm
ano takeover status --root "/absolute/path/to/project"
```

- `grant` 只写 `.ano/takeover/authorization.json`，不改 `.pm/`、`AGENTS.md`、MCP 配置或用户级配置；返回的 `authorization.authorizationId` 用于 `apply`。
- `--scope` 必须是 `tasks|memory|acceptance|dag` 的逗号分隔子集且去重；四项缺一不可，否则 `apply` 因受管 `AGENTS.md` 段无法安装而拒绝（`grant` 本身允许子集）。
- `--granted-by`/`--role`/`--statement` 均必填；`--granted-at <iso>` 可选，默认当前 UTC。
- `apply` 必须同时给出 `--authorization-id`（64 位 sha256 十六进制）与显式 `--confirm`；缺任一即拒绝且零写。六阶段 `prepared→migrated→reconciled→verified→installed→active` 完成后策略为 `enforced`，退出码 0；任一阶段失败记 `aborted`，`active` 之前零主写副作用。
- 授权绑定 canonical root；跨 root 调用拒绝，移动或复制项目后需重新 `grant`。同 `(authorizationId, sourceDigest, backupHash)` 重放返回既有记录，不重复备份。

### 状态检查

```sh
ano takeover status --root "/absolute/path/to/project"
```

输出 `state`、`policy`、`authorization`、`transaction`/`transactions`、`hostCapability`、`baselineDigest`、`enforcedAt`、`artifacts`；`enforced` 时附只读 `drift` 报告。策略或日志损坏时 `state=unknown`（退出码 1），不会猜成 `disabled`。`hostCapability` 在 CLI/MCP 路径固定为 `degraded`。

### 退出、恢复与撤销

```sh
ano takeover disable --root "/absolute/path/to/project" --confirm
ano takeover recover --root "/absolute/path/to/project" --confirm
ano takeover revoke --root "/absolute/path/to/project" --confirm
```

- `disable`：`enforced → recovery`；受管 `AGENTS.md` 段声明先翻转为 `recovery`，权威切换失败时回滚声明。
- `recover`：`recovery → disabled`；用校验通过的备份恢复 `.pm/`、移除受管段（还原原字节）、状态转 `disabled`。接管期间 ledger 事件、备份目录与事务日志保留。
- `revoke`：写 `revokedAt`，授权永久失效；`enforced` 时同时转 `recovery`，`disabled` 时只写 `revokedAt`。已撤销授权不能 `apply`。
- 三者都需要显式 `--confirm`；`recovery` 中不能 `revoke`，需先 `recover`。
- `revoke` 后仍可 `recover`（`allowRevokedRemoval` 仅用于移除受管段）；要再次接管须重新 `grant` 并走完六阶段。

### DAG 激活决策（T-210）

```sh
ano dag activate --root "/absolute/path/to/project" \
  --plan "/absolute/path/to/project/scripts/orchestration/<milestone>-plan.json" \
  [--sessions <session-observations.json>] \
  [--host-capability <full|degraded>] [--host-dispatch] \
  [--model-response <model-output.json>] [--ttl-ms <n>]
```

- 只读决策面：读取接管策略、PM 编排台账、里程碑 plan 与可选会话观测，输出 `ano.dag-activation-result/1`，`verdict` 只有 `activate` 与 `hold`。
- 硬门禁由代码执行，模型无法绕过：接管须为 `enforced` 且授权含 `dag` scope、须有目标与可核验验收标准、编排状态须为 `ready`、须有有限成本预算、宿主须已实测可真实派发会话、plan 不得有未知依赖或环。
- 模型适配器不内置传输：调用方可用 `--model-response` 提供一份模型输出。格式非法、含多余字段、判定为 `hold` 或被任务文本诱导时一律保持原状，不会放行。
- 决策绑定当前目标、plan、源码指纹与授权 ID，并带有效期；任一项变化后旧决策立即失效，必须重新判定。
- 该命令不创建会话、不改任务、不开 gate、不批准权限、不发布、不 cutover，也不写 `.pm/` 或 `.ano/`。CLI 不暴露执行器，因此激活仍需宿主工作流在取得授权后显式执行。
- 与既有 Gate 不同：本结果是「是否适合开始 DAG」的建议，不携带 `evidence_id`，不能当作任务完成证据。

### 每轮 workflow 草案（T-212）

```sh
node scripts/orchestration/workflow-round.ts \
  --root "/absolute/path/to/project" \
  --plan "/absolute/path/to/project/scripts/orchestration/<milestone>-plan.json" \
  [--milestone <id>] [--max-concurrency 1-8] [--sessions <file>] \
  [--host-capability <full|degraded>] [--host-dispatch]
```

- 只读草案：读接管策略、PM 编排台账、plan 与可选会话观测 → 先问激活决策 → 只有 `activate` 才复用既有 `roundPlan` 产出该轮动作计划（`dispatch`/`adopt`/`wait`/`verify`/`blocked` 等）。
- 全程零写：`.pm/orchestrator.json`、`.pm/orchestration-state.json`、`.pm/tasks.json` 与其他 PM 记录保持字节不变；输出 `ano.dag-workflow-round/1`。
- 退出码：`0` 表示已放行且有动作；`1` 表示保持原状（`verdict: hold`，`actions: []`）；参数错误为 `2`。
- 用途是给外部定时任务/workflow 当第一步：判定不通过就记录原因退出，通过则把动作计划交给宿主执行。真正的开轮、创建会话与证据记账仍由宿主调用 PM `record_round` 完成。
- 已实测：沙箱中 `activate` 产出 `dispatch T-1`；轮次进行中时草案拒绝并发开轮；收轮后 PM 停滞计数按预期递增，空转会被 PM 自身拦截。
- `--plan-contract <contract.json>`（M28，可选）：在激活判定前与产出动作前各校验一次版本化计划契约，要求节点 id、依赖、责任文件、目标、`pm.task.accepted` 验收条件与 `max_attempts` 预算同 PM plan/任务逐项一致；契约文件字节在两次校验之间变化即失败。契约 `version` 必须为 `0`——当前调度器没有人工复核计划变更的审批路径，非 genesis 版本 fail-closed。
- 有契约时 `max_attempts` 会真正生效：`runtime.attempts` 达到上限的任务改为 `blocked`，不再重复派发；`recover` 续同一会话不消耗新 attempt。
- 经 `roundPlan`/`workflow-round` 产出的 `dispatch`/`recover` 动作，其 `prompt` 都会附加任务上下文包：范围限于任务声明文件、依赖文件与相关账本 note/治理记忆，秘密与越界路径直接拒绝，源码单文件超过 256 KiB 或不可读时只记录摘要与原因，包内文本一律标记为不可信引用数据。直接调用 `schedule()` 的低层路径不受影响。

### 只读记忆候选审查（M28，T-216 生产接入）

```sh
node scripts/orchestration/memory-candidate-review.ts \
  --root "/absolute/path/to/project" \
  --task <task-id> --evidence-id <gate-evidence-uuid> \
  --claim "<claim text>" --applicability "<scope text>" \
  --source-file <project-relative-path> --reviewer <reviewer-id>
```

- 只读：不写账本、不创建候选记录、不晋级 Memory，输出 `ano.memory-candidate-review/1`，其中 `persisted` 与 `promotionPerformed` 恒为 `false`。
- 证据必须来自**已提交**账本事件 `evidence.recorded`，且 `ok=true`、存储 verdict 为 `done`、`evidenceId`/`taskId` 与 `test_files` 三方一致；ANO 任务投影也必须已由同一 Gate evidence 完成。
- 源码指纹必须等于当前项目源码指纹，否则判为 stale 并拒绝；`--source-file` 必须在任务声明文件内。
- verifier 身份取自证据事件的实际 ledger actor，不能由调用方指定；reviewer 与 actor 相同则返回 `REVIEWER_NOT_INDEPENDENT`。
- **限制**：reviewer 是调用方提供的字符串，未做身份认证。该结果最多是「可提交人工复核的建议」，不构成身份证明，也不能替代人工晋级决定。

### Harness 效率闭环：少读噪音，不丢证据

本节把“Token 效率、注意力效率、复用效率”作为现有 ANO 工作流的使用与评估约定，不宣称新增了宿主拦截、自动摘要或完整 APM 能力。

| 维度 | 复用的 ANO 能力 | 当前不能据此声称 |
|---|---|---|
| Token 效率 | M28 任务上下文包按任务范围编译；`context_budget` 限制 AnchorProbe 候选节点数（不是 Token 数）；M29 资源策略可约束预留 token 预算。 | M29 fixture 的 `base_tokens` 是模拟输入；observed-host 的 `tokens` 是调用方提供、只做预算校验的数据，不是 ANO 实测或报告的模型用量；当前没有可验证的跨宿主真实 token 账单。 |
| 注意力效率 | M29 模拟结果给出通过率、虚拟关键路径、单位验收成本、冲突/返工/恢复率、权限与预算违规，以及相对单并发的质量非劣判定；observed-host 可接受带证据的调用方汇总；M28 显示上下文来源、遗漏和冲突。 | M29 不启动宿主或采集人工操作；人工介入次数、等待时间和救火耗时尚无真实宿主测量。 |
| 复用效率 | M29 报告绑定 fixture/config/seed 摘要并可重复运行；版本化 DAG 计划、任务 checkpoint、来源指针、session summary 与只读记忆候选审查可供断点恢复和复用。 | 摘要和派生上下文不是权威原文，也不能替代 Gate 证据或自动晋级为长期记忆。 |
| 质量底线 | `verify` 的真实测试结果、源码指纹与 Gate `evidence_id` 绑定；效率比较必须维持相同验收门槛。 | Token 下降、模拟吞吐提高或测试命令成功，单独都不证明质量持平或真实端到端提效。 |

日常执行时，主对话先呈现**结论、状态、关键差异、失败原因/退出码、证据或 artifact 位置、下一步**；大段 stdout/stderr、追踪日志和完整 diff 留在可读取的原始制品中，按需打开。不得只回传“成功”而丢掉失败、错误码、退出码、关键差异或证据来源；宿主未保存原始制品时，应明确标注“未留存”，不能把摘要说成原文证据。ANO 的 `source_read=true` 可按权威快照分页取回 ANO 账本、PM 任务或项目文件原文；它不代表能取回任意宿主工具的 stdout/stderr。

做效率对照时固定同一任务集、计划版本、预算和验收条件；分别报告实际观测值、模拟值与缺失值，不把缺失当成零。至少同时看单位验收产出的成本、失败/返工与恢复、人工介入，以及 Gate 质量结果。只有在同等质量下减少模型消耗和人工排障、并且产物能凭 checkpoint 与来源证据复现，才算真实提效。当前 M29 是确定性本地评测，真实宿主派发与人工注意力指标仍属未验证；M30 Dashboard 遥测仅覆盖其自身资源读取，不是宿主完整 APM。

### 权限边界

- 接管授权是项目内本地记录，不是 token：不改变 MCP 工具权限、不代批 PermissionRequest、不改宿主批准策略、不改用户级配置。
- 宿主无输出拦截接口，hooks 是工具级闸门且未用于 ANO，无自动启动/自动批准能力；`hostCapability=degraded`。权限仍需具名人工在宿主处理，新会话权限不能由 ANO 代批。
- 发布 approve、attest、release approve、sync、push 仍是具名人工动作，不暴露给接管工作流，也不由接管自动触发。

### 旧 PM 只读

- `enforced` 下旧 PM（PM-mcp 与 `.pm/`）是只读角色：`brief`/`handoff` 报告 `legacyPm=read-only`；ANO 的 `track`/`note`/`verify` 写 ANO 账本，不向 `.pm/` 回写。
- `enforced` 下旧源 `migrate apply` 等 Connect 写路径被拒绝并给出提示；外部写入 `.pm/` 只产生漂移报告（`.ano/takeover/drift/`），不自动双写或回写，对账报告转 `stale`。
- PM-mcp 停用仍是用户手动动作；接管不自动停用、不改客户端配置。

## ZCode 接入（用户级唯一登记）

本仓库的 `ano` 只登记一次：用户级 `~/.zcode/cli/config.json` 的 `mcp.servers.ano`。工作区 `.zcode/config.json` 保持空容器，继承用户级登记，避免同名来源冲突：

```json
{
  "mcp": {
    "servers": {}
  }
}
```

如果改走**单项目固定配置**，也可以只在工作区 `.zcode/config.json` 注册 `ano`（以下为可选形态，不能与用户级 `ano` 同时启用）：

```json
{
  "mcp": {
    "servers": {
      "ano": {
        "type": "stdio",
        "command": "node",
        "args": ["/absolute/path/to/ano/dist/surface/mcp.js"],
        "cwd": "/absolute/path/to/project",
        "env": { "ANO_ROOT": "/absolute/path/to/project" },
        "enabled": true,
        "timeoutMs": 60000
      }
    }
  }
}
```

- `command`、`args[0]`、`cwd`、`env.ANO_ROOT` 必须是**绝对路径**；不要写裸 `node` 或相对路径。Windows 的 JSON 反斜杠要写成 `\\`；含空格路径直接作为 JSON 字符串即可。
- 单项目固定配置中 `env.ANO_ROOT` 与 `cwd` 应指向同一工作区，服务器据此决定 `.ano/` 的位置；用户级多项目登记不设置二者。
- 修改配置后必须在 ZCode **Settings → MCP** 中重启/重连 `ano`，必要时重启客户端；否则当前会话仍使用旧进程和旧环境。
- 真实验证：`npm run build && node scripts/verify-zcode-mcp.ts`（解析实际生效的 `ano` 登记、拒绝用户级/工作区双登记、真实 stdio 连接、恰 7 工具、写 `docs/evidence/zcode-mcp.json`）；`node --test test/integration/zcode-config.test.ts`（去重契约 + 临时目录真实启动 + 证据未过期校验）。
- 七工具均已接通声明范围；原生 `track` 仅 `task/create`，接入走 `connection` 分支；release verify 需要真实 `artifact_path`；`audit` 覆盖本地五个 scope，联网需 `confirm=true`。baseline approve、attest、release approve、sync、push 不暴露给 MCP。
- 换机器或移动仓库后必须更新用户级 wrapper、Node 绝对路径（如使用单项目配置则还有 `args[0]`/`cwd`/`ANO_ROOT`）并重新验证。完整说明见 [zcode-integration.md](zcode-integration.md)。

## 多客户端自适应接入（M11 / ADR-007）

`ano` 用统一能力探针按宿主真实能力分层报告并自动降级。客户端接入是 **CLI-only**，不新增第八个 MCP 工具。默认**只读探测**：`doctor clients` / `doctor client <id>` 只读取证，零写、不读真实会话内容、不回显秘密。写配置是单独的显式授权流程。

### 探测（只读，默认零写）

```sh
ano doctor clients [--json] [--root <path>] [--home <path>] [--env KEY=VALUE] [--probe-path <dir>] [--timeout-ms <ms>]
ano doctor client <id>  [--json] [--root <path>] [--home <path>] [--env KEY=VALUE] [--probe-path <dir>] [--timeout-ms <ms>]
```

- `cloudcode` 解析为 `claude-code`（alias）；未知 id 拒绝（exit 2）。
- 输出 `ano.client-doctor-report/1` / `ano.client-report/1`：九层 `detected/configured/mcp/tools/brief/instructions/orchestration/history/output-interception`，每层含 `verdict/evidence/at/version/source/limitations`。
- `inspect` 不做 stdio 握手，因此 `mcp/tools/brief` 在纯 `doctor` 下恒为 `unavailable`；`validated` 只能来自真实 stdio 验证（见下表 ZCode 依据）。

### 安装（显式授权 + 备份 + 原子写）

```sh
ano clients install <id> --granted-by <name> --statement <text> \
  --scope <detect|inspect|config|install|restore>[,...] \
  [--confirm] [--dry-run] [--config-scope <user|project|workspace>] \
  [--config-path <path>] [--home <path>] [--role <role>] [--granted-at <iso>] [--json]
```

- **默认 dry-run，零写**。只有同时给出 `--confirm` 且未显式 `--dry-run` 才应用。显式 `--dry-run` 退出码 0；未显式 `--dry-run` 的 dry-run 退出码 1（表示未应用，不是失败）。
- `--scope` 必须包含 `config` 与 `install`；`--granted-by`/`--statement` 均必填；`--granted-at` 必须是 ISO-8601 UTC。
- `--config-scope` 默认 `project`；`--config-path` 显式覆写必须位于声明作用域内（`user`→home，`project`/`workspace`→root），敏感文件名/目录（`.env*`、secrets/credentials/token/private-key、`credentials.json`、`id_rsa`/`id_ed25519` 等）拒绝且零写。
- apply 前：内容哈希备份（`.ano/clients/backups/<clientId>/<id>/` + manifest）、`beforeHash` 漂移检查、原子合并（只增改 `ano`，保留其他 MCP 服务与未知字段）、提交安装记录；失败回滚，不留半写状态。
- 可写客户端：`claude-code`、`codex`、`cursor`、`opencode`。`qoder`/`dsh`/`pi`/`zcode` 如实拒绝写；`codex` 因 TOML v1 只读，即使授权齐备也只返回 dry-run。

### 恢复（只接受校验通过且绑定同一目标的备份）

```sh
ano clients restore <id> --backup-id <id> --granted-by <name> --statement <text> \
  --scope <detect|inspect|config|install|restore>[,...] \
  [--confirm] [--dry-run] [--config-scope <user|project|workspace>] \
  [--config-path <path>] [--home <path>] [--role <role>] [--granted-at <iso>] [--json]
```

- `--scope` 必须包含 `restore`；`--backup-id` 必填。
- 只恢复 manifest 校验通过、且 `targetPath` 与当前解析目标一致的备份；不匹配拒绝。默认 dry-run，`--confirm` 才写。

### 每个客户端的真实支持状态与降级语义

五列口径：MCP = 核心五层最弱值（只表示 ANO 包可配置并调用七工具）；规则接管 = `instructions`（只读上限 `degraded`）；DAG = `orchestration`（无公开派发接口时为 `degraded` + `explicit-workflow`）；历史 = `history`；输出拦截 = `output-interception`。

| 客户端 | MCP | 规则接管 | DAG | 历史 | 输出拦截 | 降级语义 |
|---|---|---|---|---|---|---|
| ZCode | `validated`（限可配置+七工具） | `degraded` | `degraded` | `unavailable` | `unavailable` | 受管段只读；显式工作流；宿主无拦截/自动启动/自动批准（`hostCapability=degraded`） |
| Claude Code / cloudcode | `degraded` | `degraded` | `degraded` | `unavailable` | `unavailable` | 本机无 `claude` 可执行、未读真实配置；`CLAUDE.md` 受管段只读检测 |
| Codex | `degraded` | `degraded` | `degraded` | `unavailable` | `unavailable` | TOML v1 只读，apply 拒绝；`AGENTS.md` 受管段只读检测 |
| Cursor | `unavailable` | `unavailable` | `unavailable` | `unavailable` | `unavailable` | 本机未安装，前置不成立；配置格式仍为 `assumed` |
| OpenCode | `unavailable` | `unavailable` | `unavailable` | `unavailable` | `unavailable` | 本机未安装，前置不成立；路径口径差异保留为限制 |
| Qoder | `degraded` | `unavailable` | `unavailable` | `unavailable` | `unavailable` | 有目录无版本；无 `ano` 条目；规则/派发仅公开假设，未实测 |
| DSH | `unavailable` | `unavailable` | `unavailable` | `unavailable` | `unavailable` | 客户端 `status='unknown'`，只探测不猜，永不 `validated` |
| Pi | `unavailable` | `unavailable` | `unavailable` | `unavailable` | `unavailable` | 同上 |

- ZCode 的 `validated` 依据 T-055 真实 stdio、`test/integration/mcp.test.ts` 9/9 与 `docs/evidence/zcode-mcp.json`，不来自 `doctor` 的 `inspect`。
- 不放大：MCP 握手成功 ≠ `configured` ≠ 完整接管；`brief` 成功 ≠ 宿主自动启动/自动批准。合成 fixture 只证明机制，不证明真实客户端兼容。
- 完整矩阵与机器可读版本见 [client-compatibility.md](client-compatibility.md) §11 与 [evidence/client-support-matrix.json](evidence/client-support-matrix.json)。

## 全 24 工具接入 / 恢复指南（M12 / ADR-008）

M12 把客户端目录扩展到 24 个（ADR-008 的 21 个编码工具 + M11 既有的 `opencode`/`pi`/`zcode`）。接入仍是 **CLI-only**，默认只读 + dry-run；写配置是单独的显式授权流程。完整矩阵见 [client-compatibility.md](client-compatibility.md) §12/§13 与 [evidence/client-support-matrix.json](evidence/client-support-matrix.json)。

### 探测（只读，默认零写）

```sh
ano doctor clients [--json] [--plan] [--root <path>] [--home <path>] [--env KEY=VALUE] [--probe-path <dir>] [--timeout-ms <ms>]
ano doctor client <id> [--json] [--root <path>] [--home <path>] [--env KEY=VALUE] [--probe-path <dir>] [--timeout-ms <ms>]
ano clients plan [--json] [--root <path>] [--home <path>] [--env KEY=VALUE] [--probe-path <dir>] [--timeout-ms <ms>]
```

- `doctor clients` 报告全 24 客户端目录（可加 `--plan` 同时渲染接入计划）；`doctor client <id>` 在九层能力外增加四列：公开来源 / 探测 / 配置候选 / 能力；`clients plan` 渲染统一接入计划，每行给出 `route=mcp|rules|cli|explicit-workflow|skip`。
- 别名：`cloudcode`→`claude-code`，`dsh`→`deepseek-harness`；未知 id 拒绝（exit 2）。
- 探测只读取证：零写、不读真实会话内容、不回显秘密（D3 脱敏）；`inspect` 不做 stdio 握手，`mcp/tools/brief` 在纯 `doctor` 下恒为 `unavailable`。
- 全适配 ≠ 全部 `validated`：路线存在只表示有可执行接入路径或明确降级；仅 `zcode` 为 `validated`。

### 安装（显式授权 + 备份 + 原子写）

```sh
ano clients install <id> --granted-by <name> --statement <text> \
  --scope <detect|inspect|config|install|restore>[,...] \
  [--confirm] [--dry-run] [--config-scope <user|project|workspace>] \
  [--config-path <path>] [--home <path>] [--role <role>] [--granted-at <iso>] [--json]
```

- **默认 dry-run，零写**：只有同时给出 `--confirm` 且未显式 `--dry-run` 才应用。显式 `--dry-run` 退出码 0；未显式 `--dry-run` 的 dry-run 退出码 1（表示未应用，不是失败）。
- **显式授权三要素**：`--granted-by`/`--statement` 均必填，`--scope` 必须包含 `config` 与 `install`；`--granted-at` 必须是 ISO-8601 UTC。
- `--config-scope` 默认 `project`；`--config-path` 显式覆写必须落在声明作用域内（`user`→home，`project`/`workspace`→root，D1 修复），敏感文件名/目录（`.env*`、secrets/credentials/token/private-key、`credentials.json`、`id_rsa`/`id_ed25519` 等）拒绝且零写（D2 修复）。
- **备份 + hash 绑定 + 原子写**：apply 前内容哈希备份到 `.ano/clients/backups/<clientId>/<id>/` + manifest；`beforeHash` 漂移检查；原子合并只增改 `ano`、保留其他 MCP 服务与未知字段；提交安装记录；失败回滚，不留半写状态。
- 可写客户端：`claude-code`、`codex`、`cursor`、`opencode`；`qoder`/`dsh`/`pi`/`zcode` 如实拒绝写；`codex` 因 TOML v1 只读，即使授权齐备也只返回 dry-run。

### 恢复（只接受校验通过且绑定同一目标的备份）

```sh
ano clients restore <id> --backup-id <id> --granted-by <name> --statement <text> \
  --scope <detect|inspect|config|install|restore>[,...] \
  [--confirm] [--dry-run] [--config-scope <user|project|workspace>] \
  [--config-path <path>] [--home <path>] [--role <role>] [--granted-at <iso>] [--json]
```

- `--scope` 必须包含 `restore`；`--backup-id` 必填。
- 只恢复 manifest 校验通过、且 `targetPath` 与当前解析目标一致的备份（hash 绑定）；不匹配拒绝。默认 dry-run，`--confirm` 才写。

### 边界

- **不自动修改真实客户端配置、不读取真实会话或秘密**；任何写操作必须用户显式授权。
- 除 ZCode 外无真实客户端安装，`configured/mcp/tools/brief` 真实兼容未实测；`history` 全层 `unavailable`、输出拦截全 `unavailable`。
- 21 个 ADR-008 工具在 T-091 收口时均为 `unverified`，本终态仍全部为 `unvalidated`；24 行矩阵中唯一 `validated` 是 M11 既有的 `zcode`。

## 真实项目扫描根与只读接入（M13 / ADR-009）

仓库根没有 `package.json`、Node manifest 在 `server/package.json` 的嵌套项目现在可直接扫描。三个根语义独立：

| 根 | 含义 | 默认 | 用途 |
|---|---|---|---|
| `gitRoot` | Git 仓库根 | 从 `--root` 向上找 `.git` | `.ano/` 存储、扫描边界 |
| `pmRoot` | 权威 `.pm` | = `gitRoot` | 迁移、接管、任务计数 |
| `sourceRoots` | 源码扫描根（可多个） | 从 `gitRoot` 向下发现含 `package.json` 的目录 | 指纹、图、brief/explore |

### 指定 Git 根与嵌套包发现

```sh
ano brief --root "/绝对/仓库根"              # 根无 package.json 也可用
ano explore crawler --root "/绝对/仓库根"
ano rebuild graph --root "/绝对/仓库根"
ano connect plan --root "/绝对/仓库根"       # 只读预检，零写
```

- 发现从 `gitRoot` 向下 BFS，默认最大深度 3；跳过 `node_modules`/`.git`/`.pm`/`dist`/`.venv` 等排除目录与符号链接。
- 多候选默认取最近层全部（monorepo 语义，如 `client`/`server`/`workbench`）；`onAmbiguity='error'` 或要求单根时报 `AMBIGUOUS_SOURCE_ROOTS`。
- 从 `server/` 等源码根进入，`gitRoot`/`pmRoot` 仍解析到仓库根，`server/.pm` 记入 `ignoredPmRoots`，不会把源码根当 PM 根。
- 显式把同一根同时当 PM 根与源码根报 `ROOT_ROLE_CONFLICT`；`sourceRoot` 越出 Git 根报 `SOURCE_ROOT_OUTSIDE_GIT_ROOT`。

### 只读探测与排除复用

- 扫描默认只读：读取 `.pm/project.json` 的 `scan_ignore` 并优先于默认排除集，**不改写该文件**；可用 `.ano/project.json` 声明 `sourceRoots`/`exclude`/`include`/`followLinks`/`maxFileBytes`/`timeoutMs`/`maxDiscoverDepth` 等。
- 符号链接默认不跟随、不读目标、不删除，逐条记 `skipped-link`；`followLinks=true` 时做环路与逃逸检测，越界记 `LINK_ESCAPE`。
- 大文件（默认 >64 MiB）走 4 MiB 分块流式 sha256；`EBUSY`/`EACCES` 分别记 `busy-file`/`permission-denied`，顶层 `degraded`，不抛整树。
- `brief`/`explore`/`rebuild graph` 共享同一扫描配置与预算；缓存命中不全扫，构建超时保留旧快照并标 `stale`。

### 超时行为

- 默认 `timeoutMs=50000`（< MCP 60 秒），与 `maxFiles=200000` 共享同一 `deadline`。
- 预算耗尽返回 `status='timeout'` + `partial=true` + `completed{files,bytes,elapsedMs}` + `budget` + `reason`；`status='ok'` 时文件数必须 > 0，禁止 `files=0` 冒充正常。
- 图构建超时保留旧快照并标 `stale=true`，绝不返回空快照；刷新需显式 `ano rebuild graph`。

### 迁移与接管的显式授权流程

迁移与接管一律读仓库根 `.pm`（`pmRoot=gitRoot`）：

```sh
ano migrate plan --root "/绝对/仓库根"        # 只读预检
ano migrate apply --root "/绝对/仓库根" --expected-source-digest <sha256>
ano takeover grant --root "/绝对/仓库根" --scope tasks,memory,acceptance,dag \
  --granted-by "具名人工" --role "角色" --statement "授权 ANO 接管本项目"
ano takeover apply --root "/绝对/仓库根" --authorization-id <64位sha256> --confirm
```

- `grant` 只写 `.ano/takeover/authorization.json`；`apply` 必须回传 `grant` 返回的 `authorizationId` 与显式 `--confirm`，四个 scope 缺一不可。
- 授权绑定 canonical 项目根（仓库根）；源码根的 `.pm` 不参与迁移/接管。接管完整语义见 [takeover.md](takeover.md)。
- **真实项目未被接管**：M13 对真实电商项目仅做只读扫描验收；未执行 `takeover grant/apply/revoke/disable/recover`，也未执行迁移写路径。接管需具名人工显式授权与 `--confirm`。

## 结构智能使用（M14 / ADR-010）

结构能力经**服务层入口**提供；七工具 schema 与 CLI 未为新能力增设参数（MCP `explore` 仍是符号级 `query`，`track`/`verify` 的 strict schema 不接受 `with_structure_risk`/`structure`/`review_items`）。文件级查询、批量分析与风险计划由集成方/脚本直接调用 `src/surface/service.ts` 的导出函数。

### 文件级查询与探查留痕

```ts
import { structureFileQuery } from './src/surface/service.ts';
await structureFileQuery(root, { file: 'server/services/outageAlarm.js', kind: 'outline' });
await structureFileQuery(root, { file: 'server/services/outageAlarm.js', kind: 'impact', maxDepth: 3 });
// 符号级：ref 指向 symbol id/qualifiedName；写事件但不计入文件覆盖
await structureFileQuery(root, { file: 'src/a.ts', kind: 'outline', ref: 'a' });
```

- `kind='outline'|'impact'`；`file` 必须是相对 POSIX 路径（1..1024），绝对路径拒绝。
- 每次真实文件级查询追加一条 `structure.queried` 事件（绑定 `graph_revision`、强制 `idem_key`）；同键同参返回 `duplicate:true`，不重复计数。
- `brief` 的 `memory.unexploredChanges.exploredFiles` 只取当前 revision 的 `granularity=file` 投影；符号级查询不计覆盖；revision 变化后旧证据转 `stale`、warning 复现，需重新查询。
- 留痕写入失败以 `evidenceError` 暴露，不影响查询结果返回。

### 批量分析与风险计划

```ts
import { structureAnalysis, structureRiskPlan } from './src/surface/service.ts';
const report = await structureAnalysis(root, { touched: ['src/a.ts'], maxDepth: 3, fanoutTop: 10 });
const plan = await structureRiskPlan(root /*, touched? */);
```

- 一次 `GraphStore.open` + 一次 snapshot 产出 `metrics`（direct/transitive/unchanged/fanout/blindness/explored）、`counts`（九类）、`rows`、`risks`；文件级查询不增加 DB open。
- 增量缓存键含 revision、touched、maxDepth、排除集、degraded、explored、semanticGaps/blindSpots 内容与权重/阈值；同输入命中缓存并返回同对象语义，revision 变化即失效。
- `plan` 含 `rows`（可解释 riskScore 与分项）、`recommendations`（推荐测试，无覆盖显式标记）、`reviewItems`（人工复核清单）、`testGaps`；只是输入，不产生 Gate `evidence_id`。

### 任务与 Gate 的结构证据

- 服务层 `trackTask`/`trackTaskUpdate` 在 `with_structure_risk:true`（或 `structure_risk:true`）时附 `structureRisk`；未请求时结果键集与旧版一致。
- 服务层 `verifySurface` 接受 `structure:true`（或 `{...}`）与 `review_items`：前者记录结构覆盖差集（执行测试前向闭包 vs 高风险文件），后者只计为 `untrustedReviewItems`，不参与判定。
- `strict`（沿用 `policy.unknown`）：未处理的高风险 manual-review 盲点或未覆盖高风险文件**阻止**完成；`advisory`：只记入 `warnings`，不改变裁决；结构证据只出现在 reasons/warnings，不替代执行证据。
- 不可伪造：权威复核清单由当前图重算并绑定 `evidenceRevision`；伪造 `handled:true` 不被接受。

### 证据检索基准（M42-05 / T-276）

`scripts/bench/evidence-retrieval.ts` 在同一份确定性合成语料（`test/fixtures/evidence-retrieval/manifest.json`，SHA-256 哈希清单）上对比四种配置：BM25/FTS-only、3-lane hybrid RRF、RRF + 1 轮证据引导扩展、RRF + judge + 扩展。指标为 Recall@5、Recall@10、MRR、AllEvidence@10、P50/P95 延迟、索引构建与体积、judge 调用与成本代理（本地规则 judge + 本地 SQLite，成本 0、定价 none，不虚构货币定价）。

```sh
node scripts/bench/evidence-retrieval.ts                 # 写出 docs/evidence/m42-evidence-retrieval.json
node --test test/integration/evidence-retrieval-benchmark.test.ts   # 基准可复现性与合成语料完整性
```

仅合成语料：不触碰任何真实 app.db，不调用外部服务，不构成公开基准声明；运行元数据（Node 版本、平台、git commit）随证据落盘。

## CLI

构建后使用 `dist/surface/cli.js`（开发期可用 `node --experimental-strip-types src/surface/cli.ts`）：

```sh
ano --help | --version
ano brief [--memory-context] [--context-budget <n>] [--root <path>]
ano explore <symbol> [--root <path>]
ano connect [plan|status|resume|export|handoff|ui|watch] [--root <path>]
ano track create --id <task-id> [--title <text>] [--file <path>]...
ano track <update|cancel|reopen> --id <task-id> [--status <todo|in_progress|cancelled>]
ano track complete --id <task-id> --evidence-id <evidence-id>
ano migrate [plan|apply|status|reconcile] [--root <path>] [--expected-source-digest <sha256>] [--on-conflict skip]
ano verify <task-id> [--tier T0|T1] [--go-target <os/arch> --target-matrix-id <id>] --test <path> [--test <path>]... -- <command> [args...]
ano verify release --target <version> --profile <A-I> [--profile <A-I>]... --artifact <path>
ano verify context --context-id <id> --project-scope <id> --draft <path.json>
ano recall [--session <id>] [--from <iso>] [--to <iso>] [--file <path>] [--symbol <name>] [--keyword <text>] [--provider <id>]
ano recall --source connected [--query <text>] [--limit <n>] [--root <path>]
ano recall --mode probe --project-scope <id> (--requirement <text>)... [--query <fact-key>] [--temporal-mode CURRENT|AS_OF|HISTORICAL] [--as-of <iso>] [--budget <json>]
ano note <decision|pitfall|memory|session_summary> --text <text> [--file <path>] [--symbol <id>] [--qualified-name <name>]
ano note revise --fact-key <key> --kind <decision|pitfall|memory> --text <text> --supersedes <json> --reason <text> --effective-from <iso|null> --effective-to <iso|null> [--file <path>] [--symbol <id>] [--qualified-name <name>]
ano note relate --edge <depends_on|explains|related_to> --from-ref <id> --to-ref <id> [--reason <text>]
ano audit <drift|security|license|governance|deps> [--online --confirm] [--root <path>]
ano doctor [--root <path>]
ano doctor clients [--json] [--plan] [--root <path>] [--home <path>] [--env KEY=VALUE] [--probe-path <dir>] [--timeout-ms <ms>]
ano doctor client <id> [--json] [--root <path>] [--home <path>] [--env KEY=VALUE] [--probe-path <dir>] [--timeout-ms <ms>]
ano clients plan [--json] [--root <path>] [--home <path>] [--env KEY=VALUE] [--probe-path <dir>] [--timeout-ms <ms>]
ano clients install <id> --granted-by <name> --statement <text> --scope <detect|inspect|config|install|restore>[,...] [--confirm] [--dry-run] [--config-scope <user|project|workspace>] [--config-path <path>] [--home <path>] [--role <role>] [--granted-at <iso>] [--json]
ano clients restore <id> --backup-id <id> --granted-by <name> --statement <text> --scope <detect|inspect|config|install|restore>[,...] [--confirm] [--dry-run] [--config-scope <user|project|workspace>] [--config-path <path>] [--home <path>] [--role <role>] [--granted-at <iso>] [--json]
ano rebuild graph [--root <path>]
ano export [--root <path>]
ano ui [--port <port>] [--root <path>]
ano baseline list [--root <path>]
ano baseline verify <version> [--root <path>]
ano baseline draft <spec.json> [--root <path>]
ano baseline approve <version> --name <human> --role <role> --statement <text> --confirm [--root <path>]
```

`--` 之后的所有参数都属于被验证的命令，不会被 CLI 自身解析（`--root`/`--test`/`--help` 在 `--` 后只是测试参数）。

### 上下文校验（P2）

`ano brief --memory-context` 会冻结一份派生 probe manifest（`.ano/memory/probes/<context_id>.json`，有 TTL 与容量上限，可过期/清理，不是权威账本），并在 `memory_context` 中返回 `context_id`、`body_digest`、`project_scope`、`root`、`frozen_at`/`expires_at`。

```sh
ano brief --memory-context --context-budget 20 --root <path>
ano brief --context-budget 4000 --root <path>  # 自动启用 --memory-context
ano verify context --context-id <id> --project-scope <id> --draft draft.json --root <path>
```

`context_budget` / `--context-budget` 接受 1–10000 的正整数。单独提供预算等价于启用 `include_memory_context=true` / `--memory-context`；预算表示 AnchorProbe 候选节点数，不是 token 数。MCP 显式设置 `micro_protocol=true` 时仍走微协议分支，预算仍为字符数；`source_read=true` 仍不能与任何这些上下文字段混用。

`--draft` 是结构化 JSON（`anchorprobe.draft.v1`），只被读取和校验，永不执行；其中 `claims[].text` 是不受信输入。校验只覆盖可判定项：Schema/枚举/大小、引用是否属于冻结证据集合、项目/根/context/版本/过期、快照摘要、缺失填造、形式化参数。语义支持度在 v1 恒为 `unknown`，因此结构干净的 draft 也返回 `NEEDS_REVIEW`，绝不返回 `ALLOW` 或泛化 `passed=true`。

退出码：参数解析/缺参/未知字段/非法 JSON = 2；服务层拒绝（未知/过期/跨项目 context、manifest 摘要不符）或 `BLOCK` = 1；`NEEDS_REVIEW` = 0。`verify context` 不写账本、不产生 `evidence_id`/`verdict`/`task_id`，不改变任务或发布状态。`recall --mode probe --query <fact-key>` 把 `query` 当作单个精确 fact key（不是自由文本检索）；自由文本请用默认 `recall --keyword`。

## 验证输入约定

- 项目必须是 Git 工作树；原生扫描支持 Node 的 `package.json` 或 Git 根目录下的常规 `go.mod` 文件。Go 模块与包解析仍受 ADR-016 的单模块限制。变更集合来自 `git status` 与任务声明的并集。
- `--test` 和 MCP `test_files` 必须列出本次 argv **实际执行的测试文件**；它们不是运行结果推断器。
- `--tier T0`（MCP `tier`）是任务验证的显式 opt-in，供明确选择的维护任务使用（不按任务类型强制限制）；仍要求真实测试与证据绑定，但不提供 T1 的静态可达覆盖保证。缺省保持 T1 strict，`policy.unknown` 保持 `strict`。release/context 分支拒绝 `tier`，非法值报参数错误，同一 idempotency key 不能跨 tier 复用。
- Go T1 必须成对指定 `--go-target` 和 `--target-matrix-id`（MCP：`go_target`、`target_matrix_id`）。在各原生主机上用同一任务、源码、扫描范围和矩阵 ID 验证，传入项目外 Go 可执行文件的绝对路径及明确的包目录。只有同一账本中 `windows/amd64`、`linux/amd64`、`darwin/arm64` 各有一份有效证据才能完成。不同主机上的独立账本不会自动合并，交叉编译或复制 JSON 不构成验收。重试同一执行用相同幂等键；重新采证用新矩阵 ID。
- 当前支持 Node TAP 风格计数；测试计数/通过缺失、失败、跳过、todo、cancelled、超时都不能完成任务。
- `done` 只接受 Gate 证据：真实子进程证据 + stored verdict + 当前源码指纹一致；裸 `status:'done'` 或自报 verdict 被拒绝。
- 验证前会全量重建图；验证后再次检查源码和图新鲜度。源码变化会拒绝完成，需重新 verify。
- 所有 ledger 在 `.ano/ledger`，SQLite 缓存在 `.ano/cache`，缓存可删除重建。

## 审计与基线

- `ano audit` 是本地只读审计；Finding 只保留规则、严重级、指纹与位置，永不保留明文秘密。
- `--online` 必须与 `--confirm` 同时给出，默认拒绝联网；CLI 只在 `deps` scope 注入 OSV querybatch，其他 scope 明确记录 `refused=not-configured` 且 `performed=false`。OSV 响应缺少严重级时使用保守默认值，不声称已获得真实评分；结果数量与查询不匹配或结构畸形时整次扫描失败，不会把缺失结果当成无漏洞。
- `.ano/audit/findings.json` 中未解决的 high/medium Finding 会让 `ok=false`，降级扫描同样失败关闭。
- `governance` 读取 `.ano/governance.json`（优先）或只读 `.pm/governance.json`；缺失时返回 `policy-missing` 并降级。Go 项目同样使用该格式，`roots` 填项目相对目录，只有两端都落在已声明模块 root 内的图边参与依赖判定；标准库和第三方导入是外部节点，不参与边界判定。最小示例：

```json
{
  "schemaVersion": 1,
  "modules": [
    { "id": "cmd", "roots": ["cmd"], "languages": ["go"], "allowedDependencies": ["internal"] },
    { "id": "internal", "roots": ["internal"], "languages": ["go"], "allowedDependencies": [] }
  ],
  "policies": { "enforceDeclaredDependencies": true, "failOnCycles": true }
}
```

- `deps`/`license`/`drift` 当前面向 Node 清单（`package.json`/`package-lock.json`）；纯 Go 仓库缺少 `package.json` 时会报告 `package-json-unreadable:ENOENT`，与 `governance` scope 独立。
- `ano baseline` 管理版本化验收基线：`draft` 只引用 quality/coverage/build 三份报告；`approve` 必须由具名人工在交互 TTY 上背书，agent 无法代批。

## Memory 与 Readiness（已接通）

- `src/memory` 提供纯合成 provider adapter、参数化 recall、中文/标识符检索、Anchor 三级重定位与 brief；不采集真实会话，未验证的客户端不标支持。
- `src/readiness` 提供 profile `defined/validated`、`machine/attested/declaration/missing` 证据分级、文件证据过期与制品哈希绑定、release 三态裁决。
- 这两层已接入 MCP/CLI；默认模式无合成历史时 recall 返回 `not_configured`，不会扫描真实客户端目录。`source=connected` 查询显式接入的 PM 历史，不改变默认来源。release 证据目录限定项目内，attestation 必须有账本来源证明。

## 人工边界

基线批准、attestation、release approve、sync、push 是具名人工动作，不是 agent 权限；MCP 不暴露这些工具，CLI 中 `attest`/`release approve`/`sync`/`push` 返回明确 exit 2。

## 证据

- `docs/phase-1-report.md` 与 `docs/evidence/p1-experiment.json`：P1 判定实验（含源码指纹与时间戳）。
- `docs/evidence/package-smoke.json`：真实 tarball 的 sha256、版本、产物哈希、CLI verdict 与 MCP 7 工具。
- `docs/phase-2-report.md` … `docs/phase-7-report.md`：各阶段实现与验收原文。
- `docs/limitations.md`：必须同时阅读的限制说明。
