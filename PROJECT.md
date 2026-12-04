# Agent Nihil Obstat — 项目仪表盘

> ⚠️ 本文件由 pm-mcp 自动生成（勿手改）。状态账本写入后自动刷新；手动刷新用 regenerate_dashboard。
> 生成时间: 2026-12-04T12:05:45.469Z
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

## 🎯 当前焦点
- 🔄 T-197 修复 PID 复用导致孤儿锁误判存活及安全恢复缺口（步骤 3/4） → 下一步: 若继续完成 T-197，需由用户明确原始历史记录来源（路径、会话ID/标题或文件位置），按任务原有要求核对后接入 ANO；宿主60秒超时则需保留一次失败调用的 host/server 阶段耗时日志，再根据证据定位，不调大锁等待。
- 🔄 T-207 发布并安装 ANO 看板插件 0.2.4（步骤 4/4） → 下一步: 用户下次重启 ZCode 后，打开设置确认 ano-dashboard 0.2.4 并重新打开任务观测台；在任务标题包含 fetch( 或 new EventSource( 的工作区验证显示正常后，将 T-207 置 done。
- 🔄 T-213 修复大账本多会话锁阻塞与 Brief 无界响应（步骤 0/4） → 下一步: 集成 replay snapshot、syncViews prefix proof、Brief bounds，运行隔离多进程与篡改回归。

## 🩺 健康摘要
| 账本 | 状态 |
|---|---|
| 漂移（防幻觉） | ✅ 无 |
| 债务（反挤出） | ⚠️ 1 条，最老 1 天 |
| churn（变更率） | ⚠️ 热点 src/surface/service.ts(33), src/surface/cli.ts(29), docs/usage.md(20) |
| 安全 | ✅ 无未处理发现 |
| 调试知识 | 33 条记录 |
| 测试背书 | 51/53 个功能带测试 |
| 语义治理 | 8 模块 / 0 接口 / 0 仓库 |
| 质量矩阵 | ✅ 2026-12-03 03:43（命令 3/3；证据 coverage_observed） |
| 标准化验收 | ⚠️ 尚无正式评价报告 |
| 自动编排 | ✅ completed（目标已完成并验收（2026-12-02T01:18:23.171Z）：M24 T-198–T-201 全部完成并由 DAG 控制器验收；当前源码质量报告 .pm/quality-runs/quality-20261202-011224-156-0000.json ok=true、source.stable=true，source SHA-256 7721fab2dc039e69365f419b5f85fa7535b959f7317ce304462d13611210fa12，报告 SHA-256 df492b62f4747d6358b0c5dd03cbcdc308d53b30042211b32e531024ea7dd37c；test/build/typecheck/check-docs 通过。）· 并发 8 · 轮次 34/120 |

## 🧭 模块与语言治理
- core [library] TypeScript · owner ZCode · roots src/core
- ledger [library] TypeScript · owner ZCode · roots src/ledger
- structure [library] TypeScript · owner ZCode · roots src/structure
- memory [library] TypeScript · owner ZCode · roots src/memory
- gate [library] TypeScript · owner ZCode · roots src/gate
- audit [library] TypeScript · owner ZCode · roots src/audit
- readiness [library] TypeScript · owner ZCode · roots src/readiness
- surface [application] TypeScript · owner ZCode · roots src/surface
- 策略: ownership=true · declared-deps=true · public-interfaces=true · unresolved=true · source-coverage≥80% · semantic≥heuristic · regex-fallback=allowed · quality=test,build
- 实时语义结果：pm://architecture / audit_governance；跨仓：pm://portfolio。

## 📋 任务
- 总览: done 209 · in_progress 3 · backlog 1
- [in_progress] T-197 修复 PID 复用导致孤儿锁误判存活及安全恢复缺口 (fix)
- [in_progress] T-207 发布并安装 ANO 看板插件 0.2.4 (fix)
- [in_progress] T-213 修复大账本多会话锁阻塞与 Brief 无界响应 (fix)

## 🧩 功能清单
### surface
- ✅ F-001 七工具 Surface 契约 — 只声明 seven 个意图工具的严格输入 schema 与人工命令边界；业务 handler 尚未完成。
- ✅ F-008 ZCode 工作区接入与 ANO 接管 — 工作区级 ANO MCP 注册、真实 stdio 验证、持久化 note、显式合成历史 recall、真实制品 release 裁决和 Node 22/24 安
- ✅ F-012 AnchorProbe 只读 Surface 与快照稳定性 — AnchorProbe P0 只读入口：显式规范 root/项目 scope/request_id 绑定；ledger 提交摘要、graph revision/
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
- ○ 无锚点 F-014 AnchorProbe 只读 Probe 核心 — 只读候选路由、版本/生效区间/来源资格/锚点健康过滤、有类型边有界遍历、稳定冻结证据与预算/缺口/冲突/completeness 报告；显式依赖注入，不写账本、
- ✅ F-039 机械会话摘要与跨会话连续 brief — hook 自动写元数据摘要，brief 浮出最近会话和可解除检查，session-start 使用有界紧凑投影；三会话 Gate 闭环验证。
- ✅ F-040 个人模式与 setup 快速接入 — personal/full 配置、核心帮助与 doctor 可见性、非TTY零写/TTY逐步确认 setup、七工具精简描述。
### orchestration
- ✅ F-015 PM 多会话 DAG 调度与断点恢复 — 机器可读 M8 任务依赖、原子本地租约、现有会话接管、验收后放行、互斥集成与 ZCode 主控适配协议。宿主会话由主控创建，不把 dry-run 当作后台执行。
- ✅ F-050 接管后 DAG 激活决策 — 只读判断当前已接管项目是否适合启动既有 PM DAG：严格 activate/hold 输出、机器硬门禁、目标/计划/源码/授权绑定与失效、可选不可信模型适配器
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
### dashboard
- ○ 无锚点 F-049 MCP App 看板资源的数据隔离与安全渲染 — 每次读取只读工作区当前快照；MCP Apps 依赖限制只审查客户端脚本，避免任务文本误触发；所有项目文本在进入 HTML 前转义。

## 🏛️ 架构决策（最近）
- [ADR-009-M22-按-Administrator-具名判定闭环，指标缺口不回填](.pm/decisions/ADR-009-M22-按-Administrator-具名判定闭环，指标缺口不回填.md)
- [ADR-008-M23-PM-证据验收与-fixture-only-降级收口](.pm/decisions/ADR-008-M23-PM-证据验收与-fixture-only-降级收口.md)
- [ADR-007-ADR-014-Python-语言包具名接受](.pm/decisions/ADR-007-ADR-014-Python-语言包具名接受.md)
- [ADR-006-ADR-013-个人项目大脑-正式接受](.pm/decisions/ADR-006-ADR-013-个人项目大脑-正式接受.md)
- [ADR-005-ADR-005-AnchorProbe-多模型分阶段任务池与门禁](.pm/decisions/ADR-005-ADR-005-AnchorProbe-多模型分阶段任务池与门禁.md)

## 📜 最近会话
- 2026-12-04 [Administrator] 第三轮优化，专攻协调者侧。用 in-process A/B 排除跨进程噪声，测得单节点往返 10.05->5.52ms、协调者自身工作 13.99->10.65ms。三项改动：(1) replica-transport 按载荷字节记忆化解码——副本的查询载荷是提交点的纯函数，同一提交点字节完全相同；用父进程自生成的请求 id 拼出 worker 写入的 envelope 前缀定位载荷区域逐字节比对，相同才复用解码结果；只记忆化解码，路由、响应类型检查、validateQueryPayload 每次照跑，差一个字节就 miss 并重新解码校验，伪造载荷不可能靠命中混入。(2) digestStore 与 digestCandidates 按数组身份记忆化摘要，契约显式：ProbeStore/transport 的候选数组只读、新状态给新数组、合并路径自建数组从不改写节点数组；命中只可能发生在已摘要过一次的数组上，内容变化必换数组必重算，安全校验路径不受影响。(3) MergedProbeStore 增加惰性 fact_key 索引，复用的 probe() 核心对每个 entry query 都要一份路由候选集，无索引时每次全扫合并集（N 个 required_facts 就是 N 倍 |candidates| 次比较），纯 fact_key 查询走索引、其余维度仍走 matchesEntryQuery，返回行与顺序不变。验证：全量 2696/2696、同语义门通过、chaos/redteam 通过（RB-10 伪造摘要仍被判 VIEW_DIGEST_MISMATCH）；memo 经独立测试确认命中且永不返回过期值（可变存储改集后摘要必变），索引经逐行比对与 filter 完全一致。Gate：ANO 任务 ANO-PROBE-COORD-PERF-20261204 已 done，evidenceId 1e69f160-69ab-4a58-91fa-48487b52776e，T0，uncovered=0；PM 功能 F-053 已登记。
  - 改动: src/memory/replica-transport.ts, src/memory/probe-merge.ts, src/memory/distributed-probe.ts
- 2026-12-04 [Administrator] 第二轮性能优化：用 CPU profile 推翻上一轮「瓶颈是 JSON 编解码」的判断，定位到真正的 O(n^2) 拷贝。profile 显示 scale L 分布式臂 54% 是 idle，热点在传输搬运方式：replica-transport 的 #onStdout 每收到一块就 Buffer.concat([buffer, tail])，把已累积前缀整体再拷一遍——2.4MB 响应约 150 块，单节点 60.33ms，而收集块加一次 concat 只要 0.84ms（差 72 倍；8KB 块时 100.4ms vs 0.95ms，块越小越糟）。改为块列表加一次性拼接，拼接结果字节相同。worker stdin 侧同款 O(n^2) 一并修。child 侧 query 响应的 payload 是提交点的纯函数，同一提交点序列化字节完全相同，缓存其序列化字符串（只缓存 payload，envelope 的 id 每次不同——缓存整个 envelope 会把不同 id 混进去），44.23->41.10ms。gatherCandidates 三处冗余：冲突检测对每个 record_ref 都分配 4 个数组加 4 个 Set 加 4 次排序，但单变体（去重键已保证 record_ref+content_hash+status 唯一）不可能冲突，改走快速路径；byPair 用拼接字符串做键改嵌套 Map；requested 原本单独建 Set 统计，改复用 byPair 计数。10.09->5.12ms。实测 distributed-committed p50 scale M 14.13->8.55ms、scale L 78.47->29.87ms；local-projected p50 scale M 1.45->0.63ms。载荷 488275 字节逐字节未变，摘要覆盖范围未变，冲突检测经 7 用例与原实现逐字段比对一致。全量 2696/2696 通过，同语义门通过，chaos/redteam 58/58 通过。Gate：ANO 任务 ANO-PROBE-TRANSPORT-PERF-20261204 已 done，evidenceId 0762e0ec-f5da-48cd-9e54-f8738e2af1a1，T0，uncovered=0；PM 功能 F-052 已登记。教训：传输大载荷慢时要先分清是搬运方式（平方拷贝）还是编解码常数，前者差两个数量级且修起来简单，不要在没 profile 前断言瓶颈是 JSON。
  - 改动: src/memory/replica-transport.ts, src/memory/replica-worker.ts, src/memory/probe-merge.ts
- 2026-12-04 [Administrator] 完成分布式探针读路径性能优化，并按具名裁决锁定两条治理不变式。ADR-011 新增 §18（摘要覆盖范围勘误：正文 K=min(1024, budget.max_candidates) 是笔误，实现的固定 1024 全覆盖才正确；budget.max_candidates 管的是答案返回条数而非摘要覆盖范围）与 §18.5（传输载荷不变式：副本 query 响应必须与优化前逐字节相同，不得只传答案需要的记录或只传指纹，不得按 eligibility 过滤——legacy_unreviewed 是未审阅的受治理事实不是脏数据；若将来确需改变载荷只能在既有清洗流程 redact/hash-only/deny 之后进行）。实现侧六项优化全部在不改摘要覆盖与载荷的前提下消除重复计算。证据：摘要字节 120/120 随机用例一致、拒绝行为 21/21 一致、worker 载荷 488275 字节逐字节全等、缓存不变量全通过、gatherCandidates 嵌套 Map 去重 8/8 一致（含分隔符注入对抗用例）、mutation-check 6/6 killed（锚点 M3 已重指到新的嵌套 Map 去重）。性能：distributed-committed p50 scale M 65.53->~14-21ms、scale L ~159->~73-80ms；worker warm query 40.52->3.77ms；local-projected probe() 26.80->1.45ms。Gate：ANO 任务 ANO-PROBE-READPATH-OPT-20261204 已 done，evidenceId 2b5ae451-7963-462f-964b-ab2a1955e424，T0 policy（unknown 仍 strict），uncovered=0；PM 功能 F-051 已登记。过程中修复两处环境/他人遗留问题：仓库零 commit 导致 Gate 把 1075 个文件全算成 touched（已做初始 commit 并加 .gitattributes LF）；test/unit/surface-memory.test.ts 断言 .ano/ledger 目录不存在，但 Ledger.open 现必建该目录（改为断言目录内无 .jsonl 段文件，已用 mutation 验证该断言非空）。
  - 改动: src/memory/probe-contract.ts, src/memory/probe-store.ts, src/memory/probe-merge.ts, src/memory/replica.ts, src/memory/distributed-probe.ts, docs/adr/ADR-011-distributed-probe.md, test/unit/memory-probe-contract.test.ts, test/unit/probe-store.test.ts 等 14 个
- 2026-12-04 [?] T-213 修复大账本多会话锁阻塞与 Brief 无界响应：方案已定：锁外按实际内容准备重放，锁内复核快照；严格前缀增量同步与 Brief 有界响应并行实现。不删活锁、不重启服务、不写业务项目。
- 2026-12-03 [?] T-212 实现每轮 DAG workflow 只读草案：实现每轮 DAG workflow 只读草案 scripts/orchestration/workflow-round.ts：读接管策略、PM 编排台账、plan 与可选会话观测，先经激活决策闸门判定，仅在 activate 时复用既有 roundPlan 产出该轮动作计划；hold 时不产出任何动作。全程零写，不开轮、不创建会话、不记账、不改 PM 任务。沙箱 D:/Temp/ano-dag-activation-demo 实测：activate 产出 dispatch T-1；真实 record_round(begin) 后草案正确拒绝并发开轮并给出 orchestrator-not-ready；record_round(end) 记账后 PM 停滞计数按预期递增到 1，空转被 PM 自身拦截。当前项目 round_count 仍为 34、租约 0、revision 348，未被波及。
  - 改动: scripts/orchestration/workflow-round.ts, test/integration/workflow-round.test.ts, docs/usage.md

---
stack: TypeScript, Node.js >=22.18, node:sqlite, tree-sitter WASM, zod, MCP SDK · modules: core, ledger, structure, memory, gate, audit, readiness, surface · exposure: local · license: MIT
