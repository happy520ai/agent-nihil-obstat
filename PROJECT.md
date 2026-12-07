# Agent Nihil Obstat — 项目仪表盘

> ⚠️ 本文件由 pm-mcp 自动生成（勿手改）。状态账本写入后自动刷新；手动刷新用 regenerate_dashboard。
> 生成时间: 2026-12-07T12:34:58.853Z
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
▶ [██████████] 100% M27 M27 无上限并发与轮次调度（1/1）
▶ [░░░░░░░░░░] 0% M28 M28 证据记忆、上下文编译与版本化 DAG 计划（0/3）
▶ [█████░░░░░] 50% M29 M29 受限宿主执行与并发收益评测（1/2）

## 🎯 当前焦点
- 🔄 T-197 修复 PID 复用导致孤儿锁误判存活及安全恢复缺口（步骤 3/4） → 下一步: 若继续完成 T-197，需由用户明确原始历史记录来源（路径、会话ID/标题或文件位置），按任务原有要求核对后接入 ANO；宿主60秒超时则需保留一次失败调用的 host/server 阶段耗时日志，再根据证据定位，不调大锁等待。
- 🔄 T-207 发布并安装 ANO 看板插件 0.2.4（步骤 4/4） → 下一步: 用户下次重启 ZCode 后，打开设置确认 ano-dashboard 0.2.4 并重新打开任务观测台；在任务标题包含 fetch( 或 new EventSource( 的工作区验证显示正常后，将 T-207 置 done。
- 🔄 T-216 M28：证据绑定的记忆候选与晋级契约（步骤 0/4） → 下一步: 完成证据边界、摘要绑定与测试，然后由主控在源码冻结后统一验收
- 🔄 T-217 M28：任务最小上下文编译包（步骤 0/4） → 下一步: 完成最小包、来源新鲜度与测试，之后统一重建质量证据
- 🔄 T-218 M28：版本化 DAG 计划契约与变更审查（步骤 0/4） → 下一步: 完成计划 schema、差异/版本校验与红队测试，评估集成入口
- 🚫 T-219 M29：宿主执行能力适配器与故障安全门（步骤 0/4） → 下一步: 等待宿主公开、正式且有权调用的 API 文档/能力证据；届时重新审查命名授权范围，再实现适配器与故障测试

## 🩺 健康摘要
| 账本 | 状态 |
|---|---|
| 漂移（防幻觉） | ✅ 无 |
| 债务（反挤出） | ⚠️ 2 条，最老 4 天 |
| churn（变更率） | ⚠️ 热点 src/surface/service.ts(34), src/surface/cli.ts(29), docs/usage.md(20) |
| 安全 | ✅ 无未处理发现 |
| 调试知识 | 33 条记录 |
| 测试背书 | 54/56 个功能带测试 |
| 语义治理 | 8 模块 / 0 接口 / 0 仓库 |
| 质量矩阵 | ✅ 2026-12-07 12:33（命令 8/8；证据 tests_observed） |
| 标准化验收 | ⚠️ 尚无正式评价报告 |
| 自动编排 | ✅ completed（目标已完成并验收（2026-12-02T01:18:23.171Z）：M24 T-198–T-201 全部完成并由 DAG 控制器验收；当前源码质量报告 .pm/quality-runs/quality-20261202-011224-156-0000.json ok=true、source.stable=true，source SHA-256 7721fab2dc039e69365f419b5f85fa7535b959f7317ce304462d13611210fa12，报告 SHA-256 df492b62f4747d6358b0c5dd03cbcdc308d53b30042211b32e531024ea7dd37c；test/build/typecheck/check-docs 通过。）· 并发 null · 轮次 34/不限 |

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
- 总览: done 212 · in_progress 5 · backlog 2 · blocked 1
- [in_progress] T-197 修复 PID 复用导致孤儿锁误判存活及安全恢复缺口 (fix)
- [in_progress] T-207 发布并安装 ANO 看板插件 0.2.4 (fix)
- [in_progress] T-216 M28：证据绑定的记忆候选与晋级契约 (feature, M28)
- [in_progress] T-217 M28：任务最小上下文编译包 (feature, M28)
- [in_progress] T-218 M28：版本化 DAG 计划契约与变更审查 (feature, M28)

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
- ✅ F-055 DAG 无上限并发与轮次预算 — ANO DAG 支持 maxConcurrency=null 的无并发上限和 PM max_rounds=null 的无限轮次；保留有限成本预算、人工准入、依赖
- ✅ F-056 M29 本地编排规模评测器（确定性模拟 + observed-host 边界校验） — 固定代表性任务集与预算下，对比 N=1/2/4/resource_cap 的确定性虚拟时钟评测；输出验收产出、关键路径、单位成本、冲突/返工/恢复/权限指标与分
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
### ledger/source-read
- ✅ F-054 大账本锁外原文分页与快速范围匹配 — 对已验证账本快照进行无视图锁原文分页；分页范围筛选复用 task/path lookup set 与 segment manifest，保留快照游标、字节复核及

## 🏛️ 架构决策（最近）
- [ADR-009-M22-按-Administrator-具名判定闭环，指标缺口不回填](.pm/decisions/ADR-009-M22-按-Administrator-具名判定闭环，指标缺口不回填.md)
- [ADR-008-M23-PM-证据验收与-fixture-only-降级收口](.pm/decisions/ADR-008-M23-PM-证据验收与-fixture-only-降级收口.md)
- [ADR-007-ADR-014-Python-语言包具名接受](.pm/decisions/ADR-007-ADR-014-Python-语言包具名接受.md)
- [ADR-006-ADR-013-个人项目大脑-正式接受](.pm/decisions/ADR-006-ADR-013-个人项目大脑-正式接受.md)
- [ADR-005-ADR-005-AnchorProbe-多模型分阶段任务池与门禁](.pm/decisions/ADR-005-ADR-005-AnchorProbe-多模型分阶段任务池与门禁.md)

## 📜 最近会话
- 2026-12-07 [?] T-220 M29：单代理与并发规模对照评测：M29 单代理与并发规模对照评测完成：scripts/orchestration/benchmark.ts 提供固定 10 任务 fixture、5 轮重复、N=1/2/4/resource_cap 四档的确定性虚拟时钟模拟（预算硬约束、单次有界重试、mutex/冲突/返工/恢复计数、分位数聚合与 digest），并支持 caller-supplied observed_host ladder 的证据校验（无宿主证据或结构不匹配即 fail-closed），quality_criterion 在缺基线、单轮重复或零有效产出时判定不支持扩展。默认配置实跑（simulation，非真实宿主）：四档 accepted_outputs median 均 10、pass_rate median 1；critical_path_ms median single 40500 vs 并发档 24000；cost_per_accepted median single 112 vs 并发档 111.5；supported=true。本次边界修复补齐：入口 taskSet/config/mode 校验、config seed 与预算整数校验、observed 数值/计数/交叉不变量与 evidence id 校验、repetition 范围与 fixture 产出数校验、空 observed 输入拒绝、aggregate digest 绑定 evidence ids。验证：run_quality_matrix 8/8 单元 passed，报告 .pm/quality-runs/quality-20261207-123344-120-0000.json（SHA-256 6d3ead8a52e23019233731e20935e0ac224dc2f6a7e94a0453736eab22c01611），源码指纹 d59d2dfb948c142f8c75d6dea4293d608976cc4c355ed42d8079b162359c2c34 前后一致，coverage 2873 测试 0 失败，行/分支/函数 97.80/88.60/97.20；M29 专项 25/25。限制：全部为合成模拟，不是真实宿主评测；T-219 宿主执行适配器仍缺少公开受支持 API 证据。
  - 改动: scripts/orchestration/benchmark.ts, test/m29/orchestration-benchmark.test.ts, test/m29/benchmark-boundaries.test.ts, test/fixtures/orchestration/representative-tasks.json
- 2026-12-07 [?] T-220 M29：单代理与并发规模对照评测：M29 边界修复完成：benchmark 入口校验 taskSet/config/mode；validateConfig 拒绝非整数 seed 与非整数 max_tokens/max_dispatches；observed 记录校验有限非负、整数计数、accepted/conflict/rework/recovery 与 dispatches 的不变量、evidence id 去重与去空白；观察 ladder 校验 repetition 范围覆盖与 fixture 终止产出数；空 observedHostSeries 显式拒绝；quality_criterion 无基线/单轮/零产出均不支持扩展；aggregate digest 绑定 host evidence ids。验证：node --test test/m29/benchmark-boundaries.test.ts test/m29/orchestration-benchmark.test.ts => 25/25 pass；邻接 test/m28 三个 orchestration 文件 77/77 pass；npm run typecheck 无错误；benchmark CLI 端到端 exit 0，simulation 四档 acc=10/pass=1、supported=true。未运行全仓矩阵，未宣称真实宿主评测。
  - 改动: scripts/orchestration/benchmark.ts, test/m29/orchestration-benchmark.test.ts, test/m29/benchmark-boundaries.test.ts, test/fixtures/orchestration/representative-tasks.json
- 2026-12-06 [?] T-219 M29：宿主执行能力适配器与故障安全门：只读核对未找到项目可调用的受支持宿主 session 创建/分派或预授权 API；dag activation 的 hostDispatchAvailable 声明和可注入 DagActivationRunner 不是实际适配器。按 fail-closed 不包装会话控制工具，不实现生产执行器。
- 2026-12-06 [?] T-220 M29：单代理与并发规模对照评测：基准器只做受预算约束的可复现模拟/聚合，不调用真实代理；真实宿主数据仍缺执行适配器证据。
- 2026-12-06 [?] T-218 M28：版本化 DAG 计划契约与变更审查：计划契约只增加独立模块，不改现有 DAG 调度入口；集成需在 T1 关闭后主控复核。

---
stack: TypeScript, Node.js >=22.18, node:sqlite, tree-sitter WASM, zod, MCP SDK · modules: core, ledger, structure, memory, gate, audit, readiness, surface · exposure: local · license: MIT
