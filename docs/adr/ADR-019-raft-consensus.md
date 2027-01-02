# ADR-019：自研 Raft 一致性协议架构、存储约束与 `CommitLog` 边界

- 状态：Proposed（待独立评审通过后进入核心实现）
- 日期：2027-01-02
- 上游授权：[ADR-018](ADR-018-production-readiness.md)（M52 / S5 范围、多机门槛与停止条件）
- 取代范围：取代 [ADR-012](ADR-012-multi-writer-ha.md) 及其 `mwha.protocol.v1` 全部协议机制（包括多主写入、分叉裁决、基于时钟的租约、`ha-protocol.ts` / `leader-lease.ts` / `multi-writer.ts` / `logical-clock.ts` / `ha-tcp.ts` / `ha-wire.ts` / `ha-node.ts` / `ha-cluster.ts`），作为 ANO 1.0 正式多机高可用路径；仅保留既有的业务域不变量（账本事件不可变、未提交与少数派不得产出 Gate 证据、未达多数派 fail-closed 拒绝）。未启用集群时，单机账本与 [ADR-011](ADR-011-distributed-probe.md) 的只读探针行为保持不变；[ADR-005](ADR-005-anchorprobe-memory-revision.md) 的事件不可变与 Gate 证据约束保持不变。

## 1. 背景、问题定义与旧模拟代码的已知缺陷

### 1.1 问题定义与验收判据

- **一句话问题定义**：在不引入外部一致性组件的前提下，为 ANO 设计一套基于公开 Raft 算法的自研一致性协议、Windows 安全的预分配存储格式与可证明承诺边界协议、跨机器双向证书传输约束，以及与 `src/ledger/` 解耦且可替换的 `CommitLog` 接口，使 3 或 5 台投票节点对账本写入排出唯一顺序，少数派只读且绝不产生“完成”结论，个人电脑作为不投票副本接入，并且整套协议能够通过 TLA+ 模型检查、百万种子确定性模拟、12 种植入故障变异与第三方线性一致性核对。
- **本 ADR 完备的判据**：后续 TLA+ 模型（`docs/cluster/`）、纯逻辑核心（`src/cluster/raft-core.ts`）、持久化存储（`src/cluster/storage.ts`）、模拟器（`test/cluster/simulator.ts`）以及 S2 之后的账本接线，均无需再对持久化屏障与截断水位、选举双多数派计票、RPC 任期与应答过滤、ReadIndex 封批、快照与配置重建、权威元数据故障模型、持久状态机 `lastApplied` 恢复、集群重放格式或 Gate 双命令确定性边界做隐含假设；与 Raft 论文的每一处差异及无差异项均有明文记录。

### 1.2 为何采用公开 Raft 而不发明新协议、不修补旧代码

依据 ADR-018 决定第 1 条，多机一致性自行实现且采用公开的 Raft 算法（扩展论文 [Ongaro & Ousterhout, USENIX ATC 2014](https://raft.github.io/raft.pdf) 与 [Ongaro 博士论文, 2014](https://github.com/ongardie/dissertation)），不发明新协议。[Antithesis 2026 年的公开测试](https://antithesis.com/blog/2026/finding-bugs-in-raft-implementations/)表明，HashiCorp、OpenRaft 等成熟团队的 Raft 实现也都被查出过安全或活性缺陷，因此本项目把形式化模型检查、大规模确定性模拟、植入错误检验与第三方线性一致性检查作为必需门槛，而不是仅靠手工单测。

对仓库现有单机模拟代码（`src/cluster/simulation/`，原 M16 交付）的代码核查与本地复现确认其存在以下结构性缺陷，无法通过修补升级为正式多机方案：

| 缺陷 | 代码证据 | 实测复现与后果 |
|---|---|---|
| **投票记录与任期仅在内存中，重启后同任期可投两票** | `src/cluster/simulation/leader-lease.ts:355-363, 607-649`：`#epoch`、`#term`、`#votedByTerm = new Map<number, string>()` 全为内存结构；`leader-lease.ts`、`ha-node.ts`、`ha-cluster.ts`、`multi-writer.ts` 均未引入 `node:fs` 或任何持久化存储 | 本地脚本复现：3 节点模拟 `n3` 在 `term=1` 对 `n1` 投票返回 `granted: true`，同进程拒 `n2`（`false`）；重建 `LeaderLeaseManager` 实例模拟重启后，同 `term=1` 对 `n2` 再次返回 `granted: true`，破坏选举安全 |
| **主节点租约依赖本地物理时钟** | `src/cluster/simulation/leader-lease.ts:394, 452-454, 589, 765, 928`：`#now = options.now ?? Date.now`，`#leaseExpiresAtMs = this.#now() + this.#leaseDurationMs`，`assertCanCommit` 凭本地 `isLeaseExpired()` 未到期即放行提交 | 若主节点时钟变慢、回拨或进程停顿（GC/挂起），旧主仍认为租约有效，其他节点可能已选出新主，无法做到安全性不依赖时钟 |
| **提案确认先于复制落盘，且选举不检查日志完整性** | `src/cluster/simulation/ha-node.ts:205-226` 处理 `proposal` 仅做内存 `evaluateFence` 检查即回 `granted: true`，未落盘也未写日志；`src/cluster/simulation/ha-cluster.ts:238-266` 收到多数派应答即本地标记 `committed: true` 并生成 `evidence_id`，忽略后续 `sync-push` 失败；`leader-lease.ts:607-649` 投票完全不比对日志新旧 | 本地脚本复现：令 `n2`、`n3` 的 `log.ingest` 抛错，`n1.propose()` 仍返回 `committed: true` 且带非空 `evidence_id`（记录数 `n1=1, n2=0, n3=0`）；随后对无任何记录的 `n2` 调用 `elect('n2')`，以 3 票当选，已确认记录丢失 |
| **不可跨机、无自动切换、未接账本、多主分叉语义冲突** | `src/cluster/simulation/ha-tcp.ts:71-73, 316-318` 与 `ha-cluster.ts:137-138` 拒绝非 loopback 地址；无自动选举超时，需手动 `elect()`；未接入 `src/ledger/`；多主分叉允许同一槽位出现竞争分支并依赖人工裁决 | 无法部署到多台机器；多主分叉与 ANO“同一任务绝不允许出现两个完成结论”的业务契约冲突 |

**既有代码处置边界**：`src/cluster/simulation/` 及其既有 M15/M16 测试在 S5 验收通过前保持只读冻结、不在其上扩展；S5 验收通过后按 ADR-018 S1 计划迁入 `experimental/`，不打入正式安装包。

## 2. 集群拓扑、角色与硬边界

### 2.1 投票节点规模（ADR-019 架构决策）

- ADR-018 规定了 3 节点验收门槛并授权 ADR-019 确定协议细节。**本 ADR 决定：ANO 1.0 正式集群的投票节点（Voter）规模仅允许 3 或 5**，配置校验 fail-closed，拒绝 1、2、4 及其他规模。
  - 3 节点：多数派为 2，容忍 1 台失效；
  - 5 节点：多数派为 3，容忍 2 台失效；
  - 排除 1 节点（无高可用）与 2、4 等偶数节点（相对小一号奇数不增加容错数，反而增大平票与裂脑隔离面）。
- 成员变更联合共识期间，$C_{\text{old}}$ 与 $C_{\text{new}}$ 两个投票集合各自均须满足规模为 3 或 5。
- 仅模型检查与单元测试中可参数化为小规模（主要为 3 节点、4 节点成员替换及用于验证五节点反例的 5 节点），正式配置入口始终强制 `{3, 5}`。

### 2.2 角色划分与配置不变量

| 角色 | 典型节点 | `allowVoting` | 持有完整副本 | 发起选举 | 计入多数派 | 对合法 `RequestVote` 授票 | 允许的客户端操作 |
|---|---|---|---|---|---|---|---|
| **Voter（投票节点）** | 3 或 5 台服务器 | `true` | 是 | 是（在 `voters ∪ oldVoters` 中，或 $C_{\text{new}}$ 未提交前的被移除节点） | 是（仅计入自身所属选民集） | 是（先持久化 HardState） | 选举、复制、多数派提交、读写 |
| **Catching-up Learner（追赶中的新服务器）** | 成员替换待晋升服务器 | `true` | 追赶中→是 | **否**（进入 `voters ∪ oldVoters` 前绝不发起 `PreVote`/`RequestVote`） | **否**（在 `learners` 中期间绝不计入任何多数派） | **允许向已将其纳入 $C_{\text{old,new}}$ 的候选人授票**（须先持久化 HardState；见 §3.6 规则 7） | 接收日志与快照直到追平 |
| **Personal PC Learner（个人电脑使用端）** | 开发者本机 | `false` | 是（完整副本） | **永不** | **永不** | **永不**（本地拒绝 `PreVote` 与 `RequestVote`） | 联网时转发写入与线性读到领导者；离线时仅本地只读查询 |

- **集合互斥不变量**：对任意合法 `ClusterConfig = { voters, oldVoters, learners }`，始终强制：
  $$\text{voters} \cap \text{learners} = \emptyset \quad \land \quad (\text{oldVoters} \neq \text{null} \implies \text{oldVoters} \cap \text{learners} = \emptyset)$$
  即 $(\text{voters} \cup \text{oldVoters}) \cap \text{learners} = \emptyset$。追赶节点进入 $C_{\text{old,new}}$ 时原子移出 `learners` 并加入 `voters`；若需将旧投票节点降级为 `learner`，只能在 $C_{\text{new}}$ 提交且其已彻底离开 `oldVoters ∪ voters` 之后通过后续 learner 配置变更加入 `learners`。
- 个人电脑关机、休眠或断网不影响投票集群的多数派与写入可用性。
- 集群默认关闭（ADR-018 决定第 4 条）；未开启时单机行为与 MCP 7 个工具不变。

### 2.3 多数派提交、少数派只读与 Gate 硬隔离

1. **多数派提交**：所有写入必须提交至当前领导者（非领导者拒绝并返回 `leaderHint`）。领导者将操作写入日志并复制到集群；只有在**当前任期**的日志条目完成当前配置投票多数派持久化落盘（联合态需同时满足 `oldVoters` 多数派与 `voters` 多数派）后，才推进 `commitIndex` 并确认提交。
2. **少数派只读且绝不产生“完成”结论**：
   - 少数派分区节点、无法维持多数派确认的领导者以及断网个人电脑 Learner，**拒绝一切写入**（`CLUSTER_NO_QUORUM` 或 `CLUSTER_NOT_LEADER`）。
   - **线性一致读**必须通过领导者 ReadIndex 多数派确认（§3.5）；少数派或离线节点必须 fail-closed 拒绝，绝不静默降级为本地读。
   - **显式本地只读（`stale_local`）** 仅在调用方显式请求只读浏览时允许，返回结果强制携带 `consistency: 'stale_local'` 与 `canProduceGateVerdict: false`。
   - **Gate 放行与完成硬约束**：
     - 任何“完成/放行”结论（`task.updated(status='done')`、`release.verdict`、`release.approved`）只能由**对应写操作本身经多数派提交并成功完成确定性 `apply`（返回 `outcome: 'applied'`）**产生；
     - `evidence.recorded` 与 `verify.finished` 允许作为历史事实记录成功（`ok === true`）或失败（`ok === false`）的验证结果，但失败证据永不授权任务完成（详见 §5.1.5）；
     - 单纯的 `ReadIndex` 读屏障只提供最新前置视图，绝不直接授权完成，且 `canProduceGateVerdict` 不可跨请求缓存；
     - 未提交条目、少数派本地视图和 `stale_local` 结果**绝不能**进入 Gate 放行通道。

## 3. 协议核心语义（`src/cluster/raft-core.ts`）

### 3.1 纯函数架构与确定性边界

协议核心 `src/cluster/raft-core.ts` 为无副作用纯状态机：

```text
step(state: RaftState, event: RaftEvent) -> { state: RaftState, effects: readonly RaftEffect[] }
```

- 核心禁止直接调用网络（`node:net`/`node:tls`）、磁盘（`node:fs`）、墙钟（`Date.now`）、定时器（`setTimeout`）或非确定性随机源（`Math.random`/`crypto.randomBytes`）。时间推进通过单调逻辑 `Tick` 事件传入，选举超时随机步数由宿主/模拟器按种子注入。
- 相同初始状态与相同输入事件序列必然产出完全一致的新状态与输出动作序列。

### 3.2 统一持久化屏障与按分支维护的持久化水位（Persistence-before-Send）

任何对外发送的 RPC 请求或应答，只要直接或间接依赖本节点的 `HardState`、`Log` 或 `Snapshot` 变更，在对应持久化 `fsync` 完成回执到达前**绝对不得发出**。核心通过统一屏障与按分支追踪的持久化水位实现，**无任何例外路径**：

1. **单调世代与按分支持久化水位（`RaftState` 内部字段）**：
   - `hardStateGen`（每次变更 `currentTerm` 或 `votedFor` 严格 +1）与 `persistedHardStateGen`；
   - `logBranchGen`（**仅在发生日志冲突截断或快照替换日志前缀时严格 +1**；同一分支内顺序追加保持 `logBranchGen` 不变）、当前内存日志末索引 `logLastIndex`；
   - `persistedLogGen` 与 `persistedLogIndex`（表示磁盘已封口落盘的最新分支世代与该分支内的已落盘最大逻辑索引）；
   - `snapshotGen`（每次本地快照发布或安装快照发布严格 +1）、`persistedSnapshotGen` 与 `persistedSnapshotIndex`；
   - `nextPersistSeq`（每次发出 `Persist*` 动作分配的单调序号）。
2. **所有待发消息强制绑定 `PersistBarrier`**：
   - 核心输出消息时一律放入挂起队列 `PendingMessage { message, barrier: { requiredHardStateGen, requiredLogGen, requiredLogIndex, requiredSnapshotGen }, createdAtLogBranchGen, createdAtSnapshotGen }`；
   - **覆盖全部 RPC 类型与全部响应分支**（包括：高任期退位后的拒绝应答、投票拒绝/同意应答、重复 `AppendEntries` 应答、空心跳应答、截断后的拒绝/成功应答、被忽略的旧快照应答、快照分块确认与安装完成应答、以及候选者自投后的 `RequestVoteRequest`）：
     - `requiredHardStateGen = state.hardStateGen`；
     - `requiredSnapshotGen = state.snapshotGen`；
     - **`requiredLogGen = state.logBranchGen`（无条件绑定当前日志分支世代，即使 `requiredLogIndex === 0` 或截断至 0 也不得绕过！）**；
     - 对于正向 `AppendEntriesResponse(success=true, matchIndex=m)`，还强制设定 `requiredLogIndex = m`（即使本次请求是重复的 `AppendEntries` 或空心跳，只要 `m` 尚未在当前 `logBranchGen` 内落盘，该响应依然被屏障拦住，绝不提前放行）；对于拒绝应答、空心跳 `matchIndex=0` 或投票类消息，`requiredLogIndex = 0`（但仍须等待 `persistedLogGen >= requiredLogGen` 确保之前的任何截断已经落盘）。
3. **按分支推进的 `Persisted` 回执规则（防止截断后水位虚高）**：
   - 宿主按 `persistSeq` 顺序落盘并回传 `Persisted { persistSeq, hardStateGen, logBranchGen, logIndex, snapshotGen, snapshotIndex }`。
   - **水位更新规则**：
     - `persistedHardStateGen = max(persistedHardStateGen, ack.hardStateGen)`；
     - 若 `ack.snapshotGen > persistedSnapshotGen`：`persistedSnapshotGen = ack.snapshotGen`、`persistedSnapshotIndex = ack.snapshotIndex`；
     - **日志分支水位更新（严禁跨分支取 `max`！）**：
       - 若 `ack.logBranchGen < state.logBranchGen`：属于已被更新的截断或快照取代的**过期分支回执**，直接忽略其日志水位（绝不推进当前分支水位、绝不释放新分支消息）；
       - 若 `ack.logBranchGen === state.logBranchGen` 且 `state.persistedLogGen < ack.logBranchGen`（**首次确认进入截断/快照后的新分支，例如日志从 `100` 截断至 `50` 或 `0` 落盘完成**）：直接**覆写重设** `state.persistedLogGen = ack.logBranchGen`、`state.persistedLogIndex = ack.logIndex`（水位精确落回 `50` 或 `0`，绝不保留旧分支的 `100`）；
       - 若 `ack.logBranchGen === state.logBranchGen` 且 `state.persistedLogGen === ack.logBranchGen`（同一未破坏分支内的顺序追加）：单调推进 `state.persistedLogIndex = max(state.persistedLogIndex, ack.logIndex)`。
   - **陈旧待发消息作废**：发生新的日志截断或快照安装导致 `state.logBranchGen > msg.createdAtLogBranchGen` 或 `state.snapshotGen > msg.createdAtSnapshotGen` 时，队列中尚未释放的旧 `AppendEntriesResponse(success=true)` 直接作废丢弃。
   - **统一释放条件（四项全部成立才输出 `SendMessage`）**：
     1. `state.persistedHardStateGen >= barrier.requiredHardStateGen`；
     2. `state.persistedSnapshotGen >= barrier.requiredSnapshotGen`；
     3. **`state.persistedLogGen >= barrier.requiredLogGen`**（无论 `requiredLogIndex` 是否为 0，均强制检查）；
     4. 若 `barrier.requiredLogIndex > 0`：`state.persistedLogGen === barrier.requiredLogGen && state.persistedLogIndex >= barrier.requiredLogIndex`。
4. **领导者自身安全落盘进度 `durableSelfMatchIndex(state)`**：
   - 定义纯函数：
     ```text
     durableSelfMatchIndex(state) =
       if state.persistedHardStateGen === state.hardStateGen
          && state.persistedSnapshotGen === state.snapshotGen
          && state.persistedLogGen === state.logBranchGen
       then min(state.persistedLogIndex, state.logLastIndex)
       else state.persistedSnapshotIndex
     ```
   - `BecomeLeader` 与每次 `Persisted` 回执到达时均以 `matchIndex[self] = durableSelfMatchIndex(state)` 同步领导者自身复制进度；未落盘的新条目或被截断旧分支的高水位绝不计入多数派。
5. **本地 WAL 封口先于持久 `apply` 的应用屏障（独立于 `PendingMessage` 屏障）**：
   - 节点允许对索引 `i` 执行本地持久状态机 `apply(i)`（写入集群账本分段/`views.db` 并推进持久 `lastApplied`），**必须同时满足全部条件**：
     1. `i === lastApplied + 1` 且 `i <= commitIndex`；
     2. `state.persistedHardStateGen === state.hardStateGen && state.persistedSnapshotGen === state.snapshotGen`（对应的快照发布或日志切换已完成）；
     3. `state.persistedLogGen === state.logBranchGen && i <= state.persistedLogIndex`（索引 `i` 已在本节点完成本地 WAL 两步封口落盘）。
   - 对于已达成集群多数派提交（`i <= commitIndex`）但本节点尚未完成本地 WAL 封口落盘的条目（例如 Follower 收到含更高 `leaderCommit` 的 `AppendEntries` 推进内存 `commitIndex`，或 Leader 借由远端多数派提交但本地尚未封口），**必须延迟本地持久 `apply` 以及依赖该结果向客户端返回的成功响应**，直到本节点收到对应 `Persisted` 回执满足上述应用屏障。由此杜绝正常断电时出现 `lastApplied > sealedLastIndex` 触发自判存储损坏。

### 3.3 通用任期处理、RPC 统一规则与选举（含 Pre-Vote、双多数派与 CheckQuorum）

核心维护本地易失单调计数器（重启从 1 递增）：
- `preVoteRound`：每次进入或重启 `PreCandidate` 轮次严格 +1；
- `leadershipGeneration`：每次 `BecomeLeader` 当选严格 +1（非领导者时无效）。

定义联合配置统一的多数派判定函数 `hasQuorum(votes, cfg)`（适用于 Pre-Vote、正式投票、日志提交、ReadIndex 与 CheckQuorum）：
- 若 `cfg.oldVoters === null`（正常配置）：`|votes ∩ cfg.voters| * 2 > |cfg.voters|`；
- 若 `cfg.oldVoters !== null`（联合配置）：`|votes ∩ cfg.oldVoters| * 2 > |cfg.oldVoters|` **且** `|votes ∩ cfg.voters| * 2 > |cfg.voters|`；
- **自计票边界**：节点自身仅在其属于对应选民集时才计入该集合的票数（不在 `cfg.voters` 中不得计入 `cfg.voters` 票数；不在 `cfg.oldVoters` 中不得计入 `cfg.oldVoters` 票数）。

#### 3.3.1 全部 8 类 RPC 的统一处理表

| RPC 类型 | `msg.term < currentTerm` | `msg.term === currentTerm` | `msg.term > currentTerm` | 角色 / 关联校验与说明 |
|---|---|---|---|---|
| `PreVoteRequest` | 拒绝：`PreVoteResponse(preVoteRound, term = currentTerm, granted = false)`（过屏障发送），**不改状态** | 若 `allowVoting=false` 或处于静默窗口内或日志不够新，或 `state != Follower` 或 `votedFor ∉ {null, candidateId}`，拒绝并回真实 `currentTerm`；否则赞成（`granted=true, term=req.nextTerm`，**不改 `currentTerm`/`votedFor`**） | 若 `allowVoting=false` 或处于静默窗口内或日志不够新，拒绝并回真实 `currentTerm`（**绝不升任期**）；否则回 `granted=true, term=req.nextTerm`（**绝不改 `currentTerm`/`votedFor`**） | 静默窗口生效；永不修改接收方 `currentTerm`/`votedFor` |
| `PreVoteResponse` | 丢弃 | 仅当 `state === PreCandidate && resp.preVoteRound === preVoteRound && resp.granted === false` 时记为已响应（不计赞成票、不升任期）；合法赞成应答不会携带 `term === currentTerm`，异常即丢弃 | **若 `granted === true`：绝不触发通用升任期！** 仅当 `state === PreCandidate && resp.preVoteRound === preVoteRound && resp.term === currentTerm + 1` 时将 `resp.from` 按 `peerId` 去重计入 `preVotesGranted`（仅限 `voters ∪ oldVoters`），达到 `hasQuorum(preVotesGranted, effectiveConfig)` 时执行 §3.3.2 的 `PreCandidate → Candidate` 原子转移。**若 `granted === false`**：仅当 `state === PreCandidate && resp.preVoteRound === preVoteRound` 时采纳 `currentTerm = resp.term, votedFor = null`、退回 `Follower` 并持久化 `HardState`；其余一律丢弃 | 绑定 `preVoteRound`；赞成未来任期绝不触发退位升任期；按 `hasQuorum` 联合双多数判定 |
| `RequestVoteRequest` | 拒绝：`RequestVoteResponse(term = currentTerm, voteGranted = false)`（过屏障发送） | 若 `allowVoting=false` 或处于静默窗口内，拒绝不改状态；否则若 `votedFor ∈ {null, candidateId}` 且日志至少一样新，置 `votedFor = candidateId`（变更则 `hardStateGen++`），落盘后回 `voteGranted = true`；否则拒绝 | **若 `allowVoting=false` 或处于静默窗口内：拒绝且不更新 `currentTerm`、不改 `votedFor`**（防已移除节点干扰，扩展论文 §6）；否则先执行**通用升任期退位**（`currentTerm = req.term, votedFor = null, state = Follower, leaderId = null`，`hardStateGen++`），再按 `msg.term === currentTerm` 规则判日志新旧并落盘后回复 | 仅 `PreVoteRequest`/`RequestVoteRequest` 受静默窗口约束 |
| `RequestVoteResponse` | **直接丢弃** | 仅当 `state === Candidate && resp.term === currentTerm` 时处理：先将 `resp.from`（须属于 `effectiveConfig` 的 `voters ∪ oldVoters`）记入 `votesResponded`；**仅当 `resp.voteGranted === true` 时才将 `resp.from` 按 `peerId` 去重计入 `votesGranted`（`voteGranted === false` 绝不计入 `votesGranted`！）**；满足 `hasQuorum(votesGranted, effectiveConfig)`（联合态须双多数且自计票遵守选民集边界）时触发 `BecomeLeader` | 立即执行**通用升任期退位**（`currentTerm = resp.term, votedFor = null, state = Follower, leaderId = null`，持久化 `HardState`），丢弃旧选举状态 | 非 `Candidate` 或旧任期应答一律丢弃；拒票绝不计入赞成票 |
| `AppendEntriesRequest` | 拒绝：`AppendEntriesResponse(success = false, term = currentTerm, ...)`（过屏障发送） | **静默窗口绝不拦截！** 若当前为 `PreCandidate` 或 `Candidate`，立即退回 `Follower`；重置选举计时器并记录 `leaderId = req.leaderId`；执行日志一致性检查、冲突截断/追加、推进 `commitIndex`，过屏障后回复 | **静默窗口绝不拦截！** 先执行**通用升任期退位**（`currentTerm = req.term, votedFor = null, state = Follower, leaderId = req.leaderId`，`hardStateGen++`），重置选举计时器，再按 `msg.term === currentTerm` 规则处理并在对应持久化屏障完成后回复 | 合法同任期领导者到来必须使 `PreCandidate`/`Candidate` 立刻退回 `Follower` |
| `AppendEntriesResponse` | **直接丢弃** | 仅当 `state === Leader && resp.leadershipGeneration === leadershipGeneration` 且匹配在途请求关联（`rpcSeq` 有效）时处理；更新 CheckQuorum 活跃集合、ReadIndex 轮次确认集合（若绑定 `readRoundId`），并单调更新 `matchIndex`/`nextIndex` 与触发 `AdvanceCommitIndex` | 立即执行**通用升任期退位**（持久化 `HardState`），作废全部在途复制与 ReadIndex 轮次 | **防五节点伪多数派反例**：任何旧任期、旧 `leadershipGeneration` 或非 `Leader` 状态下的应答一律丢弃 |
| `InstallSnapshotRequest` | 拒绝：`InstallSnapshotResponse(term = currentTerm, accepted = false)`（过屏障发送） | **静默窗口绝不拦截！** 若当前为 `PreCandidate` 或 `Candidate`，立即退回 `Follower`；重置选举计时器并记录 `leaderId = req.leaderId`；按 §3.7 分块与预发布复核规则处理，过屏障后回复 | **静默窗口绝不拦截！** 先执行**通用升任期退位**（持久化 `HardState`），重置选举计时器，再按 `msg.term === currentTerm` 规则处理并在屏障完成后回复 | 任何高任期快照请求绝不被静默窗口拦截 |
| `InstallSnapshotResponse` | **直接丢弃** | 仅当 `state === Leader && resp.leadershipGeneration === leadershipGeneration` 且匹配该对端当前在途 `transferId` 时处理；更新 CheckQuorum 活跃集合；按结果续发下一分块、重发 `nextOffset` 或在完成时推进 `matchIndex`/`nextIndex` | 立即执行**通用升任期退位**（持久化 `HardState`），终止在途快照发送 | 同样绑定 `leadershipGeneration` 与 `transferId` |

#### 3.3.2 选举状态机（含 `PreCandidate → Candidate` 原子转移）、`BecomeLeader` 重置与 CheckQuorum

1. **发起预投票（`Follower → PreCandidate`）**：
   - 节点处于 `Follower` 且满足参选资格（§2.2、§3.6）并在随机选举超时 $[E_{\min}, 2 E_{\min})$ 内未收到有效领导者消息、未授出选票时，转为 `PreCandidate`：`preVoteRound++`，清空 `preVotesResponded` 与 `preVotesGranted`；**仅当 `self ∈ voters ∪ oldVoters` 时将 `self` 计入 `preVotesGranted`**（在 `hasQuorum` 判定中，若节点不在 `voters` 中则不计入 `voters` 多数，不在 `oldVoters` 中则不计入 `oldVoters` 多数）；重置新随机超时并向 `effectiveConfig` 中除自身外的全部投票对端广播 `PreVoteRequest(preVoteRound, nextTerm = currentTerm + 1, lastLogIndex, lastLogTerm)`（不递增 `currentTerm`、不改 `votedFor`、不触发写盘）。
2. **预投票通过后转为正式选举（`PreCandidate → Candidate` 原子转移）**：
   - 当 `PreCandidate` 的 `preVotesGranted` 满足 `hasQuorum(preVotesGranted, effectiveConfig)`（联合态须双多数）时，立即原子执行：
     1. `state = Candidate`；
     2. `currentTerm = currentTerm + 1`；
     3. 若 `self ∈ voters ∪ oldVoters`，置 `votedFor = self` 且 `votesGranted = {self}`；否则（例如被移除节点在 $C_{\text{new}}$ 提交前按 §3.6 参选）置 `votedFor = null` 且 `votesGranted = {}`（**绝不在不属于对应选民集时计自己一票**）；
     4. `hardStateGen++`，发射 `PersistHardState`；
     5. 清空 `votesResponded`、重置新随机选举超时；
     6. 构造发往 `effectiveConfig` 中除自身外全部投票对端的 `RequestVoteRequest(term = currentTerm, candidateId = self, lastLogIndex, lastLogTerm)` 放入 `PendingMessage` 队列，**严格等待 `PersistHardState` 落盘完成（§3.2 屏障满足）后才发出**。
3. **`PreCandidate` 与 `Candidate` 超时重试及退位**：
   - **`PreCandidate` 超时**：未集齐 `hasQuorum` 则 `preVoteRound++`，清空 `preVotesResponded`/`preVotesGranted`（按规则重设自票），重置新随机超时并重发 `PreVoteRequest`（不升任期、不写盘）。
   - **`Candidate` 超时**：未集齐正式选票双多数派时，回退至 `PreCandidate`（`preVoteRound++`，重置新随机超时，保留本任期已落盘 `votedFor`），重新经由 Pre-Vote 确认可达多数派后再发起新一轮选举，避免被隔离节点空转抬高任期。
   - **同任期合法领导者到来**：`PreCandidate` 或 `Candidate` 收到 `req.term >= currentTerm` 的 `AppendEntriesRequest` 或 `InstallSnapshotRequest` 时，立即转为 `Follower`（若 `req.term > currentTerm` 同步升任期并清空 `votedFor`、落盘），记录 `leaderId` 并重置选举计时器。
4. **`BecomeLeader` 状态全量重置**：
   - 当 `Candidate` 的 `votesGranted`（仅含 `voteGranted === true` 的去重赞成票）满足 `hasQuorum(votesGranted, effectiveConfig)` 时，原子执行：`state = Leader`、`leadershipGeneration++`、`checkWindowSeq++`、清空 `checkQuorumAcked`、清空所有挂起 ReadIndex 与在途 RPC 关联表、将所有对端初始化为 `nextIndex[p] = logLastIndex + 1`（指向新追加的 `EntryNoop`）与 `matchIndex[p] = 0`、**设置自身 `matchIndex[self] = durableSelfMatchIndex(state)`（按 §3.2 规则，绝不使用被截断旧分支的高水位！）**、并立即向日志追加一条当前任期的 `EntryNoop`。
5. **CheckQuorum（Ongaro 博士论文 §6.2 第 69 页）**：
   - 领导者按长度为 $E_{\min}$ 的检查窗口递增 `checkWindowSeq`；发往各投票对端的心跳/复制/快照请求携带当前 `checkWindowSeq`。
   - 仅当收到的 `AppendEntriesResponse` / `InstallSnapshotResponse` 同时满足 `state === Leader`、`resp.term === currentTerm`、`resp.leadershipGeneration === leadershipGeneration` 且 `resp.checkWindowSeq === currentCheckWindowSeq` 时，才将 `peerId` 记入 `checkQuorumAcked`（自身仅在属于对应投票集合时计入自身）。
   - 窗口到期时若 `hasQuorum(checkQuorumAcked, effectiveConfig)` 不成立，领导者立即退位为 `Follower`（清空 `leaderId`、作废所有在途 ReadIndex，停止发送心跳）。
   - **静默窗口（`minElectionTimeout`）的精确定义与边界**：
     - `Follower`：距离上次收到当前任期领导者有效 `AppendEntriesRequest` 或 `InstallSnapshotRequest` 不足 $E_{\min}$ 个滴答；
     - `Leader`：距离上次成功完成多数派 CheckQuorum（或当选起）不足 $E_{\min}$ 个滴答；
     - `PreCandidate` / `Candidate`：**绝不处于静默窗口内**（因已发生选举超时）。
     - 静默窗口**仅对 `PreVoteRequest` 和 `RequestVoteRequest` 生效，绝不拦截任何 `AppendEntriesRequest` 或 `InstallSnapshotRequest`**。

### 3.4 日志复制、提交规则与冲突提示

- **旧任期提交禁令（Raft §5.4.2）**：领导者仅当存在索引 $N > \text{commitIndex}$ 满足以下两条件时，才将 `commitIndex` 推进至 $N$：
  1. `log[N].term === currentTerm`（**严禁仅凭副本数量直接提交旧任期日志条目**）；
  2. `{ p ∈ voters ∪ oldVoters | matchIndex[p] >= N }` 满足 `hasQuorum(..., effectiveConfig)`（其中 `matchIndex[self]` 严格取自 §3.2 的 `durableSelfMatchIndex(state)`，且自身不在对应选民集时不计入该集合）。
- **跟随者冲突截断（Figure 2 规则 3–4）与必选冲突提示**：
  - 核对 `(prevLogIndex, prevLogTerm)`：若不匹配，拒绝 `AppendEntriesRequest`，并且**在日志不匹配拒绝时强制携带** `conflictTerm` 与 `conflictIndex`（统一为必选字段）：
    - 若本地 `logLastIndex < prevLogIndex`：置 `conflictTerm = 0`，`conflictIndex = logLastIndex + 1`；
    - 否则（本地 `prevLogIndex` 处条目任期不等于 `prevLogTerm`）：置 `conflictTerm = termAt(prevLogIndex)`，`conflictIndex = max(snapshotIndex + 1, firstIndexOfTerm(conflictTerm))`。
  - 仅当本地同索引已有条目且**任期不同**时，才截断该索引及其后条目（`logBranchGen++`，重设分支持久化屏障，并立即执行 `recomputeEffectiveConfig`，见 §3.6）；若请求的 `entries` 已完全匹配本地前缀，**绝不截断其后已存在的日志后缀**。
- **`commitIndex` 严格单调与本地应用屏障**：跟随者更新 `commitIndex = max(commitIndex, min(leaderCommit, lastMatchedIndex))`，永不回退；内存 `commitIndex` 推进后，本地持久 `apply` 仍严格受 §3.2 第 5 条应用屏障约束（须等本节点 WAL 封口完成后再写入持久账本与推进 `lastApplied`）。
- **乱序应答防护**：领导者处理已通过 B2 校验的 `AppendEntriesResponse(success=true, matchIndex=m)` 时，按 `matchIndex[p] = max(matchIndex[p], m)` 与 `nextIndex[p] = max(nextIndex[p], m + 1)` 单调更新；处理日志不匹配拒绝时，结合 `(conflictTerm, conflictIndex)` 回退 `nextIndex[p]`，且始终钳制 `nextIndex[p] >= matchIndex[p] + 1`。

### 3.5 线性一致读（ReadIndex 封批与轮次绑定）

严格采用 Raft 扩展论文 §8 / 博士论文 §6.4 的 **ReadIndex**，**明确禁止基于时钟的 Leader Lease Read**：

1. **本任期提交前置条件**：领导者必须已提交至少一条本任期日志条目（通常即当选时的 `EntryNoop`）；否则先等待本任期条目提交。
2. **发心跳即封批（Batch Sealing）**：
   - 待确认的 ReadIndex 请求先进入开放收集队列 `openReadBatch`。
   - 领导者决定发起一轮心跳确认时，**立即封闭该批次**：分配单调 `readRoundId++`，绑定当前 `(term, leadershipGeneration, configIndex = effectiveConfigIndex, readIndex = commitIndex, readRoundId)`，向当前 `effectiveConfig` 所有投票对端发送携带该四元组的心跳 `AppendEntries`。
   - **封批之后才到达的新 ReadIndex 请求必须进入新的 `openReadBatch` 并触发新一轮心跳确认，绝不允许搭车已发出的旧轮次**。
3. **四元组校验与按节点去重**：
   - 某轮次 `round` 仅在收到同时满足 `state === Leader`、`resp.term === round.term`、`resp.leadershipGeneration === round.leadershipGeneration`、`resp.readRoundId === round.readRoundId` 且当前 `effectiveConfigIndex === round.configIndex` 的心跳响应时，将 `resp.from` 加入该轮次专属的 `acked: Set<NodeId>`（按节点去重；领导者自身仅当属于对应投票集合且 `persistedHardStateGen === hardStateGen` 时计入）。
   - 当 `hasQuorum(round.acked, effectiveConfig)` 成立时，轮次确认完成；待本地 `lastApplied >= round.readIndex` 后放行该批次所有读请求。
4. **配置变化与退位处置**：
   - 若在轮次未完成前领导者追加了新配置条目（`effectiveConfigIndex` 变化），该在途轮次**立即作废**，其挂起请求自动重新入队到下一新轮次（以新 `effectiveConfigIndex` 与新 `readIndex = max(oldReadIndex, commitIndex)` 重跑心跳屏障）。
   - 若领导者退位，所有挂起与已封批未完成的 ReadIndex 立即失败返回 `CLUSTER_NOT_LEADER`。
5. **非领导者线性读与禁止缓存**：
   - 跟随者或联网的个人电脑 Learner 收到线性一致读时，向领导者请求经上述流程确认的 `readIndex` 并等待本地 `lastApplied >= readIndex` 后读本地状态，或直接转发至领导者；联系不到领导者时 fail-closed 拒绝。
   - 返回的 `CommitLogReadPoint`（含 `canProduceGateVerdict`）仅对本次单次读调用有效，**严禁跨请求缓存或复用**。

### 3.6 成员变更（两阶段联合共识与配置重建）

采用 Raft 扩展论文 §6 与博士论文 §4.3 的**两阶段联合共识**，**明确不采用单节点变更**（规避单节点变更在未提交配置重迭回滚时的历史安全缺陷，见 [raft-dev 讨论](https://groups.google.com/g/raft-dev/c/t4xj6dJTP6E)）。

1. **区分两类配置视图**：
   - `snapshotConfig`（`lastIncludedConfig`）：随快照持久化的、截至 `snapshotIndex` 的已提交配置；
   - `effectiveConfig`（附带 `effectiveConfigIndex`）：节点当前用于一切选举、复制、提交、CheckQuorum 与 ReadIndex 决策的有效配置，定义为其日志 `[snapshotIndex .. logLastIndex]` 中的**最后一条配置条目**（若日志后缀无配置条目，则等于 `snapshotConfig`）。
2. **追加即生效（防止旧多数派误提交 $C_{\text{old,new}}$）**：
   - 一旦领导者或跟随者将配置条目（$C_{\text{old,new}}$ 或 $C_{\text{new}}$）追加到本地内存日志，**在任何后续提交判断、选举或 ReadIndex 判断之前，`effectiveConfig` 立即切换为该最新配置**（无需等待提交；同时因 §3.2 持久化屏障，该节点自身 `matchIndex` 与对外 `AppendEntriesResponse` 仍须等落盘完成）。因此不存在“领导者已追加 $C_{\text{old,new}}$ 却仍用 $C_{\text{old}}$ 多数派误提交它”的窗口。
   - 若未提交的配置条目因日志冲突被截断，或安装快照后保留了日志后缀，或节点重启恢复，**必须先执行 `recomputeEffectiveConfig(snapshotConfig, retainedLogSuffix)` 从 `snapshotConfig` 出发顺序重扫全部保留日志后缀，重建 `effectiveConfig`、`effectiveConfigIndex` 及待完成成员变更状态，之后才允许开放选举、复制或读屏障**。
3. **并发限制**：同一时刻最多允许一个未提交的配置变更。只要 `effectiveConfigIndex > commitIndex` 或 `effectiveConfig.oldVoters !== null`（尚处于联合态等待提交 $C_{\text{new}}$），领导者拒绝新的成员变更请求（`CLUSTER_CONFIG_CHANGE_IN_PROGRESS`）。
4. **追赶阶段（Catch-up）**：引入新投票服务器前，先作为 `Catching-up Learner`（`allowVoting: true`，置于 `learners` 且不与 `voters ∪ oldVoters` 相交）接收日志与快照，按有界轮次追赶（博士论文 §4.2.1）。无法在阈值内追平则中止变更。
5. **两阶段提交**：
   - 第一阶段：领导者追加 $C_{\text{old,new}}$（`oldVoters = C_old.voters`，`voters = C_new.voters`，新晋升节点已同步移出 `learners` 保持互斥不变量）。
   - 第二阶段：$C_{\text{old,new}}$ 一经提交（`commitIndex >= jointConfigIndex`），领导者自动追加 $C_{\text{new}}$（`oldVoters = null, voters = C_new.voters`）。若旧主在 $C_{\text{old,new}}$ 提交后、$C_{\text{new}}$ 追加前宕机，新领导者（由领导者完整性必然持有 $C_{\text{old,new}}$）在提交本任期 `EntryNoop` 后立即自动补发 $C_{\text{new}}$。
   - 仅变更 `learners` 而 `voters` 集合不变时，沿用“同一时刻至多一个未提交配置”的统一日志条目机制直接写入新配置（投票多数派不变，无需进入联合态）。
6. **被移除领导者与未提交前选举**：
   - 若领导者不在 $C_{\text{new}}$ 中，它在提交 $C_{\text{new}}$ 期间继续复制日志但不计自己入 $C_{\text{new}}$ 多数派；$C_{\text{new}}$ 一经提交立即退位为 `Follower`。
   - 若投票节点不在其最新 `effectiveConfig` 中但 `commitIndex < effectiveConfigIndex`（$C_{\text{new}}$ 尚未提交），仍允许超时发起选举（但不计自身选票，博士论文 §4.2.2 图 4.6）；$C_{\text{new}}$ 提交后停止参选。
7. **与 §2.2 一致的追赶节点投票边界**：
   - 追赶中的新服务器（`allowVoting: true`，在 `learners` 中）**绝不自己发起 `PreVote` 或 `RequestVote`**，也绝不被尚未包含它的旧配置计入多数派；
   - 候选者只向自身 `effectiveConfig` 的 `voters ∪ oldVoters` 发送 `RequestVote` 并仅从中计票；
   - 若某候选者已落盘 $C_{\text{old,new}}$（其中该追赶服务器已在 `voters` 中），而该追赶服务器本地尚未收到 $C_{\text{old,new}}$ 条目，它收到合法 `RequestVote` 时仍按标准日志新旧比较并先持久化 `HardState` 后授票（保障一任期一票），避免全量替换活锁；
   - 个人电脑使用端固定为 `allowVoting: false`，永不进入 `voters`/`oldVoters`，既不发起选举也不授出任何选票。

### 3.7 日志压缩、快照传输与崩溃切换协议（Figure 13）

1. **快照内容**：本地快照覆盖 `lastIncludedIndex <= lastApplied <= commitIndex`，包含：
   - `lastIncludedIndex`、`lastIncludedTerm`、`lastIncludedConfig`（即截至该索引的 `snapshotConfig`）；
   - `lastEventHash`（账本跨段哈希链锚点，见 §5.1）、`appliedEventCount`、`leaseClockMs`、`currentDedupEpoch`、完整账本状态机数据与 `opOutcomes` 去重表；
   - 整体 `payloadSha256`。
   - 快照截断前缀后，节点持久保留 `(lastIncludedIndex, lastIncludedTerm, lastIncludedConfig, lastEventHash)` 作为日志与账本锚点，绝不退化为 0。
2. **分块传输的实例绑定、偏移连续性与并发互斥（`InstallSnapshot`）**：
   - 每块携带 `(term, leaderId, transferId, lastIncludedIndex, lastIncludedTerm, lastIncludedConfig, totalBytes, totalSha256, offset, data, done)`。
   - **并发互斥**：跟随者同一时刻仅允许一个在途快照暂存传输占用非活跃快照数据槽；若收到更高 `term`、更高 `lastIncludedIndex` 或新 `transferId` 的首块（`offset === 0`），立即中止并重置旧的未完成暂存，绝不把两次传输的分块混写入同一数据槽。
   - **偏移连续性**：跟随者维护 `expectedOffset`（初始为 0）。仅接受 `req.offset === expectedOffset` 的数据块写入；`req.offset < expectedOffset` 视为重传幂等回复当前 `expectedOffset` 不重改数据槽；`req.offset > expectedOffset` 拒绝并返回 `nextOffset = expectedOffset` 令领导者从该偏移续传。
   - **预发布复核（Pre-Publish Re-check，禁止回退 `commitIndex` 与 `lastApplied`）**：收到 `done === true`、将全部数据落盘 `fsync` 并验证 `sha256 === totalSha256` 之后，**在原子发布 `snapshot-meta.bin` 之前**，核心必须再次复核：
     1. `req.term === currentTerm`（传输期间未被更高任期取代）；
     2. **`req.lastIncludedIndex > localSnapshotIndex && req.lastIncludedIndex > localCommitIndex && req.lastIncludedIndex > localLastApplied`**（不仅禁止回退 `snapshotIndex` 和 `commitIndex`，**更显式禁止用旧快照覆盖已持久化的 `lastApplied`**！）。
     任一条件不满足则丢弃暂存数据，绝不发布或回退状态机（对旧快照按幂等忽略返回 `max(localSnapshotIndex, localCommitIndex, localLastApplied)`）。
3. **保留后缀时的配置重建**：
   - 快照通过预发布复核并持久化发布后：若本地日志在 `lastIncludedIndex` 处存在且任期等于 `lastIncludedTerm`，仅截断 `<= lastIncludedIndex` 的前缀并保留其后日志；否则清空全部日志。
   - 紧接着更新 `commitIndex = max(commitIndex, lastIncludedIndex)`，同步将本地持久状态机恢复至快照并置 `lastApplied = lastIncludedIndex`（满足 `commitIndex >= lastApplied >= snapshotIndex`），**并强制执行 `recomputeEffectiveConfig(snapshotConfig, retainedLogSuffix)` 重建 `effectiveConfig`（保证保留后缀中的较新配置条目不被 `snapshotConfig` 覆盖）**，再释放 `InstallSnapshotResponse`。
4. **快照发布与 WAL 边界切换的两阶段崩溃恢复协议**：
   - **Phase A（快照发布）**：写入非活跃数据槽（`snapshot-a.bin` / `snapshot-b.bin`）+ `fsync` → 校验 `payloadSha256` → 按 §6.2 的 **2×2 双对两步协议**写入 `snapshot-meta.bin` 非活跃对（`snapGen + 1`、`activeSlot`、`lastIncludedIndex`、`lastIncludedTerm`、`lastIncludedConfig`、`lastEventHash`、`payloadSha256`、`maxHardStateTerm`、`maxHardStateGen`）。
   - **Phase B（WAL 切换与空间回收）**：将需要保留的日志后缀（`index > lastIncludedIndex`）按对齐粒度顺序写入**非活跃 WAL 数据段**（`wal-a.bin` / `wal-b.bin` 交替）+ `fsync` → 按 §6.2 的 **2×2 双对两步协议**写入 `wal-meta.bin` 非活跃对（`metaGen + 1`、`activeWalSlot` 翻转、`baseIndex = lastIncludedIndex`、`baseTerm = lastIncludedTerm`、`sealedLastIndex`、`sealedEndOffset`、`sealedTailHash`、`truncationGen + 1`）。
   - **重启对账规则**：
     - Phase A 前崩溃：旧快照与旧 WAL 完全一致，直接恢复。
     - Phase A 后、Phase B 前崩溃：恢复时发现 `snapshotMeta.lastIncludedIndex (S) > walMeta.baseIndex (B)`。因快照元槽对 `<= S` 具备权威性，恢复程序先校验旧 WAL 在其 `sealedEndOffset` 内的完整性，仅当旧 WAL 在索引 `S` 处存在且任期等于 `snapshotMeta.lastIncludedTerm`（或 `B == S` 且任期匹配）时保留 `> S` 的连续后缀，否则清空旧 WAL 后缀，补完 Phase B（切换到新 WAL 槽并落盘）后，再调用 `recomputeEffectiveConfig` 并校验 `commitIndex >= lastApplied >= snapshotIndex` 后才开放节点服务。
     - 若出现 `walMeta.baseIndex > snapshotMeta.lastIncludedIndex`（违背 Phase A → Phase B 顺序），判定为 `CLUSTER_CORRUPT_STORAGE` 直接停机。

## 4. 安全性与时钟边界

- **核心原则**：选举安全、日志匹配、领导者完整性、状态机安全与线性一致读的正确性**零依赖物理时钟**。即使各节点系统时钟存在 ±10 分钟跳变、回拨、停滞或快慢漂移，上述安全不变量仍无条件成立。
- **时间仅用于活性（Liveness）**：

| 使用计时的机制 | 作用 | 时钟异常时的最坏影响 | 为什么不破坏安全性 |
|---|---|---|---|
| 随机选举超时 $[E_{\min}, 2 E_{\min})$ | 决定 Follower / PreCandidate / Candidate 何时发起或重试选举 | 偏慢延迟切主，偏快引发多余 Pre-Vote | 选主与提交受多数派交集、任期单调和日志完整性约束 |
| 心跳间隔 $H$ | 领导者保活 | 延迟发心跳触发重选 | 仅触发重新选举，不影响已提交日志 |
| 静默窗口与 CheckQuorum 窗口 $E_{\min}$ | 抑制已移除节点干扰、解除单向隔离活锁 | 误拒投票（延迟选主）或旧主提前退位（短暂不可用） | 拒绝投票等价于丢包，主动退位等价于重启，均属 Raft 安全转移；且绝不拦截 `AppendEntries`/`InstallSnapshot` |
| 跨地域参数配置 | 适配三地实测 RTT（北京/香港/新加坡 32–73 ms） | 参数过紧会造成抖动切主 | 建议默认心跳 200–300 ms、选举超时 2,000–4,000 ms（满足 `broadcastTime << electionTimeout << MTBF`）；**坏一台后 p95 ≤ 30 秒恢复写入为 ADR-018 待实测目标（当前未验证）** |

- 账本事件的 `hlc` 仅作发起方元数据保留，**绝不作为集群事件排序键或冲突裁决依据**。运行租约的超时判定使用复制状态机内的确定性单调逻辑时钟（§5.1），不读取各节点本地墙钟。

## 5. 账本集成模型、确定性 apply 与 `CommitLog` 接口边界

### 5.1 集群定序、持久 `lastApplied`、去重凭证、集群段格式与 Gate 双命令边界

现有单机 `src/ledger/ledger.ts`（第 932–1024、1509–1512 行）在同步 SQLite `BEGIN IMMEDIATE` 事务中写盘并调用 `ulid(now, randomBytes(10))`、`this.#hlc.tick(now)`；`src/ledger/replay.ts:278` 对重复事件 ID 抛 `LedgerIntegrityError`，第 288 行按 HLC 排序；`src/ledger/ledger.ts:1165-1294` 与 `src/gate/verify.ts:450-503` 的 Gate 验证读取本地工作树与 `git`；`src/ledger/ledger.ts:1345, 1379, 1409` 的运行租约读取本地 `this.#now()` 且 `src/ledger/views.ts:724-754` 强制校验 `reclaimed_from` 与 `lease_id`。这些均不可直接照搬进复制状态机。

集群模式下建立以下五项明确边界（**S5 第一阶段不修改 `src/ledger/**`，本节冻结契约供 S2 后第二阶段接线**）：

#### 1. 发起方预构造确定性载荷、去重纪元与运行租约完整状态机
发起方在调用 `CommitLog.append(op)` 前固定全部非确定性输入：
- `opId`（26 字符 ULID）、`origin`（发起节点 ID）、`projectId`（来自 S2 `.ano/config.toml` 的稳定项目身份）、`dedupEpoch`（当前去重纪元，正整数，初始为 `1`）；
- `eventId`（预生成 26 字符 ULID）、`hlc`（发起方生成的 `HlcTimestamp`）、`actor`、`batchId`（预生成 ULID）、`kind`、`payload`、`idemKey`（可选）；
- `requestHash = sha256(canonicalJson({ projectId, dedupEpoch, kind, payload, idemKey, eventId, hlc, actor, batchId, gateRecordEvidence, gateCompletion, leaseInput }))`；
- **运行租约确定性状态机（对齐 `src/ledger/views.ts:724-754`，零本地墙钟）**：
  - `run.lease.*` 命令携带 `leaseInput: { runId, leaseId, proposedNowMs, ttlMs?, reclaimedFrom? }`；
  - 复制状态机维护单调持久字段 `leaseClockMs`（随快照、集群段与 SQLite 状态持久化）。应用租约命令时先按纯确定性公式计算本次判定时刻：
    $$\text{effectiveLeaseNowMs} = \max(\text{state.leaseClockMs},\; \text{op.leaseInput.proposedNowMs})$$
    仅当该租约命令通过校验并成功应用（`outcome === 'applied'`）时，才提交推进 `state.leaseClockMs ← effectiveLeaseNowMs`（被拒绝的非法租约命令不推进时钟，防止无效请求跃迁时钟提前挤掉合法租约）。四类事件确定性规则（全部以 `effectiveLeaseNowMs` 判定，所有节点产出完全一致结果）：
    1. **`run.lease.acquired`**：仅当该 `runId` 尚无租约或既有租约状态为 `released` 时允许；每次获取必须生成不可复用的新 `leaseId`（若存在历史记录且 `leaseInput.leaseId === existing.leaseId`，确定性拒绝 `LEASE_MISMATCH`）；若已有 `active` 租约且 `existing.expiresAt > effectiveLeaseNowMs`，确定性拒绝（`LEASE_HELD`）；若已有 `active` 且已过期，要求走显式 `run.lease.reclaimed`（附 `reclaimedFrom`）而不静默覆盖；成功后置 `acquired_at = heartbeat_at = effectiveLeaseNowMs`、`expires_at = effectiveLeaseNowMs + ttlMs`、`status = 'active'`、`produced_evidence = false`。
    2. **`run.lease.reclaimed`**：必须存在 `active` 租约、满足 `existing.expiresAt <= effectiveLeaseNowMs`（未过期拒绝 `LEASE_HELD`）、**`leaseInput.reclaimedFrom` 必须精确等于 `existing.leaseId`**（缺失或不匹配拒绝 `LEASE_MISMATCH`），**且严禁复用旧 `leaseId`（若 `leaseInput.leaseId === existing.leaseId` 或 `leaseInput.leaseId === leaseInput.reclaimedFrom`，强制拒绝 `LEASE_MISMATCH`，防止旧持有者延迟请求借同 ID 恢复权限）**；成功后原租约立即失效、新租约生效（`lease_id = leaseInput.leaseId`、`reclaimed_from = existing.leaseId`、`produced_evidence = false`），确保旧租约产出证据不记归新持有者。
    3. **`run.lease.heartbeat`**：必须存在 `active` 租约、**`leaseInput.leaseId === existing.leaseId`**（不匹配拒绝 `LEASE_MISMATCH`）且 `existing.expiresAt > effectiveLeaseNowMs`（已过期拒绝 `LEASE_EXPIRED`），成功后推进 `heartbeat_at = effectiveLeaseNowMs`、`expires_at = effectiveLeaseNowMs + ttlMs`。
    4. **`run.lease.released`**：必须存在租约且 **`leaseInput.leaseId === existing.leaseId`**（不匹配拒绝 `LEASE_MISMATCH`）；若已 `released` 则幂等返回；若为 `active` 则置 `status = 'released'`、`released_at = effectiveLeaseNowMs`。

#### 2. 持久状态机 `lastApplied`、启动一致性不变量与“WAL 封口 ≠ Raft 提交点”红线
依据 Ongaro 博士论文 §3.8，ANO 的本地账本属于**持久化状态机**，`lastApplied` **绝不可在重启时清零重放**，同时严格守住“本地持久化边界 ≠ 集群提交点”红线：
- **核心红线声明**：**`wal-meta.bin` 中的 `sealedLastIndex` 仅表示本节点本地 WAL 已封口落盘的最大日志索引，绝不等于 Raft 多数派提交点 `commitIndex`！** 节点重启时仅把 `[baseIndex + 1 .. sealedLastIndex]` 恢复回 Raft 协议日志，**严禁将 `lastApplied` 之后尚未获得 Raft 多数派确认的本地已封口日志直接 apply 到账本或视图**。
- **启动恢复不变量（开放服务前强制校验）**：
  1. 校验三者满足 **`snapshotIndex <= lastApplied <= sealedLastIndex`**（若 `lastApplied < snapshotIndex`，说明崩溃发生在快照安装后、本地账本重建完成前，先按已发布快照重建集群账本与 `views.db` 并将 `lastApplied` 对齐至 `snapshotIndex`；若 `lastApplied > sealedLastIndex`，判定存储状态矛盾 `CLUSTER_CORRUPT_STORAGE` 停机）；
  2. **重启后初始化 `commitIndex = max(snapshotIndex, lastApplied)`**（因为任何合法 apply 进本节点持久账本的索引均已在之前达成 Raft 提交，从而**严格维持 `commitIndex >= lastApplied >= snapshotIndex`**，杜绝重启后 `commitIndex` 归零导致旧快照覆盖已持久化 `lastApplied` 的回退漏洞！）。
- **所有已提交且满足应用屏障的 Raft 索引均推进持久 `appliedIndex`**：仅当索引 `i = appliedIndex + 1` 同时满足 §3.2 第 5 条应用屏障（`i <= commitIndex`、对应快照/日志切换已完成且 `persistedLogGen === logBranchGen && i <= persistedLogIndex`）时，才执行本地持久 apply；无论类型是成功 `EntryCommand`、确定性拒绝 `EntryCommand`、重复 `(dedupEpoch, opId)`、`EntryNoop` 还是 `EntryConfig`，均推进持久 `appliedIndex = i`。
- **两步原子本地应用与崩溃对账**：
  1. 若索引 `i` 产生新 `LedgerEvent`（`outcome === 'applied'` 且非重复），向当前集群分段追加 `cluster.entry.v1` 记录（携带 `commit_index = i`、`term`、`op_id`、`request_hash`、`lease_clock_ms`、`dedup_epoch`、`event`）并 `fsync`；若该分段已含 `commit_index === i` 的完整记录（上次在步骤 1 后、步骤 2 前崩溃），跳过追加不重复写盘。
  2. 在 `views.db` 的单个 `BEGIN IMMEDIATE ... COMMIT` 事务中原子写入：事件投影行（若有）、`op_outcomes[opId]`（成功与拒绝均写）、最新 `last_event_hash`、`lease_clock_ms`、`current_dedup_epoch` 以及 `cluster_meta.applied_index = i`。
- **确定性恢复来源**：
  - 崩溃在步骤 1 前：集群分段末 `commit_index < i` 且 `applied_index = i - 1`，从 `i` 正常应用；
  - 崩溃在步骤 1 后、步骤 2 前：启动恢复读取已完整落盘的 `cluster.entry.v1` 记录（必要时协同 Raft WAL 中同索引的权威 `CommitLogOperation`），直接取其显式落盘的 `lease_clock_ms`、`dedup_epoch`、`request_hash` 与 `event`（**绝不从 `request_hash` 反解任何输入！**）补齐步骤 2 的 SQLite 事务把 `applied_index` 追平至分段末索引，**杜绝重复写入同一 `event.id` 触发 `replay.ts:278` 完整性报错**；
  - 若 `views.db` 损坏或缺失：仅从 `(Raft Snapshot + 已提交区间 [lastIncludedIndex + 1 .. max(snapshotIndex, verifiedCommitIndex)])` 重建（其中 `verifiedCommitIndex` 取自已验证完整的集群账本分段最大 `commit_index` 或重新联网后由领导者推进的权威 `commitIndex`），绝不重放未提交的本地 WAL 尾部。

#### 3. 操作结果持久去重凭证与去重纪元（覆盖成功与拒绝，跨纪元 fail-closed）
采用**持久紧凑 `opOutcomes` 去重表 + 显式 `dedupEpoch` 纪元围栏**，彻底杜绝历史拒绝被淘汰后重试翻转为成功：
- 状态机为每个已处理的新 `opId` 持久记录紧凑凭证：
  `OpOutcomeRecord = { opId, dedupEpoch, requestHash, commitIndex, term, outcome: 'applied' | 'rejected', errorCode?: string, eventId?: string }`。
- **该表同时保存成功写入与确定性业务拒绝**（独立于单机 `views.ts` 仅记录成功事件的 `idempotency` 表），并**完整纳入每一次 Raft 快照、备份与恢复**。
- **apply 查重与统一纪元规则**：
  1. **纪元校验（单一严格围栏）**：
     - 若 `op.dedupEpoch > state.currentDedupEpoch`：确定性拒绝（`CLUSTER_INVALID_DEDUP_EPOCH`）；
     - 若 `op.dedupEpoch < state.currentDedupEpoch`：**一律 fail-closed 拒绝（`CLUSTER_STALE_DEDUP_EPOCH`）**，不再查询旧表、绝不重新执行旧纪元请求！
  2. **同纪元 `(dedupEpoch, opId)` 查重**：
     - `opOutcomes` 以 `(dedupEpoch, opId)` 为唯一键：若 `(op.dedupEpoch, op.opId)` 已存在于当前纪元 `opOutcomes`：若 `existing.requestHash !== op.requestHash`，**强制拒绝（`IDEMPOTENCY_CONFLICT`）**；若 `existing.requestHash === op.requestHash`，直接返回原持久化的 `{ commitIndex, term, duplicate: true, outcome, errorCode, eventId }`，绝不重新执行、绝不翻转历史拒绝；
     - 若 `(op.dedupEpoch, op.opId)` 首次出现，再检查 `idemKey`（若提供）：同键同规范内容返回 `duplicate: true`；同键异内容记为 `outcome: 'rejected', errorCode: 'IDEMPOTENCY_CONFLICT'` 并持久写入 `opOutcomes[(dedupEpoch, opId)]`。
- **容量上限与显式纪元切换**：默认硬上限 `maxOpOutcomes = 500,000`（约 60 MB 紧凑记录）；触及上限时**绝不静默淘汰**，fail-closed 返回 `CLUSTER_DEDUP_CAPACITY_EXCEEDED`。仅当运维显式提交集群纪元切换命令将 `currentDedupEpoch` 推进至 `+1`（并归档旧纪元 `opOutcomes`）后才允许新纪元写入；切换后任何 `dedupEpoch < currentDedupEpoch` 的请求一律返回 `CLUSTER_STALE_DEDUP_EPOCH`。

#### 4. 独立版本的集群分段与跨段哈希链格式（`ano.cluster-ledger.v1`）
单机 `src/ledger/event.ts` 的严格 `ledgerEventSchema`（无 `commitIndex`）与单机 `replayLedger()` 保持逐字节兼容、不做破坏性修改。集群模式写入 `.ano/ledger/cluster/` 目录，采用独立版本格式 `ano.cluster-ledger.v1`：
- **确定性分段命名与切分**：文件名为 `cseg-<20位补零起始commitIndex>.jsonl`，每满固定数量 `K` 条（如 `K = 4096`）已应用账本事件确定性切段，不依赖本机时钟或随机 `sessionId`。
- **确定性段头（严禁含本地信息）**：
  ```json
  { "record": "cluster.segment.v1", "segment_start_commit_index": 1, "prev_chain_hash": "0000...0000", "snapshot_anchor_index": 0, "snapshot_anchor_hash": "0000...0000" }
  ```
- **集群信封包装原始 `LedgerEvent`**：
  ```json
  { "record": "cluster.entry.v1", "commit_index": 42, "term": 3, "op_id": "...", "dedup_epoch": 1, "request_hash": "...", "lease_clock_ms": 1735800000000, "batch_id": "...", "event": { ...标准LedgerEvent... }, "entry_sha256": "..." }
  ```
  - 内层 `event` 完全符合既有严格 `ledgerEventSchema`；
  - `request_hash`、`dedup_epoch` 与 `lease_clock_ms` 显式随 `cluster.entry.v1` 落盘，保证步骤 1→2 崩溃对账时无需从单向哈希反解即可完整恢复 `views.db` 的 `op_outcomes`、`current_dedup_epoch` 与 `lease_clock_ms`；
  - `event.prev_hash` 按全局 `commit_index` 跨段连续串联（首条事件为 `genesisHash`，后续每条事件均为上一条已应用事件的 `hashEvent(prevEvent)`；安装快照后，新段段头与首条新事件均锚定在 `snapshot.lastEventHash` 上）；
  - `entry_sha256 = sha256(canonicalJson({ commit_index, term, op_id, dedup_epoch, request_hash, lease_clock_ms, batch_id, event }))`。
- **专用集群重放入口（`replayClusterLedger`）**：从快照锚点（或创世零点）起按段序加载，校验段头 `prev_chain_hash` 跨段衔接、每条 `entry_sha256`、`commit_index` 严格单调递增、全局 `event.prev_hash` 链无断裂、无重复 `event.id` 且无重复 `(dedup_epoch, op_id)`，**严格按 `commit_index` 升序重放（绝不调用 `compareHlc`）**。

#### 5. Gate 双命令契约与三层确定性边界（消除首次记录证据循环依赖）
三台云服务器投票节点不持有项目源代码（S7 计划明确不上传源码），因此复制状态机 `apply()` **严禁读取本地工作树、调用 `git` 或读取本地时钟**。参照 `src/gate/verify.ts:450-503` 与 `src/ledger/ledger.ts:1165-1294`，将 Gate 写入严格拆分为两个独立命令契约：

1. **命令契约 A — 记录新证据与验证终态（区分 `evidence.recorded` 与 `verify.finished`，对照 `src/gate/verify.ts:499-507`）**：
   - **允许记录 `ok === true` 与 `ok === false` 的完整验证历史，绝不要求账本中预先存在该 `evidenceId` 或 `ok === true` 证据**；且两条事件均**绝不能独立授权任何任务完成**：
     - **`evidence.recorded`（写入完整证据）**：发起方先执行新鲜 `ReadIndex` 读取任务定义（`declaredFiles`、`ownedFiles`），在本机工作树运行测试并执行 `resolveOwnedFiles` 与 `fingerprintProject`（`src/gate/verify.ts:450-498`），构造完整 `RecordedEvidence` 载荷及 `gateRecordEvidence: GateEvidenceRecordPreconditions`（包含 `taskId`、`expectedTaskCommitIndex`、`evidenceId`、`ok`、`sourceFingerprint`、`scan`、`ownedFiles`、`verdict`、以及 Go T1 所需的 `targetMatrixId` / `targetMatrixSha256`）。状态机 `apply()` 仅用复制状态校验：① `projectId` 匹配；② `taskId` 存在且未取消；③ 载荷通过严格证据 schema 校验（非空 `evidenceId`、归属 `taskId`、`sourceFingerprint` 64 位十六进制格式、非空 `verdict` 与 `evidence.verification.verdict` 一致）；④ 若任务有 `ownedFiles`，核对 `gateRecordEvidence.ownedFiles` 与任务已提交 `ownedFiles` 一致（允许记录因漂移产生的 `ok === false` 失败事实）；⑤ 同一 `evidenceId` 不得被不同内容覆盖。
     - **`verify.finished`（写入验证过程终态摘要）**：记录验证运行的终态摘要（`task_id`、`idem_key`、`evidence_id`、`ok`、`verdict` 或 `error`），对照 `src/gate/verify.ts:507` **显式允许异常中止时 `evidence_id = null`**，不要求携带完整 `RecordedEvidence` 或 `gateRecordEvidence`；状态机仅校验 `projectId`、`taskId` 存在与基本字段合法，绝不凭 `verify.finished` 授权任务进入 `done`。
2. **命令契约 B — 消费已提交证据完成任务（`task.updated` 且 `status === 'done'` 或携带非空 `verdict`，对照 `src/ledger/ledger.ts:1173, 1250`）**：
   - **发起方本地可信复核点**：先执行新鲜 `ReadIndex` 读取最新任务状态与已提交证据；在本地工作树重新计算当前 `sourceFingerprint` 与 `resolveOwnedFiles`（确认证据记录之后工作树与 `ownedFiles` 均未变化且无降级）；构造 `gateCompletion: GateCompletionPreconditions`（包含 `taskId`、`expectedTaskCommitIndex`、`evidenceId`、`sourceFingerprint`、`scan`、`ownedFiles`、`verdict` 及 Go T1 所需的 `targetMatrixId` / `targetMatrixSha256`）；通过 `CommitLog.append(op)` 提交，**仅当该完成操作经多数派提交且确定性 `apply()` 返回 `outcome: 'applied'` 时，才构成有效完成结论**；
   - **复制状态机确定性 `apply()`（明确区分 `evidence.ok === true` 与 Gate 判决 `status === 'done'`）**：仅使用已复制账本状态逐项强制校验——
     1. `projectId` 匹配；
     2. 任务存在、当前修订索引等于 `expectedTaskCommitIndex`（防并发修改/重开 TOCTOU）；
     3. 引用的 `evidenceId` **已在此前提交于复制账本中**、归属该 `taskId` 且 `evidence.ok === true`；
     4. **强制 Gate 判决为 `done` 且身份绑定一致**（测试通过但结构图过期或覆盖率不足时 `verdict.status` 仍为 `blocked`，必须拒绝）：
        - `payload.verdict.status === 'done'`；
        - `evidence.verification.verdict.status === 'done'`；
        - `payload.verdict.evidenceId === gateCompletion.evidenceId` 且 `evidence.verification.verdict.evidenceId === gateCompletion.evidenceId`；
        - `payload.verdict` 或 `evidence.verification.verdict` 含有 `taskId` 字段时，必须等于目标 `taskId`；
     5. **三方 `ownedFiles` 与指纹/判决一致**：证据记录的 `ownedFiles`、任务当前已提交 `ownedFiles`、`gateCompletion.ownedFiles` **三方规范全等**，且证据的 `sourceFingerprint`、`scan`、`verification.verdict` 与 `gateCompletion` 及 `payload.verdict` 逐字段规范全等；
     6. 若涉及 Go T1 矩阵，仅基于复制账本中已记录的 `evidence` 行与任务元数据确定性重算 `aggregateTargetMatrix`，验证 `matrix.status === 'done'`、包含 `evidenceId` 且 `sha256(canonicalJson(matrix)) === targetMatrixSha256`、且与 `verdict` 一致；
     7. 任一条件不满足即确定性拒绝（`GateEvidenceError` / `GATE_STALE_TASK_VERSION`）并持久化写入 `opOutcomes`。
3. **跨机器复用结论时的独立本地复核**：
   - 当另一台机器（如另一台开发机或 CI 节点）从集群读到某条已提交的 Gate 证据/完成结论并准备针对自身工作树复用时，必须在本地按证据记录的 `scan` 范围独立重算本地 `sourceFingerprint` 与 `ownedFiles` 摘要并与证据记录值比对；若源码或 `ownedFiles` 不同，该结论对本机工作树无效，必须重新运行测试验证。

### 5.2 `CommitLog` 接口边界与分层归属

账本层（`src/ledger/`）只通过窄接口 `CommitLog` 使用底层提交日志，不直接依赖 Raft 核心、存储或传输细节，保证将来如需替换为 etcd 或其他一致性实现时无需重写账本。

```ts
export type CommitLogMode = 'local' | 'raft';
export type ReadConsistency = 'linearizable' | 'stale_local';

export interface OwnedFileDigest {
  readonly path: string;
  readonly sha256: string;
}

/** Command Contract A: recording a new Gate evidence fact (ok=true or ok=false). */
export interface GateEvidenceRecordPreconditions {
  readonly taskId: string;
  readonly expectedTaskCommitIndex: number;
  readonly evidenceId: string;
  readonly ok: boolean;
  readonly sourceFingerprint: string;
  readonly scan: Readonly<Record<string, unknown>>;
  readonly ownedFiles: readonly OwnedFileDigest[];
  readonly verdict: Readonly<Record<string, unknown>>;
  readonly targetMatrixId?: string;
  readonly targetMatrixSha256?: string;
}

/** Command Contract B: consuming committed ok=true evidence to complete a task. */
export interface GateCompletionPreconditions {
  readonly taskId: string;
  readonly expectedTaskCommitIndex: number;
  readonly evidenceId: string;
  readonly sourceFingerprint: string;
  readonly scan: Readonly<Record<string, unknown>>;
  readonly ownedFiles: readonly OwnedFileDigest[];
  readonly verdict: Readonly<Record<string, unknown>>;
  readonly targetMatrixId?: string;
  readonly targetMatrixSha256?: string;
}

/** Deterministic run-lease input aligned with src/ledger/views.ts:724-754. */
export interface DeterministicLeaseInput {
  readonly runId: string;
  readonly leaseId: string;
  readonly proposedNowMs: number;
  readonly ttlMs?: number;
  /** Required for run.lease.reclaimed; must match current active leaseId. */
  readonly reclaimedFrom?: string;
}

export interface CommitLogOperation {
  readonly opId: string;
  readonly origin: string;
  readonly projectId: string;
  readonly dedupEpoch: number;
  readonly eventId: string;
  readonly hlc: { readonly physical: number; readonly logical: number; readonly actor: string };
  readonly actor: string;
  readonly batchId: string;
  readonly kind: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly idemKey?: string;
  readonly gateRecordEvidence?: GateEvidenceRecordPreconditions;
  readonly gateCompletion?: GateCompletionPreconditions;
  readonly leaseInput?: DeterministicLeaseInput;
  /** SHA-256 of canonicalJson over all operation fields above (excluding opId/origin). */
  readonly requestHash: string;
}

export interface CommittedEntry {
  readonly commitIndex: number;
  readonly term: number;
  readonly entryType: 'command' | 'noop' | 'config';
  readonly op?: CommitLogOperation;
}

export interface CommitLogAppendResult {
  readonly commitIndex: number;
  readonly term: number;
  readonly duplicate: boolean;
  readonly outcome: 'applied' | 'rejected';
  readonly errorCode?: string;
  readonly eventId?: string;
}

export interface CommitLogReadPoint {
  readonly commitIndex: number;
  readonly term: number;
  readonly consistency: ReadConsistency;
  /** Valid for this single read call only; callers must never cache across requests. */
  readonly canProduceGateVerdict: boolean;
}

export interface CommitLogSnapshot {
  readonly lastIncludedIndex: number;
  readonly lastIncludedTerm: number;
  readonly lastEventHash: string;
  readonly leaseClockMs: number;
  readonly currentDedupEpoch: number;
  readonly data: Uint8Array;
}

export interface CommitLogApplier {
  /** Must return the persisted applied index after crash recovery. */
  persistedAppliedIndex(): Promise<number> | number;
  /** Called strictly in order for every committed index (command, noop, config). */
  apply(entry: CommittedEntry): Promise<CommitLogAppendResult | void> | CommitLogAppendResult | void;
  createSnapshot(): Promise<CommitLogSnapshot> | CommitLogSnapshot;
  restoreSnapshot(snapshot: CommitLogSnapshot): Promise<void> | void;
}

export interface CommitLogStatus {
  readonly mode: CommitLogMode;
  readonly role: 'local' | 'leader' | 'follower' | 'pre_candidate' | 'candidate' | 'learner';
  readonly term: number;
  readonly commitIndex: number;
  readonly lastApplied: number;
  readonly leaderHint: string | null;
  readonly canWrite: boolean;
  readonly canLinearizableRead: boolean;
}

export interface CommitLog {
  registerApplier(applier: CommitLogApplier): void;
  append(op: CommitLogOperation, options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number }): Promise<CommitLogAppendResult>;
  readBarrier(options?: { readonly consistency?: ReadConsistency; readonly signal?: AbortSignal; readonly timeoutMs?: number }): Promise<CommitLogReadPoint>;
  status(): CommitLogStatus;
  close(): Promise<void>;
}
```

- **标准错误码（fail-closed）**：`CLUSTER_NOT_LEADER`（附 `leaderHint`）、`CLUSTER_NO_QUORUM`、`CLUSTER_READ_ONLY`、`CLUSTER_CONFIG_CHANGE_IN_PROGRESS`、`CLUSTER_OP_TIMEOUT`、`CLUSTER_WAL_FULL`、`CLUSTER_DEDUP_CAPACITY_EXCEEDED`、`CLUSTER_STALE_DEDUP_EPOCH`、`CLUSTER_INVALID_DEDUP_EPOCH`、`IDEMPOTENCY_CONFLICT`、`GATE_STALE_TASK_VERSION`、`CLUSTER_CORRUPT_STORAGE`。
- **分层归属（遵守 S1 `scripts/check-layers.ts`）**：
  - `CommitLog` 纯类型接口与单机 `LocalCommitLog` 归属核心层（核心绝不 import `src/cluster/**`）；
  - `RaftCommitLog` 实现在 `src/cluster/`；
  - `src/surface/` 根据显式集群配置装配并注入 `Ledger`。
- **阶段边界**：S5 第一阶段（PR 1–7）**不修改 `src/ledger/**`**；实际账本接线待 S2 完成后在 S5 第二阶段实施。

## 6. 持久化存储格式、可证明承诺边界协议与初始化边界（`src/cluster/storage.ts`）

### 6.1 平台前提、受支持存储假设与统一强制故障模型

Windows 不支持对目录句柄调用 `fsync`（返回 `EPERM`），因此运行期新建文件或 `rename` 替换文件在断电时不能保证目录项持久。本节明文声明所有受支持部署前提与统一强制故障模型（**正式集群中无可供管理员关闭的安全降级开关**）：

1. **预分配边界**：初始化时一次性预分配固定大小文件并写满，可以**消除运行期的目录项变更**（运行中不新建、不改名、不删除文件），但**不能自动证明初始化瞬间新建的目录项本身已跨断电耐久**。因此初始化必须执行显式验收（§6.4）。
2. **受支持部署的介质与对齐前提（I5）**：
   - 底层磁盘或虚拟磁盘必须遵守 `fsync` / `FlushFileBuffers` 写屏障契约（不撒谎缓存）；
   - **撕裂隔离前提**：**底层存储介质的最小原子写/撕裂隔离单位必须 $\le$ 配置的对齐粒度 `alignmentBytes`（默认 `4096` 字节）**。本设计不声称 4 KiB 在一切硬件/虚拟盘/RAID 条带上都天然隔离物理扇区；初始化与启动时须核查底层设备物理块大小并记录在 `node-identity.bin` 中，若底层物理块大于 `alignmentBytes`，**拒绝正式启动**或要求使用不小于底层撕裂隔离单位的 `alignmentBytes`（如 `8192` / `16384` / `65536`）重新初始化。
3. **三类权威元数据的统一 2×2 双对两步承诺协议（彻底解决单盘双槽不可区分难题）**：
   - 单纯两槽（Slot A / Slot B）在面对“故障类 B（已落盘静默介质坏块）”时，对 `hardstate.bin`、`wal-meta.bin` 与 `snapshot-meta.bin` 均存在同构缺陷：最新已确认槽 B 静默坏块后若回退槽 A，会导致 HardState 双投票、WAL 丢弃已提交封口条目（如索引 42）或快照元槽倒退。
   - 为同时应对**故障类 A（断电撕裂未确认写）**与**故障类 B（单扇区/隔离单位的已落盘静默介质损坏与 OS `EIO`）**，**全部三类权威元数据（`hardstate.bin`、`wal-meta.bin`、`snapshot-meta.bin`）强制统一采用 2×2 双对（Pair A `{A0, A1}` 与 Pair B `{B0, B1}`，共 4 个独立 `alignmentBytes` 槽）的两步写入与可证明恢复协议**（该规则强制启用，**不存在可由管理员关闭的降级开关**）：
     - **写入协议（向较旧对 `X = {X0, X1}` 写入新世代 `g`）**：
       1. 写入 `record(g)` 到 `X0` + `fsync`；
       2. 写入 `record(g)` 到 `X1` + `fsync`；
       3. **仅当 `X0` 与 `X1` 均完成 `fsync` 后，存储层才确认该元数据落盘并允许释放依赖它的 Raft RPC**。
     - **可证明恢复判定矩阵（假设先前已确认对 `Y = {Y0, Y1}` 保存 `g - 1`，旧对 `X = {X0, X1}` 曾保存 `g - 2`）**：
       | 恢复观测到的四槽状态 | 可证明事实 | 强制处置 |
       |---|---|---|
       | `Y0=g-1, Y1=g-1, X0=g-2, X1=g-2`（全完整） | 正常停机或写前断电，最新世代为 `g-1` | 核对交叉证据后从 `g-1` 正常启动 |
       | `Y0=g-1, Y1=g-1, X0=损坏, X1=g-2`（无 `EIO`） | `X1` 仍完好保持 `g-2 < g-1`，证明步骤 2 从未开始、`g` **从未对外确认**（若 `g` 曾确认，则 `X0` 与 `X1` 均已落盘为 `g`，单/双扇区损坏均不可能凭空生成合法校验的 `X1=g-2`） | 安全判定为步骤 1 未确认断电撕裂；校验交叉证据无矛盾后从 `g-1` 恢复，并用 `X1` 将 `X0` 修复回 `g-2` + `fsync` + 回读校验（回读失败则停机） |
       | `Y0=g-1, Y1=g-1, X0=g, X1=g-2`（无 `EIO`） | `X0` 完整保存 `g > g-1` 且 `X1=g-2` 确证崩溃在步骤 1 与步骤 2 之间 | 核对 `g` 对应载荷（WAL `[0..g.sealedEndOffset]` 或快照 SHA-256）及交叉证据完整后，补写 `X0 → X1 + fsync` + 回读校验，从 **`g`** 恢复（绝不回退 `g-1`）；载荷或交叉证据不符则停机 |
       | `Y0=g-1, Y1=g-1, X0=g, X1=损坏`（无 `EIO`） | 步骤 2 中途断电撕裂或步骤 2 确认后 `X1` 单隔离单位坏块；无论哪一种，**最新已落盘世代确定为 `g`（由完整 `X0=g` 保存），绝不回退 `g-1`** | 核对 `g` 对应载荷与交叉证据完整后，补写 `X0 → X1 + fsync` + 回读校验并记入介质告警日志，从 **`g`** 恢复；若载荷不完整、交叉证据冲突或回读校验失败，立即 `CLUSTER_CORRUPT_STORAGE` 停机 |
       | **`Y0=g-1, Y1=g-1, X0=损坏, X1=g`** | `X1=g` 仅可能在 `X0=g` 已 `fsync` 之后写入，故 **`X0` 必为已落盘介质损坏** | **强制 `CLUSTER_CORRUPT_STORAGE` 停机**（绝不回退 `g-1`） |
       | **`X0=损坏` 且 `X1=损坏`**，或旧对 `Y0`/`Y1` 任一损坏 | 不可能由单次未确认断电撕裂造成，**确证介质损坏** | **强制 `CLUSTER_CORRUPT_STORAGE` 停机** |
       | 任一槽读出 OS `EIO`，或三类元槽交叉证据矛盾 | 硬件读错或状态倒退 | **强制 `CLUSTER_CORRUPT_STORAGE` 停机** |
     - **显式声明残余边界（多隔离单位同时静默损坏/回滚）**：若发生同时破坏同一对内全部两个槽（`X0` 与 `X1`）的介质损坏，上述矩阵已覆盖并强制停机；唯有极端恶意的“破坏 `X0` 同时把 `X1` 伪造回有效校验的旧世代 `g-2`”超出单盘防线，由跨文件交叉证据进一步拦截。
     - **落盘顺序硬约束与交叉承诺证据**：宿主必须严格遵守 **`fsync(hardstate.bin)`（两步全完）先于 `fsync(wal-meta.bin)` / `fsync(snapshot-meta.bin)`**，且写入后两者的 `maxHardStateTerm` / `maxHardStateGen` 只能取已完成 `hardstate.bin` 双步落盘的值。启动时若 `hardstate` 低于 `wal-meta`/`snapshot-meta` 的 `(maxHardStateTerm, maxHardStateGen)`，或 `wal-meta.baseIndex > snapshot-meta.lastIncludedIndex`，一律强制停机。
     - **停机后唯一合法恢复路径**：凡触发 `CLUSTER_CORRUPT_STORAGE` 的节点，**严禁以原 `node_id` 重启，更严禁从旧备份恢复后沿用原 `node_id` 重新加入**（见博士论文 §3.8）；必须在健康多数派上通过联合共识移除坏节点 `node_id`，以新 `node_id` 重新初始化后加入。

### 6.2 预分配文件集合与格式

数据目录内固定包含以下 8 个预分配文件，运行期间零新建、零改名、零删除（令 $A = \text{alignmentBytes}$，默认 $4096$）：

| 文件 | 预分配大小 | 内部结构与校验 | 写入与恢复协议 |
|---|---|---|---|
| `node-identity.bin` | $1 \times A$ | 魔数、格式版本、`cluster_id`、`node_id`、`allowVoting`、`alignmentBytes`、固定文件尺寸清单、`init_complete` 标志、SHA-256 校验和 | 仅 `cluster init` 写入并 `fsync`；每次启动强制校验存在性、大小、底层物理扇区 $\le A$、校验和及与 mTLS 证书身份一致 |
| `hardstate.bin` | $4 \times A$（2×2 双对） | Pair A `{A0, A1}` 与 Pair B `{B0, B1}` 各占独立 $A$ 字节槽；每槽含魔数、版本、单调 `generation`、`currentTerm`、`votedFor`、CRC32C + SHA-256 | 按 §6.1 2×2 双对两步协议更新与恢复；不可证明最新世代即强制停机 |
| `wal-meta.bin` | $4 \times A$（2×2 双对封口） | Pair A `{A0, A1}` 与 Pair B `{B0, B1}`；含 `metaGen`、`activeWalSlot (A|B)`、`walEpoch`、`truncationGen`、`baseIndex`、`baseTerm`、**`sealedLastIndex`**、**`sealedEndOffset`**、**`sealedTailHash`**、`maxHardStateTerm`、`maxHardStateGen`、CRC32C + SHA-256 | 作为本地 WAL 唯一权威的**本地持久化封口（Seal，非 Raft 提交点）**；先落盘 WAL 数据再按 2×2 两步协议发布 |
| `wal-a.bin`、`wal-b.bin` | 双段固定容量（默认各 64 MiB，单测可缩至 ≥256 KiB） | **每条记录按 $A$ 字节边界对齐**（头含魔数、版本、`walEpoch`、`truncationGen`、`index`、`term`、`entryType`、`payloadLen`、`prevRecordHash`、载荷、整条校验和） | 每次追加从 `sealedEndOffset` 起写入新 $A$ 对齐记录（受 §6.1 撕裂隔离前提保护）；快照压缩时将保留后缀写入另一 WAL 段并翻转 `wal-meta.bin` 回收空间 |
| `snapshot-meta.bin` | $4 \times A$（2×2 双对） | Pair A `{A0, A1}` 与 Pair B `{B0, B1}`；含 `snapGen`、`activeSlot (A|B)`、`lastIncludedIndex`、`lastIncludedTerm`、`lastIncludedConfig`、`lastEventHash`、`leaseClockMs`、`currentDedupEpoch`、`payloadLength`、`payloadSha256`、`maxHardStateTerm`、`maxHardStateGen`、CRC32C + SHA-256 | 仅在对应数据槽 `fsync` 且 SHA-256 复核通过后按 2×2 两步协议发布 |
| `snapshot-a.bin`、`snapshot-b.bin` | 双槽固定容量（默认各 128 MiB，可配置） | 原始快照字节流（受 `snapshot-meta.bin` 的 `payloadLength` 与 `payloadSha256` 保护） | 非活跃槽用于本地快照或分块接收 `InstallSnapshot`，完成后由 `snapshot-meta.bin` 原子切换，不执行 `rename` |

### 6.3 WAL 两步封口、乱序回写防护、截断与容量回收

1. **正常追加两步封口协议**：
   - **Step 1（写数据）**：将本批全部日志条目按 `alignmentBytes` 对齐顺序写入当前活跃 WAL 段（起始偏移 = `walMeta.sealedEndOffset`，每条的 `prevRecordHash` 衔接前一条哈希），执行 `fsync(activeWal)`；
   - **Step 2（发布 2×2 封口）**：向 `wal-meta.bin` 非活跃对依次执行 `write X0 + fsync` → `write X1 + fsync`，发布新的 `(metaGen + 1, sealedLastIndex, sealedEndOffset, sealedTailHash, maxHardStateTerm, maxHardStateGen)`；
   - **Step 3（释放确认）**：仅当 Step 2 两步 `fsync` 全部返回后，存储层才向 `raft-core.ts` 回传 `Persisted`（并重申：`sealedLastIndex` 仅是本地持久化边界，绝不是 Raft 多数派 `commitIndex`）。
2. **严格区分“未发布尾部（含盘控乱序回写）”与“已封口边界内损坏”**：
   - 恢复时先按 §6.1 2×2 判定矩阵从 `wal-meta.bin` 确立唯一权威的本地封口区间 `[0 .. sealedEndOffset]`（对应逻辑索引 `[baseIndex + 1 .. sealedLastIndex]`）与终端哈希 `sealedTailHash`。
   - **边界内（`< sealedEndOffset`）零容忍**：逐条扫描并验证魔数、版本、`walEpoch`、索引严格连续递增、`prevRecordHash` 链连续且末条等于 `sealedTailHash`、每条记录校验和通过。**边界内出现任何损坏、缺失、校验失败或哈希链断裂，一律判定 `CLUSTER_CORRUPT_STORAGE` 立即停机，绝不截断！**
   - **边界外（`>= sealedEndOffset`）安全忽略**：任何因 Step 1 中断而遗留的字节——即使磁盘控制器乱序回写导致靠后的对齐块先于靠前块落盘——均位于已证明的 `sealedEndOffset` 之外，从未被 `wal-meta.bin` 发布、从未对外确认。恢复时直接忽略边界外数据，下一批追加从 `sealedEndOffset` 覆盖写入。
3. **日志冲突截断（跨世代旧前缀校验）**：
   - 若冲突需将日志从 `sealedLastIndex` 截断回 `keepIndex`（`baseIndex <= keepIndex < sealedLastIndex`）：
     - 在 §6.1 撕裂隔离前提（物理撕裂单位 $\le A$）下，`keepIndex` 与 `keepIndex + 1` 位于互不重迭的对齐块内；
     - 保留前缀 `baseIndex + 1 .. keepIndex` 原地不动（保留其原有 `truncationGen` 与 `prevRecordHash` 链）；
     - 向 `wal-meta.bin` 非活跃对按 2×2 两步协议发布新封口：`sealedLastIndex = keepIndex`、`sealedEndOffset = endOffset(keepIndex)`（当 `keepIndex === baseIndex` 时 `sealedEndOffset = 0` 且 `sealedTailHash = sha256(baseIndex, baseTerm)`）、`sealedTailHash = recordHash(keepIndex)`、`truncationGen = walMeta.truncationGen + 1`，且 `maxHardStateTerm` / `maxHardStateGen` 单调不减；
     - 完成后向核心回传新分支世代 `logBranchGen` 的 `Persisted(logIndex = keepIndex)`，按 §3.2 规则覆写重设 `persistedLogIndex = keepIndex`（即使 `keepIndex === 0` 亦不绕过世代屏障）；
     - 后续写入新分支条目 `keepIndex + 1'` 时，从 `sealedEndOffset` 起以新的 `truncationGen` 写入且 `prevRecordHash = recordHash(keepIndex)`。恢复扫描验证 `record.truncationGen` 沿日志索引**单调非递减**且 `<= walMeta.truncationGen`、同时整条 `prevRecordHash` 链最终匹配 `sealedTailHash`。
4. **快照切换与容量回收**：
   - 当活跃 WAL 使用率达到阈值（如 50%）且 `lastApplied > baseIndex` 时，触发本地快照（Phase A）并切换至另一 WAL 数据段（Phase B，§3.7），回收旧 WAL 段全部空间。
   - 若尚未提交的日志持续增长逼近活跃 WAL 容量上限，存储层 fail-closed 返回 `CLUSTER_WAL_FULL`，领导者拒绝新写提案直至旧条目提交并压缩，绝不越界覆盖或运行中建新文件。

### 6.4 初始化验收与缺文件禁令

- `cluster init` 必须按序完成：检测底层存储物理扇区大小确认 $\le \text{alignmentBytes}$ → 预分配全部 8 个固定尺寸文件并清零落盘 → 写入三类元文件的初始 2×2 有效对（Pair A `{A0, A1}` 写有效初始世代 `generation = 1`、Pair B `{B0, B1}` 写有效占位世代 `generation = 0`，均带完整校验和，使首次运行写入 `g = 2` 起即无例外满足 §6.1 四槽判定矩阵）并逐一 `fsync` → 写入带 `init_complete` 标志与文件清单的 `node-identity.bin` 并 `fsync` → 在 Linux/macOS 上额外 `fsync` 数据目录；在 Windows 上纳入 S5 虚拟机断电测试专门验证初始化目录项跨断电可见性。
- 节点一旦曾完成初始化（或加入集群），启动时若发现 8 个固定文件中**缺少任意一个**、任一文件小于预分配固定大小、物理扇区检查失败或 `node-identity.bin` 校验失败，**一律 `CLUSTER_CORRUPT_STORAGE` 停机，严禁自动按原 `node_id` 重新初始化**。

## 7. 跨机器传输与安全边界

- **跨机器强制双向证书加密（mTLS）**：
  - 所有跨机器节点间通信（Voter 间、Voter 与个人电脑 Learner 间）强制使用 **TLS 1.3 mTLS**，双向校验集群私有 CA 签发的 X.509 证书。
  - 证书身份绑定：节点证书 SAN（如 `urn:ano:cluster:<cluster_id>:node:<node_id>:role:<voter|learner>`）必须与 `node-identity.bin` 及集群配置一致；不匹配立即断连（fail-closed）。
  - 非 loopback 地址（非 `127.0.0.1` / `::1`）严禁建立明文 TCP 连接；仅在显式声明的本地测试模式且绑定 loopback 地址时允许明文。
  - 支持双 CA 信任窗口的滚动证书轮换，不中断集群服务。
- **帧封装与资源上限**：
  - 借鉴 `src/cluster/simulation/tcp-frame-codec.ts` 的有界长度前缀分帧与严格 schema 解析，为 `src/cluster/transport.ts` 定义独立协议帧；单帧、`AppendEntries` 批次与 `InstallSnapshot` 分块均设字节上限。
  - 正式路径不沿用旧模拟的 HMAC 共享密钥协议与“硬拒非 loopback”限制。
- **阶段边界**：真实网络层 `src/cluster/transport.ts` 不在 S5 第一阶段实现，待 S2 完成后实施。

## 8. 与 Raft 论文的逐项差异对照表

基准文献：
- **扩展论文**：Diego Ongaro & John Ousterhout, *In Search of an Understandable Consensus Algorithm (Extended Version)*, USENIX ATC 2014（`raft.pdf`）。
- **博士论文**：Diego Ongaro, *Consensus: Bridging Theory and Practice*, Stanford University, 2014。

下表覆盖协议每一组成部分；**无差异的项亦逐条列明**。

| 序号 | 协议机制 | 论文出处 | 与论文是否有差异 | ANO-Raft 规定与理由 |
|---|---|---|---|---|
| 1 | 持久化状态集合（`currentTerm`, `votedFor`, `log[]`）与响应前落盘 | 扩展论文 Figure 2 / 博士论文 §3.8, §10.2.1 | **协议语义无差异；落盘屏障与截断水位细化** | 集合不变。统一 `PersistBarrier` 覆盖**全部 RPC 请求与响应**，按 `logBranchGen` 分支维护真实持久化水位（截断时覆写重设，绝不跨分支取 `max`，且 `requiredLogIndex===0` 仍强制校验 `persistedLogGen >= requiredLogGen`） |
| 2 | 易失状态 vs 持久状态机 `lastApplied` 与重启 `commitIndex` | 扩展论文 Figure 2 / 博士论文 §3.8 | **采用博士论文 §3.8 持久状态机规则（相对 Figure 2 易失假设有差异）** | `nextIndex[]`、`matchIndex[]` 仍为易失；因 ANO 本地账本是持久状态机（且 `replay.ts:278` 拒重复事件 ID），**`lastApplied` 必须持久化**，且重启恢复时将 `commitIndex` 初始化为 `max(snapshotIndex, lastApplied)`，严格维持 `commitIndex >= lastApplied >= snapshotIndex`；新增 `preVoteRound`、`leadershipGeneration` 等易失代数 |
| 3 | 通用任期更新、旧应答丢弃与当选重置 | 扩展论文 Figure 2, §5.1–§5.2 | **无差异（显式补强同任期关联过滤）** | 全 8 类 RPC 统一规则见 §3.3.1；除 `PreVote` 外高任期均先退位持久化；旧任期/旧 `leadershipGeneration`/非匹配角色的应答一律丢弃；每次 `BecomeLeader` 全量重置复制进度与在途表 |
| 4 | 基本领导者选举、一任期至多一票、日志新旧比较 | 扩展论文 §5.2, §5.4.1 | **无差异** | 严格按 `(lastLogTerm, lastLogIndex)` 字典序判断日志至少一样新；每任期至多授出一票；`RequestVoteResponse` 仅 `voteGranted === true` 计入 `votesGranted`，且联合态采用双多数派判定 |
| 5 | 预投票（Pre-Vote） | 博士论文 §9.6（扩展论文不含） | **有差异（采用博士论文扩展并细化转移、轮次与应答规则）** | 先发不递增任期、不写盘的 `PreVoteRequest(preVoteRound, nextTerm)`；达联合双多数后执行 `PreCandidate → Candidate` 原子转移（升任期、按选民集自投、落盘后再发 `RequestVote`）；赞成应答绝不触发通用升任期；拒绝应答只回真实 `currentTerm` |
| 6 | 最小选举超时内拒绝投票 | 扩展论文 §6 / 博士论文 §4.2.3 | **无差异（同时覆盖 Pre-Vote，且明文限定绝不拦截复制/快照）** | 在最近 $E_{\min}$ 内收到当前有效领导者消息时，拒绝 `PreVoteRequest` 与 `RequestVoteRequest` 且不更新任期；**绝不拦截任何 `AppendEntriesRequest` 或 `InstallSnapshotRequest`** |
| 7 | 领导者 CheckQuorum | **博士论文 §6.2（第 69 页）**（扩展论文未展开） | **与博士论文 §6.2 一致（相对扩展论文为采用博士论文机制）** | 领导者在每个 $E_{\min}$ 窗口内未收到带当前 `(term, leadershipGeneration, checkWindowSeq)` 的多数派响应则退位并停发心跳。与第 6 项配套消除单向隔离活锁，只影响活性 |
| 8 | 主动领导权转移（`TimeoutNow`） | 博士论文 §3.10 | **有差异（一期不实现）** | 缩小核心状态机分支面；成员移除时旧主在 $C_{\text{new}}$ 提交后自动退位并触发新一轮选举，30 秒 RTO 目标待 S5 虚拟机与三机实测验证 |
| 9 | 日志复制、冲突截断规则与旧任期提交禁令 | 扩展论文 §5.3, §5.4.2 | **无差异** | 严禁仅凭副本数提交旧任期日志；仅同索引任期不同才截断，绝不截断已匹配后缀；`commitIndex` 严格单调不回退（收紧原始 `ongardie/raft.tla` 的松弛建模） |
| 10 | 当选即追加 `EntryNoop` | 扩展论文 §8 / 博士论文 §6.4 | **无差异（强制启用）** | 新主当选立即追加本任期 `EntryNoop`，间接提交旧任期条目并满足 ReadIndex 前置条件 |
| 11 | `AppendEntriesResponse` 冲突任期与首索引提示 | 扩展论文 §5.3（文中为可选优化） | **有差异（统一规定为日志不匹配拒绝时的必选字段）** | 日志不匹配拒绝时强制携带 `conflictTerm` 与 `conflictIndex`，缩短跨地域高 RTT 下的日志回退轮次，不改变安全性 |
| 12 | 成员变更方式：两阶段联合共识 vs 单节点变更 | 扩展论文 §6 / 博士论文 §4.3（相对博士论文 §4.1） | **采用扩展论文联合共识；不采用博士论文推荐的单节点变更** | 采用 $C_{\text{old}} \to C_{\text{old,new}} \to C_{\text{new}}$，同一时刻最多一个未提交配置变更；追加配置后在任何提交判断前立即切换 `effectiveConfig`；规避单节点变更的历史安全缺陷（[raft-dev 讨论](https://groups.google.com/g/raft-dev/c/t4xj6dJTP6E)） |
| 13 | 投票节点规模 | 扩展论文未限定规模 | **有差异（ADR-019 架构决策：限定 3 或 5）** | 正式配置仅允许 3 或 5 个投票节点，联合态两边均须满足；排除 1 节点与偶数节点 |
| 14 | 非投票成员（Learner） | 扩展论文 §6 / 博士论文 §4.2.1 | **论文机制的正式化扩展** | 区分 `Catching-up Learner`（`allowVoting: true`，不参选、不计入旧多数派，可向持 $C_{\text{old,new}}$ 的候选人授票防死锁）与 `Personal PC Learner`（`allowVoting: false`，永不投票、不参选）；强制 $(\text{voters} \cup \text{oldVoters}) \cap \text{learners} = \emptyset$ |
| 15 | 被移除领导者与未提交前参选规则 | 扩展论文 §6 / 博士论文 §4.2.2 | **无差异** | 旧主不在 $C_{\text{new}}$ 中时继续复制至 $C_{\text{new}}$ 提交后退位（不计自己入 $C_{\text{new}}$ 多数派）；$C_{\text{new}}$ 提交前不在最新配置中的节点仍可参选（不计自己一票） |
| 16 | 日志压缩与 `InstallSnapshot` | 扩展论文 §7, Figure 13 | **协议语义无差异；四项工程强化** | ① 分块绑定 `transferId`、单并发互斥、偏移连续性校验与预发布复核（同时校验 `term`、`lastIncludedIndex > max(snapshotIndex, commitIndex, lastApplied)`）；② 禁止旧快照回退 `commitIndex` 或 `lastApplied`；③ 保留后缀与重启恢复时从 `snapshotConfig` 重扫后缀重建 `effectiveConfig`；④ 2×2 双对元槽 + Phase A/B 两阶段切换，无运行期 `rename` |
| 17 | 线性一致读 | 扩展论文 §8 / 博士论文 §6.4 | **采用 ReadIndex（细化封批与四元组绑定）；禁用 Lease Read** | 发心跳即封批，后到请求入新轮；绑定 `(term, leadershipGeneration, configIndex, readRoundId)` 按节点去重；配置变化重跑、退位即失败；禁用基于时钟的 Lease Read |
| 18 | 客户端写幂等去重与运行租约时钟 | 扩展论文 §8 / 博士论文 §6.3 | **有差异（持久紧凑 `opOutcomes` + `dedupEpoch` 围栏 + 复制单调 `leaseClockMs`）** | 不采用墙钟过期会话；以 `(dedupEpoch, opId)` 为键持久记录成功与业务拒绝凭证并纳入快照/备份，同键异 `requestHash` 拒绝，任何 `dedupEpoch < currentDedupEpoch` 一律 fail-closed 返回 `CLUSTER_STALE_DEDUP_EPOCH`；运行租约按单调 `leaseClockMs`、`leaseId`/`reclaimedFrom` 确定性判定且禁止复用旧 `leaseId` |
| 19 | 少数派与离线本地只读 | 扩展论文 §8 未展开 | **有差异（显式允许 `stale_local` 并与 Gate 硬隔离）** | 少数派与离线个人电脑仅允许显式 `stale_local` 只读，强制 `canProduceGateVerdict: false`；完成结论只由对应完成写操作多数派提交并成功 `apply` 产生 |
| 20 | 传输安全、存储可证明边界、集群分段格式与 Gate 双命令边界 | 超出 Raft 论文范围 | **ANO 系统层约束** | 跨机强制 TLS 1.3 mTLS；三类权威元数据统一强制 2×2 双对两步协议（无降级关闭开关）+ 显式撕裂隔离前提 + 两步 WAL 封口（区分本地 `sealedLastIndex` 与 Raft `commitIndex`）；独立 `ano.cluster-ledger.v1` 跨段哈希链；Gate 拆分“记录新证据”与“消费已提交证据完成任务”双命令契约 |

## 9. 分阶段实施、关键回归场景与验证计划

### 9.1 第一阶段交付与当前验证状态

按 S5 第一阶段安排，共 7 个独立 PR，顺序推进：

| 序号 | 交付内容 | 主要路径 | 验收标准 | 当前状态 |
|---|---|---|---|---|
| 1 | 本架构决策记录（ADR-019） | `docs/adr/ADR-019-raft-consensus.md` | 通过独立评审（关闭全部 Blocking/Important 项） | 二轮修订待复审（本 PR） |
| 2 | TLA+ 协议模型与 TLC 模型检查 | `docs/cluster/`（基于 [ongardie/raft.tla](https://github.com/ongardie/raft.tla)，CC BY 4.0，注明来源与提交哈希） | 纳入快照（含保留后缀配置重建与防 `lastApplied` 回退）、联合共识、统一持久化屏障（含截断降水位）、旧应答过滤、正式拒票过滤与 ReadIndex；检查选举安全、日志匹配、领导者完整性、状态机安全，0 反例；如实记录规模上限与状态数 | 未验证 |
| 3 | 纯函数 Raft 核心 | `src/cluster/raft-core.ts` | 纯函数无直接 I/O/时钟/随机；完整实现 §3 全部机制（须待 ADR-019 复审通过后再开工） | 未验证 |
| 4 | 预分配持久化存储 | `src/cluster/storage.ts` | 8 个固定预分配文件、三类权威元数据统一强制 2×2 双对两步协议、物理块撕裂隔离检查、两步 WAL 封口、双 WAL 快照切换、初始化验收与缺文件停机 | 未验证 |
| 5 | 确定性模拟器 | `test/cluster/simulator.ts` | 可按种子重放；覆盖丢包、延迟、重复、乱序、隔离、单向隔离、崩溃丢未落盘数据、盘控乱序写一半断电、时钟漂移、成员更换、快照；失败种子自动缩小永久保留；1,000,000 种子 0 安全违规 | 未验证 |
| 6 | 12 种典型故障变异证明 | `test/cluster/mutations/` | 植入 12 种典型错误，12/12 全部被测试检出 | 未验证 |
| 7 | 第三方线性一致性检查 | 开发/CI 工具（如 Go Porcupine，不进安装包） | 独立核对模拟历史满足线性一致性，0 违规 | 未验证 |

#### 必须纳入 TLA+ 模型检查与模拟器具名回归的 13 类核心反例（CE-1～CE-13）

以下 13 类高危场景须作为第 2 项（TLA+）与第 4–6 项（存储 / 模拟器 / 变异测试）的必测回归用例：

1. **CE-1（重复 `AppendEntries` 穿透未完成写盘屏障）**：跟随者收到 `AppendEntries(e1)` 触发异步写盘，在 `Persisted` 到达前又收到重复的 `AppendEntries(e1)` 或空心跳；验证核心绝不在 `e1` 真正落盘前释放 `AppendEntriesResponse(success=true)`，且过期 `Persisted` 回执绝不释放新世代消息。
2. **CE-2（五节点旧任期/旧代际延迟 `AppendEntriesResponse` 虚构多数派）**：五节点集群中，先前任期或先前 `leadershipGeneration` 的延迟 `AppendEntriesResponse` 抵达新主；验证其被严格丢弃，不会推进 `matchIndex`、不会凑出虚假提交多数派或 CheckQuorum 活跃数。
3. **CE-3（ReadIndex 封批后到达请求搭车与配置变更竞争）**：验证心跳发出后才到达的 ReadIndex 请求强制进入新批次重新确认、同节点重复心跳应答不重复计票、轮次期间发生配置变更时旧轮次作废并按新 `configIndex` 重跑，且领导者退位时挂起读立即失败。
4. **CE-4（安装快照保留后缀及重启恢复时的配置重建）**：跟随者持有新配置条目 `C_k`（$k > \text{lastIncludedIndex}$），收到匹配前缀的 `InstallSnapshot`（仅含旧 `snapshotConfig`）或崩溃重启恢复时，验证节点先从 `snapshotConfig` 重扫保留后缀重建 `effectiveConfig = C_k`，绝不误回退为旧配置。
5. **CE-5（WAL 封口边界内外区分与跨世代截断旧前缀）**：验证 WAL `sealedEndOffset` 边界内任一字节损坏必须 fail-stop，边界外因盘控乱序回写残留的未封口块被安全忽略，且跨多次截断的旧前缀仍通过单调 `truncationGen` 与 `prevRecordHash` 链完整校验。
6. **CE-6（正式拒票误计与联合配置越界自计票）**：验证同任期 `RequestVoteResponse(voteGranted=false)` 仅记入 `votesResponded`、绝不计入 `votesGranted`，且在联合配置或被移除节点参选场景下，不在对应选民集内的节点绝不计自己一票。
7. **CE-7（冲突截断后持久化水位下降与截断至 0 的世代屏障）**：节点先持久化索引 `1..100` 后遭遇冲突截断回 `50`（或 `0`），验证新分支 `Persisted` 覆写重设 `persistedLogIndex` 为 `50`（或 `0`）而不保留旧高位 `100` 污染当选后的 `matchIndex[self]`，且截断至 `0` 后任何应答均须等待 `persistedLogGen >= requiredLogGen` 才可发出。
8. **CE-8（最新权威元槽在无交叉证据下的介质损坏）**：分别对 `hardstate.bin`、`wal-meta.bin`、`snapshot-meta.bin` 的最新已确认对注入无外部交叉证据的单扇区/双扇区坏块，验证 2×2 双对协议绝不回退旧世代（如 `X0` 损坏而 `X1` 为新世代，或 `X0`/`X1` 同坏，或 `EIO` 均强制触发 `CLUSTER_CORRUPT_STORAGE` 停机，绝不丢弃已提交的 WAL 索引 42 或导致双票）。
9. **CE-9（重启后旧快照回退 `lastApplied` 与本地未提交 WAL 越界 apply）**：持久账本节点在 `lastApplied = 100` 重启后，验证 `commitIndex` 初始化为 `max(snapshotIndex, lastApplied) = 100`，拒绝 `lastIncludedIndex = 50` 的旧 `InstallSnapshot` 覆盖状态机；并验证当本地 `wal-meta.sealedLastIndex = 120 > commitIndex = 100` 时，重启绝不把本地已封口但未获 Raft 多数派提交的 `101..120` 提前 apply 到账本。
10. **CE-10（Gate 首次记录证据无死锁与完成契约完整校验）**：验证任务在尚无历史证据时可正常记录 `ok === false` 与 `ok === true` 的 `evidence.recorded`（无循环依赖），且 `task.updated(done)` 消费已提交 `ok === true` 证据时完整校验 `expectedTaskCommitIndex`、`ownedFiles`、`verdict`、`sourceFingerprint` 与 Go T1 `targetMatrixSha256`。
11. **CE-11（拒绝结果跨快照/重启/纪元切换重试）**：验证业务拒绝凭证随快照持久化后跨重启与安装快照重试仍返回同一拒绝结果，同 `(dedupEpoch, opId)` 异 `requestHash` 被 `IDEMPOTENCY_CONFLICT` 拒绝，且 `dedupEpoch` 切换后任何 `dedupEpoch < currentDedupEpoch` 的请求一律被 `CLUSTER_STALE_DEDUP_EPOCH` fail-closed 拒绝、绝不翻转为成功。
12. **CE-12（Follower 收到已提交新条目、本地 WAL 封口前断电）**：Follower 收到含更高 `leaderCommit` 的 `AppendEntries` 推进内存 `commitIndex`，但在本地 WAL 两步封口完成前发生断电；验证节点绝不会绕过 §3.2 第 5 条应用屏障提前执行持久 `apply` 或推进持久 `lastApplied`，重启后仍满足 `lastApplied <= sealedLastIndex` 且不误报 `CLUSTER_CORRUPT_STORAGE`。
13. **CE-13（测试通过但 Gate 判决为 `blocked` 时的完成命令拒绝）**：已提交 `evidence.recorded` 具有 `evidence.ok === true`，但因结构图过期或覆盖不足其 `verification.verdict.status` 为 `blocked`（或证据/任务/完成请求三方 `ownedFiles` 不一致）；验证 `task.updated(status='done')` 在复制状态机内确定性拒绝且绝不把任务标记完成。

- **第一阶段明确不做**：真实网络传输（`src/cluster/transport.ts`）、接入 `src/ledger/`、集群 CLI 运维命令、Hyper-V 虚拟机 10,000 次故障测试与三台云服务器实测。上述工作待 S2 完成后另行分派。
- **独立评审与 7 周决策点**：本 ADR（第 1 项）须经原独立评审者（`654c94da`）复审通过后，方可展开 `raft-core.ts` 与 `storage.ts` 编码；S5 开始满 7 周仍未达标时，按 ADR-018 停止条件交由委托人陈炯炯决定。任何安全违规必须定位种子、根因并修复，严禁放宽检查。

## 10. 预演最可能失败路径（Pre-mortem）

假设本方案上线 6 个月后发生严重事故，最可能的路径与对应防线如下：

1. **模型与实现脱节（TLA+ 无反例但 TypeScript 核心存在边界笔误）**：
   - 防线：保持 `raft-core.ts` 动作与 TLA+ 动作一一映射；强制覆盖 CE-1～CE-13 回归；通过 12 种变异测试检验模拟器杀伤力；1,000,000 种子确定性模拟 + 第三方 Porcupine 交叉核对。
2. **联合共识、快照保留后缀与日志截断叠加触发配置或水位错乱**：
   - 防线：区分 `snapshotConfig` 与 `effectiveConfig`；按 `logBranchGen` 分支覆写重设持久化水位；强制每次快照、截断与重启后重扫后缀重建配置再开放服务。
3. **存储层静默介质坏块或误用旧备份以原身份恢复导致双票或丢已提交日志**：
   - 防线：三类权威元数据（HardState、WAL 封口、快照元槽）统一强制 2×2 双对两步协议（无关闭开关）+ 跨文件交叉证据 + `EIO` 停机 + 物理块撕裂隔离检查；`node-identity.bin` 严禁缺文件按原 `node_id` 重建或旧备份原身份恢复；损坏节点只能经联合共识移除后以新 `node_id` 加入。
4. **账本持久化恢复与复制状态机去重/Gate 边界失配**：
   - 防线：重启强制 `commitIndex >= lastApplied >= snapshotIndex` 并严禁将本地 `sealedLastIndex` 视作提交点；持久紧凑 `opOutcomes` + `dedupEpoch` 围栏；`ano.cluster-ledger.v1` 显式落盘 `lease_clock_ms` 与 `dedup_epoch`；Gate 拆分为“记录新证据”与“消费已提交证据完成任务”双命令契约并禁止状态机读本地工作树或时钟。
5. **跨境网络抖动导致高频切主或单向隔离活锁**：
   - 防线：Pre-Vote + 最小选举超时抑制（不拦复制/快照）+ CheckQuorum（博士论文 §6.2）；按三地实测 RTT 调优超时参数，并以 30 秒 RTO 作为 S5 实测验收门槛（当前未验证）。

## 11. 参考资料

- Diego Ongaro & John Ousterhout, *In Search of an Understandable Consensus Algorithm (Extended Version)*, USENIX ATC 2014：<https://raft.github.io/raft.pdf>
- Diego Ongaro, *Consensus: Bridging Theory and Practice*, PhD Dissertation, Stanford University, 2014：<https://github.com/ongardie/dissertation>
- Diego Ongaro, Official Raft TLA+ Specification（CC BY 4.0）：<https://github.com/ongardie/raft.tla>
- Raft single-server membership change safety bug discussion (`raft-dev`)：<https://groups.google.com/g/raft-dev/c/t4xj6dJTP6E>
- Antithesis, *Finding Bugs in Raft Implementations* (2026)：<https://antithesis.com/blog/2026/finding-bugs-in-raft-implementations/>
- Heidi Howard et al., *Raft does not Guarantee Liveness in the face of Network Faults* (2020)：<https://decentralizedthoughts.github.io/2020-12-12-raft-liveness-full-omission/>
- Ramnatthan Alagappan et al., *Protocol-Aware Recovery for Consensus-Based Storage*, USENIX FAST '18：<https://www.usenix.org/conference/fast18/presentation/alagappan>
- Anthony Rebello et al., *Can Applications Recover from fsync Failures?*, USENIX ATC '20：<https://www.usenix.org/conference/atc20/presentation/rebello>
- 仓库内文档：[ADR-005](ADR-005-anchorprobe-memory-revision.md)、[ADR-011](ADR-011-distributed-probe.md)、[ADR-012](ADR-012-multi-writer-ha.md)、[ADR-018](ADR-018-production-readiness.md)。
