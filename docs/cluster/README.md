# ANO-Raft TLA+ 形式化协议模型与 TLC 检查报告

本目录存放 ANO 1.0 自研 Raft 协议（[ADR-019](../adr/ADR-019-raft-consensus.md)）的 TLA+ 形式化规格、16 组 TLC 全状态空间穷举（BFS）配置、21 项危险前置状态可达性见证（`WitnessCE*`）、14 项定向负向变异反例检验及实测记录，覆盖 ADR-019 §9.1 全部 **13 类核心场景（CE-1～CE-13）** 与评审者提出的 `A → B → A` 跨代租约防复用约束。

## 1. 上游来源与许可证

- `AnoRaft.tla` 基于 Raft 作者 Diego Ongaro 公开的官方 TLA+ 规格改造：
  - 上游仓库：<https://github.com/ongardie/raft.tla>
  - 上游提交：`6ecbdbcf1bcde2910367cdfd67f31b0bae447ddd`
  - 版权声明：Copyright 2014 Diego Ongaro
  - 许可证：Creative Commons Attribution 4.0 International（CC BY 4.0，<https://creativecommons.org/licenses/by/4.0/>）
- 异步网络集合模型（`messages` 为只增集合，接收不删除消息，等价覆盖任意丢包、重复与乱序）遵循上游 `README.md` 推荐的 Jin Li PR #4 建模方式。

## 2. 模块清单与 ADR-019 映射（CE-1～CE-13 全闭环）

| 文件 | 作用 | 覆盖 ADR-019 场景 |
|---|---|---|
| `AnoRaft.tla` | ANO-Raft 协议核心形式化规格（10 项安全不变量，含独立读请求到达、开放/封批 ReadIndex 与 `lastApplied >= readIndex` 应用屏障、CE-1 `DurableAckSafety`、CE-12 本地 WAL 封口先于持久 apply、联合共识与快照后缀重建） | CE-1、CE-2、CE-3、CE-4、CE-6、CE-9、CE-12 |
| `MC_AnoRaft.tla` 与 13 组 `MC_bfs_*.cfg` | TLC 检验包装模块（保留全部 9 组基础 BFS 回归 + 新增 4 组聚焦 BFS 套件 + 9 项 `NotWitnessCE*` 可达性断言） | 同上 |
| `AnoRaftPersistR2.tla` + `MC_AnoRaftPersistR2.cfg` | B2 精化子模型：有限 `logBranchGen`/`persistedLogGen`、异步乱序持久化请求/回执队列、拆分 `ConflictTruncate`（含截断至 0 不追加）与 `AppendEntry`、`BecomeLeader` 安全自计票 | **CE-7**（R2 全部 3 类子场景） |
| `AnoStorage2x2.tla` + `MC_AnoStorage2x2.cfg` | 独立存储模型：三类权威元数据通用的 2×2 双对两步写协议与可证明恢复矩阵、WAL 两步封口边界内外区分、故障类 A（撕裂）vs 故障类 B（坏块/`EIO`） | **CE-5、CE-8**（R3 / B5 / B6） |
| `AnoGateDedup.tla` + `MC_AnoGateDedup.cfg` | 独立复制状态机模型：Gate 双命令契约（`evidence.recorded`/`verify.finished`/`task.updated(done)`、`verdict=done` 与三方 `ownedFiles`）、`(dedupEpoch, opId)` 跨快照/跨纪元持久去重表、以及 `A → B → A` 跨代租约防复用 | **CE-10、CE-11、CE-13** + 租约防复用 |
| `run-tlc.mjs` | 零依赖 Node 运行器（执行 SANY、16 组 BFS、21 项可达性见证与 14 项负向变异，导出每个变异/见证的实际违例不变量名与最短反例轨迹至 `ANO_TLC_ARTIFACTS`） | 全套自动回归与 CI Artifact |

### 保守过度近似与聚焦初始态说明（I3 / Minor 1，如实声明）

1. **`SendAppendEntries` 仅校验 `HardStatePersisted(i)`**：允许领导者在本地 WAL 落盘的同时并行向跟随者复制日志（与 Raft Figure 2 及 ADR-019 §3.2 一致）；与此同时，`DurableSelfMatchIndex(i)` 严格禁止领导者将未落盘的本地条目计入自身多数派，`ApplyCommitted(i)` 严格禁止在本地 WAL 封口前推进持久 `lastApplied`。
2. **`CheckQuorumStepDown` 的非确定性过度近似**：模型允许领导者在任意步骤非确定性退位，而不绑定具体心跳时钟窗口。真实时钟驱动的 CheckQuorum 所能产生的所有轨迹均是该非确定性模型的严格子集，因此对所有安全不变量严格保守。
3. **静默窗口（最小选举超时抑制）未在模型中限制**：模型允许跟随者在任意步骤响应 `PreVoteRequest`/`RequestVoteRequest`。静默窗口仅通过抑制投票来保护活性，省略该限制严格扩大了可达状态集合，对所有安全不变量严格保守。
4. **人工构造的聚焦初始态**：`MC_AnoRaft.tla` 中的 `InitReconfig`、`InitFigure8`、`InitJointDualRace`、`InitReadIndexCE3`、`InitFiveNodeCE2` 均为**人工构造的聚焦初始态**（均在初始步满足全部 10 项安全不变量，且分别对应协议经选举/复制后可达的合法中间态），用于在有限消息预算内穷举深层场景；与此同时，`dual_candidate`、`election_persist`、`snapshot_read`、`five_nodes` 4 组冷启动套件均严格从空初始态 `Init` 出发验证。
5. **未覆盖项**：本目录检查的是协议/存储/状态机形式化模型的安全性质（`-deadlock`）。TypeScript 工程实现、1,000,000 种子确定性模拟器与活性恢复、12 种代码级故障变异、Porcupine 第三方线性一致性核对、虚拟机强制断电与三机实测归属第 3–7 项及 S5 第二阶段。

## 3. 16 组全状态空间穷举（BFS）实测结果

测试工具：`TLC2 Version 2026.12.31.144741`（`tlaplus/tlaplus` `v1.8.0`，`tla2tools.jar` SHA-256 `31fe0a81bb10c68f42b1a3fbfb9b3134122e866bfe6191869291b4d41a55191c`），便携版 OpenJDK `21.0.13.1`（临时目录，未装入系统），`-workers 2 -Xmx1536m`。

全部 **16 组配置均穷举至队列为空（`0 states left on queue`），全部安全不变量 0 反例**：

| # | 套件 | 模块 / 起始态 | 规模上限 | 生成状态数 | 不同状态数 | 深度 | 耗时 | 反例 |
|---:|---|---|---|---:|---:|---:|---:|---:|
| 1 | `dual_candidate` | `AnoRaft` / `Init`（3 节点） | `MaxTerm=2, MaxLogLen=1, MaxRestarts=1, MaxMsgs=12, MaxVoteMsgs=12, MaxPreVoters=2` | 1,732,038 | 225,502 | 36 | 1m 22s | 0 |
| 2 | `figure8` | `AnoRaft` / `SpecFigure8`（3 节点） | `MaxTerm=5, MaxLogLen=2, MaxMsgs=10, MaxVoteMsgs=6, MaxPreVoters=1` | 192,641 | 41,416 | 32 | 05s | 0 |
| 3 | `election_persist` | `AnoRaft` / `Init`（3 节点） | `MaxTerm=3, MaxLogLen=2, MaxClientRequests=1, MaxRestarts=1, MaxStepDowns=1, MaxPreVoteRounds=2, MaxMsgs=10, MaxVoteMsgs=10, MaxPreVoters=3` | 3,833,116 | 444,803 | 36 | 1m 34s | 0 |
| 4 | `snapshot_read` | `AnoRaft` / `Init`（3 节点） | `MaxTerm=2, MaxLogLen=2, MaxClientRequests=1, MaxSnapshots=1, MaxRestarts=1, MaxReadBatches=1, MaxMsgs=11, MaxVoteMsgs=6, MaxPreVoters=2` | 6,195,584 | 627,085 | 40 | 2m 47s | 0 |
| 5 | `joint_consensus` | `AnoRaft` / `SpecReconfig`（4 节点） | `MaxTerm=2, MaxLogLen=3, MaxConfigChanges=1, MaxMsgs=6` | 602,436 | 82,471 | 27 | 35s | 0 |
| 6 | `joint_snapshot` | `AnoRaft` / `SpecReconfig`（4 节点） | `MaxTerm=2, MaxLogLen=2, MaxConfigChanges=1, MaxSnapshots=1, MaxMsgs=5` | 588,357 | 88,960 | 23 | 39s | 0 |
| 7 | `joint_snapshot_restart` | `AnoRaft` / `SpecReconfig`（4 节点） | `MaxTerm=2, MaxLogLen=2, MaxConfigChanges=1, MaxSnapshots=1, MaxRestarts=1, MaxMsgs=5` | 2,377,303 | 328,252 | 24 | 1m 16s | 0 |
| 8 | `joint_election` | `AnoRaft` / `SpecReconfig`（4 节点） | `MaxTerm=3, MaxLogLen=3, MaxConfigChanges=1, MaxMsgs=9, MaxVoteMsgs=8, MaxPreVoters=1`（`JointElectionConstraint`） | 135,604 | 23,104 | 26 | 05s | 0 |
| 9 | `joint_dual_race` | `AnoRaft` / `SpecJointDualRace`（4 节点） | `MaxTerm=3, MaxLogLen=3, MaxConfigChanges=1, MaxMsgs=13, MaxVoteMsgs=12, MaxPreVoters=2`（`JointRaceConstraint`） | 6,850,758 | 955,860 | 35 | 3m 25s | 0 |
| 10 | `five_nodes` | `AnoRaft` / `Init`（5 节点） | `MaxTerm=2, MaxLogLen=2, MaxMsgs=16, MaxVoteMsgs=12, MaxPreVoters=1` | 442,166 | 41,374 | 39 | 18s | 0 |
| 11 | `five_nodes_ce2` | `AnoRaft` / `SpecFiveNodeCE2`（5 节点） | `MaxTerm=3, MaxLogLen=2, MaxMsgs=15, MaxVoteMsgs=12, MaxPreVoters=1` | 2,113,579 | 310,675 | 32 | 1m 03s | 0 |
| 12 | `readindex_ce3` | `AnoRaft` / `SpecReadIndexCE3`（3 节点） | `MaxTerm=2, MaxLogLen=2, MaxClientRequests=1, MaxReadBatches=2, MaxMsgs=6` | 379,993 | 56,400 | 24 | 12s | 0 |
| 13 | `readindex_config_ce3` | `AnoRaft` / `SpecReadIndexCE3`（4 节点） | `MaxTerm=2, MaxLogLen=2, MaxConfigChanges=1, MaxReadBatches=2, MaxMsgs=6` | 3,676,533 | 436,674 | 26 | 2m 13s | 0 |
| 14 | `persist_r2` | `AnoRaftPersistR2` / `Init` | `MaxLogLen=3, MaxBranchGen=2, MaxTerm=2` | 197,807 | 71,988 | 17 | 01s | 0 |
| 15 | `storage_2x2` | `AnoStorage2x2` / `Init` | `MaxGen=3, MaxWalLen=2, MaxFaults=1` | 63 | 63 | 9 | 00s | 0 |
| 16 | `gate_dedup` | `AnoGateDedup` / `Init` | `OpIds={"op1"}, LeaseIds={"L1","L2"}, OwnedSets={"filesA","filesB"}, MaxEpoch=2, MaxSteps=5` | 3,426,704 | 2,123,544 | 6 | 11s | 0 |
| **合计** | **16 组全状态空间穷举** | 4 个独立 TLA+ 规范 | 无损对称归约，无有损 `VIEW` | **32,744,682** | **5,858,171** | 6–40 | 15m 46s | **0** |

## 4. 21 项可达性见证（`WitnessCE*`，B3 反证消除上限屏蔽）

为证明各套规模上限不会把危险前置状态屏蔽掉，`run-tlc.mjs witnesses` 在对应 BFS 配置上追加 `INVARIANT NotWitnessCE*`，**21/21 全部由 TLC 产出实际可达反例轨迹**（证明危险前置状态确实到达，且到达后上表 16 组 BFS 依然 0 安全违背）：

| 见证编号 | 对应配置 | 证明可达的危险前置场景 | 触发状态数 | 耗时 |
|---|---|---|---:|---:|
| `W_CE1_unpersisted_ae` | `MC_bfs_election_persist.cfg` | CE-1：跟随者有未落盘日志且匹配 AE 在网 | 197,460 | 05s |
| `W_CE2_five_node_old_ae` | `MC_bfs_five_nodes_ce2.cfg` | CE-2：5 节点第 3 任期领导者与旧任期延迟 AE 应答共存 | 519,868 | 15s |
| `W_CE3_two_read_rounds` | `MC_bfs_readindex_ce3.cfg` | CE-3：跨 ≥2 轮 ReadIndex 完成两个不同读请求 | 1,650 | 00s |
| `W_CE3_config_and_read` | `MC_bfs_readindex_config_ce3.cfg` | CE-3：配置变更竞争后 ReadIndex 仍安全完成 | 8,305 | 01s |
| `W_CE4_retained_suffix_cfg` | `MC_bfs_joint_snapshot_restart.cfg` | CE-4：安装快照保留后缀中含更新配置条目（含重启） | 61 | 00s |
| `W_CE6_denied_vote` | `MC_bfs_dual_candidate.cfg` | CE-6：候选人收到同任期正式拒绝票 `mvoteGranted=FALSE` | 11,596 | 01s |
| `W_CE9_restart_old_snap` | `MC_bfs_snapshot_read.cfg` | CE-9：节点重启后 `lastApplied > snapshotIndex` 且旧快照请求到达 | 836,914 | 23s |
| `W_CE12_commit_before_wal` | `MC_bfs_snapshot_read.cfg` | CE-12：跟随者本地 WAL 封口前内存 `commitIndex > lastApplied` | 36,751 | 02s |
| `W_Joint_term3_leader` | `MC_bfs_joint_election.cfg` | 联合共识：`C_old,new` 追加后成功选出第 3 任期领导者 | 15,655 | 01s |
| `W_CE7_delayed_stale_ack` | `MC_AnoRaftPersistR2.cfg` | CE-7：截断后旧分支异步持久化回执延迟到达并被忽略 | 31 | 00s |
| `W_CE7_truncate_zero` | `MC_AnoRaftPersistR2.cfg` | CE-7：截断至 0（不追加）阻塞回复直至新分支落盘 | 163 | 00s |
| `W_CE7_leader_after_trunc` | `MC_AnoRaftPersistR2.cfg` | CE-7：冲突截断后当选新主并正确初始化 `selfMatchIndex` | 32 | 00s |
| `W_CE5_unsealed_tail` | `MC_AnoStorage2x2.cfg` | CE-5：WAL 封口边界外未封口撕裂尾部安全忽略并恢复 | 13 | 00s |
| `W_CE5_midlog_halted` | `MC_AnoStorage2x2.cfg` | CE-5：WAL 封口边界内中段损坏强制停机 | 61 | 00s |
| `W_CE8_step1_torn` | `MC_AnoStorage2x2.cfg` | CE-8：2×2 元槽 Step 1 撕裂确证未确认后安全恢复 `gPrev` | 20 | 00s |
| `W_CE8_step2_rollforward` | `MC_AnoStorage2x2.cfg` | CE-8：2×2 元槽 Step 2 撕裂/中断安全前推 `gNext` | 32 | 00s |
| `W_CE8_postack_x0_halted` | `MC_AnoStorage2x2.cfg` | CE-8：确认后 `X0` 单槽介质损坏强制停机绝不回退 | 57 | 00s |
| `W_CE10_first_evidence` | `MC_AnoGateDedup.cfg` | CE-10：首次记录证据无循环依赖 + `verify.finished(evidenceId=Nil)` | 46 | 00s |
| `W_CE11_rejected_and_fenced` | `MC_AnoGateDedup.cfg` | CE-11：拒绝结果跨快照保持 + 旧纪元请求 fail-closed 拦截 | 1,374,513 | 03s |
| `W_CE13_ok_but_blocked` | `MC_AnoGateDedup.cfg` | CE-13：`evidence.ok=TRUE` 但 `verdict="blocked"` 确定性拒绝完成 | 201 | 00s |
| `W_Lease_ABA_rejected` | `MC_AnoGateDedup.cfg` | 租约跨多次轮换尝试复用历史 `leaseId`（`A → B → A`）被拒绝 | 17,572 | 00s |

## 5. 14 项定向负向变异反例验证（I4，14/14 全部检出并保存轨迹）

| 变异编号 | 植入缺陷 | 目标规范与配置 | TLC 检出的违背不变量 | 生成状态 | 耗时 |
|---|---|---|---|---:|---:|
| `M1_count_denied_vote` | R1/CE-6：`RequestVoteResponse` 拒票也计入 `votesGranted` | `AnoRaft` / `dual_candidate` | `ElectionSafety` | 97,550 | 03s |
| `M2_commit_old_term` | Raft §5.4.2：旧任期日志仅凭多数派数量直接提交（Figure 8） | `AnoRaft` / `figure8` | `LeaderCompleteness` | 297,940 | 07s |
| `M3_vote_before_persist` | B1：投票未落盘先回复 `RequestVoteResponse` | `AnoRaft` / `dual_candidate` | `VotePersistenceSafety` | 2,003 | 00s |
| `M4_direct_reconfig_no_joint` | §3.6：跳过 `C_old,new` 直接切换至 `C_new` | `AnoRaft` / `joint_dual_race` | `LeaderCompleteness` | 1,096,699 | 33s |
| `M5_apply_before_wal_seal` | 第三轮 B1/CE-12：WAL 未封口先持久推进 `lastApplied` | `AnoRaft` / `snapshot_read` | `PersistentApplySafety` | 48,968 | 02s |
| `M6_read_before_apply` | B1/CE-3：`CompleteReadBatch` 不等 `lastApplied >= b.readIndex` | `AnoRaft` / `readindex_ce3` | `ReadIndexSafety` | 1,018 | 00s |
| `M7_late_read_rides_old_batch` | B1/CE-3：后到读请求搭车进入已封批的旧 ReadIndex 批次 | `AnoRaft` / `readindex_ce3` | `ReadIndexSafety` | 83,296 | 03s |
| `M8_r2_max_watermark_after_truncate` | B2/CE-7：截断换分支后对 `persistedLogIndex` 误用单调 `Max` | `AnoRaftPersistR2` | `NoStaleWatermarkPollution` | 196 | 00s |
| `M9_r2_skip_gen_at_zero` | B2/CE-7：截断至 0（`reqLogIdx=0`）时绕过 `persistedLogGen` 检查 | `AnoRaftPersistR2` | `NoPrematureReplyAfterTruncateZero` | 30 | 00s |
| `M10_storage_rollback_on_corrupt` | I2/CE-8：确认后 `X0` 介质损坏时误回退旧对 `gPrev` | `AnoStorage2x2` | `NoAcknowledgedRollback` | 57 | 00s |
| `M11_gate_allow_blocked_verdict` | I2/CE-13：仅查 `evidence.ok=TRUE` 不强制 `verdict="done"` | `AnoGateDedup` | `NoDoneWithoutDoneVerdictAndOwnedFiles` | 207 | 00s |
| `M12_dedup_evict_rejected_across_epoch` | I2/CE-11：纪元切换后放行旧纪元请求重新执行 | `AnoGateDedup` | `NoRejectedOutcomeFlip` | 8,233 | 00s |
| `M13_ce1_duplicate_ae_bypass` | I4/CE-1：重复 `AppendEntries` 绕过 `DurableSynced(i)` 提前应答 | `AnoRaft` / `election_persist` | `DurableAckSafety` | 269,239 | 06s |
| `M14_ce4_snapshot_drops_suffix_config` | I4/CE-4：`InstallSnapshot` 丢弃含更新配置条目的保留后缀 | `AnoRaft` / `joint_snapshot_restart` | `SnapshotConsistency` | 931,319 | 26s |

## 6. 复现与 CI 产物

- **GitHub Actions 独立工作流**：`.github/workflows/tla-check.yml`（独立于 `ci.yml` / `ci-ok`，全部 `uses:` 已锁定完整 40 位 commit SHA 并附版本注释；每次运行均将 21 项可达性见证与 14 项负向变异的最短反例轨迹与 `summary.json` 上传为 `tla-counterexample-traces` artifact）。
- **本机复现（临时目录便携版 JRE，不装入系统）**：
  ```bash
  ANO_TLC_JAVA=/path/to/portable-jre/bin/java \
  ANO_TLC_JAR=/path/to/tla2tools.jar \
  ANO_TLC_WORKERS=2 \
  ANO_TLC_HEAP=1536m \
  ANO_TLC_ARTIFACTS=/tmp/tla-artifacts \
  node docs/cluster/run-tlc.mjs all
  ```
  也可按子命令执行：`sany`、`bfs [names...]`、`witnesses [ids...]`、`mutations [ids...]`。
