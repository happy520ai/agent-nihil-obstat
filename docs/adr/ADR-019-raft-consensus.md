# ADR-019：自研 Raft 一致性协议架构、存储约束与 `CommitLog` 边界

- 状态：Proposed（待独立评审通过后进入核心实现）
- 日期：2027-01-02
- 上游授权：[ADR-018](ADR-018-production-readiness.md)（M52 / S5 范围、多机门槛与停止条件）
- 取代范围：取代 [ADR-012](ADR-012-multi-writer-ha.md) 及其 `mwha.protocol.v1` 全部协议机制（包括多主写入、分叉裁决、基于时钟的租约、`ha-protocol.ts` / `leader-lease.ts` / `multi-writer.ts` / `logical-clock.ts` / `ha-tcp.ts` / `ha-wire.ts` / `ha-node.ts` / `ha-cluster.ts`），作为 ANO 1.0 正式多机高可用路径；仅保留既有的业务域不变量（账本事件不可变、未提交与少数派不得产出 Gate 证据、未达多数派 fail-closed 拒绝）。未启用集群时，单机账本与 [ADR-011](ADR-011-distributed-probe.md) 的只读探针行为保持不变；[ADR-005](ADR-005-anchorprobe-memory-revision.md) 的事件不可变与 Gate 证据约束保持不变。

## 1. 背景、问题定义与旧模拟代码的已知缺陷

### 1.1 问题定义与验收判据

- **一句话问题定义**：在不引入外部一致性组件的前提下，为 ANO 设计一套基于公开 Raft 算法的自研一致性协议、Windows 安全的预分配存储格式与故障模型、跨机器双向证书传输约束，以及与 `src/ledger/` 解耦且可替换的 `CommitLog` 接口，使 3 或 5 台投票节点对账本写入排出唯一顺序，少数派只读且绝不产生“完成”结论，个人电脑作为不投票副本接入，并且整套协议能够通过 TLA+ 模型检查、百万种子确定性模拟、12 种植入故障变异与第三方线性一致性核对。
- **本 ADR 完备的判据**：后续 TLA+ 模型（`docs/cluster/`）、纯逻辑核心（`src/cluster/raft-core.ts`）、持久化存储（`src/cluster/storage.ts`）、模拟器（`test/cluster/simulator.ts`）以及 S2 之后的账本接线，均无需再对持久化屏障、RPC 任期与应答过滤、ReadIndex 封批、快照与配置重建、存储故障模型、持久状态机 `lastApplied` 恢复、集群重放格式或 Gate 确定性边界做隐含假设；与 Raft 论文的每一处差异及无差异项均有明文记录。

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
- 仅模型检查与单元测试中可参数化为小规模（主要为 3 节点及用于验证五节点反例的 5 节点），正式配置入口始终强制 `{3, 5}`。

### 2.2 角色划分与配置不变量

| 角色 | 典型节点 | `allowVoting` | 持有完整副本 | 发起选举 | 计入多数派 | 对合法 `RequestVote` 授票 | 允许的客户端操作 |
|---|---|---|---|---|---|---|---|
| **Voter（投票节点）** | 3 或 5 台服务器 | `true` | 是 | 是（在 `voters ∪ oldVoters` 中，或 $C_{\text{new}}$ 未提交前的被移除节点） | 是（按所属集合计入） | 是（先持久化 HardState） | 选举、复制、多数派提交、读写 |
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
     - 任何“完成/放行”结论（`task.updated(status='done')`、`evidence.recorded`、`release.verdict`、`release.approved`）只能由**对应写操作本身经多数派提交并成功完成确定性 `apply`（返回 `outcome: 'applied'`）**产生；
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

### 3.2 统一持久化屏障（Persistence-before-Send）

任何对外发送的 RPC 请求或应答，只要直接或间接依赖本节点的 `HardState`、`Log` 或 `Snapshot` 变更，在对应持久化 `fsync` 完成回执到达前**绝对不得发出**。核心通过统一屏障机制实现，**无任何例外路径**：

1. **单调世代与持久化水位（`RaftState` 内部字段）**：
   - `hardStateGen`（每次变更 `currentTerm` 或 `votedFor` 严格 +1）与 `persistedHardStateGen`；
   - `logMutationGen`（每次日志追加或截断严格 +1）、`logLastIndex` 与 `persistedLogGen`、`persistedLogIndex`；
   - `snapshotGen`（每次本地快照发布或安装快照发布严格 +1）与 `persistedSnapshotGen`；
   - `nextPersistSeq`（每次发出 `Persist*` 动作分配的单调序号）。
2. **所有待发消息强制绑定 `PersistBarrier`**：
   - 核心输出消息时一律放入挂起队列 `PendingMessage { message, barrier: { requiredHardStateGen, requiredLogGen, requiredLogIndex, requiredSnapshotGen }, createdAtLogMutationGen, createdAtSnapshotGen }`；
   - **覆盖全部 RPC 类型与全部响应分支**（包括：高任期退位后的拒绝应答、投票拒绝/同意应答、重复 `AppendEntries` 应答、空心跳应答、截断后的拒绝/成功应答、被忽略的旧快照应答、快照分块确认与安装完成应答、以及候选者自投后的 `RequestVoteRequest`）：
     - 任一待发消息的 `requiredHardStateGen` 恒等于构造该消息时的 `state.hardStateGen`（确保消息中携带或隐含的 `currentTerm` / `votedFor` 已落盘）；
     - 任一 `AppendEntriesResponse(success=true, matchIndex=m)` 的 `requiredLogGen = state.logMutationGen` 且 `requiredLogIndex = m`；**即使本次请求是重复的 `AppendEntries` 或空心跳，只要 `m > persistedLogIndex`（例如首次收到该条目时的写盘尚未完成），该响应依然被屏障拦住，绝不提前放行**；
     - 发生日志截断后构造的任何应答均绑定截断后的 `requiredLogGen = state.logMutationGen`；
     - 任一 `InstallSnapshotResponse`（含分块确认、旧快照忽略确认、安装完成确认）以及依赖已安装快照元数据的应答，均绑定 `requiredSnapshotGen = state.snapshotGen`。
3. **屏障释放与过期回执防护**：
   - 宿主按 `persistSeq` 顺序落盘并回传 `Persisted { persistSeq, hardStateGen, logMutationGen, logIndex, snapshotGen }`。
   - **过期 `Persisted` 回执过滤**：核心仅单调推进水位（`persistedHardStateGen = max(..., ack.hardStateGen)`；`persistedSnapshotGen = max(..., ack.snapshotGen)`；仅当 `ack.logMutationGen === state.logMutationGen` 时推进 `persistedLogIndex = max(..., ack.logIndex)`，若 `ack.logMutationGen < state.logMutationGen` 说明该写盘对应已被截断或快照取代的旧世代，**绝不推进当前世代的 `persistedLogIndex`，绝不释放依赖新世代的任何待发消息**）。
   - **陈旧待发消息作废**：若发生新的日志截断或快照安装导致 `state.logMutationGen > msg.createdAtLogMutationGen` 或 `state.snapshotGen > msg.createdAtSnapshotGen`，队列中尚未释放的旧 `AppendEntriesResponse(success=true)` 直接作废丢弃（避免在截断/换快照后误发出旧 `matchIndex`）。
   - 仅当一条 `PendingMessage` 的 `requiredHardStateGen`、`requiredSnapshotGen` 和（若 `requiredLogIndex > 0`）`requiredLogGen` + `requiredLogIndex` **全部满足**时，核心才输出 `SendMessage` 动作交由传输层发送。
4. **领导者本地落盘计数**：
   - 领导者本地追加条目后，仅在收到匹配当前 `logMutationGen` 的 `Persisted` 回执且 `persistedHardStateGen === hardStateGen` 后，才推进自身 `matchIndex[self] = persistedLogIndex`；未落盘的本地条目绝不计入提交多数派。

### 3.3 通用任期处理、RPC 统一规则与选举（含 Pre-Vote 与 CheckQuorum）

核心维护两个本地单调代数计数器（易失，重启从 1 递增）：
- `preVoteRound`：每次进入或重启 `PreCandidate` 轮次严格 +1；
- `leadershipGeneration`：每次 `BecomeLeader` 当选严格 +1（非领导者时无效）。

#### 3.3.1 全部 8 类 RPC 的统一处理表

| RPC 类型 | `msg.term < currentTerm` | `msg.term === currentTerm` | `msg.term > currentTerm` | 角色 / 关联校验与说明 |
|---|---|---|---|---|
| `PreVoteRequest` | 拒绝：`PreVoteResponse(preVoteRound, term = currentTerm, granted = false)`，**不改状态** | 若 `allowVoting=false` 或处于 `minElectionTimeout` 静默窗口内或日志不够新，或 `state != Follower` 或 `votedFor ∉ {null, candidateId}`，拒绝并回真实 `currentTerm`；否则赞成（`granted=true`，**不改 `currentTerm`/`votedFor`**） | 若 `allowVoting=false` 或处于 `minElectionTimeout` 静默窗口内或日志不够新，拒绝并回真实 `currentTerm`（**绝不升任期**）；否则回 `granted=true, term=req.nextTerm`（**绝不改 `currentTerm`/`votedFor`**） | 静默窗口生效；永不修改接收方 `currentTerm`/`votedFor` |
| `PreVoteResponse` | 丢弃 | 仅当 `state === PreCandidate && resp.preVoteRound === preVoteRound && resp.granted === false` 时处理（不计票也不升任期）；合法赞成应答不会携带 `term === currentTerm`，异常即丢弃 | **若 `granted === true`：绝不触发通用升任期！** 仅当 `state === PreCandidate && resp.preVoteRound === preVoteRound && resp.term === currentTerm + 1` 时计票（仅计 `effectiveConfig` 投票成员，按 `peerId` 去重）。**若 `granted === false`**：仅当 `state === PreCandidate && resp.preVoteRound === preVoteRound` 时，采纳 `currentTerm = resp.term, votedFor = null`，退回 `Follower` 并持久化 `HardState`（破除 Pre-Vote 活锁）；其余角色或旧轮次直接丢弃 | 绑定 `preVoteRound`；已赞成的未来任期绝不触发退位升任期 |
| `RequestVoteRequest` | 拒绝：`RequestVoteResponse(term = currentTerm, granted = false)`（过屏障发送） | 若 `allowVoting=false` 或处于 `minElectionTimeout` 静默窗口内，拒绝不改状态；否则若 `votedFor ∈ {null, candidateId}` 且日志至少一样新，置 `votedFor = candidateId`，落盘后回 `granted = true`；否则拒绝 | **若 `allowVoting=false` 或处于 `minElectionTimeout` 静默窗口内：拒绝且不更新 `currentTerm`、不改 `votedFor`**（防已移除节点干扰，扩展论文 §6）；否则先执行**通用升任期退位**（`currentTerm = req.term, votedFor = null, state = Follower, leaderId = null`，`hardStateGen++`），再按 `msg.term === currentTerm` 规则判日志新旧并落盘后回复 | 仅 `PreVoteRequest`/`RequestVoteRequest` 受静默窗口约束 |
| `RequestVoteResponse` | **直接丢弃** | 仅当 `state === Candidate && resp.electionTerm === currentTerm` 时处理；按 `peerId` 去重计票（仅计 `effectiveConfig` 投票成员）；达多数派即 `BecomeLeader` | 立即执行**通用升任期退位**（`currentTerm = resp.term, votedFor = null, state = Follower, leaderId = null`，持久化 `HardState`），丢弃旧选举状态 | 非 `Candidate` 或旧任期应答一律丢弃 |
| `AppendEntriesRequest` | 拒绝：`AppendEntriesResponse(success = false, term = currentTerm, ...)`（过屏障发送） | **静默窗口绝不拦截！** 若当前为 `PreCandidate` 或 `Candidate`，立即退回 `Follower`；重置选举计时器并记录 `leaderId = req.leaderId`；执行日志一致性检查、冲突截断/追加、推进 `commitIndex`，过屏障后回复 | **静默窗口绝不拦截！** 先执行**通用升任期退位**（`currentTerm = req.term, votedFor = null, state = Follower, leaderId = req.leaderId`，`hardStateGen++`），重置选举计时器，再按 `msg.term === currentTerm` 规则处理并在对应持久化屏障完成后回复 | 合法同任期领导者到来必须使 `PreCandidate`/`Candidate` 立刻退回 `Follower` |
| `AppendEntriesResponse` | **直接丢弃** | 仅当 `state === Leader && resp.leadershipGeneration === leadershipGeneration` 且匹配在途请求关联（`rpcSeq` 有效）时处理；更新 CheckQuorum 活跃集合、ReadIndex 轮次确认集合（若绑定 `readRoundId`），并单调更新 `matchIndex`/`nextIndex` 与触发 `AdvanceCommitIndex` | 立即执行**通用升任期退位**（持久化 `HardState`），作废全部在途复制与 ReadIndex 轮次 | **防五节点伪多数派反例**：任何旧任期、旧 `leadershipGeneration` 或非 `Leader` 状态下的应答一律丢弃 |
| `InstallSnapshotRequest` | 拒绝：`InstallSnapshotResponse(term = currentTerm, accepted = false)`（过屏障发送） | **静默窗口绝不拦截！** 若当前为 `PreCandidate` 或 `Candidate`，立即退回 `Follower`；重置选举计时器并记录 `leaderId = req.leaderId`；按 §3.7 分块与预发布复核规则处理，过屏障后回复 | **静默窗口绝不拦截！** 先执行**通用升任期退位**（持久化 `HardState`），重置选举计时器，再按 `msg.term === currentTerm` 规则处理并在屏障完成后回复 | 任何高任期快照请求绝不被静默窗口拦截 |
| `InstallSnapshotResponse` | **直接丢弃** | 仅当 `state === Leader && resp.leadershipGeneration === leadershipGeneration` 且匹配该对端当前在途 `transferId` 时处理；更新 CheckQuorum 活跃集合；按结果续发下一分块、重发 `nextOffset` 或在完成时推进 `matchIndex`/`nextIndex` | 立即执行**通用升任期退位**（持久化 `HardState`），终止在途快照发送 | 同样绑定 `leadershipGeneration` 与 `transferId` |

#### 3.3.2 选举超时重试、`BecomeLeader` 重置与 CheckQuorum

1. **`PreCandidate` 与 `Candidate` 超时重试**：
   - 节点处于 `Follower` 且满足参选资格（§2.2、§3.6）并在随机选举超时 $[E_{\min}, 2 E_{\min})$ 内未收到有效领导者消息、未授出选票时，转为 `PreCandidate`，`preVoteRound++`，清空 `preVotesGranted`，重置新随机超时并广播 `PreVoteRequest`。
   - **`PreCandidate` 超时**：超时前未集齐预投票多数派，则 `preVoteRound++`，清空 `preVotesGranted`，重置新随机超时并重新广播 `PreVoteRequest`（仍不递增 `currentTerm`、不写盘）。
   - **`Candidate` 超时**：超时前未集齐正式投票多数派，为防止选举中途被隔离的节点持续空转拉高任期，回退到 `PreCandidate`（`preVoteRound++`，重置新随机超时，不清空本任期已落盘的 `votedFor`），重新经由 Pre-Vote 确认可达多数派后再发起新一轮选举。
   - **同任期合法领导者到来**：`PreCandidate` 或 `Candidate` 收到 `req.term >= currentTerm` 的 `AppendEntriesRequest` 或 `InstallSnapshotRequest` 时，立即转为 `Follower`（若 `req.term > currentTerm` 同步升任期并清空 `votedFor`），记录 `leaderId` 并重置选举计时器。
2. **`BecomeLeader` 状态全量重置**：
   - 每次当选必须原子执行：`state = Leader`、`leadershipGeneration++`、`checkWindowSeq++`、清空 `checkQuorumAcked`、清空所有挂起 ReadIndex 与在途 RPC 关联表、将所有对端初始化为 `nextIndex[p] = lastLogIndex + 1` 与 `matchIndex[p] = 0`（自身 `matchIndex[self] = persistedLogIndex`）、并立即向日志追加一条当前任期的 `EntryNoop`。
3. **CheckQuorum（Ongaro 博士论文 §6.2 第 69 页）**：
   - 领导者按长度为 $E_{\min}$ 的检查窗口递增 `checkWindowSeq`；发往各投票对端的心跳/复制/快照请求携带当前 `checkWindowSeq`。
   - 仅当收到的 `AppendEntriesResponse` / `InstallSnapshotResponse` 同时满足 `state === Leader`、`resp.term === currentTerm`、`resp.leadershipGeneration === leadershipGeneration` 且 `resp.checkWindowSeq === currentCheckWindowSeq` 时，才将 `peerId` 记入 `checkQuorumAcked`（若自身属于当前对应投票集合则计入自身）。
   - 窗口到期时若 `checkQuorumAcked` 未构成当前 `effectiveConfig` 的多数派（联合态须同时满足 `oldVoters` 与 `voters` 多数派），领导者立即退位为 `Follower`（清空 `leaderId`、作废所有在途 ReadIndex，停止发送心跳）。
   - **静默窗口（`minElectionTimeout`）的精确定义与边界**：
     - `Follower`：距离上次收到当前任期领导者有效 `AppendEntriesRequest` 或 `InstallSnapshotRequest` 不足 $E_{\min}$ 个滴答；
     - `Leader`：距离上次成功完成多数派 CheckQuorum（或当选起）不足 $E_{\min}$ 个滴答；
     - `PreCandidate` / `Candidate`：**绝不处于静默窗口内**（因已发生选举超时）。
     - 静默窗口**仅对 `PreVoteRequest` 和 `RequestVoteRequest` 生效，绝不拦截任何 `AppendEntriesRequest` 或 `InstallSnapshotRequest`**。

### 3.4 日志复制、提交规则与冲突提示

- **旧任期提交禁令（Raft §5.4.2）**：领导者仅当存在索引 $N > \text{commitIndex}$ 满足以下两条件时，才将 `commitIndex` 推进至 $N$：
  1. `log[N].term === currentTerm`（**严禁仅凭副本数量直接提交旧任期日志条目**）；
  2. 当前 `effectiveConfig` 的投票多数派满足 `matchIndex[p] >= N`（联合态需同时满足 `oldVoters` 与 `voters` 多数派；自身仅在 `persistedLogIndex >= N` 且属于对应投票集合时计入）。
- **跟随者冲突截断（Figure 2 规则 3–4）与必选冲突提示**：
  - 核对 `(prevLogIndex, prevLogTerm)`：若不匹配，拒绝 `AppendEntriesRequest`，并且**在日志不匹配拒绝时强制携带** `conflictTerm` 与 `conflictIndex`（统一为必选字段，非可选）：
    - 若本地 `lastLogIndex < prevLogIndex`：置 `conflictTerm = 0`，`conflictIndex = lastLogIndex + 1`；
    - 否则（本地 `prevLogIndex` 处条目任期不等于 `prevLogTerm`）：置 `conflictTerm = termAt(prevLogIndex)`，`conflictIndex = max(snapshotIndex + 1, firstIndexOfTerm(conflictTerm))`。
  - 仅当本地同索引已有条目且**任期不同**时，才截断该索引及其后条目（`logMutationGen++`，并立即执行 `recomputeEffectiveConfig`，见 §3.6）；若请求的 `entries` 已完全匹配本地前缀，**绝不截断其后已存在的日志后缀**。
- **`commitIndex` 严格单调**：跟随者更新 `commitIndex = max(commitIndex, min(leaderCommit, lastMatchedIndex))`，永不回退。
- **乱序应答防护**：领导者处理已通过 B2 校验的 `AppendEntriesResponse(success=true, matchIndex=m)` 时，按 `matchIndex[p] = max(matchIndex[p], m)` 与 `nextIndex[p] = max(nextIndex[p], m + 1)` 单调更新；处理日志不匹配拒绝时，结合 `(conflictTerm, conflictIndex)` 回退 `nextIndex[p]`，且始终钳制 `nextIndex[p] >= matchIndex[p] + 1`。

### 3.5 线性一致读（ReadIndex 封批与轮次绑定）

严格采用 Raft 扩展论文 §8 / 博士论文 §6.4 的 **ReadIndex**，**明确禁止基于时钟的 Leader Lease Read**：

1. **本任期提交前置条件**：领导者必须已提交至少一条本任期日志条目（通常即当选时的 `EntryNoop`）；否则先等待本任期条目提交。
2. **发心跳即封批（Batch Sealing）**：
   - 待确认的 ReadIndex 请求先进入开放收集队列 `openReadBatch`。
   - 领导者决定发起一轮心跳确认时，**立即封闭该批次**：分配单调 `readRoundId++`，绑定当前 `(term, leadershipGeneration, configIndex = effectiveConfigIndex, readIndex = commitIndex, readRoundId)`，向当前 `effectiveConfig` 所有投票对端发送携带该四元组的心跳 `AppendEntries`。
   - **封批之后才到达的新 ReadIndex 请求必须进入新的 `openReadBatch` 并触发新一轮心跳确认，绝不允许搭车已发出的旧轮次**（防止新请求落于旧心跳发出时刻之后却误用旧确认点，破坏线性一致性）。
3. **四元组校验与按节点去重**：
   - 某轮次 `round` 仅在收到同时满足 `state === Leader`、`resp.term === round.term`、`resp.leadershipGeneration === round.leadershipGeneration`、`resp.readRoundId === round.readRoundId` 且当前 `effectiveConfigIndex === round.configIndex` 的心跳响应时，将 `resp.from` 加入该轮次专属的 `acked: Set<NodeId>`（天然按节点去重，重复响应不重复计票；领导者自身仅当属于对应投票集合且 `persistedHardStateGen === hardStateGen` 时计入）。
   - 当 `round.acked` 构成该轮次 `effectiveConfig` 的多数派（联合态须同时满足 `oldVoters` 与 `voters` 多数派）时，轮次确认完成；待本地 `lastApplied >= round.readIndex` 后放行该批次所有读请求。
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
   - `effectiveConfig`（附带 `effectiveConfigIndex`）：节点当前用于一切选举、复制、提交、CheckQuorum 与 ReadIndex 决策的有效配置，定义为其日志 `[snapshotIndex .. lastLogIndex]` 中的**最后一条配置条目**（若日志后缀无配置条目，则等于 `snapshotConfig`）。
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
   - 若某候选者已落盘 $C_{\text{old,new}}$（其中该追赶服务器已在 `voters` 中），而该追赶服务器本地尚未收到 $C_{\text{old,new}}$ 条目，它收到合法 `RequestVote` 时仍按标准日志新旧比较并先持久化 `HardState` 后授票（保障一任期一票），避免“$C_{\text{old,new}}$ 半复制到部分节点后旧主宕机”引发的全量替换活锁；
   - 个人电脑使用端固定为 `allowVoting: false`，永不进入 `voters`/`oldVoters`，既不发起选举也不授出任何选票。

### 3.7 日志压缩、快照传输与崩溃切换协议（Figure 13）

1. **快照内容**：本地快照覆盖 `lastIncludedIndex <= lastApplied <= commitIndex`，包含：
   - `lastIncludedIndex`、`lastIncludedTerm`、`lastIncludedConfig`（即截至该索引的 `snapshotConfig`）；
   - `lastEventHash`（账本跨段哈希链锚点，见 §5.1）、`appliedEventCount`、完整账本状态机数据与 `opOutcomes` 去重表；
   - 整体 `payloadSha256`。
   - 快照截断前缀后，节点持久保留 `(lastIncludedIndex, lastIncludedTerm, lastIncludedConfig, lastEventHash)` 作为日志与账本锚点，绝不退化为 0。
2. **分块传输的实例绑定、偏移连续性与并发互斥（`InstallSnapshot`）**：
   - 每块携带 `(term, leaderId, transferId, lastIncludedIndex, lastIncludedTerm, lastIncludedConfig, totalBytes, totalSha256, offset, data, done)`。
   - **并发互斥**：跟随者同一时刻仅允许一个在途快照暂存传输占用非活跃快照数据槽；若收到更高 `term`、更高 `lastIncludedIndex` 或新 `transferId` 的首块（`offset === 0`），立即中止并重置旧的未完成暂存，绝不把两次传输的分块混写入同一数据槽。
   - **偏移连续性**：跟随者维护 `expectedOffset`（初始为 0）。仅接受 `req.offset === expectedOffset` 的数据块写入；`req.offset < expectedOffset` 视为重传幂等回复当前 `expectedOffset` 不重改数据槽；`req.offset > expectedOffset` 拒绝并返回 `nextOffset = expectedOffset` 令领导者从该偏移续传。
   - **预发布复核（Pre-Publish Re-check）**：收到 `done === true`、将全部数据落盘 `fsync` 并验证 `sha256 === totalSha256` 之后，**在原子发布 `snapshot-meta.bin` 之前**，核心必须再次复核：
     1. `req.term === currentTerm`（传输期间未被更高任期取代）；
     2. `req.lastIncludedIndex > localSnapshotIndex && req.lastIncludedIndex > localCommitIndex`（传输期间未被更新的本地快照或已推进的 `commitIndex` 追超）。
     任一条件不满足则丢弃暂存数据，绝不发布或回退状态机。
3. **保留后缀时的配置重建**：
   - 快照通过预发布复核并持久化发布后：若本地日志在 `lastIncludedIndex` 处存在且任期等于 `lastIncludedTerm`，仅截断 `<= lastIncludedIndex` 的前缀并保留其后日志；否则清空全部日志。
   - 紧接着更新 `commitIndex = max(commitIndex, lastIncludedIndex)`，同步将本地持久状态机恢复至快照并置 `lastApplied = lastIncludedIndex`，**并强制执行 `recomputeEffectiveConfig(snapshotConfig, retainedLogSuffix)` 重建 `effectiveConfig`（保证保留后缀中的较新配置条目不被 `snapshotConfig` 覆盖）**，再释放 `InstallSnapshotResponse`。
4. **快照发布与 WAL 边界切换的两阶段崩溃恢复协议**：
   - **Phase A（快照发布）**：写入非活跃数据槽（`snapshot-a.bin` / `snapshot-b.bin`）+ `fsync` → 校验 `payloadSha256` → 写入非活跃 `snapshot-meta.bin` 槽（`snapGen + 1`、`activeSlot`、`lastIncludedIndex`、`lastIncludedTerm`、`lastIncludedConfig`、`lastEventHash`、`payloadSha256`）+ `fsync`。
   - **Phase B（WAL 切换与空间回收）**：将需要保留的日志后缀（`index > lastIncludedIndex`，本地快照时通常极短，全量安装时为空）按 4 KiB 对齐顺序写入**非活跃 WAL 数据段**（`wal-a.bin` / `wal-b.bin` 交替）+ `fsync` → 写入非活跃 `wal-meta.bin` 槽（`metaGen + 1`、`activeWalSlot` 翻转、`baseIndex = lastIncludedIndex`、`baseTerm = lastIncludedTerm`、`committedLastIndex`、`committedEndOffset`、`committedTailHash`、`truncationGen + 1`）+ `fsync`。
   - **重启对账规则**：
     - Phase A 前崩溃：旧快照与旧 WAL 完全一致，直接恢复。
     - Phase A 后、Phase B 前崩溃：恢复时发现 `snapshotMeta.lastIncludedIndex (S) > walMeta.baseIndex (B)`。因快照元槽对 `<= S` 具备权威性，恢复程序校验旧 WAL 在其 `committedEndOffset` 内的完整性后，仅当旧 WAL 在索引 `S` 处存在且任期等于 `snapshotMeta.lastIncludedTerm`（或 `B == S` 且任期匹配）时保留 `> S` 的连续后缀，否则清空旧 WAL 后缀，补完 Phase B（切换到新 WAL 槽并 `fsync`）后，再调用 `recomputeEffectiveConfig` 开放节点服务。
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

- 账本事件的 `hlc` 仅作发起方元数据保留，**绝不作为集群事件排序键或冲突裁决依据**。运行租约的超时判定使用复制状态机内的确定性逻辑时钟（§5.1），不读取各节点本地墙钟。

## 5. 账本集成模型、确定性 apply 与 `CommitLog` 接口边界

### 5.1 集群定序、持久 `lastApplied`、去重凭证、集群段格式与 Gate 边界

现有单机 `src/ledger/ledger.ts`（第 932–1024、1509–1512 行）在同步 SQLite `BEGIN IMMEDIATE` 事务中写盘并调用 `ulid(now, randomBytes(10))`、`this.#hlc.tick(now)`；`src/ledger/replay.ts:278` 对重复事件 ID 抛 `LedgerIntegrityError`，第 288 行按 HLC 排序；`src/ledger/ledger.ts:1165-1294` 的 `#gateCompletionProof` 读取本地工作树与 `git`；第 1345/1379/1409 行的运行租约读取本地 `this.#now()`。这些均不可直接照搬进复制状态机。

集群模式下建立以下五项明确边界（**S5 第一阶段不修改 `src/ledger/**`，本节冻结契约供 S2 后第二阶段接线**）：

#### 1. 发起方预构造确定性载荷（含 `requestHash` 与确定性租约输入）
发起方在调用 `CommitLog.append(op)` 前固定全部非确定性输入：
- `opId`（26 字符 ULID）、`origin`（发起节点 ID）、`projectId`（来自 S2 `.ano/config.toml` 的稳定项目身份）；
- `eventId`（预生成 26 字符 ULID）、`hlc`（发起方生成的 `HlcTimestamp`）、`actor`、`batchId`（预生成 ULID）、`kind`、`payload`、`idemKey`（可选）；
- `requestHash = sha256(canonicalJson({ projectId, kind, payload, idemKey, eventId, hlc, actor, batchId, gatePreconditions, leaseInput }))`；
- **运行租约确定性输入（解决跨节点墙钟分歧）**：`run.lease.*` 操作随载荷携带 `leaseInput: { proposedNowMs, ttlMs, leaseId, runId }`。复制状态机维护单调持久字段 `leaseClockMs`，每次应用租约命令时按纯确定性公式计算：
  $$\text{effectiveLeaseNowMs} = \max(\text{state.leaseClockMs},\; \text{op.leaseInput.proposedNowMs})$$
  并更新 `state.leaseClockMs = effectiveLeaseNowMs`，再以 `existing.expiresAt <= effectiveLeaseNowMs` 判定租约是否过期。所有节点完全依据已提交日志计算出一致的过期结论，**不读取任何节点的本地墙钟**（恶意或漂移的 `proposedNowMs` 仅影响租约活性，绝不破坏共识安全或 Gate 完整性）。

#### 2. 持久状态机 `lastApplied` 与原子恢复协议（消除 `replay.ts:278` 重复 ID 冲突）
依据 Ongaro 博士论文 §3.8，ANO 的本地账本属于**持久化状态机**，`lastApplied` **绝不可在重启时清零重放**。本地账本与 SQLite 视图（`.ano/cache/views.db`）采用“Raft 快照 + 已提交 Raft WAL 为权威来源，本地集群账本与视图按原子两步推进 `appliedIndex`”的恢复协议：
- **所有已提交的 Raft 索引 `i = appliedIndex + 1`（无论类型是成功写入的 `EntryCommand`、确定性拒绝的 `EntryCommand`、重复 `opId`、`EntryNoop` 还是 `EntryConfig`）均必须推进持久 `appliedIndex = i`**。
- **两步原子本地应用**：
  1. 若索引 `i` 经确定性校验产生新 `LedgerEvent`（`outcome === 'applied'` 且非重复），向当前集群分段追加 `cluster.entry.v1` 记录（携带 `commit_index = i`）并 `fsync`；若该分段中已存在 `commit_index === i` 的完整记录（上次在步骤 1 后、步骤 2 前崩溃），跳过追加不重复写盘。
  2. 在 `views.db` 的单个 `BEGIN IMMEDIATE ... COMMIT` 事务中原子写入：事件投影行（若有）、`op_outcomes[opId]`（无论成功或拒绝）、最新 `last_event_hash`、`lease_clock_ms` 以及 `cluster_meta.applied_index = i`。
- **重启对账**：
  - 崩溃在步骤 1 前：集群分段末 `commit_index < i` 且 `applied_index = i - 1`，从 `i` 正常应用；
  - 崩溃在步骤 1 后、步骤 2 前：启动恢复先扫描集群分段中 `commit_index > views.db.applied_index` 的已完整落盘记录，补齐步骤 2 的 SQLite 事务把 `applied_index` 追平至分段末索引，**再从 `applied_index + 1` 继续消费 Raft 日志**，彻底杜绝重复写入同一 `event.id` 触发 `replay.ts:278` 完整性异常；
  - 若 `views.db` 损坏或缺失，或刚安装完新快照，直接从 `(Raft Snapshot + 已提交 Raft WAL[lastIncludedIndex+1 .. commitIndex])` 从零确定性重建整个集群分段前缀与 `views.db`。

#### 3. 操作结果持久去重凭证（覆盖成功与业务拒绝，消除有界淘汰语义冲突）
为避免“有界淘汰导致旧拒绝重试变成成功”的语义矛盾，采用**持久紧凑 `opOutcomes` 去重表**（不做静默淘汰）：
- 状态机为每个已处理的新 `opId` 持久记录紧凑凭证：
  `OpOutcomeRecord = { opId, requestHash, commitIndex, term, outcome: 'applied' | 'rejected', errorCode?: string, eventId?: string }`。
- **该表同时记录成功写入与确定性业务拒绝**（独立于单机 `views.ts` 仅记录成功事件的 `idempotency` 表），并**完整纳入每一次 Raft 快照、备份与恢复**。
- **apply 查重规则**：
  1. 若 `opId` 已存在于 `opOutcomes`：
     - 若 `existing.requestHash !== op.requestHash`：**强制拒绝**（返回 `IDEMPOTENCY_CONFLICT`，不返回旧结果、不写入账本）；
     - 若 `existing.requestHash === op.requestHash`：直接返回已持久化的原结果（含原 `outcome` 与 `errorCode`，`duplicate: true`），绝不重新执行、绝不把历史拒绝翻转为成功。
  2. 若 `opId` 首次出现，再检查 `idemKey`（若提供）：同键同规范内容返回 `duplicate: true`；同键异内容记为 `outcome: 'rejected', errorCode: 'IDEMPOTENCY_CONFLICT'` 并持久写入 `opOutcomes[opId]`。
- **防无限膨胀（fail-closed 容量上限）**：配置硬上限 `maxOpOutcomes`（默认 500,000 条，约 60 MB 紧凑记录）；触及上限时**绝不静默淘汰旧条目**，而是 fail-closed 拒绝新写提案（`CLUSTER_DEDUP_CAPACITY_EXCEEDED`），由运维显式执行归档与新纪元切换。

#### 4. 独立版本的集群分段与跨段哈希链格式（`ano.cluster-ledger.v1`）
单机 `src/ledger/event.ts` 的严格 `ledgerEventSchema`（无 `commitIndex`）与单机 `replayLedger()` 保持逐字节兼容、不做破坏性修改。集群模式写入 `.ano/ledger/cluster/` 目录，采用独立版本格式 `ano.cluster-ledger.v1`：
- **确定性分段命名与切分**：文件名为 `cseg-<20位补零起始commitIndex>.jsonl`（如 `cseg-00000000000000000001.jsonl`），每满固定数量 `K` 条（如 `K = 4096`）已应用账本事件确定性切段，不依赖本机时钟或随机 `sessionId`。
- **确定性段头（严禁含本地信息）**：
  ```json
  { "record": "cluster.segment.v1", "segment_start_commit_index": 1, "prev_chain_hash": "0000...0000", "snapshot_anchor_index": 0, "snapshot_anchor_hash": "0000...0000" }
  ```
- **集群信封包装原始 `LedgerEvent`**：
  ```json
  { "record": "cluster.entry.v1", "commit_index": 42, "term": 3, "op_id": "...", "request_hash": "...", "batch_id": "...", "event": { ...标准LedgerEvent... }, "entry_sha256": "..." }
  ```
  - 内层 `event` 完全符合既有严格 `ledgerEventSchema`；
  - `request_hash` 随 `cluster.entry.v1` 一同落盘，保证步骤 1 后、步骤 2 前崩溃重启对账时能完整补齐 `views.db` 中的 `op_outcomes[op_id]` 与 `lease_clock_ms`；
  - `event.prev_hash` 按全局 `commit_index` 跨段连续串联（首条事件为 `genesisHash`，后续每条事件均为上一条已应用事件的 `hashEvent(prevEvent)`；安装快照后，新段段头与首条新事件均锚定在 `snapshot.lastEventHash` 上）；
  - `entry_sha256 = sha256(canonicalJson({ commit_index, term, op_id, request_hash, batch_id, event }))`。
- **专用集群重放入口（`replayClusterLedger`）**：从快照锚点（或创世零点）起按段序加载，校验段头 `prev_chain_hash` 跨段衔接、每条 `entry_sha256`、`commit_index` 严格单调递增、全局 `event.prev_hash` 链无断裂且无重复 `event.id`/`op_id`，**严格按 `commit_index` 升序重放（绝不调用 `compareHlc`）**。

#### 5. Gate 本地源码复核与复制状态机确定性 apply 的三层边界
三台云服务器投票节点不持有项目源代码（S7 计划明确不上传源码），因此复制状态机 `apply()` **严禁读取本地工作树、调用 `git` 或读取本地时钟**。Gate 验证拆分为清晰的三层边界：
1. **发起方本地可信复核点（状态机之外，拥有工作树的本机）**：
   - 发起 `evidence.recorded` 或 `task.updated(status='done')` 前，先执行一次新鲜的线性一致 `ReadIndex` 屏障，读取最新已提交的任务版本与证据；
   - 在本机工作树执行 `resolvePersistedSourceScan` / `fingerprintProject`（及 Go T1 目标矩阵聚合校验），确认 `status === 'ok'` 且 `degraded.length === 0`；
   - 将所有复核事实显式固化进 `CommitLogOperation.gatePreconditions`：`projectId`、`taskId`、`expectedTaskCommitIndex`（防并发重开/修改的 TOCTOU 竞争）、`evidenceId`、`sourceFingerprint`、`scan`（扫描根与范围快照）、`verdict` 以及 Go T1 所需的 `targetMatrixId` 与 `targetMatrix` 摘要；
   - 通过 `CommitLog.append(op)` 提交至集群，**仅当该完成操作本身经多数派提交且确定性 `apply` 返回 `outcome: 'applied'` 时，才构成有效完成结论**。
2. **复制状态机确定性 `apply()`（所有 Voter 与 Learner 上执行，零本地文件/时钟）**：
   - 仅使用已复制账本状态与 `entry.op` 载荷进行纯确定性检验：校验 `projectId` 匹配、任务存在且当前修订索引等于 `expectedTaskCommitIndex`、引用的 `evidenceId` 已在复制账本中提交且归属该 `taskId`、`ok === true`、`sourceFingerprint` / `scan` / `verdict` 全等；若含 Go T1 `targetMatrix`，仅基于复制账本中已记录的 `evidence` 行确定性重算 `aggregateTargetMatrix` 并比对一致；不符则确定性拒绝（`GateEvidenceError` / `GATE_STALE_TASK_VERSION`）并写入 `opOutcomes`。
3. **跨机器复用结论时的独立本地复核**：
   - 当另一台机器（如另一台开发机或 CI 节点）从集群读到某条已提交的 Gate 证据/完成结论并准备针对自身工作树复用时，必须在本地按证据记录的 `scan` 范围独立重算本地源码指纹并与 `evidence.sourceFingerprint` 比对；若源码不同，该结论对本机工作树无效，必须重新运行测试验证。

### 5.2 `CommitLog` 接口边界与分层归属

账本层（`src/ledger/`）只通过窄接口 `CommitLog` 使用底层提交日志，不直接依赖 Raft 核心、存储或传输细节，保证将来如需替换为 etcd 或其他一致性实现时无需重写账本。

```ts
export type CommitLogMode = 'local' | 'raft';
export type ReadConsistency = 'linearizable' | 'stale_local';

export interface GatePreconditions {
  readonly taskId: string;
  readonly expectedTaskCommitIndex: number;
  readonly evidenceId: string;
  readonly sourceFingerprint: string;
  readonly scan: Readonly<Record<string, unknown>>;
  readonly targetMatrixId?: string;
}

export interface DeterministicLeaseInput {
  readonly runId: string;
  readonly leaseId: string;
  readonly proposedNowMs: number;
  readonly ttlMs?: number;
}

export interface CommitLogOperation {
  readonly opId: string;
  readonly origin: string;
  readonly projectId: string;
  readonly eventId: string;
  readonly hlc: { readonly physical: number; readonly logical: number; readonly actor: string };
  readonly actor: string;
  readonly batchId: string;
  readonly kind: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly idemKey?: string;
  readonly gatePreconditions?: GatePreconditions;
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

- **标准错误码（fail-closed）**：`CLUSTER_NOT_LEADER`（附 `leaderHint`）、`CLUSTER_NO_QUORUM`、`CLUSTER_READ_ONLY`、`CLUSTER_CONFIG_CHANGE_IN_PROGRESS`、`CLUSTER_OP_TIMEOUT`、`CLUSTER_WAL_FULL`、`CLUSTER_DEDUP_CAPACITY_EXCEEDED`、`IDEMPOTENCY_CONFLICT`、`GATE_STALE_TASK_VERSION`、`CLUSTER_CORRUPT_STORAGE`。
- **分层归属（遵守 S1 `scripts/check-layers.ts`）**：
  - `CommitLog` 纯类型接口与单机 `LocalCommitLog` 归属核心层（核心绝不 import `src/cluster/**`）；
  - `RaftCommitLog` 实现在 `src/cluster/`；
  - `src/surface/` 根据显式集群配置装配并注入 `Ledger`。
- **阶段边界**：S5 第一阶段（PR 1–7）**不修改 `src/ledger/**`**；实际账本接线待 S2 完成后在 S5 第二阶段实施。

## 6. 持久化存储格式、故障模型与初始化边界（`src/cluster/storage.ts`）

### 6.1 平台前提、介质假设与明确故障模型

Windows 不支持对目录句柄调用 `fsync`（返回 `EPERM`），因此运行期新建文件或 `rename` 替换文件在断电时不能保证目录项持久。同时需要如实界定两项工程前提：

1. **预分配边界**：初始化时一次性预分配固定大小文件并写满，可以**消除运行期的目录项变更**（运行中不新建、不改名、不删除文件），但**不能自动证明初始化瞬间新建的目录项本身已跨断电耐久**。因此初始化必须执行显式验收（§6.4）。
2. **介质与刷盘假设**：要求底层存储与虚拟磁盘遵守 `fsync` / `FlushFileBuffers` 写屏障契约（不撒谎缓存）。
3. **两类故障模型的严格定界（对标 FAST '18 *Protocol-Aware Recovery*）**：
   - **故障类 A（断电撕裂未确认写 / Torn Unconfirmed Write）**：断电仅撕裂正在写入且 `fsync` 尚未返回的那个备用槽或未封口尾部，**不静默破坏此前已 `fsync` 落盘的旧扇区**。双槽与两步封口协议正是为了在此故障模型下实现零丢失、可自动恢复。
   - **故障类 B（已落盘扇区的静默介质损坏 / Post-fsync Media Corruption 或 OS `EIO`）**：**单盘双槽文件本身无法仅凭一好一坏两槽，就在无外部证据时证明损坏槽从未被确认过**——如果最新已授出选票的槽位在落盘并回复之后发生静默介质坏块，盲目回退到旧槽会重置 `votedFor` 导致同任期双票。因此本设计明确规定：
     - **独立交叉承诺证据检查与落盘顺序硬约束**：`wal-meta.bin` 与 `snapshot-meta.bin` 均独立持久化了当时观测到的 `maxHardStateTerm` 与 `maxHardStateGen`。宿主必须严格遵守 **`fsync(hardstate.bin)` 先于 `fsync(wal-meta.bin)` / `fsync(snapshot-meta.bin)`**，且写入后两者的 `maxHardStateTerm` / `maxHardStateGen` 只能取已完成 `fsync(hardstate.bin)` 的值（消除正常崩溃误报）。恢复时若 HardState 一槽损坏、另一槽有效，但有效槽的 `(currentTerm, generation)` **严格低于** `wal-meta` 或 `snapshot-meta` 记录的 `(maxHardStateTerm, maxHardStateGen)`，即**确证存在更新的已承诺 HardState 受损**，节点**必须立即停机（`CLUSTER_CORRUPT_STORAGE`），绝不回退旧槽**。
     - **OS `EIO` 读错与严格模式**：读取任一 HardState 槽位收到操作系统 `EIO` 硬件错误时，直接停机，不尝试回退另一槽。同时明确：当某节点在最新任期授出选票后尚未写过任何 WAL 或快照即发生静默介质坏块时，单盘双槽本身无法与未确认撕裂区分；存储层提供可选 `strictHardStateRecovery: true` 配置，开启后任一单槽校验失败即停机交由运维替换。
     - **无法证明最新状态时的处置规则**：凡触发 `CLUSTER_CORRUPT_STORAGE`（双槽全坏、交叉证据冲突、`EIO` 或管理员怀疑介质坏块）的节点，**严禁以原 `node_id` 强行重启，更严禁从旧备份恢复后沿用原 `node_id` 重新加入**（恢复旧备份等价于回退 `currentTerm`/`votedFor`，直接破坏选举安全，见博士论文 §3.8）；唯一合法恢复路径是在健康多数派上通过联合共识移除坏节点 `node_id`，并用全新的 `node_id` 重新初始化后作为新节点加入。

### 6.2 预分配文件集合与格式

数据目录内固定包含以下 8 个预分配文件，运行期间零新建、零改名、零删除：

| 文件 | 预分配大小 | 内部结构与校验 | 写入与恢复协议 |
|---|---|---|---|
| `node-identity.bin` | 4 KiB | 魔数、格式版本、`cluster_id`、`node_id`、`allowVoting`、固定文件尺寸清单、`init_complete` 标志、SHA-256 校验和 | 仅在 `cluster init` 时写入并 `fsync`；每次启动强制校验存在性、大小与校验和，且必须与 mTLS 证书身份一致 |
| `hardstate.bin` | 2 × 4 KiB（双槽） | Slot A / Slot B 各占独立 4 KiB 页；每槽含魔数、版本、单调 `generation`、`currentTerm`、`votedFor`、CRC32C + SHA-256 校验 | 每次更新写入 `generation` 较小槽 + `fsync`；恢复时校验双槽，结合 §6.1 交叉证据与 `EIO` 规则判定恢复或停机 |
| `wal-meta.bin` | 2 × 4 KiB（双槽封口） | Slot A / Slot B 各占独立 4 KiB 页；含 `metaGen`、`activeWalSlot (A|B)`、`walEpoch`、`truncationGen`、`baseIndex`、`baseTerm`、`committedLastIndex`、`committedEndOffset`、`committedTailHash`、`maxHardStateTerm`、`maxHardStateGen`、校验和 | 作为 WAL 唯一权威的**已承诺边界封口（Seal）**；每批数据落盘后再更新较旧槽并 `fsync` |
| `wal-a.bin`、`wal-b.bin` | 双段固定容量（默认各 64 MiB，单测可缩至 ≥256 KiB） | **每条记录按 4 KiB 块边界对齐**（头含魔数、版本、`walEpoch`、`truncationGen`、`index`、`term`、`entryType`、`payloadLen`、`prevRecordHash`、载荷、整条校验和） | 每次追加从 `committedEndOffset` 起写入新 4 KiB 对齐记录（绝不与前一条记录共享物理扇区）；快照压缩时将保留后缀写入另一 WAL 段并翻转 `wal-meta.bin` 实现空间回收 |
| `snapshot-meta.bin` | 2 × 4 KiB（双槽） | `snapGen`、`activeSlot (A|B)`、`lastIncludedIndex`、`lastIncludedTerm`、`lastIncludedConfig`、`lastEventHash`、`payloadLength`、`payloadSha256`、`maxHardStateTerm`、`maxHardStateGen`、校验和 | 仅在对应数据槽 `fsync` 且 SHA-256 复核通过后写入较旧槽并 `fsync` |
| `snapshot-a.bin`、`snapshot-b.bin` | 双槽固定容量（默认各 128 MiB，可配置） | 原始快照字节流（受 `snapshot-meta.bin` 的 `payloadLength` 与 `payloadSha256` 保护） | 非活跃槽用于本地快照生成或分块接收 `InstallSnapshot`，完成后由 `snapshot-meta.bin` 原子切换，不执行 `rename` |

### 6.3 WAL 两步封口、乱序回写防护、截断与容量回收

1. **正常追加两步封口协议**：
   - **Step 1（写数据）**：将本批全部日志条目按 4 KiB 块对齐顺序写入当前活跃 WAL 段（起始偏移 = `walMeta.committedEndOffset`，每条的 `prevRecordHash` 衔接前一条哈希），执行 `fsync(activeWal)`；
   - **Step 2（发布封口）**：向 `wal-meta.bin` 较旧槽写入新的 `(metaGen + 1, committedLastIndex, committedEndOffset, committedTailHash, maxHardStateTerm, maxHardStateGen)`，执行 `fsync(wal-meta.bin)`；
   - **Step 3（释放确认）**：仅当 Step 2 `fsync` 返回后，存储层才向 `raft-core.ts` 回传 `Persisted`。
2. **彻底区分“未发布尾部（含盘控乱序回写）”与“已承诺边界内损坏”**：
   - 恢复时先从 `wal-meta.bin` 取最新合法槽位，确立唯一权威的已承诺区间 `[0 .. committedEndOffset]`（对应逻辑索引 `[baseIndex + 1 .. committedLastIndex]`）与终端哈希 `committedTailHash`。
   - **边界内（`< committedEndOffset`）零容忍**：逐条扫描并验证魔数、版本、`walEpoch`、索引严格连续递增、`prevRecordHash` 链连续且末条等于 `committedTailHash`、每条记录校验和通过。**边界内出现任何损坏、缺失、校验失败或哈希链断裂，一律判定 `CLUSTER_CORRUPT_STORAGE` 立即停机，绝不截断！**
   - **边界外（`>= committedEndOffset`）安全忽略**：任何因 Step 1 中断而遗留的字节——即使磁盘控制器乱序回写导致靠后的 4 KiB 块先于靠前块落盘——均位于 `committedEndOffset` 之外，从未被 `wal-meta.bin` 发布、从未对外确认。恢复时直接忽略边界外数据，下一批追加从 `committedEndOffset`（已是 4 KiB 对齐边界）覆盖写入，既不会误报损坏，也不会复活未确认条目。
3. **日志冲突截断（跨世代旧前缀校验）**：
   - 若冲突需将日志从 `committedLastIndex` 截断回 `keepIndex`（`baseIndex <= keepIndex < committedLastIndex`）：
     - 因每条记录 4 KiB 独立对齐，`keepIndex` 与 `keepIndex + 1` 不共享物理扇区；
     - 保留前缀 `baseIndex + 1 .. keepIndex` 原地不动（保留其原有 `truncationGen` 与 `prevRecordHash` 链）；
     - 向 `wal-meta.bin` 较旧槽发布新封口：`committedLastIndex = keepIndex`、`committedEndOffset = endOffset(keepIndex)`（当 `keepIndex === baseIndex` 时 `committedEndOffset = 0` 且 `committedTailHash = sha256(baseIndex, baseTerm)`）、`committedTailHash = recordHash(keepIndex)`、`truncationGen = walMeta.truncationGen + 1`，且 `maxHardStateTerm` / `maxHardStateGen` 单调不减，执行 `fsync(wal-meta.bin)`。
     - 后续写入新分支条目 `keepIndex + 1'` 时，从 `committedEndOffset` 起以新的 `truncationGen` 写入，且 `prevRecordHash = recordHash(keepIndex)`。恢复扫描验证 `record.truncationGen` 沿日志索引**单调非递减**且 `<= walMeta.truncationGen`、同时整条 `prevRecordHash` 链最终匹配 `committedTailHash`，从而在跨世代保留旧前缀的同时阻止任何旧分支残余复活。
4. **快照切换与容量回收**：
   - 当活跃 WAL 使用率达到阈值（如 50%）且 `lastApplied > baseIndex` 时，触发本地快照（Phase A）并切换至另一 WAL 数据段（Phase B，§3.7），回收旧 WAL 段全部空间，运行期零新建/改名文件。
   - 若尚未提交的日志持续增长逼近活跃 WAL 容量上限（无法通过快照回收未提交条目），存储层 fail-closed 返回 `CLUSTER_WAL_FULL`，领导者拒绝新的客户端写提案直至旧条目提交并压缩，绝不越界覆盖或动态建新文件。

### 6.4 初始化验收与缺文件禁令

- `cluster init` 必须按序完成：预分配全部 8 个固定尺寸文件并清零落盘 → 写入初始有效槽位（`hardstate.bin` 双槽、`wal-meta.bin` 双槽、`snapshot-meta.bin` 双槽）并逐一 `fsync` → 写入带 `init_complete` 标志与文件清单的 `node-identity.bin` 并 `fsync` → 在 Linux/macOS 上额外 `fsync` 数据目录；在 Windows 上纳入 S5 虚拟机断电测试专门验证初始化目录项在断电后的可见性。
- 节点一旦曾完成初始化（或加入集群），启动时若发现 8 个固定文件中**缺少任意一个**、任一文件小于预分配固定大小、或 `node-identity.bin` 校验失败，**一律 `CLUSTER_CORRUPT_STORAGE` 停机，严禁自动按原 `node_id` 重新初始化**（防止静默丢失已投选票后以原身份回归集群）。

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
| 1 | 持久化状态集合（`currentTerm`, `votedFor`, `log[]`）与响应前落盘 | 扩展论文 Figure 2 / 博士论文 §3.8, §10.2.1 | **协议语义无差异；落盘屏障工程细化** | 集合不变。通过统一 `PersistBarrier` 覆盖**全部 RPC 请求与响应**（含拒绝、重复、空心跳与快照分块），绑定单调 `hardStateGen`/`logMutationGen`/`snapshotGen`，未收匹配 `Persisted` 回执绝不发包、不推进领导者自身 `matchIndex` |
| 2 | 易失状态 vs 持久状态机 `lastApplied` | 扩展论文 Figure 2 / 博士论文 §3.8 | **采用博士论文 §3.8 持久状态机规则（相对 Figure 2 易失假设有差异）** | `commitIndex`、`nextIndex[]`、`matchIndex[]` 仍为易失；但因 ANO 本地账本是持久状态机（且 `replay.ts:278` 拒重复事件 ID），**`lastApplied` 必须持久化**（与事件、哈希锚点和 `opOutcomes` 原子恢复），重启不归零；新增 `flushedIndex`、`preVoteRound`、`leadershipGeneration` 易失字段 |
| 3 | 通用任期更新、旧应答丢弃与当选重置 | 扩展论文 Figure 2, §5.1–§5.2 | **无差异（显式补强同任期关联过滤）** | 全 8 类 RPC 统一规则见 §3.3.1；除 `PreVote` 外高任期均先退位持久化；旧任期/旧 `leadershipGeneration`/非匹配角色的应答一律丢弃；每次 `BecomeLeader` 重置复制进度与在途表 |
| 4 | 基本领导者选举、一任期至多一票、日志新旧比较 | 扩展论文 §5.2, §5.4.1 | **无差异** | 严格按 `(lastLogTerm, lastLogIndex)` 字典序判断日志至少一样新；每任期至多授出一票 |
| 5 | 预投票（Pre-Vote） | 博士论文 §9.6（扩展论文不含） | **有差异（采用博士论文扩展并细化轮次与应答规则）** | 先发不递增任期、不写盘的 `PreVoteRequest(preVoteRound, nextTerm)`；赞成应答绝不触发通用升任期；拒绝应答只返回真实 `currentTerm`，仅在匹配 `preVoteRound` 的 `PreCandidate` 态采纳更高任期防活锁；超时回退重试 |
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
| 16 | 日志压缩与 `InstallSnapshot` | 扩展论文 §7, Figure 13 | **协议语义无差异；四项工程强化** | ① 分块绑定 `transferId`、单并发互斥、偏移连续性校验与预发布复核（任期与提交边界）；② 禁止旧快照回退；③ 保留后缀与重启恢复时从 `snapshotConfig` 重扫后缀重建 `effectiveConfig`；④ 双槽预分配文件 + Phase A/B 两阶段切换，无运行期 `rename` |
| 17 | 线性一致读 | 扩展论文 §8 / 博士论文 §6.4 | **采用 ReadIndex（细化封批与四元组绑定）；禁用 Lease Read** | 发心跳即封批，后到请求入新轮；绑定 `(term, leadershipGeneration, configIndex, readRoundId)` 按节点去重；配置变化重跑、退位即失败；禁用基于时钟的 Lease Read |
| 18 | 客户端写幂等去重与运行租约时钟 | 扩展论文 §8 / 博士论文 §6.3 | **有差异（持久紧凑 `opOutcomes` + `requestHash` + 复制单调 `leaseClockMs`）** | 不采用墙钟过期会话；同时持久记录成功与业务拒绝凭证并纳入快照/备份，同 `opId` 异内容拒绝（`IDEMPOTENCY_CONFLICT`），触达容量上限 fail-closed 不静默淘汰；运行租约过期用复制到日志的单调 `leaseClockMs` 判定，零本地墙钟依赖 |
| 19 | 少数派与离线本地只读 | 扩展论文 §8 未展开 | **有差异（显式允许 `stale_local` 并与 Gate 硬隔离）** | 少数派与离线个人电脑仅允许显式 `stale_local` 只读，强制 `canProduceGateVerdict: false`；完成结论只由对应写操作多数派提交并成功 `apply` 产生 |
| 20 | 传输安全、存储故障模型、集群分段格式与 Gate 三层边界 | 超出 Raft 论文范围 | **ANO 系统层约束** | 跨机强制 TLS 1.3 mTLS；Windows 预分配文件 + 明确双槽故障模型（含交叉证据与 `EIO` 停机）+ 两步 WAL 封口；独立 `ano.cluster-ledger.v1` 跨段哈希链与按 `commit_index` 重放；Gate 本地复核与确定性 `apply` 解耦 |

## 9. 分阶段实施、关键回归场景与验证计划

### 9.1 第一阶段交付与当前验证状态

按 S5 第一阶段安排，共 7 个独立 PR，顺序推进：

| 序号 | 交付内容 | 主要路径 | 验收标准 | 当前状态 |
|---|---|---|---|---|
| 1 | 本架构决策记录（ADR-019） | `docs/adr/ADR-019-raft-consensus.md` | 通过独立评审（关闭全部 Blocking/Important 项） | 修订待复审（本 PR） |
| 2 | TLA+ 协议模型与 TLC 模型检查 | `docs/cluster/`（基于 [ongardie/raft.tla](https://github.com/ongardie/raft.tla)，CC BY 4.0，注明来源与提交哈希） | 纳入快照（含保留后缀配置重建）、联合共识、持久化屏障、旧应答过滤与 ReadIndex；检查选举安全、日志匹配、领导者完整性、状态机安全，0 反例；如实记录规模上限与状态数 | 未验证 |
| 3 | 纯函数 Raft 核心 | `src/cluster/raft-core.ts` | 纯函数无直接 I/O/时钟/随机；完整实现 §3 全部机制 | 未验证 |
| 4 | 预分配持久化存储 | `src/cluster/storage.ts` | 8 个固定预分配文件、双槽 HardState（含交叉证据与 `EIO` 停机）、两步 WAL 封口、4 KiB 对齐、双 WAL 快照切换、初始化验收与缺文件停机 | 未验证 |
| 5 | 确定性模拟器 | `test/cluster/simulator.ts` | 可按种子重放；覆盖丢包、延迟、重复、乱序、隔离、单向隔离、崩溃丢未落盘数据、盘控乱序写一半断电、时钟漂移、成员更换、快照；失败种子自动缩小永久保留；1,000,000 种子 0 安全违规 | 未验证 |
| 6 | 12 种典型故障变异证明 | `test/cluster/mutations/` | 植入 12 种典型错误，12/12 全部被测试检出 | 未验证 |
| 7 | 第三方线性一致性检查 | 开发/CI 工具（如 Go Porcupine，不进安装包） | 独立核对模拟历史满足线性一致性，0 违规 | 未验证 |

#### 必须纳入 TLA+ 模型检查与模拟器具名回归的 5 类核心反例

以下 5 类高危反例须作为第 2 项（TLA+）与第 5–6 项（模拟器 / 变异测试）的必测回归场景：

1. **CE-1（重复 `AppendEntries` 穿透未完成写盘屏障）**：跟随者收到 `AppendEntries(e1)` 触发异步写盘，在 `Persisted` 到达前又收到重复的 `AppendEntries(e1)` 或空心跳；验证核心绝不在 `e1` 真正落盘前释放 `AppendEntriesResponse(success=true)`，且过期 `Persisted` 回执绝不释放新世代消息。
2. **CE-2（五节点旧任期/旧代际延迟 `AppendEntriesResponse` 虚构多数派）**：五节点集群中，先前任期或先前 `leadershipGeneration` 的延迟 `AppendEntriesResponse` 抵达新主；验证其被严格丢弃，不会推进 `matchIndex`、不会凑出虚假提交多数派或 CheckQuorum 活跃数。
3. **CE-3（ReadIndex 封批后到达请求搭车与配置变更竞争）**：验证心跳发出后才到达的 ReadIndex 请求强制进入新批次重新确认、同节点重复心跳应答不重复计票、轮次期间发生配置变更时旧轮次作废并按新 `configIndex` 重跑，且领导者退位时挂起读立即失败。
4. **CE-4（安装快照保留后缀及重启恢复时的配置重建）**：跟随者持有新配置条目 `C_k`（$k > \text{lastIncludedIndex}$），收到匹配前缀的 `InstallSnapshot`（仅含旧 `snapshotConfig`）或崩溃重启恢复时，验证节点先从 `snapshotConfig` 重扫保留后缀重建 `effectiveConfig = C_k`，绝不误回退为旧配置。
5. **CE-5（HardState 已确认槽介质损坏交叉校验与 WAL 边界内外区分）**：验证①当 WAL/Snapshot 交叉证据表明存在更高任期/世代或读取收到 `EIO` 时，损坏的 HardState 槽必须 fail-stop 而不回退旧槽；②WAL `committedEndOffset` 边界内任一字节损坏必须 fail-stop，而边界外因盘控乱序回写残留的未封口块被安全忽略。

- **第一阶段明确不做**：真实网络传输（`src/cluster/transport.ts`）、接入 `src/ledger/`、集群 CLI 运维命令、Hyper-V 虚拟机 10,000 次故障测试与三台云服务器实测。上述工作待 S2 完成后另行分派。
- **独立评审与 7 周决策点**：本 ADR（第 1 项）须经原独立评审者复审通过后，方可展开 `raft-core.ts` 与 `storage.ts` 实现；S5 开始满 7 周仍未达标时，按 ADR-018 停止条件交由委托人陈炯炯决定。任何安全违规必须定位种子、根因并修复，严禁放宽检查。

## 10. 预演最可能失败路径（Pre-mortem）

假设本方案上线 6 个月后发生严重事故，最可能的路径与对应防线如下：

1. **模型与实现脱节（TLA+ 无反例但 TypeScript 核心存在边界笔误）**：
   - 防线：保持 `raft-core.ts` 动作与 TLA+ 动作一一映射；强制覆盖 CE-1～CE-5 回归；通过 12 种变异测试检验模拟器杀伤力；1,000,000 种子确定性模拟 + 第三方 Porcupine 交叉核对。
2. **联合共识、快照保留后缀与日志截断叠加触发配置错乱**：
   - 防线：区分 `snapshotConfig` 与 `effectiveConfig`；强制每次快照、截断与重启后重扫后缀重建配置再开放服务；TLA+ 模型与模拟器混合调度成员变更、快照与崩溃。
3. **存储层静默介质坏块或误用旧备份以原身份恢复导致双票**：
   - 防线：§6.1 明确区分断电撕裂与介质损坏故障模型；WAL/Snapshot 交叉证据 + `EIO` 触发 fail-stop；`node-identity.bin` 绑定身份并严禁缺文件按原 `node_id` 重建或旧备份原身份恢复；损坏节点只能经联合共识移除后以新 `node_id` 加入。
4. **账本持久化恢复与复制状态机去重边界失配（重复 ID 崩溃、历史拒绝被淘汰或跨机源码不一致误放行）**：
   - 防线：持久 `lastApplied` 两步原子对账；持久紧凑 `opOutcomes` 覆盖成功与拒绝并随快照保存；`ano.cluster-ledger.v1` 独立版本分段与 `commit_index` 重放；Gate 三层边界禁止状态机读本地工作树或时钟。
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
