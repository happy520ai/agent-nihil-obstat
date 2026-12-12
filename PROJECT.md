# Agent Nihil Obstat — 项目仪表盘

> ⚠️ 本文件由 pm-mcp 自动生成（勿手改）。状态账本写入后自动刷新；手动刷新用 regenerate_dashboard。
> 生成时间: 2026-12-12T04:23:01.720Z
> 以追加式账本、代码图、历史检索和机器证据实现任务与发布裁决的 TypeScript 工具。

## 🗺️ 路线图

```mermaid
flowchart LR
  M1["M1 P0 准备与技术验证"]:::done
  M2["M2 P1 融合竖切"]:::done
  M3["M3 P2 账本与门禁完整化"]:::done
  M4["M4 P3–P7 本地 alpha 全量交付"]:::done
  M5["M5 M5 ZCode 接入与本地可用性闭环"]:::done
  M6["M6 Connect 一键接入与渐进接管"]:::done
  M7["M7 ANO 主导迁移与可验证 cutover"]:::done
  M8["M8 M8 AnchorProbe 版本化记忆与证据消费（P0-P4）"]:::done
  M1 --> M2
  M2 --> M3
  M3 --> M4
  M4 --> M5
  M5 --> M6
  M6 --> M7
  M7 --> M8
  classDef done fill:#9ca3af,stroke:#6b7280
  classDef active fill:#86efac,stroke:#16a34a
  classDef planned fill:#e5e7eb,stroke:#9ca3af
  classDef paused fill:#fde68a,stroke:#d97706
```

✅ [██████████] 100% M1 P0 准备与技术验证（5/5）
✅ [██████████] 100% M2 P1 融合竖切（6/6）
✅ [██████████] 100% M3 P2 账本与门禁完整化（3/3）
✅ [██████████] 100% M4 P3–P7 本地 alpha 全量交付（7/7）
✅ [██████████] 100% M5 M5 ZCode 接入与本地可用性闭环（7/7）
✅ [██████████] 100% M6 Connect 一键接入与渐进接管（4/4）
✅ [██████████] 100% M7 ANO 主导迁移与可验证 cutover（4/4）
✅ [██████████] 100% M8 M8 AnchorProbe 版本化记忆与证据消费（P0-P4）（24/24）
✅ [██████████] 100% M9 M9 PM 多会话 DAG 调度与断点恢复（3/3）
✅ [██████████] 100% M10 M10 项目级强制接管与 ANO 默认主写（14/14）
✅ [██████████] 100% M11 M11 多客户端自适应接入与快速验收（12/12）
✅ [██████████] 100% M12 M12 全 Coding 工具适配与分层接入（12/12）
✅ [██████████] 100% M13 M13 真实项目扫描根与接管可用性修复（8/8）
✅ [██████████] 100% M14 M14 结构智能、风险驱动验收与增量性能（12/12）
✅ [██████████] 100% M15 M15 分布式异步探针检索与只读副本集群（10/10）
✅ [██████████] 100% M16 M16 真实 TCP、多主安全协议与本地高可用验证（10/10）
✅ [██████████] 100% M17 M17 协议异常分支覆盖与可测试性恢复（7/7）
✅ [██████████] 100% M18 M18 最终质量收口与稳定版本验收（11/11）
✅ [██████████] 100% M19 M19 钩子强制与 ZCode 实测（8/8）
✅ [██████████] 100% M20 M20 收工自动记忆与跨会话连续性（3/3）
✅ [██████████] 100% M21 M21 个人模式与 setup 快速接入（3/3）
✅ [██████████] 100% M22 M22 真实项目闭环与最终产品收口（4/4）
✅ [██████████] 100% M23 M23 Python 语言包（pytest 证据 + L0/L1 结构）（12/12）
✅ [██████████] 100% M24 M24 ANO 实时任务全维度看板（4/4）
✅ [██████████] 100% M25 M25 ZCode UI Plugin 与跨宿主 UI surface 适配（1/1）
✅ [██████████] 100% M26 M26 插件操作实时性能监控与逐次日志（1/1）
✅ [██████████] 100% M27 M27 无上限并发与轮次调度（1/1）
✅ [██████████] 100% M28 M28 证据记忆、上下文编译与版本化 DAG 计划（3/3）
✅ [██████████] 100% M29 M29 受限宿主执行与并发收益评测（2/2）
✅ [██████████] 100% M30 M30 Dashboard 可观测性与 Python 生产加固（4/4）
▶ [███████░░░] 73% M31 全面问题改进与质量升级（8/11）
✅ [██████████] 100% M32 能力资产治理与只读运行时试点（13/13）

## 🎯 当前焦点
- 🚫 T-207 发布并安装 ANO 看板插件 0.2.4（步骤 4/4） → 下一步: 管理员重启 ZCode；核对设置页版本 0.2.4，并在含 fetch( / new EventSource( 任务标题的工作区打开观测台验证，再登记实测证据。
- 🚫 T-229 M31：跨平台 CI、锁并发故障注入与长期稳定性验证（步骤 4/5） → 下一步: 管理员执行 HTTPS_PROXY=http://127.0.0.1:7897 gh auth refresh -h github.com -s workflow（或使用有 workflow 权限凭据）推送 feat/m28-m29-orchestration，待 GitHub Actions 六腿 CI 实测通过后关闭 T-229。
- 🔄 T-231 M31：汇总验收证据与关闭可完成改进项（步骤 5/5） → 下一步: 管理员完成 T-207（重启 ZCode 核对 0.2.4 与含 fetch(/EventSource( 工作区 UI）并执行 gh auth refresh -s workflow + git push 跑通 T-229 远端 6 腿 CI 后，刷新矩阵并关闭 T-207、T-229、T-231 与 M31。

## 🩺 健康摘要
| 账本 | 状态 |
|---|---|
| 漂移（防幻觉） | ⚠️ 2 项（功能入口文件或 done 任务关联文件缺失） |
| 债务（反挤出） | ✅ 无未清债务 |
| churn（变更率） | ⚠️ 热点 src/surface/service.ts(34), src/surface/cli.ts(31), docs/usage.md(21) |
| 安全 | ✅ 无未处理发现 |
| 调试知识 | 33 条记录 |
| 测试背书 | 69/69 个功能带测试 |
| 语义治理 | 16 模块 / 0 接口 / 0 仓库 |
| 质量矩阵 | ✅ 2026-12-12 03:07（命令 8/8；证据 tests_observed） |
| 标准化验收 | ⚠️ 尚无正式评价报告 |
| 自动编排 | — disabled（已暂停：M31 本轮 DAG dry-run 已将 T-197/T-207/T-229/T-231 全部判为 blocked，当前无可执行项；暂停定时空转，保留 M31 目标与 m31-plan.json，外部证据/授权到齐后再启用。）· 并发 1 · 轮次 35/500 |

## 🧭 模块与语言治理
- core [library] typescript · owner ZCode · roots src/core
- ledger [library] typescript · owner ZCode · roots src/ledger
- structure [library] typescript · owner ZCode · roots src/structure
- memory [library] typescript · owner ZCode · roots src/memory
- gate [library] typescript · owner ZCode · roots src/gate
- audit [library] typescript · owner ZCode · roots src/audit
- readiness [library] typescript · owner ZCode · roots src/readiness
- surface [application] typescript · owner ZCode · roots src/surface,src/hooks
- connect [library] typescript · owner ZCode · roots src/connect
- clients [library] typescript · owner ZCode · roots src/clients
- context [library] typescript · owner ZCode · roots src/context
- orchestration [library] typescript · owner ZCode · roots src/orchestration
- 策略: ownership=true · declared-deps=true · public-interfaces=true · unresolved=true · source-coverage≥80% · semantic≥heuristic · regex-fallback=allowed · quality=test,build
- 实时语义结果：pm://architecture / audit_governance；跨仓：pm://portfolio。

## 📋 任务
- 总览: done 241 · blocked 2 · in_progress 1
- [in_progress] T-231 M31：汇总验收证据与关闭可完成改进项 (chore, M31)

## 🧩 功能清单
### surface
- ✅ F-001 七工具 Surface 契约 — 只声明 seven 个意图工具的严格输入 schema 与人工命令边界；业务 handler 尚未完成。
- ✅ F-008 ZCode 工作区接入与 ANO 接管 — 工作区级 ANO MCP 注册、真实 stdio 验证、持久化 note、显式合成历史 recall、真实制品 release 裁决和 Node 22/24 安
- ✅ F-012 AnchorProbe 只读 Surface 与快照稳定性 — AnchorProbe P0 只读入口：显式规范 root/项目 scope/request_id 绑定；ledger 提交摘要、graph revision/
- ✅ F-040 个人模式与 setup 快速接入 — personal/full 配置、核心帮助与 doctor 可见性、非TTY零写/TTY逐步确认 setup、七工具精简描述。
- ✅ F-043 brief CLI --json 兼容性 — brief 显式接受 --json，保持默认 JSON 输出契约、未知标志拒绝及上下文预算校验，并在帮助中展示。
- ✅ F-046 Snapshot-bound authoritative source paging — Lossless cursor paging for ANO ledger events, PM task records, and allowlisted p
### ledger
- ✅ F-002 追加式 segment 账本 — 追加式 segment 账本：单链哈希、批次校验和、CRLF 容错、幂等视图与可重建 SQLite 缓存。
- ✅ F-011 PM 到 ANO 主导迁移 — 只读 .pm/ 的 plan/apply/status/reconcile 迁移：plan 零写并给出任务映射与来源摘要；apply 绑定 expected_s
### structure
- ✅ F-003 TS/JS 代码图与三态边 — TS/JS L0/L1 图：导出表与 symbol_kind、三档重导出、三态边、barrel、freshness 与降级保留。
- ✅ F-042 Python L0/L1 结构（M23，supported-fixture-only） — ADR-014 M23b：Python L1、导入三态与多语言分派；仅 fixture-only，ENABLE_PYTHON_STRUCTURE=false，不
### gate
- ✅ F-004 任务验证与机器裁决 — 机器证据与任务裁决：真实 argv 执行、T1 覆盖门禁、幂等重试、图/源码漂移拒绝。
- ✅ F-041 pytest 证据适配器（M23，fixture-only） — ADR-014 M23a：EvidenceAdapter、Node 字节级 parity、pytest 绝对解释器与 ANO 独占 JUnit XML；真实五场
### memory
- ✅ F-005 Memory 合成 adapter 与检索 — 纯合成会话 provider adapter（发现/解析/cursor/marker/隔离）、参数化 recall、中文与标识符检索、Anchor 三级重定位、
- ✅ F-016 AP-01 brief 锚点符号表接线与 stale 降级语义 — brief 通过 graph.snapshot().symbols 与 freshness.status 构造 anchor source；非 fresh 符号
- ✅ F-017 AnchorProbe P0 只读探针与锚点符号接线 — M8 P0 阶段 AnchorProbe 集成（T-038~T-041 四包合并验收）：AP-01 brief 符号表接线与 stale 降级语义（servic
- ✅ F-020 context 结构化回答校验与 Gate 隔离 (AP-12) — AP-12：context_id+draft 的确定性校验器。严格 Schema/枚举/大小、引用唯一且属于冻结集合、项目/根/版本/过期绑定、重采样快照比对、
- ✅ F-021 AP-11 服务端冻结 Probe manifest 与生命周期 — ProbeManifestStore：将已验收 AnchorProbe 运行冻结为 .ano/memory/probes/<context_id>.json（r
- ✅ F-023 ProbeStore 接口与 SQLite 同语义基线（AP-20） — ProbeStore 接口（candidates/adjacency/evidence/status/provenance/snapshotIdentity）+
- ✅ F-024 BitChain 实验 ProbeStore 与可重建物理格式（AP-22） — BitChainProbeStore 严格实现 ProbeStore，由已提交 ViewReplayEntry 投影重放重建；不可变记录与可变索引分离，损坏 f
- ✅ F-025 规则型关系候选分类器与校准（AP-21） — 有界粗筛 + 规则分类 + 可替换模型层；只产出提案，ledger_precondition 恒 not_checked，不写账本、不自动提交。
- ✅ F-038 分布式探针资源治理（并发上限/提前冻结/取消传播/资源水位） — T-157~T-160：进程级/单节点在途上限与有界队列；COMMITTED/QUORUM 达标提前冻结且迟到结果隔离；IPC/TCP requestId 取消
- ✅ F-051 分布式探针读路径优化（缓存 + 索引下推 + 等价摘要算法） — 在不改变 evidence_digest 覆盖范围（固定 1024 全覆盖）与副本传输载荷（逐字节相同）的前提下消除读路径的重复计算：摘要排序键改为先排序后相邻
- ✅ F-052 副本传输与合并路径性能（O(n^2) 拷贝 + 重复序列化 + 冗余分配） — 修副本传输与合并路径的平方级拷贝与重复工作：replica-transport 的 #onStdout 每块 Buffer.concat 一次导致 O(n^2)
- ✅ F-053 协调者侧重复解码与摘要记忆化 — 父进程对同一副本重复查询时反复解码同一段 2.4MB JSON、反复对同一候选集算摘要。replica-transport 按载荷字节记忆化解码：用父进程自生成
### audit
- ✅ F-006 本地审计与版本化验收基线 — drift/security/license/governance/deps 本地只读审计（Finding 仅指纹）、联网显式 confirm、持久化 open
### readiness
- ✅ F-007 Readiness 证据分级与发布裁决 — profile defined/validated、machine/attested/declaration/missing 分级、文件证据过期与制品哈希绑定、
### Connect
- ✅ F-009 Connect 本地 PM-mcp 只读接入 — 一键预检与接入本地 PM-mcp：业务状态与 Gate 验收独立、原始资料版本归档、故障恢复、幂等对账、历史检索和退出导出；CLI/MCP/本机授权向导共用引擎
### connect
- ✅ F-010 Connect 前台只读持续刷新 — 显式启动的前台 Connect watch：按周期预检来源摘要，变化时追加不可变快照版本，未变化时跳过提交；支持 AbortSignal/终止信号、边界频率、串
- ✅ F-029 项目级强制接管与可恢复退出 — 显式授权绑定单一项目根，六阶段事务（备份/迁移/对账/核验/受管段/切换）+ 三态状态机 + 校验备份回退；策略/事务日志带完整性哈希链，受管段拒绝活跃 HTM
### 未分组
- ✅ F-013 AnchorProbe strict context contract — Strict Zod request/response contract and distributable JSON Schema for the read-
- ✅ F-039 机械会话摘要与跨会话连续 brief — hook 自动写元数据摘要，brief 浮出最近会话和可解除检查，session-start 使用有界紧凑投影；三会话 Gate 闭环验证。
- ✅ F-057 M28 契约生产接入（计划绑定 + 任务上下文包 + 证据候选只读审查） — plan-contract 在 roundPlan/workflow-round 中与 PM plan/任务逐项绑定（节点 id、depends_on、owne
### memory/anchorprobe
- ✅ F-014 AnchorProbe 只读 Probe 核心 — 只读候选路由、版本/生效区间/来源资格/锚点健康过滤、有类型边有界遍历、稳定冻结证据与预算/缺口/冲突/completeness 报告；显式依赖注入，不写账本、
- ○ F-061 AnchorProbe 只读 Probe 核心 — M31 误新增的 F-014 重复登记；权威功能为 F-014，入口与测试已通过 update_feature 原位补齐。保留本记录用于审计，不作为新增能力。
### orchestration
- ✅ F-015 PM 多会话 DAG 调度与断点恢复 — 机器可读 M8 任务依赖、原子本地租约、现有会话接管、验收后放行、互斥集成与 ZCode 主控适配协议。宿主会话由主控创建，不把 dry-run 当作后台执行。
- ✅ F-050 接管后 DAG 激活决策 — 只读判断当前已接管项目是否适合启动既有 PM DAG：严格 activate/hold 输出、机器硬门禁、目标/计划/源码/授权绑定与失效、可选不可信模型适配器
- ✅ F-055 DAG 无上限并发与轮次预算 — ANO DAG 支持 maxConcurrency=null 的无并发上限和 PM max_rounds=null 的无限轮次；保留有限成本预算、人工准入、依赖
- ✅ F-056 M29 本地编排规模评测器（确定性模拟 + observed-host 边界校验） — 固定代表性任务集与预算下，对比 N=1/2/4/resource_cap 的确定性虚拟时钟评测；输出验收产出、关键路径、单位成本、冲突/返工/恢复/权限指标与分
- ✅ F-059 M29 Fail-Closed 宿主执行器与资源策略 — 只有经过受信宿主证据验证的公开 API 能力才允许注入执行 adapter；无能力时默认拒绝。包含资源预算、有限队列、幂等派发、租约 fencing、超时/崩溃
### surface-memory
- ✅ F-018 版本化记忆 Surface 写入与事实读取（note revise/relate + fact/probe） — AP-09：Surface note 显式修订（memory.revised）与有类型关联（memory.related），及 ADR-005 §9 版本化事实
### ledger/memory
- ✅ F-019 AP-10 P1 持久协议验收门禁（并发重放/恢复/回退与原账本哈希不变） — P1 全量集成验收：真实磁盘账本路径上的并发会话重放与竞争（败者零写入、跨会话幂等）、ADR-005 §11 备份清单校验/兼容版本边界/分支保留禁删事件回退演
### anchorprobe-p2
- ✅ F-022 AnchorProbe P2 公开接口整合（brief memory_context / recall probe / verify context / note revise/relate） — 在七工具内接入 P2 分支：brief 可选冻结派生 probe manifest；recall mode=probe 只读探针；verify scope=co
### scripts
- ✅ F-026 AnchorProbe 同语义消融与性能成本基准（AP-23） — 基准三件套：固定种子可复现运行器、smoke 门禁测试、真实数字报告；同语义对照三后端，报告检索/质量/端到端/成本，未达项如实标注。
### m8-orchestration
- ✅ F-027 M8 调度 DAG 与原子租约 — 机器可读派生 DAG（依赖环检测/all_done 门禁/互斥组/七动作调度）+ 单进程文件锁租约（lease fencing/attempt 计数/2 次自动
- ✅ F-028 M8 主控适配 CLI 与状态命令 — 单轮调度 dry-run 入口（确定性动作计划）+ 宿主主控命令（adopt/verify/gate：pm-mcp 同源指纹核验+集成任务报告耦合门禁）+ 13
### clients
- ✅ F-030 多客户端自适应接入与能力分层降级（M11） — ADR-007 多客户端契约：八客户端注册表与九层能力分层、只读探测/rip 真实 stdio 验证、授权配置备份/原子安装/恢复、CLI doctor cli
- ✅ F-031 M12 全 24 工具客户端目录与分层接入 — 21 ADR-008 工具 + 3 M11 既有客户端的统一 doctor/能力计划/授权接入；五列独立报告、证据分层（实测/推断分列）、D1/D2/D3 库级
### scan
- ✅ F-032 F-032 项目根/源码扫描根/PM 根分离与健壮扫描（M13 / ADR-009） — 三根分离（gitRoot/pmRoot/sourceRoots）与 existingProjectRoot 嵌套包发现；只读复用 .pm/project.jso
### structure-intelligence
- ✅ F-033 结构智能：文件级探查证据/批量分析/CJS IIFE 提取/风险驱动验收（M14 / ADR-010） — ADR-010 结构智能闭环：文件级 outline/impact 查询写 structure.queried 事件、exploredFiles 由当前 rev
### distributed-probe
- ✅ F-034 分布式异步探针检索与只读副本集群（M15 / ADR-011） — 单主写入 + ≥2 独立本地只读子进程副本；LOCAL/AS_OF/COMMITTED/QUORUM 四模式与 fail-closed 一致性判定；异步 sca
### multi-writer-ha
- ✅ F-035 多主安全协议与本地高可用验证（M16 / ADR-012） — 协议优先多主 HA：quorum=floor(N/2)+1 且 2-2 永不提交；真实 node:net/tls 传输 + HMAC challenge-res
### coverage-recovery
- ✅ F-036 协议覆盖率恢复（M17） — 六关键协议模块异常分支全覆盖恢复：全仓 src 行 95.64/分支 84.59/函数 95.36 三项超目标（95.37/83.54/95.20）；repli
### final-quality
- ✅ F-037 最终质量收口与停止扩展维护模式（M18） — 四纯模块与枚举安全分支闭合、全仓覆盖 97.88/88.59/97.67（严格166/166清单、无exclude/ignore、零skip）、代表性变异6/6
### surface/dashboard
- ✅ F-044 ANO 实时任务全维度看板 — 只读查看 PM 任务当前状态、今日活动以及年/月/ISO周/日/小时趋势；通过本机 loopback JSON/SSE 服务和响应式页面筛选任务状态、类型、优先
### MCP surface
- ✅ F-045 MCP brief 紧凑输出 — 为 ANO MCP brief 增加向后兼容的 compact=true 选项与 compact_budget，复用已有紧凑投影，降低 MCP 响应体积且不冻结
### surface/ui-plugin
- ✅ F-047 ZCode UI Plugin 与跨宿主 UI surface 适配（M25） — resource-only ZCode dashboard 插件与 MCP Apps 页面；24 client 正交 UI surface 判定与 fallba
- ✅ F-048 插件操作实时监控与逐次性能日志（M26） — dashboard 每次资源读取的服务端/宿主桥接耗时、字节数、任务数、状态与错误日志；支持自动刷新、暂停、100条有界会话日志和本地导出；不冒充宿主完整 AP
- ✅ F-058 Dashboard 持久化操作遥测与健康降级（M30） — 在现有只读、本机 Dashboard 操作监控上增加 .ano 有界脱敏 v2 JSONL 持久化、重启恢复和健康降级；保留 v1 客户端兼容，不写 .pm。
### dashboard
- ✅ F-049 MCP App 看板资源的数据隔离与安全渲染 — 每次读取只读工作区当前快照；MCP Apps 依赖限制只审查客户端脚本，避免任务文本误触发；所有项目文本在进入 HTML 前转义。
- ○ F-062 MCP App 看板资源的数据隔离与安全渲染 — M31 误新增的 F-049 重复登记；权威功能为 F-049，入口与测试已通过 update_feature 原位补齐。保留本记录用于审计，不作为新增能力。
### ledger/source-read
- ✅ F-054 大账本锁外原文分页与快速范围匹配 — 对已验证账本快照进行无视图锁原文分页；分页范围筛选复用 task/path lookup set 与 segment manifest，保留快照游标、字节复核及
### audit/security
- ✅ F-060 安全扫描器进程调用边界精准匹配（M31） — danger/shell-exec 规则跳过 SQLite/RegExp/String member exec 与引用字符串，仅保留裸 process help
### capabilities/knowledge-source
- ✅ F-063 NE-only local read-through knowledge source — 精确匿名SKU查询：只读适配器绑定已批准NE快照字段、来源版本、capture/有效期、摘要和snapshot-only freshness；缺失、冲突、过期及
### capabilities
- ✅ F-064 能力资产版本化契约与内容摘要校验 — knowledge/skill/tool/workflow 四类不可变版本契约、内容 SHA-256 摘要、语义版本比较与半开生效窗。
- ✅ F-065 能力资产只读目录索引与隔离 — 项目绑定、可重建的元数据-only 能力资产目录索引，拒绝符号链接逃逸与索引后摘要漂移。
- ✅ F-066 版本化技能资产摘要发现与按需加载 — 仅返回摘要与状态，命中后按需加载并复验摘要/依赖/生效窗，正文恒标记 untrusted-content。
- ✅ F-067 可信工具资产契约与只读权限运行时 — 基于可信注册表的工具输入输出契约与策略检查，仅放行 read + none 副作用并拒绝自声明授权。
- ✅ F-068 能力资产生命周期哈希链账本 — candidate/review/approve/activate/revoke/rollback 哈希链治理账本，强制可信审查回调与绑定不可重放。
- ✅ F-069 NE 只读试点请求运行时与证据化草稿 — 端到端串联目录/生命周期/技能/工具/知识源，输出逐项绑定来源与摘要的本地只读草稿，缺证据或冲突全 fail closed。
- ✅ F-070 NE 试点质量评测、红队与阻断门 — 覆盖11类功能与红队场景，依据 M32-01 基线阈值执行精确匹配、引用一致与未授权写入硬阻断。
- ✅ F-071 NE 影子运行与受控只读试点运行时 — T-241 受控只读影子与试点执行器，输出监测计数（无证据回答/冲突/过期/工具失败/写阻断）并执行新版本停用与回退演练。

## 🏛️ 架构决策（最近）
- [ADR-011-M32-T-241-NE-影子运行与受控只读试点具名批准](.pm/decisions/ADR-011-M32-T-241-NE-影子运行与受控只读试点具名批准.md)
- [ADR-010-ADR-015-O3-长时稳定性-soak-与-T-229-远端-CI-推送具名](.pm/decisions/ADR-010-ADR-015-O3-长时稳定性-soak-与-T-229-远端-CI-推送具名.md)
- [ADR-009-M22-按-Administrator-具名判定闭环，指标缺口不回填](.pm/decisions/ADR-009-M22-按-Administrator-具名判定闭环，指标缺口不回填.md)
- [ADR-008-M23-PM-证据验收与-fixture-only-降级收口](.pm/decisions/ADR-008-M23-PM-证据验收与-fixture-only-降级收口.md)
- [ADR-007-ADR-014-Python-语言包具名接受](.pm/decisions/ADR-007-ADR-014-Python-语言包具名接受.md)

## 📜 最近会话
- 2026-12-12 [?] T-197 修复 PID 复用导致孤儿锁误判存活及安全恢复缺口：已闭环（仅在原始锁/PID 证据范围内验收，宿主 60s 超时日志边界明确留空）：1) 代码修复与回归：v2 租约保存 OS 进程实例身份，旧格式仅在租约时间与 mtime 均早于当前进程启动至少2秒时安全回收；活锁、未知身份、探测失败、损坏元数据均不误抢，释放保留 token 校验。2) 2026-11-29 15:22:20 原始现场溯源已核验：物理文件 D:/电商表格工具/.ano/cache/.views.lock.4a4364b7-6ca2-491d-92a3-0d32a2acc20a.reclaimed (sha256=d6c877e650f504e4903faab9e0ac8c1c3153348cdcead86477d9cab9a4a0edaa, 86B, pid=17072, startedAt=1795936940736 / 2026-11-29T07:22:20.736Z)，于 2026-11-29T09:16:54.517Z 被 .views.lock.94408ebb-1da0-4154-ab80-01a1ba8d1ad5.reclaimed (v2, pid=31788, sha256=7e5bccd834f6df70f0610eb225135d33406d810d027c24e2cf0c15cec18374a1) 隔离回收；来源会话 sess_025bf9bd-f9f8-4e78-b605-46a2e4a84fb6 (D:/电商表格工具) 与 sess_a5d770b4-9b11-40ad-8dbc-396640844870 (F:/Agent Nihil Obstat)。3) ANO 登记与验收：pitfall note 8e0e285b0e24c04dc501e4373b798fb684d3504c13b262f24554896388789c17 (eventId=01M9M7K9TSD74NPMMB812SD144)，ANO task T-197 status=done (T0 evidenceId=9f25fbae-e7b8-4a19-a9b8-afa6fba816a1)，连续两次真实 mcp__ano__brief 正常响应 (2026-12-12T04:21:28.033Z / 04:21:33.458Z)。4) 未验证边界：2026-11-30 宿主约 60s timeout 的阶段耗时日志经排查 v2/logs/2026-11-29.log、2026-11-30.log、cli/log、.ano/runtime 及 .ano/ledger 均 0 命中，诚实标为 [数据缺失] / 未验证，未予补造或跨事件归因；Linux/macOS 未现场实测。
  - 改动: src/core/lock.ts, src/core/process-identity.ts, test/lock-process-identity.test.ts, test/integration/lock-process-contention.test.ts
- 2026-12-12 [?] T-229 M31：跨平台 CI、锁并发故障注入与长期稳定性验证：ADR-015 O3 长时 soak 已按 Administrator 2026-12-12 具名批准（ADR-010）实测通过：605,009ms 完成，4318 次请求 0 错误，.pm SHA-256 不变，cleanup=done（报告 D:/Temp/ano-o3-soak-20261212-v2.json，SHA-256=1061bc1250805b372ee10b47d6d32223d34bc331c99a36e120ff03574e98a92e）。本地改动已提交 feat/m28-m29-orchestration (a5dfa8b)，但 gh OAuth token 缺 workflow scope 无法推送 .github/workflows/ci.yml。
  - 改动: .github/workflows/ci.yml, scripts/soak-dashboard.ts, test/unit/dashboard-soak-runner.test.ts, test/integration/lock-process-contention.test.ts, test/fixtures/lock-process-worker.ts
- 2026-12-12 [?] T-241 M32-10 执行影子运行与受控只读试点：依据 Administrator 2026-12-12 具名批准（ADR-011），完成 NE 只读影子运行与受控只读试点（pilot-shadow.ts）：真实 NE 只读快照（query_only=ON）执行 67 条用例（32 shadow + 35 controlled-readonly），64/64 命中且引用全绑定、0 无证据回答、0 副作用、写/外发/冲突/过期全拦截（另独立冲突探针 1/1 拦截），并完成新版本停用（ASSET_LIFECYCLE_BLOCKED）与稳定版本原子回退演练；快照与 fixture SHA-256 运行前后不变，脱敏证据归档于 docs/evidence/m32-t241-shadow-pilot.json。ANO Gate T0 evidence_id=7d5bdd07-dfa5-4c85-83c1-e4170143b16a，8/8 全量质量矩阵通过。
  - 改动: src/capabilities/pilot-shadow.ts, src/index.ts, test/unit/capability-pilot-shadow.test.ts, test/acceptance/m32-ne-shadow-pilot.acceptance.ts, docs/evidence/m32-t241-shadow-pilot.json
- 2026-12-12 [?] T-242 解除 ledger<->gate、core<->surface、memory<->hooks/structure 跨模块环依赖与提取共享核心辅助：完成跨模块解耦与 scripts/test 共享辅助归位：canonical 与 owned-files 下沉 src/core/，setup 迁至 src/surface/setup.ts，移除 memory->structure/hooks 与 ledger->gate 依赖，并将 scripts 引用的 harness/mutation-harness 迁至 scripts/lib/（test/ 保留重导）；模块循环 cycles=0，unresolved=0。
  - 改动: src/core/canonical.ts, src/core/owned-files.ts, src/surface/setup.ts, src/gate/owned-files.ts, src/connect/canonical.ts, src/ledger/ledger.ts, src/memory/anchor.ts, src/memory/cluster-policy.ts 等 19 个
- 2026-12-12 [?] T-244 补齐 PM 治理模块声明与安全扫描排除基线（清除171治理误配与17安全积压）：补全 .pm/governance.json 16 模块小写语言及合法依赖声明，.ano/** 纳入 scan_ignore 并分诊清理 SEC-087~103，capabilities 统一切换至 core/canonical；audit_security 零未处理，audit_governance 模块环 0、语言漂移 0、未归属文件 0。
  - 改动: src/capabilities/tool-runtime.ts, src/capabilities/asset-contract.ts, src/capabilities/asset-catalog.ts, src/capabilities/knowledge-source.ts

---
stack: TypeScript, Node.js >=22.18, node:sqlite, tree-sitter WASM, zod, MCP SDK · modules: core, ledger, structure, connect, clients, context, orchestration, capabilities, memory, gate, audit, readiness, surface, index, plugins, scripts · exposure: local · license: MIT
