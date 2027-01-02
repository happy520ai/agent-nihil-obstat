# ANO-Raft TLA+ 形式化协议模型与 TLC 检查报告

本目录存放 ANO 1.0 自研 Raft 协议（[ADR-019](../adr/ADR-019-raft-consensus.md)）的 TLA+ 形式化规格、TLC 全状态空间穷举（BFS）配置、故意植入错误反例检验脚本及实测记录。

## 1. 上游来源与许可证

- `AnoRaft.tla` 基于 Raft 作者 Diego Ongaro 公开的官方 TLA+ 规格改造：
  - 上游仓库：<https://github.com/ongardie/raft.tla>
  - 上游提交：`6ecbdbcf1bcde2910367cdfd67f31b0bae447ddd`
  - 版权声明：Copyright 2014 Diego Ongaro
  - 许可证：Creative Commons Attribution 4.0 International（CC BY 4.0，<https://creativecommons.org/licenses/by/4.0/>）
- 异步网络集合模型（`messages` 为只增集合，接收不删除消息，等价覆盖任意丢包、重复与乱序）遵循上游 `README.md` 推荐的 Jin Li PR #4 建模方式。

## 2. 相对上游 `raft.tla` 的建模扩展与 ADR-019 映射

| 文件 | 作用 |
|---|---|
| `AnoRaft.tla` | ANO-Raft 完整形式化协议规格（含 9 项安全不变量） |
| `MC_AnoRaft.tla` | TLC 检验包装模块（对称归约 `SymmetryCore`/`SymmetryJoint`、有界状态约束 `StateConstraint`/`JointRaceConstraint`，以及用于聚焦 Figure 8 / 联合共识重构的可达起始态 `InitReconfig`/`InitFigure8`/`InitJointDualRace`） |
| `MC_bfs_*.cfg` | 9 组全状态空间穷举（BFS）配置文件，均显式展开全部 9 项安全不变量 |
| `run-tlc.mjs` | 零依赖 Node 运行器（执行 SANY 语法语义检查、9 组 BFS 穷举与 5 个故意植入协议错误的反例检验，同时供本地与 GitHub Actions `.github/workflows/tla-check.yml` 复用） |

### 已纳入模型的 ADR-019 核心规则与反例映射

1. **选举安全、预投票与拒票过滤（R1 / I1 / I2 / CE-6）**：
   - `StartPreVote`（绑定 `preVoteRound`）、`HandlePreVoteRequest`、`HandlePreVoteResponse`（赞成未来任期绝不触发通用升任期；拒绝回真实任期，仅 `PreCandidate` 匹配轮次时采纳高任期）；
   - `StartElection`（`PreCandidate → Candidate` 原子转移，按 `IsQuorum` 联合双多数判定，仅属对应选民集时自投）；
   - `HandleRequestVoteResponse` 显式区分 `votesResponded` 与 `votesGranted`，仅 `mvoteGranted = TRUE` 计入 `votesGranted`；
   - `CheckQuorumStepDown`（Ongaro 博士论文 §6.2）。
2. **统一持久化屏障、按分支水位与本地 WAL 封口先于持久 apply（B1 / R2 / 第三轮 B1 / CE-1 / CE-7 / CE-12）**：
   - 显式区分内存态（`currentTerm`/`votedFor`/`log`/`snapshot*`/`lastApplied`）与盘上已落盘态（`dTerm`/`dVotedFor`/`dLog`/`dSnap*`/`dLastApplied`），强制 `PersistHardState` 先于 `PersistLogAndSnapshot`；
   - `DurableSynced(i)` 拦截一切未落盘的对外 RPC 与应答（含重复 `AppendEntries` 穿透未完成写盘屏障 CE-1 及截断至 0 后的 `matchIdx = 0` 应答）；
   - `DurableSelfMatchIndex(i)` 直接取自真实持久态，截断时立即降水位，不残留旧高位（CE-7）；
   - `ApplyCommitted(i)` 独立受 `DurableSynced(i)` 约束，验证本地 WAL 封口严格先于持久 `lastApplied` 推进（CE-12）；`Restart(i)` 丢弃全部未落盘内存变更。
3. **旧应答过滤与 `leaderGen`（B2 / CE-2）**：
   - `BecomeLeader` 递增 `leaderGen`、重置 `nextIndex`/`matchIndex`/`readBatches` 并追加本任期 `NoopEntry`；
   - `HandleAppendEntriesResponse` / `HandleInstallSnapshotResponse` 严格校验 `state = Leader /\ mterm = currentTerm /\ mleaderGen = leaderGen`。
4. **ReadIndex 封批与线性一致读（B3 / CE-3）**：
   - `SealReadBatch` 在发心跳时原子封批并记录封批瞬间的全局最大提交点 `globalCommitAtSeal`；配置变更或退位立即作废挂起批次；不变量 `ReadIndexSafety` 校验所有已完成读满足 `readIndex >= globalCommitAtSeal`。
5. **两阶段联合共识（I4 / §3.6）**：
   - `ProposeJointConfig`（`C_old → C_old,new`）、`AppendNewConfig`（`C_old,new` 提交后自动追加 `C_new`）、`EffectiveConfig(i)` 追加即生效、`IsQuorum` 双多数派判定、被移除领导者提交 `C_new` 后立即退位、`CanStartElection` 允许未提交 `C_new` 前的被移除节点参选且不计自票。
6. **日志压缩、快照与持久 `lastApplied` 不回退（B4 / R4 / CE-4 / CE-9）**：
   - `TakeSnapshot`（仅覆盖 `<= lastApplied`）、`SendInstallSnapshot`、`HandleInstallSnapshotRequest`（拒绝 `lastIncludedIndex <= Max({snapshotIndex, commitIndex, lastApplied})` 的旧快照，保留匹配日志后缀并由 `EffectiveConfig` 重扫后缀重建最新配置）；
   - `Restart` 恢复 `lastApplied = dLastApplied` 并置 `commitIndex = Max({dSnapIdx, dLastApplied})`，严禁把未提交的本地 `dLog` 提前 apply。
7. **9 项形式化安全不变量**：
   - Raft 论文四大安全性质：`ElectionSafety`、`LogMatching`、`LeaderCompleteness`、`StateMachineSafety`；
   - ANO-Raft 扩展安全性质：`SnapshotConsistency`、`ReadIndexSafety`、`EffectiveConfigMatchesHistory`、`VotePersistenceSafety`、`PersistentApplySafety`。

### 模型边界与未覆盖项（如实声明）

- TLA+ 模型验证的是**协议逻辑层安全性质**；以下底层存储、账本格式与业务层反例不在抽象 TLA+ 模型中验证，分别归属后续第 4–7 项（`storage.ts`、`simulator.ts`、`mutations/`、Porcupine）：
  - **CE-5 / CE-8**（磁盘 2×2 双对元槽坏块、`EIO`、WAL 封口边界内外与盘控乱序回写）：归属第 4 项 `src/cluster/storage.ts` 与第 5 项模拟器；
  - **CE-10 / CE-11 / CE-13**（Gate `evidence.recorded`/`verify.finished`/`task.updated(done)` 双命令契约、`ownedFiles` 三方校验、`(dedupEpoch, opId)` 去重表与跨纪元切换）：归属账本状态机接入与后续集成测试；
  - **活性（Liveness）与跨地域延迟调参**：本目录仅检查安全不变量（`-deadlock`），故障恢复活性由第 5 项确定性模拟器（1,000,000 种子）与 S5 第二阶段虚拟机/三机实测验证。

## 3. 全状态空间穷举（BFS）实测结果

测试工具：`TLC2 Version 2026.12.31.144741`（`tlaplus/tlaplus` `v1.8.0`，`tla2tools.jar` SHA-256 `31fe0a81bb10c68f42b1a3fbfb9b3134122e866bfe6191869291b4d41a55191c`），便携版 OpenJDK `21.0.13.1`（置于临时目录，未装入系统），`-workers 2 -Xmx1536m`。

全部 **9 组配置均完整穷举至队列为空（`0 states left on queue`），9 项安全不变量全部 0 反例**：

| 套件 | 配置文件 | 节点与起始态 | 规模上限 | 生成状态数 | 不同状态数 | 完整图深度 | 耗时 | 反例 |
|---|---|---|---|---:|---:|---:|---:|---:|
| `dual_candidate` | `MC_bfs_dual_candidate.cfg` | 3 节点（`Init`） | `MaxTerm=2, MaxLogLen=1, MaxRestarts=1, MaxMsgs=12, MaxVoteMsgs=12, MaxPreVoters=2` | 1,732,038 | 225,502 | 36 | 1m 22s | 0 |
| `figure8` | `MC_bfs_figure8.cfg` | 3 节点（`SpecFigure8`） | `MaxTerm=5, MaxLogLen=2, MaxMsgs=10, MaxVoteMsgs=6, MaxPreVoters=1` | 192,641 | 41,416 | 32 | 05s | 0 |
| `election_persist` | `MC_bfs_election_persist.cfg` | 3 节点（`Init`） | `MaxTerm=3, MaxLogLen=2, MaxClientRequests=1, MaxRestarts=1, MaxStepDowns=1, MaxPreVoteRounds=2, MaxMsgs=10, MaxVoteMsgs=10, MaxPreVoters=3` | 3,833,116 | 444,803 | 36 | 1m 34s | 0 |
| `snapshot_read` | `MC_bfs_snapshot_read.cfg` | 3 节点（`Init`） | `MaxTerm=2, MaxLogLen=2, MaxClientRequests=1, MaxSnapshots=1, MaxRestarts=1, MaxReadBatches=1, MaxMsgs=11, MaxVoteMsgs=6, MaxPreVoters=2` | 2,203,772 | 233,567 | 39 | 56s | 0 |
| `joint_consensus` | `MC_bfs_joint_consensus.cfg` | 4 节点 `{s1,s2,s3}→{s2,s3,s4}`（`SpecReconfig`） | `MaxTerm=2, MaxLogLen=3, MaxConfigChanges=1, MaxMsgs=6` | 602,436 | 82,471 | 27 | 35s | 0 |
| `joint_snapshot` | `MC_bfs_joint_snapshot.cfg` | 4 节点 `{s1,s2,s3}→{s2,s3,s4}`（`SpecReconfig`） | `MaxTerm=2, MaxLogLen=2, MaxConfigChanges=1, MaxSnapshots=1, MaxMsgs=5` | 588,357 | 88,960 | 23 | 39s | 0 |
| `joint_election` | `MC_bfs_joint_election.cfg` | 4 节点 `{s1,s2,s3}→{s2,s3,s4}`（`SpecReconfig`） | `MaxTerm=3, MaxLogLen=2, MaxConfigChanges=1, MaxPreVoteRounds=1, MaxMsgs=7, MaxVoteMsgs=6, MaxPreVoters=1` | 2,495,610 | 279,791 | 26 | 3m 55s | 0 |
| `joint_dual_race` | `MC_bfs_joint_dual_race.cfg` | 4 节点 `{s1,s2,s3}→{s2,s3,s4}`（`SpecJointDualRace`） | `MaxTerm=3, MaxLogLen=3, MaxConfigChanges=1, MaxMsgs=13, MaxVoteMsgs=12, MaxPreVoters=2`（`JointRaceConstraint`） | 6,850,758 | 955,860 | 35 | 3m 25s | 0 |
| `five_nodes` | `MC_bfs_five_nodes.cfg` | 5 节点（`Init`） | `MaxTerm=2, MaxLogLen=2, MaxMsgs=16, MaxVoteMsgs=12, MaxPreVoters=1` | 442,166 | 41,374 | 39 | 18s | 0 |
| **合计** | **9 组全状态空间穷举** | 3 / 4 / 5 节点 | 见上表（无损对称归约，无有损 `VIEW`） | **18,940,894** | **2,393,744** | 23–39 | 12m 49s | **0** |

> 动作覆盖率核验：在 `-coverage 1` 下确认全部关键协议动作均被实际触发，包括 `PersistHardState`、`PersistLogAndSnapshot`、`ApplyCommitted`、`Restart`、`StartPreVote`、`StartElection`、`BecomeLeader`、`ClientRequest`、`ProposeJointConfig`、`AppendNewConfig`（11,266 次）、`AdvanceCommitIndex`、`SealReadBatch`、`CompleteReadBatch`（468 次）、`TakeSnapshot`（75,372 + 29,218 次）、`SendInstallSnapshot`、`HandleInstallSnapshotRequest`（8,640 + 2,964 次）以及拒票分支 `HandleRequestVoteResponse(mvoteGranted=FALSE)`（1,722 + 1,172 次）。

## 4. 故意植入错误（变异反例）验证结果

为证明模型与不变量确实具备抓错能力、不是“永不失败的空检查”，`run-tlc.mjs mutations` 在临时目录对 `AnoRaft.tla` 逐个注入以下 5 种经典协议缺陷，**5/5 均被 TLC 检出具名安全不变量违背**：

| 变异编号 | 故意植入的协议错误 | 使用配置 | TLC 抓出的违背不变量 | 触发时生成状态 | 不同状态 | 耗时 |
|---|---|---|---|---:|---:|---:|
| `M1_count_denied_vote` | R1/CE-6：`RequestVoteResponse` 不判断 `mvoteGranted = TRUE`，拒票也计入 `votesGranted` | `MC_bfs_dual_candidate.cfg` | `ElectionSafety` | 98,486 | 25,298 | 04s |
| `M2_commit_old_term` | Raft §5.4.2：`AdvanceCommitIndex` 去掉 `TermAt(i, idx) = currentTerm[i]`，按多数派数量直接提交旧任期日志 | `MC_bfs_figure8.cfg` | `LeaderCompleteness` | 329,654 | 73,227 | 11s |
| `M3_vote_before_persist` | B1/CE-1：`HandleRequestVoteRequest` 去掉 `DurableSynced(i)`，投票未落盘先回复 | `MC_bfs_dual_candidate.cfg` | `VotePersistenceSafety` | 1,561 | 506 | 01s |
| `M4_direct_reconfig_no_joint` | §3.6：`ProposeJointConfig` 跳过联合共识 `C_old,new`，直接切换到 `C_new` | `MC_bfs_joint_dual_race.cfg` | `LeaderCompleteness` | 1,069,732 | 190,952 | 29s |
| `M5_apply_before_wal_seal` | 第三轮 B1/CE-12：`ApplyCommitted` 去掉 `DurableSynced(i)`，WAL 未封口先持久推进 `lastApplied` | `MC_bfs_snapshot_read.cfg` | `PersistentApplySafety` | 28,362 | 5,203 | 01s |

## 5. 如何复现

- **GitHub Actions 独立工作流**：`.github/workflows/tla-check.yml`（独立于 `ci.yml` 与 `ci-ok`，改动 `docs/cluster/**` 或手动 `workflow_dispatch` 时自动在 `ubuntu-latest` 上跑完全部 SANY、5 项变异检出与 9 组 BFS 穷举）。
- **本机复现（使用临时目录便携版 JRE，不安装进系统）**：
  ```bash
  ANO_TLC_JAVA=/path/to/portable-jre/bin/java \
  ANO_TLC_JAR=/path/to/tla2tools.jar \
  ANO_TLC_WORKERS=2 \
  ANO_TLC_HEAP=1536m \
  node docs/cluster/run-tlc.mjs all
  ```
  也可分项执行：`node docs/cluster/run-tlc.mjs sany`、`node docs/cluster/run-tlc.mjs mutations`、`node docs/cluster/run-tlc.mjs bfs dual_candidate figure8`。
