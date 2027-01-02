<!-- pm-mcp:agents-md:v1:begin -->
# 项目管理规矩（pm-mcp 自动维护段落，可整体删除但不建议）

本项目由 pm-mcp 管理，状态以 .pm/ 目录为准，禁止凭记忆陈述项目状态。

## 开工（每次会话第一件事）
1. get_status：了解阶段、里程碑、进行中任务与其 checkpoint 下一步
2. 不清楚的模块先 search_code 定位到 file:line 再读文件，不要全量读代码
3. 陈述本次计划：做哪个任务、动哪些文件、验收标准
4. 已安装钩子的客户端会在 session-start 自动注入 ANO brief；先读取焦点任务、断点与未解决检查，再继续工作

## 做事过程
- 长任务：add_task 时给 steps；用 update_task 附 checkpoint 一次更新进度与会话；保留独立 checkpoint 兼容旧流程
- 走捷径：立刻 add_task(type=debt) 登记债务，不许无声欠债
- 修 bug：完成后 log_debug 记录症状/根因/修法/验证
- 陈述「某功能在某文件」之前，先 search_code 求证

## 收工（缺一不可）
1. feature/fix 先执行相应测试并生成当前源码的质量报告；update_task 置 done + result_note + files，设 record_session:true 一并归档
2. 未完成任务 checkpoint（进展 + 下一步具体动作）
3. 落地的功能 register_feature（入口文件 + 测试文件）
4. update_task 已返回自动会话编号时不重复 log_session；否则用 log_session 如实记录改动文件清单。纯问答无需新建任务或重复记账

## 每个里程碑节点
snapshot_codebase + audit_structure 对账；audit_security 安全体检；audit_license 许可证审计
<!-- pm-mcp:agents-md:v1:end -->

<!-- pm-mcp:judgment:v1:begin -->
## 判断与交付（pm-mcp 判断协议，工具验证不了的部分）

工具能验证的（测试、验收、证据、依赖）以工具结果为准；以下是不能外包给工具的判断：

1. 先定义再动手：一句话复述问题与“修好了”的判据；判据不清时只问会改变方案的问题，其余按假设推进并标注。
2. 证据先于结论：每个“原因”都要能指到证据（复现、失败测试、日志、代码位置）；指不到就写“假设”，不写“根因”。测试绿 ≠ 根因成立，至少写一个替代解释。
3. 修复必须可验收：能自动验证的走 run_quality_matrix / evaluate_acceptance；不能自动验证的标“未验证”，不要用分析篇幅代替证据。
4. 先给推荐：默认“结论 + 依据 + 下一步”；仅当决策不可逆、跨模块或用户明确要求时，给至多两个机制不同的备选；不可逆决策先做 pre-mortem（假设 6 个月后失败，写最可能路径）。
5. 只写会改变决策的影响：impact_analysis 给闭包，重要性由人判断；跨领域类比只在因果机制相同时采用。
6. 历史结论先查再推：search_knowledge / list_decisions 优先；考古结论必须有 commit/PR/issue 证据，没有就标“未知”；不知道为何而立的历史包袱先保留（Chesterton 栅栏），找到引入它的 commit/PR/issue 或证明约束已不存在再拆；非显而易见的文件用途用 annotate_file 登记。
7. 数据不足就降级，重复就沉淀：缺 PR/事故数据时写“假设 + 验证计划”，不编造；同一纠正出现第二次，转成 governance policy / quality gate / skill / 测试，并写 expires_when。
<!-- pm-mcp:judgment:v1:end -->

## 最终收口与维护约束

M18 是最后一个质量里程碑。收口只做缺陷修复、测试补齐、必要的可测试性重构与文档；真实验收后仅允许缺陷修复、环境适配和文档更新，不自动创建后继功能里程碑。**ADR-013 由 Administrator 于 2026-11-26 正式接受，额外授权 M19–M22 四个产品收敛里程碑；M22 由 Administrator 于 2026-11-27 具名判定闭环。** **ADR-014 由陈炯炯于 2026-11-27 具名接受，独立授权 M23（仅 pytest 证据与 Python L0/L1）；M23 已按 `supported-fixture-only` 收口。M22 与 M23 都已关闭，停止扩展契约复位为：M23 为最后一个产品里程碑，此后仅缺陷修复/环境适配/文档更新，新里程碑需具名人工批准。** **ADR-018 由陈炯炯于 2027-01-02 具名接受，授权 M47–M55（1.0 生产就绪 S0–S8）；该范围之外的新功能须先修改 ADR-018，缺少数据的门槛视为未通过。** 验收窗口同时冻结源码和 PM 业务台账写入，避免隔离测试观察到外部变更；变更后必须重建当前源码证据。生产发布和真实项目 cutover 始终需要具名人工确认，任务验收不构成该授权。
