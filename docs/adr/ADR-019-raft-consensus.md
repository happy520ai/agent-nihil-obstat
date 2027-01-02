# ADR-019：自研 Raft 一致性协议架构、存储约束与 `CommitLog` 边界

- 状态：Proposed（待独立评审通过后进入核心实现）
- 日期：2027-01-02
- 上游授权：[ADR-018](ADR-018-production-readiness.md)（M52 / S5 范围、多机门槛与停止条件）
- 取代范围：取代 [ADR-012](ADR-012-multi-writer-ha.md) 中的多主写入与分叉裁决路径，作为 ANO 1.0 正式的多机高可用方案。未启用集群时，单机账本与 [ADR-011](ADR-011-distributed-probe.md) 的只读探针行为保持不变；[ADR-005](ADR-005-anchorprobe-memory-revision.md) 的事件不可变与 Gate 证据约束保持不变。

## 1. 背景、问题定义与旧模拟代码的已知缺陷

### 1.1 问题定义与验收判据

- **一句话问题定义**：在不引入外部一致性组件的前提下，为 ANO 设计一套基于公开 Raft 算法的自研一致性协议、Windows 安全的持久化存储格式、跨机器双向证书传输约束与可替换的 `CommitLog` 边界，使 3 或 5 台服务器对账本写入排出唯一顺序，少数派只读且永不产生“完成”结论，个人电脑作为不投票副本接入，并且整套协议能够通过形式化模型检查、百万种子确定性模拟、故障变异与第三方线性一致性核对。
- **本 ADR 完备的判据**：后续 TLA+ 模型（`docs/cluster/`）、纯逻辑核心（`src/cluster/raft-core.ts`）、持久化存储（`src/cluster/storage.ts`）、模拟器（`test/cluster/simulator.ts`）以及 S2 之后的账本接线，均无需再对共识规则、时钟边界、成员变更方式、快照语义、存储容错或账本接口做隐含假设；与 Raft 论文的每一处差异及无差异项均有明文记录。

### 1.2 为何采用公开 Raft 而不发明新协议、不修补旧代码

依据 ADR-018 决定第 1 条，多机一致性自行实现且采用公开的 Raft 算法（扩展论文 [Ongaro & Ousterhout, USENIX ATC 2014](https://raft.github.io/raft.pdf) 与 [Ongaro 博士论文, 2014](https://github.com/ongardie/dissertation)），不设计新协议。[Antithesis 2026 年的公开测试](https://antithesis.com/blog/2026/finding-bugs-in-raft-implementations/)表明，HashiCorp、OpenRaft 等成熟团队的 Raft 实现也都被查出过安全或活性缺陷，因此本项目将形式化模型检查、大规模确定性模拟、植入错误检验与第三方线性一致性检查作为必需工程手段，而不是仅靠手工单测。

对仓库现有单机模拟代码（`src/cluster/simulation/`，原 M16 交付）的代码核查与本地复现确认其存在以下结构性缺陷，无法通过局部修补升级为正式多机方案：

| 缺陷 | 代码证据 | 实测复现与后果 |
|---|---|---|
| **投票记录与任期仅在内存中，重启后同任期可投两票** | `src/cluster/simulation/leader-lease.ts:355-363, 607-649`：`#epoch`、`#term`、`#votedByTerm = new Map<number, string>()` 全为内存结构；`leader-lease.ts`、`ha-node.ts`、`ha-cluster.ts`、`multi-writer.ts` 均未引入 `node:fs` 或任何持久化存储 | 本地脚本复现：3 节点集群的 `n3` 在 `term=1` 对 `n1` 投票返回 `granted: true`，同进程拒 `n2`（`false`）；重建 `LeaderLeaseManager` 实例模拟进程重启后，在相同 `term=1` 对 `n2` 再次返回 `granted: true`，直接破坏选举安全 |
| **主节点租约依赖本地物理时钟** | `src/cluster/simulation/leader-lease.ts:394, 452-454, 589, 765, 928`：`#now = options.now ?? Date.now`，`#leaseExpiresAtMs = this.#now() + this.#leaseDurationMs`，`assertCanCommit` 仅凭本地 `isLeaseExpired()` 未到期即放行提交 | 若主节点时钟变慢、回拨或进程停顿（GC/挂起），旧主仍认为租约有效，其他节点可能已选出新主，无法做到安全性不依赖时钟 |
| **提案确认先于复制落盘，且选举不检查日志完整性** | `src/cluster/simulation/ha-node.ts:205-226` 收到 `proposal` 仅做内存 `evaluateFence` 检查即回 `granted: true`，未落盘也未写日志；`src/cluster/simulation/ha-cluster.ts:238-266` 收到多数派 `proposal` 应答即本地标记 `committed: true` 并生成 `evidence_id`，随后的 `sync-push` 失败仅记入 `replication_failures`；`leader-lease.ts:607-649` 投票完全不比对日志新旧 | 本地脚本复现：令 `n2`、`n3` 的 `log.ingest` 抛错，`n1.propose()` 仍返回 `committed: true` 且带非空 `evidence_id`（此时记录数 `n1=1, n2=0, n3=0`）；随后对无任何记录的 `n2` 调用 `elect('n2')`，以 3 票当选，已确认记录丢失 |
| **不可跨机、无自动切换、未接账本、多主分叉语义不匹配** | `src/cluster/simulation/ha-tcp.ts:71-73, 316-318` 与 `ha-cluster.ts:137-138` 拒绝非 loopback 地址；无自动选举超时，需调用方手动 `elect()`；未接入 `src/ledger/`；多主模型允许同一槽位分叉并依赖事后人工裁决 | 无法部署到多台机器；多主分叉会允许同一任务出现冲突状态，与 ANO“同一任务绝不能出现两个完成结论”的要求矛盾 |

**既有代码处置边界**：`src/cluster/simulation/` 及其既有 M15/M16 测试在 S5 验收通过前保持只读冻结、不在其上扩展，避免破坏既有回归测试；S5 验收通过后按 ADR-018 S1 计划迁入 `experimental/`，不打入正式安装包。

## 2. 集群拓扑、角色与硬边界

### 2.1 投票节点规模

- 正式集群**只允许 3 个或 5 个投票节点（Voter）**，配置校验 fail-closed：拒绝 1、2、4 及其他数量的投票节点配置。
  - 3 节点：多数派为 2，可容忍 1 台节点失效。
  - 5 节点：多数派为 3，可容忍 2 台节点失效。
  - 排除 1 节点（无高可用）与 2、4 等偶数节点（相比小一号的奇数不增加容错数，反而增大平票和裂脑隔离面）。
- 成员变更的联合共识期间，$C_{\text{old}}$ 与 $C_{\text{new}}$ 两个投票集合各自均须满足规模为 3 或 5。
- 仅在模型检查与单元测试中允许使用参数化的小规模配置（以 3 节点为主），正式配置入口仍强制 `{3, 5}`。

### 2.2 角色划分

| 角色 | 典型节点 | 是否持有完整副本 | 是否投票 / 计入多数派 | 是否发起选举 | 允许的操作 |
|---|---|---|---|---|---|
| **Voter（投票节点）** | 3 或 5 台长期在线服务器 | 是 | 是 | 是 | 选举、复制、多数派提交、服务读写 |
| **Catching-up Learner（追赶中的新服务器）** | 成员替换时新加入的服务器 | 追赶中→是 | 加入 $C_{\text{old,new}}$ 前否；落盘 $C_{\text{old,new}}$ 后转为 Voter | 否（落盘 $C_{\text{old,new}}$ 前不发起选举；见 §3.6 关于应答 `RequestVote` 的活性规则） | 接收日志与快照直到追平 |
| **Personal PC Learner（个人电脑使用端）** | 开发者本机 | 是（完整副本） | **永不投票、永不计入任何多数派**（`allowVoting: false`） | **永不发起选举** | 联网时转发写入与线性读到领导者；离线时仅本地只读查询 |

- 个人电脑关机、休眠、切网或重装不影响投票集群的多数派与写入可用性。
- 集群功能默认关闭（ADR-018 决定第 4 条）；未开启时单机行为、账本格式和 MCP 的 7 个工具不变。

### 2.3 多数派提交与少数派硬规则

1. **多数派提交**：所有写入操作必须发往当前领导者（非领导者拒绝并附带 `leaderHint`）。领导者将操作写入本地日志并复制到集群；只有在**当前任期**的日志条目完成多数派持久化落盘（联合共识期间须同时满足 $C_{\text{old}}$ 多数派与 $C_{\text{new}}$ 多数派）后，才推进 `commitIndex` 并确认提交。
2. **少数派只读且绝不产生“完成”结论**：
   - 处于少数派分区、无法与有效多数派通信的节点，以及断网或联系不到领导者的个人电脑 Learner，**拒绝一切写入**（返回 `CLUSTER_NO_QUORUM` 或 `CLUSTER_NOT_LEADER`）。
   - **线性一致读（默认用于 Gate、任务完成前置校验与状态决策）** 必须通过领导者 ReadIndex 多数派确认；少数派或离线节点必须 fail-closed 拒绝，绝不静默降级为本地读。
   - **显式本地只读（`stale_local`）** 仅在调用方显式请求只读浏览（如离线查看任务列表、笔记或结构图）时允许，返回结果强制携带 `consistency: 'stale_local'` 与 `canProduceGateVerdict: false`。
   - **Gate 硬隔离**：未提交记录、少数派本地视图和 `stale_local` 查询结果**绝不能**产生或确认 `task.updated(status='done')`、`evidence.recorded`、`release.verdict`、`release.approved` 等任何完成或放行结论。

## 3. 协议核心语义（`src/cluster/raft-core.ts`）

### 3.1 纯函数架构与确定性边界

协议核心 `src/cluster/raft-core.ts` 写成无副作用的纯状态机：

```text
step(state: RaftState, event: RaftEvent) -> { state: RaftState, effects: readonly RaftEffect[] }
```

- 核心模块不得直接访问网络（`node:net`/`node:tls`）、磁盘（`node:fs`）、墙钟（`Date.now`）、定时器（`setTimeout`）或非确定性随机数（`Math.random`/`crypto.randomBytes`）。所有时间推进通过单调逻辑 `Tick` 事件传入，所有选举超时随机值由调用方/模拟器按种子注入。
- 相同初始状态与相同输入事件序列必然产出逐字段一致的新状态与输出动作序列，从而支撑百万次确定性模拟与失败种子精确重放。

### 3.2 先落盘后对外回应（Persistence-before-Send）

核心显式区分“内存待落盘状态”与“已落盘屏障”，避免宿主绕过落盘直接发包：

- 持久化状态包含三项：`HardState`（`currentTerm`、`votedFor`）、`Log`（未压缩的日志条目及其截断边界）和 `Snapshot`（`lastIncludedIndex`、`lastIncludedTerm`、`lastIncludedConfig` 与快照内容）。
- **强制规则**：
  1. 候选者递增 `currentTerm` 并自投一票后，输出 `PersistHardState`；**必须收到宿主回执 `Persisted` 确认落盘完成后，才发出 `RequestVoteRequest`**。
  2. 投票者更新 `currentTerm` 或 `votedFor` 后，**必须等 `PersistHardState` 落盘完成，才发出 `RequestVoteResponse`**。
  3. 跟随者追加或截断日志条目后，**必须等 `PersistEntries` / `TruncateLog` 落盘完成，才发出 `AppendEntriesResponse(success=true)`**。
  4. 跟随者安装快照后，**必须等 `PersistSnapshot` 落盘完成，才发出 `InstallSnapshotResponse`**。
  5. 领导者本地追加条目后，**只有本地日志落盘回执到达后才推进自身的 `matchIndex[self]`**；未落盘的本地条目绝不计入提交多数派。
  6. 若节点在收到 `Persisted` 回执前崩溃，重启后按磁盘最后一次已完成落盘的状态恢复，内存未落盘变更全部丢弃，不会与对外已发出的承诺产生矛盾。

### 3.3 选举、Pre-Vote 与 CheckQuorum

1. **Pre-Vote 预投票（Ongaro 博士论文 §9.6）**：
   - 节点处于 `Follower`（且具有投票身份，非已提交移除节点或 Learner）并在随机选举超时 $[E_{\min}, 2 E_{\min})$ 内未收到有效领导者消息、未授出选票时，先转为 `PreCandidate`。
   - `PreCandidate` **不递增本地 `currentTerm`，不修改 `votedFor`，不触发写盘**，向当前配置的所有投票对端发送 `PreVoteRequest(nextTerm = currentTerm + 1, candidateId, lastLogIndex, lastLogTerm)`。
   - 接收方处理 `PreVoteRequest`：
     - 若接收方为 `Personal PC Learner`（`allowVoting === false`），直接拒绝且不改任何状态；
     - 若接收方在最近 $E_{\min}$ 个逻辑滴答内收到过当前领导者的有效 `AppendEntries` 或 `InstallSnapshot`（或自身是 CheckQuorum 仍有效的领导者），直接拒绝且不改任何状态；
     - 仅当候选者日志至少与本地一样新（`req.lastLogTerm > localLastTerm || (req.lastLogTerm === localLastTerm && req.lastLogIndex >= localLastIndex)`），且满足 `req.nextTerm > currentTerm` 或（`req.nextTerm === currentTerm` 且本地为 Follower 且 `votedFor ∈ {null, req.candidateId}`）时，回复 `PreVoteResponse(term = max(currentTerm, req.nextTerm), granted = true)`；**接收方绝不因 `PreVoteRequest` 修改 `currentTerm` 或 `votedFor`**。
   - `PreCandidate` 收到拒绝型 `PreVoteResponse` 且 `resp.term > currentTerm` 时，转为 `Follower` 并更新 `currentTerm = resp.term`、`votedFor = null`（落盘）。此规则用于解除“节点 A 在更高任期已投给已宕机节点、另一节点 B 日志更新但任期滞后”时的 Pre-Vote 活锁；由于健康集群中的领导者与跟随者不会进入 `PreCandidate`，孤立高任期节点无法借此打断健康集群。
   - 当 `PreCandidate` 在当前配置下集齐多数派 `PreVote` 赞成后，才转为 `Candidate`，递增 `currentTerm`，置 `votedFor = self`（若自身在对应投票集合中），待 `HardState` 落盘完成后广播 `RequestVoteRequest`。
2. **正式投票（`RequestVote`）**：
   - 接收方在最近 $E_{\min}$ 滴答内收到过当前有效领导者消息（或自身为有效领导者）时，按 Raft 扩展论文 §6（第 11 页）规则**拒绝该 `RequestVoteRequest` 且不更新 `currentTerm`、不修改 `votedFor`**，防止被移除的节点在 $C_{\text{new}}$ 提交前后以高任期反复打断健康集群。
   - 否则按 Figure 2 标准规则处理：若 `req.term > currentTerm` 则先退位为 Follower、更新 `currentTerm = req.term`、清空 `votedFor = null`；若 `req.term === currentTerm`、`votedFor ∈ {null, req.candidateId}` 且候选者日志至少与本地一样新，置 `votedFor = req.candidateId`，待落盘完成后回复 `granted = true`。
3. **CheckQuorum**：
   - 领导者在每个长度为 $E_{\min}$ 的检查窗口内，记录收到过 `AppendEntriesResponse` 或 `InstallSnapshotResponse` 的投票节点集合（若自身属于对应投票集合则计入自身）。
   - 若窗口结束时活跃集合不构成当前配置的多数派（联合态须同时满足 $C_{\text{old}}$ 与 $C_{\text{new}}$ 多数派），领导者立即退位为 Follower 并停止发送心跳。
   - 作用：与上述“最小选举超时拒绝投票”配套，消除单向网络隔离下旧主单向发心跳导致跟随者永远无法发起选举的活锁。CheckQuorum 只会让旧主更早退位，绝不削弱安全性。

### 3.4 日志复制、提交与旧任期禁令

- **当选即写 `EntryNoop`**：节点成为 Leader 后立即在本地日志追加一条当前任期的 `EntryNoop` 条目并开始复制，以间接提交先前任期已复制到多数派的条目，并为 ReadIndex 建立本任期提交点。
- **提交规则（Raft §5.4.2）**：领导者仅当存在索引 $N > \text{commitIndex}$ 满足以下两条件时，才将 `commitIndex` 推进至 $N$：
  1. `log[N].term === currentTerm`（**严禁仅凭副本数量直接提交旧任期日志条目**）；
  2. 当前配置的投票多数派满足 `matchIndex[p] >= N`（联合态需同时满足 $C_{\text{old}}$ 与 $C_{\text{new}}$ 多数派）。
- **跟随者冲突截断（Figure 2 规则 3–4）**：
  - 核对 `(prevLogIndex, prevLogTerm)`，不匹配则拒绝并附带可选的 `conflictTerm` 与 `conflictIndex`（该冲突任期在本地日志中的最小索引，或本地日志长度 + 1），便于领导者按任期加速回退 `nextIndex`。
  - 仅当本地同索引已有条目且**任期不同**时，才截断该索引及其后条目；若请求的 `entries` 已完全匹配本地前缀，**绝不截断其后已存在的日志后缀**，防止乱序或重复 `AppendEntries` 误删已复制条目。
- **`commitIndex` 严格单调**：跟随者更新 `commitIndex = max(commitIndex, min(leaderCommit, lastMatchedIndex))`，永不回退。
- **乱序应答防护**：领导者收到 `AppendEntriesResponse(success=true, matchIndex=m)` 时，按 `matchIndex[p] = max(matchIndex[p], m)` 与 `nextIndex[p] = max(nextIndex[p], m + 1)` 单调更新；收到旧的失败应答时，`nextIndex[p]` 不得回退到 `matchIndex[p] + 1` 以下。

### 3.5 线性一致读（ReadIndex）

严格采用 Raft 扩展论文 §8 / 博士论文 §6.4 的 **ReadIndex**，**明确禁止基于时钟的 Leader Lease Read**：

1. 领导者必须已提交至少一条本任期日志条目（通常即当选时的 `EntryNoop`）；否则等待该条目提交。
2. 领导者记录 `readIndex = commitIndex`（并绑定当前 `term`）。
3. 领导者向当前配置的所有投票对端发送新一轮带单调 `readRoundId` 的心跳（`AppendEntries`），等待当前配置多数派（联合态需同时满足 $C_{\text{old}}$ 与 $C_{\text{new}}$ 多数派）返回 `resp.term === currentTerm` 的确认。
4. 确认达成即证明：心跳发出时刻集群中不可能已选出更高任期的领导者，因此 `readIndex` 不低于该时刻之前任何已确认写入的提交点。领导者等待本地状态机追平 `lastApplied >= readIndex` 后放行读取。
5. 多个并发的 ReadIndex 请求可批量共享同一轮心跳确认。若确认完成前领导者退位，所有挂起的 ReadIndex 立即失败返回 `CLUSTER_NOT_LEADER`。
6. 跟随者或联网的个人电脑 Learner 收到线性一致读时，可向领导者请求已确认的 `readIndex`，待自身 `lastApplied >= readIndex` 后本地执行读查询，或将读请求转发至领导者；联系不到领导者时 fail-closed 拒绝。

### 3.6 成员变更（两阶段联合共识）

采用 Raft 扩展论文 §6 与博士论文 §4.3 的**两阶段联合共识（Joint Consensus）**，**明确不采用单节点变更**（单节点变更在未提交配置重迭回滚场景曾被发现存在安全缺陷，见 [raft-dev 讨论](https://groups.google.com/g/raft-dev/c/t4xj6dJTP6E)）。

1. **配置结构**：`ClusterConfig = { voters: Set<NodeId>, oldVoters: Set<NodeId> | null, learners: Set<NodeId> }`。
   - 正常配置：`oldVoters === null`，`|voters| ∈ {3, 5}`，`voters ∩ learners = ∅`。
   - 联合配置：`oldVoters !== null`，`|oldVoters| ∈ {3, 5}` 且 `|voters| ∈ {3, 5}`，`voters ∩ learners = ∅`；任意多数派判定（Pre-Vote、RequestVote、日志提交、ReadIndex、CheckQuorum）均要求**同时获得 `oldVoters` 的多数派与 `voters` 的多数派**。
2. **并发限制**：同一时刻最多允许一个未提交的配置变更。当日志中最新配置条目的索引大于 `commitIndex`，或当前仍处于联合态（尚未提交 $C_{\text{new}}$）时，领导者拒绝新的成员变更请求。
3. **追赶阶段（Catch-up）**：引入新投票服务器前，先将其作为 `Catching-up Learner` 加入复制，按有界追赶轮次同步日志与快照（博士论文 §4.2.1）。若在最大轮次或超时内无法追平，中止变更，防止将不可达节点拉入 $C_{\text{new}}$ 导致丧失多数派。
4. **两阶段提交**：
   - 第一阶段：领导者追加配置条目 $C_{\text{old,new}}$（`oldVoters = C_old.voters, voters = C_new.voters`）。
   - 第二阶段：一旦 $C_{\text{old,new}}$ 提交（`commitIndex >= jointConfigIndex`），领导者自动追加最终配置条目 $C_{\text{new}}$（`oldVoters = null, voters = C_new.voters`）。若旧主在 $C_{\text{old,new}}$ 提交后、$C_{\text{new}}$ 追加前宕机，新当选的领导者（由领导者完整性保证必然拥有 $C_{\text{old,new}}$）在提交本任期 `EntryNoop` 后立即自动补发 $C_{\text{new}}$，确保不会永久停留在联合态。
   - 仅增删 `learners` 而 `voters` 集合不变时，仍沿用“单未提交配置”日志条目机制直接写入新配置条目（因投票多数派未变，无需经过联合态）。
5. **配置生效与回滚**：每个节点一经将配置条目写入本地日志（持久化），即刻使用日志中最新的配置做决策，无需等该条目提交；若未提交的配置条目因日志冲突被截断，立即回退至截断后日志中的前一条配置（或快照中保存的配置）。
6. **被移除领导者与未提交前选举**：
   - 若领导者不在 $C_{\text{new}}$ 中，它在提交 $C_{\text{new}}$ 期间继续复制日志，但**不将自己计入 $C_{\text{new}}$ 的多数派**；一旦 $C_{\text{new}}$ 提交，立即退位为 Follower。
   - 若投票节点不在其最新配置中但 $C_{\text{new}}$ 尚未提交，仍允许超时发起选举（但不计自身选票，博士论文 §4.2.2 图 4.6），防止未复制的 $C_{\text{new}}$ 卡死；$C_{\text{new}}$ 提交后停止发起选举。
7. **追赶中服务器对 `RequestVote` 的应答规则（防止全量替换活锁）**：
   - 候选者只向自身最新配置中的 `voters ∪ oldVoters` 发送 `RequestVote`，绝不向个人电脑 Learner 发送投票请求。
   - 具备投票资格的集群服务器（`allowVoting: true`，包括已开始追赶但本地尚未收到 $C_{\text{old,new}}$ 条目的新服务器）在收到合法 `RequestVote` 时，仍按标准 Raft 规则校验日志新旧并持久化 `HardState` 后应答。这样在“$C_{\text{old,new}}$ 仅复制到部分节点后旧主宕机”的极端场景下，新节点仍能协助拥有 $C_{\text{old,new}}$ 的候选者完成选主，避免永久活锁，同时因持久化一任期一票而不损安全性。
   - 个人电脑使用端固定为 `allowVoting: false`，永不进入 `voters`/`oldVoters`，既不发起选举也不授出选票。

### 3.7 日志压缩与快照（Figure 13）

- **本地快照**：每个节点可独立对已应用前缀 $k \le \text{lastApplied} \le \text{commitIndex}$ 生成快照，记录：
  - `lastIncludedIndex`（$= k$）
  - `lastIncludedTerm`（$= \text{log}[k].\text{term}$）
  - `lastIncludedConfig`（截至索引 $k$ 的最新 `ClusterConfig`，含联合态信息与 `learners`）
  - `stateMachineData`（包含账本状态与去重结果表）及其 SHA-256 校验和
- 快照持久化落盘后，才可截断索引 $\le k$ 的日志条目，并**持久保留 `(lastIncludedIndex, lastIncludedTerm, lastIncludedConfig)`** 作为日志起点锚点，避免快照后丢失最后一条任期导致 `prevLogTerm` 退化为 0。
- **安装快照（`InstallSnapshot`）**：
  - 领导者发现 `nextIndex[p] <= localSnapshotIndex` 时，改发分块 `InstallSnapshot`（每块均触发接收方重置选举超时）。
  - 接收方处理规则：
    1. `req.term < currentTerm`：直接拒绝并返回 `currentTerm`。
    2. **禁止快照回退**：若 `req.lastIncludedIndex <= localSnapshotIndex` 或 `req.lastIncludedIndex <= localCommitIndex`，绝不覆盖状态机或截断已提交日志（直接忽略该旧快照并返回当前 `term`），防范网络重传旧 `InstallSnapshot` 造成状态倒退。
    3. 按 `offset` 写入预分配快照备用槽，收到 `done=true` 后校验整体 SHA-256 校验和并落盘提交快照元数据槽。
    4. 若本地日志存在索引为 `lastIncludedIndex` 且任期等于 `lastIncludedTerm` 的条目，仅截断至该索引并保留其后日志；否则丢弃整条日志。
    5. 重置状态机至快照内容，加载 `lastIncludedConfig`，将 `commitIndex` 与 `lastApplied` 推进至 `max(..., lastIncludedIndex)`，然后回复领导者。

## 4. 安全性与时钟边界

- **核心原则**：选举安全（Election Safety）、日志匹配（Log Matching）、领导者完整性（Leader Completeness）、状态机安全（State Machine Safety）和线性一致读的正确性**完全不依赖物理时钟**。即使各节点系统时钟存在 ±10 分钟以上跳变、回拨、停滞或快慢漂移，上述安全不变量仍无条件成立。
- **时间仅用于活性（Liveness）**：

| 使用计时的机制 | 作用 | 时钟异常时的最坏影响 | 为什么不破坏安全性 |
|---|---|---|---|
| 随机选举超时 $[E_{\min}, 2 E_{\min})$ | 决定 Follower 何时启动 Pre-Vote | 偏慢延迟切主，偏快引发多余 Pre-Vote | 选主与提交仍受多数派交集、任期单调和日志完整性约束 |
| 心跳间隔 $H$ | 领导者保活 | 延迟发心跳导致误触发重新选举 | 仅触发重新选举，不影响已提交日志 |
| 最小选举超时抑制与 CheckQuorum 窗口 $E_{\min}$ | 抑制被移除节点干扰、消除单向隔离活锁 | 误拒投票（延迟选主）或旧主提前退位（短暂不可用） | 拒绝投票等价于网络丢包，主动退位等价于节点重启，均属于 Raft 容许的安全转移 |
| 跨地域参数配置 | 适配三地实测 RTT（北京/香港/新加坡 32–73 ms） | 参数过紧会造成抖动切主 | 建议默认心跳 200–300 ms、选举超时 2,000–4,000 ms（满足 `broadcastTime << electionTimeout << MTBF`，并留足余量达成坏一台 p95 ≤ 30 秒恢复写入） |

- 账本事件中的 `hlc` 字段仅作为发起方记录的元数据保留以兼容单机视图，**绝不作为集群事件排序键或冲突裁决依据**。

## 5. 账本集成模型与 `CommitLog` 接口边界

### 5.1 先定序、后各节点确定性落盘

现有 `src/ledger/ledger.ts`（第 932–1024、1509–1512 行）在同步 SQLite `BEGIN IMMEDIATE` 事务内执行 `#appendBatch` 并即时生成随机 ULID（`ulid(now, randomBytes(10))`）和本地 HLC（`this.#hlc.tick(now)`）。集群模式绝不在同步数据库事务内等待网络，也不能让各节点在 apply 时各自随机生成 ID 与时间戳（否则各节点落盘事件字节与 `hashEvent` 会分叉）。

集群写入采用“**发起方预生成确定性载荷 → 集群排定唯一顺序 → 各节点按相同顺序确定性应用**”的三步流程：

1. **发起方构造操作信封（`CommitLogOperation`）**：
   - 发起方在提交给集群之前，确定性地生成并固定所有非确定性输入：
     - `opId`：全局唯一操作标识（26 字符 ULID），用于集群复制状态机幂等去重；
     - `origin`：发起节点 ID；
     - `eventId`：预生成的账本事件 ULID（匹配 `ledgerEventSchema.id`）；
     - `hlc`：发起方当前生成的 `HlcTimestamp`，随操作一起提交；
     - `actor`：操作者标识；
     - `batchId`：预生成的批次 ULID；
     - `kind`、`payload`、`idemKey`（可选）：与现有 `LedgerEvent` 语义一致；
     - `sourceFingerprint`（可选）：Gate 证据记录与任务完成操作携带的当前源码指纹。
2. **集群定序与多数派落盘**：操作经 `CommitLog.append(op)` 提交至领导者并写入 Raft 日志，获得集群唯一单调递增的 `commitIndex` 并经多数派落盘确认。
3. **各节点按相同顺序确定性写入本地账本**：
   - 每个节点（包括所有 Voter 与个人电脑 Learner）严格按 `commitIndex = 1, 2, 3, ...` 的顺序将已提交条目交给本地账本状态机应用。
   - **哈希链与分段确定性**：集群模式使用按 `commitIndex` 确定性划分的集群分段（不混入各节点私有的随机 `sessionId` 或本机时钟文件名），并按统一 `commitIndex` 顺序以本地前一条已应用事件的 `hashEvent` 计算 `prev_hash`。由于事件 ID、HLC、actor、kind、payload、idem_key 与应用顺序在所有节点完全相同，所有节点生成的 `LedgerEvent` 规范 JSON 与 `hashEvent(event)` 逐字节一致。
   - **确定性前置检查与幂等去重**：`idem_key` 冲突检查、ADR-005 记忆前置条件、任务状态机校验、运行租约转移与 Gate 证据校验，均在 apply 阶段按纯确定性规则执行。无论结果是“写入成功”还是“确定性业务拒绝”（如 `IdempotencyConflictError`、`MemoryPreconditionError`、`GateEvidenceError`），结果均写入以 `opId` 为键的确定性去重表（按提交序有界淘汰，不依赖墙钟，随快照持久化）。客户端因领导者宕机重试同一 `opId` 时，所有节点均返回同一已记录结果，既不重复写入，也不产生节点间状态分歧。
   - **顺序、租约与证据规则**：
     - 集群模式下全局事件顺序以 `commitIndex` 为准，不再按 HLC 墙钟排序；
     - 任务运行租约通过集群日志定序管理，不依赖单机文件锁（`src/core/lock.ts` 仅保护同机进程访问本地文件/缓存）；
     - Gate 测试证据绑定源码指纹，另一台机器源码指纹不同时拒绝复用，必须重新验证。

### 5.2 `CommitLog` 接口边界与分层归属

账本层（`src/ledger/`）只通过窄接口 `CommitLog` 使用底层提交日志，不直接引用 Raft 协议、存储或传输细节，保证未来如需切换为 etcd 或其他一致性后端时无需重写账本。

```ts
export type CommitLogMode = 'local' | 'raft';
export type ReadConsistency = 'linearizable' | 'stale_local';

export interface CommitLogOperation {
  readonly opId: string;
  readonly origin: string;
  readonly eventId: string;
  readonly hlc: { readonly physical: number; readonly logical: number; readonly actor: string };
  readonly actor: string;
  readonly batchId: string;
  readonly kind: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly idemKey?: string;
}

export interface CommittedEntry {
  readonly commitIndex: number;
  readonly term: number;
  readonly op: CommitLogOperation;
}

export interface CommitLogAppendResult {
  readonly commitIndex: number;
  readonly term: number;
  readonly duplicate: boolean;
  readonly outcome: 'applied' | 'rejected';
  readonly errorCode?: string;
}

export interface CommitLogReadPoint {
  readonly commitIndex: number;
  readonly term: number;
  readonly consistency: ReadConsistency;
  /** True only for local single-node mode or verified linearizable cluster reads. */
  readonly canProduceGateVerdict: boolean;
}

export interface CommitLogApplier {
  apply(entry: CommittedEntry): Promise<CommitLogAppendResult> | CommitLogAppendResult;
  createSnapshot(): Promise<{ readonly index: number; readonly data: Uint8Array }> | { readonly index: number; readonly data: Uint8Array };
  restoreSnapshot(snapshot: { readonly index: number; readonly data: Uint8Array }): Promise<void> | void;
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

- **标准错误码（fail-closed）**：`CLUSTER_NOT_LEADER`（附 `leaderHint`）、`CLUSTER_NO_QUORUM`、`CLUSTER_READ_ONLY`、`CLUSTER_CONFIG_CHANGE_IN_PROGRESS`、`CLUSTER_OP_TIMEOUT`、`CLUSTER_CORRUPT_STORAGE`。
- **分层归属（遵守 S1 `scripts/check-layers.ts`）**：
  - `CommitLog` 纯类型接口与单机 `LocalCommitLog` 归属核心层（核心绝不 import `src/cluster/**`）；
  - `RaftCommitLog` 实现在 `src/cluster/`；
  - `src/surface/` 根据显式集群配置装配 `LocalCommitLog` 或 `RaftCommitLog` 并注入 `Ledger`。
- **阶段边界**：S5 第一阶段（PR 1–7）**不修改 `src/ledger/**`**；实际账本接线待 S2 单机持久性完成后在 S5 第二阶段实施。

## 6. 持久化存储格式约束（`src/cluster/storage.ts`）

### 6.1 针对 Windows 平台的设计前提

Windows 不支持对目录句柄调用 `fsync`（返回 `EPERM`），因此在断电场景下，运行中新建文件或通过 `rename` 原子替换文件均不能保证目录项已落盘。为保证 Windows 与 Linux 断电后持久化语义一致，`src/cluster/storage.ts` 遵守以下硬约束：

1. **初始化时预分配固定大小文件，运行期间不新建文件、不改名文件、不删除文件**。所有运行时写入仅对已存在文件执行定长覆盖/追加写入与 `fsync`。
2. **双份交替槽位保护元数据与快照**，每次更新写入旧槽并 `fsync`，确保单次断电撕裂写入（torn write）后仍有上一份完整有效的已落盘副本。
3. **每次落盘批次从独立的 4 KiB 块边界开始**，避免新写操作与先前已提交记录共享同一物理扇区而在断电时破坏旧记录。

### 6.2 文件集合与格式

| 文件 | 大小策略 | 内容与校验 | 容错机制 |
|---|---|---|---|
| `hardstate.bin` | 预分配固定大小（2 × 4 KiB） | Slot A 与 Slot B 两个独立 4 KiB 槽位；每槽含魔数、格式版本、单调 `generation`、`currentTerm`、`votedFor`、校验和（CRC32C + SHA-256 或统一 CRC32C/SHA-256 强校验） | 每次更新写入 `generation` 较小的槽位并 `fsync`；恢复时校验双槽，两槽皆有效取 `generation` 大者，一槽半写取另一槽，**双槽皆坏直接停机** |
| `wal.bin`（或固定预分配段 `wal-00.bin`..`wal-NN.bin`） | 初始化一次性预分配固定容量 | 顺序记录流（每条记录含魔数、记录类型 `ENTRY`/`SEAL`、当前 `logGeneration`、`index`、`term`、载荷长度、载荷字节、独立校验和）；头部双槽记录当前有效 `baseIndex`/`baseTerm`/`logGeneration`/`sealedEndOffset` | 冲突截断日志后缀时写入带新 `logGeneration` 的 `SEAL`/头槽更新并 `fsync`，后续追加按新 `logGeneration` 从新 4 KiB 块开始，避免断电后旧后缀被误认复活 |
| `snapshot-meta.bin` + `snapshot-a.bin` / `snapshot-b.bin` | 初始化预分配固定容量（双槽） | 元数据双槽记录 `generation`、`activeSlot (A|B)`、`lastIncludedIndex`、`lastIncludedTerm`、`lastIncludedConfig`、`payloadLength`、`payloadSha256` 与槽校验和；数据槽保存完整快照字节 | 写入非活跃数据槽并 `fsync` → 校验完整后写入备用元数据槽并 `fsync`；不执行 `rename`，断电时活跃槽保持完整 |

### 6.3 区分“末尾未写完”与“中间损坏”

恢复扫描 WAL 时必须严格区分两类异常：

- **末尾未写完（Torn Tail，允许安全恢复）**：
  - 发生在当前有效日志尾端（即最后一条完整连续记录之后）；
  - 表现为空闲零字节、残缺头部、长度越界或单条校验失败，且**其后直到预分配文件尾不存在属于当前 `logGeneration` 的更后有效记录**；
  - 处理：回退到前一条完整有效记录作为恢复终点，后续追加从新的 4 KiB 块边界开始（或在日志头/封口中推进 `logGeneration`），保证已落盘前缀零丢失且不复活残缺尾部。
- **中间损坏（Mid-Log Corruption，必须 fail-stop 停机）**：
  - 以下任一情况均判定为 `CLUSTER_CORRUPT_STORAGE` 并**立即停止节点启动，严禁静默截断或继续参与选举**：
    1. 在某条损坏/校验失败记录之后，仍存在属于当前 `logGeneration` 的合法记录（或该位置早于元数据/快照/已封口承诺的有效边界）；
    2. 连续记录间出现索引跳号、倒退、任期回退（相对于同世代已有前序约束）或格式版本高于当前二进制支持的最高版本；
    3. `hardstate.bin` 双槽均校验失败，或 `snapshot-meta.bin` 指向的活跃快照数据槽校验失败。
  - 理由：在 Raft 中静默截断已提交日志或丢失 `currentTerm`/`votedFor` 后重新上线，会直接引发同任期双主或已提交数据丢失（参见 [Alagappan et al., FAST '18](https://www.usenix.org/conference/fast18/presentation/alagappan) 与 [Rebello et al., ATC '20](https://www.usenix.org/conference/atc20/presentation/rebello) 对存储故障下共识安全性的研究）。节点介质损坏后只能由运维通过备份恢复或以新身份经成员变更替换。

## 7. 跨机器传输与安全边界

- **跨机器强制双向证书加密（mTLS）**：
  - 所有跨机器节点间通信（Voter 之间、Voter 与个人电脑 Learner 之间）必须使用 **TLS 1.3 mTLS**，服务端与客户端双向校验由集群私有 CA 签发的 X.509 证书。
  - 证书身份绑定：节点证书中的 SAN（如 `urn:ano:cluster:<cluster_id>:node:<node_id>`）必须与配置中的 `cluster_id`、`node_id` 及角色一致；校验失败立即断开连接（fail-closed）。
  - 任何非 loopback 地址（非 `127.0.0.1` / `::1`）禁止建立明文连接；仅在显式声明的本地测试模式且绑定 loopback 地址时允许明文。
  - 证书轮换：支持配置包含新旧两个 CA 的信任包与热重载节点证书，实现滚动轮换而不中断集群。
- **帧封装与资源上限**：
  - 沿用现有 `src/cluster/simulation/tcp-frame-codec.ts` 的“定长帧头 + 严格字节上限 + 严格 schema 校验”思路，为 `src/cluster/transport.ts` 定义独立协议帧；单条 `AppendEntries` 与 `InstallSnapshot` 分块均设字节上限，防止大包阻塞心跳或耗尽内存。
  - 正式路径**不沿用**旧模拟中的 HMAC 共享密钥协议与“禁止非 loopback”硬限制。
- **阶段边界**：真实网络层 `src/cluster/transport.ts` 不在 S5 第一阶段实现，待 S2 完成后与账本接线一并实施。

## 8. 与 Raft 论文的逐项差异对照表

基准文献：
- **扩展论文**：Diego Ongaro & John Ousterhout, *In Search of an Understandable Consensus Algorithm (Extended Version)*, USENIX ATC 2014（`raft.pdf`）。
- **博士论文**：Diego Ongaro, *Consensus: Bridging Theory and Practice*, Stanford University, 2014。

下表覆盖协议每一组成部分；**无差异的项亦逐条列明**。

| 序号 | 协议机制 | 论文出处 | 与论文是否有差异 | ANO-Raft 规定与理由 |
|---|---|---|---|---|
| 1 | 持久化状态集合（`currentTerm`, `votedFor`, `log[]`） | 扩展论文 Figure 2 | **语义无差异；落盘接口细化** | 持久化状态集合与论文完全一致。为支持纯函数核心与确定性模拟，将“响应前落盘”显式建模为 `Persist* -> Persisted` 两阶段屏障，未收落盘回执绝不发出投票请求/应答或计入自身 `matchIndex`（与博士论文 §10.2.1 一致） |
| 2 | 易失状态集合（`commitIndex`, `lastApplied`, `nextIndex[]`, `matchIndex[]`） | 扩展论文 Figure 2 | **无差异** | 初始化与重启清零语义与论文完全一致；额外维护易失字段 `flushedIndex` 用于跟踪本地日志落盘进度 |
| 3 | 基本领导者选举、一任期至多一票、日志新旧比较 | 扩展论文 §5.2, §5.4.1 | **无差异** | 严格按 `(lastLogTerm, lastLogIndex)` 字典序判断日志至少一样新；每任期至多授出一票 |
| 4 | 预投票（Pre-Vote） | 博士论文 §9.6（扩展论文不含） | **有差异（采用博士论文扩展）** | 选举超时先发不递增任期、不写盘的 `PreVoteRequest`，获多数派赞成后再递增任期发起真实 `RequestVote`；`PreCandidate` 收到高任期拒绝应答时采纳新任期以防活锁（§3.3）。理由：阻止网络隔离节点重连时打断健康集群 |
| 5 | 最小选举超时内拒绝投票 | 扩展论文 §6 / 博士论文 §4.2.3 | **无差异（同时覆盖 Pre-Vote）** | 在最近 $E_{\min}$ 内收到过当前领导者有效消息时，拒绝 `PreVote` 与 `RequestVote` 且不更新任期。理由：阻止已移除节点干扰新集群 |
| 6 | 领导者 CheckQuorum | 论文未显式规定（工业常见扩展） | **有差异（新增活性保护）** | 领导者在每个 $E_{\min}$ 窗口内未收到当前配置多数派响应则主动退位并停发心跳。理由：与第 5 项配套解除单向隔离导致的活锁；只影响活性，不依赖时钟保障安全 |
| 7 | 主动领导权转移（`TimeoutNow`） | 博士论文 §3.10 | **有差异（一期不实现）** | 减少协议分支面与状态空间；成员移除时旧主在 $C_{\text{new}}$ 提交后自动退位，1 个选举超时内选出新主，已满足 30 秒 RTO 门槛 |
| 8 | 日志复制、冲突截断规则与旧任期提交禁令 | 扩展论文 §5.3, §5.4.2 | **无差异** | 严格执行“仅当 `log[N].term == currentTerm` 且多数派复制后才提交”与“仅在同索引任期冲突时截断，绝不截断已匹配后缀” |
| 9 | `commitIndex` 单调不减 | 扩展论文 Figure 2（对比 `raft.tla`） | **与论文无差异；收紧 `raft.tla` 松弛** | 原始 `ongardie/raft.tla` 允许旧重复 `AppendEntries` 令 `commitIndex` 暂时回退；ANO-Raft 模型与实现均强制 `commitIndex = max(commitIndex, min(leaderCommit, lastMatchedIndex))`，永不回退 |
| 10 | 当选即追加空操作条目 `EntryNoop` | 扩展论文 §8 / 博士论文 §6.4 | **无差异（强制启用）** | 新主当选后立即追加本任期 `EntryNoop`。理由：尽快间接提交旧任期已复制条目，并满足 ReadIndex 前置条件 |
| 11 | `AppendEntries` 冲突任期加速回退提示 | 扩展论文 §5.3（文中注明可选） | **有差异（启用可选优化）** | 拒绝 `AppendEntries` 时附带 `conflictTerm` 与 `conflictIndex`，允许领导者按任期跳过冲突段。理由：降低跨地域高 RTT（32–73 ms）下的日志回退耗时，不改变匹配条件与安全性 |
| 12 | 成员变更方式：两阶段联合共识 vs 单节点变更 | 扩展论文 §6 / 博士论文 §4.3（相对博士论文 §4.1） | **采用扩展论文联合共识；不采用博士论文推荐的单节点变更** | 采用 $C_{\text{old}} \to C_{\text{old,new}} \to C_{\text{new}}$，同一时刻最多一个未提交配置变更。理由：规避单节点变更在未提交配置重迭场景的历史安全缺陷（[raft-dev 讨论](https://groups.google.com/g/raft-dev/c/t4xj6dJTP6E)），且替换 3 节点中的 1 台无需经过 4 节点偶数态 |
| 13 | 投票节点规模 | 扩展论文未限定规模 | **有差异（限定 3 或 5）** | 正式配置仅允许 3 或 5 个投票节点，联合态两边均须满足该约束。理由：ADR-018 规定，排除 1 节点（无容错）与偶数节点（无额外容错且增大平票面） |
| 14 | 非投票成员（Learner） | 扩展论文 §6 / 博士论文 §4.2.1 | **论文机制的正式扩展** | 同时用于“新服务器追赶阶段”和“个人电脑长期只读完整副本”；个人电脑标记 `allowVoting: false`，永不投票、不参选，关机不影响集群 |
| 15 | 被移除领导者与未提交前参选规则 | 扩展论文 §6 / 博士论文 §4.2.2 | **无差异** | 旧主不在 $C_{\text{new}}$ 中时继续复制至 $C_{\text{new}}$ 提交后退位（不计自己入 $C_{\text{new}}$ 多数派）；$C_{\text{new}}$ 提交前不在最新配置中的服务器仍可参选（不计自己一票）；追赶中服务器允许按标准规则应答 `RequestVote` 防全量替换活锁（§3.6） |
| 16 | 日志压缩与 `InstallSnapshot` 协议语义 | 扩展论文 §7, Figure 13 | **协议语义无差异；工程实现两处强化** | 元数据包含 `(lastIncludedIndex, lastIncludedTerm, lastIncludedConfig)`，分块传输并重置选举超时。两处强化：① 双槽预分配文件替代新建/改名文件（适应 Windows 不可 `fsync` 目录）；② 显式禁止 `lastIncludedIndex <= localCommitIndex` 或 `<= localSnapshotIndex` 的旧快照回退状态机 |
| 17 | 线性一致读 | 扩展论文 §8 / 博士论文 §6.4 | **采用 ReadIndex；禁用 Lease Read** | 严格通过 ReadIndex 向多数派心跳确认领导地位，禁用论文 §8 末尾提及的基于时钟的 Leader Lease Read。理由：确保安全性完全不依赖时钟 |
| 18 | 客户端写幂等去重 | 扩展论文 §8 / 博士论文 §6.3 | **有差异（`opId` 确定性去重表 + 账本 `idem_key`）** | 不采用论文“单客户端递增序号 + 墙钟过期会话”，改用发起方生成的全局唯一 `opId` 与按提交序有界淘汰的确定性去重表，并协同账本持久 `idem_key`。理由：适配 ANO 多并发 AI 会话，且去重淘汰完全不依赖墙钟 |
| 19 | 少数派与离线本地只读 | 扩展论文 §8 未覆盖非权威读 | **有差异（显式允许但与 Gate 硬隔离）** | 少数派节点与离线个人电脑允许显式 `stale_local` 只读查阅，但强制 `canProduceGateVerdict: false`，严禁进入完成/放行通道。理由：满足开发者离线查阅历史的需求而不损害 Gate 安全性 |
| 20 | 传输安全、存储格式与账本定序 | 超出 Raft 论文范围 | **ANO 系统层约束** | 跨机强制 TLS 1.3 mTLS；Windows 安全预分配固定文件 + 双槽 HardState + 区分 torn tail 与 mid-log corruption；账本编号与 HLC 由发起方预生成并随操作提交，经 `CommitLog` 接口解耦 |

## 9. 分阶段实施与验证计划

### 9.1 第一阶段交付与当前验证状态

按 S5 第一阶段安排，共 7 个独立 PR，顺序推进：

| 序号 | 交付内容 | 主要路径 | 验收标准 | 当前状态 |
|---|---|---|---|---|
| 1 | 本架构决策记录（ADR-019） | `docs/adr/ADR-019-raft-consensus.md` | 通过独立评审，与论文差异与边界无遗漏 | 待评审（本 PR） |
| 2 | TLA+ 协议模型与 TLC 模型检查 | `docs/cluster/`（基于 [ongardie/raft.tla](https://github.com/ongardie/raft.tla)，CC BY 4.0，注明来源与提交哈希） | 纳入快照与联合共识；检查选举安全、日志匹配、领导者完整性、状态机安全，0 反例；如实记录规模上限与状态数 | 未验证 |
| 3 | 纯函数 Raft 核心 | `src/cluster/raft-core.ts` | 纯函数无直接 I/O/时钟/随机；涵盖先落盘、旧任期不直接提交、Pre-Vote、CheckQuorum、ReadIndex、快照、联合共识 | 未验证 |
| 4 | 预分配持久化存储 | `src/cluster/storage.ts` | 预分配固定文件、双槽 HardState、双槽快照、运行中不建/改名文件、识别 torn tail 并在 mid-log corruption 时停机 | 未验证 |
| 5 | 确定性模拟器 | `test/cluster/simulator.ts` | 可按种子重放；覆盖丢包、延迟、重复、乱序、隔离、单向隔离、崩溃丢未落盘数据、写一半断电、时钟漂移、成员更换、快照；每步检安全、故障后检恢复；失败种子自动缩小并永久保留；1,000,000 种子 0 安全违规 | 未验证 |
| 6 | 12 种典型故障变异证明 | `test/cluster/mutations/` | 植入 12 种典型错误（如不落盘投票、按数量提交旧任期、快照丢任期、单节点变更、重复投票、截断已提交日志等），12/12 全部被测试检出 | 未验证 |
| 7 | 第三方线性一致性检查 | 开发/CI 工具（如 Go Porcupine，不进安装包） | 独立核对模拟历史满足线性一致性，0 违规 | 未验证 |

- **第一阶段明确不做**：真实网络传输（`src/cluster/transport.ts`）、接入 `src/ledger/`、集群 CLI 运维命令、Hyper-V 虚拟机 10,000 次故障测试与三台云服务器实测。上述工作待 S2 完成后另行分派。
- **独立评审要求**：本 ADR（第 1 项）以及后续协议核心、存储代码，须经未参与编写的评审者逐条核对通过。第 1 项评审期间可先行推进第 2 项 TLA+ 模型，但在第 1 项评审通过前不合入或展开核心实现。
- **7 周决策点（ADR-018 停止条件）**：S5 开始满 7 周仍未达到 ADR-018 多机门槛时暂停，携带实测失败数据交由委托人陈炯炯在“继续、改用成熟组件、1.0 先将集群标为预览”中选择；任何安全违规必须定位种子、根因并修复，严禁放宽检查门槛。

## 10. 预演最可能失败路径（Pre-mortem）

假设本方案在上线 6 个月后出现严重事故，最可能的路径与对应防线如下：

1. **模型与代码脱节（TLA+ 通过但 TypeScript 核心实现存在笔误）**：
   - 缓解：保持 `raft-core.ts` 纯函数状态转移与 TLA+ 动作一一对应；用 12 种变异测试检验模拟器本身的检测力；在 1,000,000 个随机种子下跑确定性模拟并由独立开源线性一致性检查器（Porcupine）交叉裁决。
2. **联合共识、快照与日志截断叠加触发边缘缺陷（如截断未提交配置未正确回退、快照后丢失 `lastIncludedTerm`、被移除领导者在 `C_new` 提交后仍响应 ReadIndex）**：
   - 缓解：TLA+ 模型同时纳入快照与联合共识；模拟器强制将成员变更、快照与崩溃断电混合调度；上述经典缺陷全部纳入第 6 项变异清单。
3. **Windows 断电撕裂或磁盘静默损坏引发同任期双票或丢失已提交日志**：
   - 缓解：预分配固定文件杜绝运行中新建/改名；HardState 与快照采用双槽 + 校验和；WAL 每次落盘从新 4 KiB 块开始并以封口世代防旧后缀复活；中间损坏一律 fail-stop 停机；S5 第二阶段在 Windows/Linux 虚拟机上执行真实断电复验。
4. **跨境网络抖动导致高频误切主或单向隔离活锁**：
   - 缓解：Pre-Vote + 最小选举超时抑制 + CheckQuorum 配套；按香港/北京/新加坡实测延迟设定心跳与选举超时，而非照搬局域网毫秒级默认值。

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
