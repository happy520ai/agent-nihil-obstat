# ANO 受限自主进化：本地合成试点

## M45 本地合成试点

仅用于合成项目。没有安装宿主拦截器、启用真实流量、在线修改模型、改写任务或批准发布。接口见 `src/index.ts`，原始契约为 [ADR-017](adr/ADR-017-evidence-driven-evolution.md)。

## T-298 Evolution Pilot

在仓库根目录运行：

```sh
node scripts/bench/evolution-pilot.ts
node --test test/integration/evolution-pilot.test.ts
```

第一条命令把 JSON 写到标准输出，不覆盖[试点存档](evidence/m45-pilot.json)。第二条命令从新建的临时根重跑试点，对照存档和[冻结回放](evidence/m45-replay.json)。按 `chain_id` 关联同一试点，用 `runs[].context.run_id` 区分两个模型替身。固定逻辑时钟只用于验证时效；每次运行的标识、墙钟耗时和派生摘要会变化。可跨次比较的是 `replay.report_digest`、分层计数和策略决策，而非整份文件的字节。

`ToolRuntime` 只注册一个本地校验器，直接调用 Brief 的输入 schema，不调用 Brief 服务。每组有意把混用 `source_read` 和 `include_memory_context` 的参数交给校验器，确认具体冲突；随后分别校验 PM 任务读取、单文件读取两种修复。`attempts` 中的失败归原始策略，两次成功各有独立的期望输出和证据，只有它们能支持候选。`candidate_events` 记录审查过程，`weights` 绑定候选头及回放摘要，`shadow.actual` 不会改写 Champion。

留出集为 96 个不同案例，三个固定种子（17、37、71），每例重复两次但只计一次。`replay.strata` 按训练/留出、模型替身、任务族、风险、种子和策略列出成功率、样本方差、Wilson 下界、检查次数及平均耗时。`repeat_failure_rate` 是两次都失败的案例数除以该组案例数，不是用户故障率。

| 策略 | 留出成功 | 两次都失败 | 控制案例成功 | 原本成功转为失败 |
|---|---:|---:|---:|---:|
| Champion | 60/96 | 36/96 | 12/12 | 0 |
| 仅预检 lesson | 78/96 | 18/96 | 12/12 | 0 |
| 统一调权 weighted | 90/96 | 6/96 | 6/12 | 6 |

`fixture-a` 通过分层核验后才进入合成审批。`canary.audit` 中应有激活、20 个唯一请求和一次 `kill_switch` 回滚；只在第 20 个请求采用候选。重复请求不再计量，重开后对比 `baseline` 和 `restored` 的策略、权重、配置、经验和批准 ID。20 次是配额检查，不是 20 个独立学习样本。`fixture-b` 的 6 次退化使该层回到 Champion，`canary` 为 `null`，不能用平均提升抵消退化。

由宿主在可信配置中创建 `EvolutionContext`，传入 `new ToolRuntime(project_id, recorder, tenant_id)`，调用时把上下文作为 `call` 的第三个参数传入。测试侧按实际调用的观察 ID、来源摘要和独立期望构造单步证据；不要从工具输入、模型输出或任务状态推定成功。候选复核者与证据验证者分开，灰度批准由另一渠道提供。

试点在退出时只移除自己新建的临时根。单独运行观察器时先停机、核对回退点与作用域，再调用 `recorder.clearLocalRecords({confirm:true})`；该接口保留作用域和抑制重采的 ID，不删除 Ledger、候选、审批或审计记录。详见[保留与隔离边界](evidence/m45-boundary.md)。

费用和 token 没有实际供应商用量时保持 `null`，不得估算节省。合成审批不等于真实的具名人工审批；preprint 或外部 benchmark 不是 ANO 结果。试点未验证宿主拦截、真实流量或生产效果；正式 ANO takeover DAG 仍为 hold。

## 数据与评测

- 明确配置受信的 `LocalObservationRecorder.open(root, {project_id, tenant_id})`；目录在临时合成项目的 `.ano/evolution/`。采集只记录不含原文的事件类别、标识符、版本、时间和摘要。不要使用个人标识或秘密作为 ID。摘要不是匿名化，也不能证明提交者身份。
- `ToolRuntime.call` 的上下文与不可信请求分开。成功缓存重放不算新调用，真正再次派发的失败独立计数。`Ledger.open` 只在配置观察者和对应上下文后补采已提交事件。`not_collected`/`failed` 均不算采集成功；不要仅因观察失败重派业务动作。`verify.finished` 也不是单独的成功证据；应重新绑定独立证据和具体步骤，参考 `test/integration/evolution-gate.test.ts`。
- `attributeBoundOutcome` 拒绝多步抢功、作用域错配与未成熟证据。`LocalEvolutionCandidateRegistry` 要求经校验的完整上下文，提案时只有声明摘要和证据引用；复核与证据验证均由可信宿主提供。投影 `get`/`history` 仅供审计；实时决策使用 `confirmed` 再查当前头、有效期和撤销。不要把历史投影当成可执行策略。
- 固定输入 `test/fixtures/evolution/replay-manifest.json`，机器结果 [m45-replay.json](evidence/m45-replay.json)。`node --test test/unit/evolution-replay-evaluation.test.ts` 会重新生成同一输入，核对固定配置、留出集、判分器、逻辑结果和计时摘要。候选仅为内置参数组合，评测不执行模型提交的代码或评分结果。无真实供应商调用，供应商成本和 token 数为 `null`，不能推算成节省费用。

## 影子模式

`new ShadowRouter({registry, context, candidate_id, readGate})` 是独立的本地建议路径。`readGate` 由受信宿主提供，不能从模型请求中读取。它必须确认同一上下文、当前快照、只读准入、完整证据摘要和无冲突；权重计算后再查一次。前置拒绝直接拒绝建议，检查中途变化则抛错并停止本次选择。低置信度（低于 0.8）不评候选。返回的 `actual` 永远等于 `champion`，即使 `shadow` 可修正格式冲突；`accepted=false` 的建议不得派发。该接口本身不执行工具，不改造原来的默认 recall 或 Gate。

`history()` 仅保存该实例最近各 request ID 的配对摘要和结果，最多 4096 个 ID，同 ID 不能换输入。重复调用仍重查当前权威状态。只缓存静态合成分层评测副本，不缓存用户授权或候选可用性。验证：`node --test test/integration/evolution-shadow.test.ts`。

## 灰度、停机及对账

`LocalCanary` 只选择合成 Brief 的**建议**，没有工具执行权限。创建实例不启用灰度。`proposal()` 在当前上下文重演 3 种影子输入，生成目标 `local-synthetic-brief`、根、范围、候选与版本、证据、策略、权重、经验、回退点、影子摘要和规则绑定。宿主须通过独立渠道取得人工批准，并以 `verifyApproval` 核对整个批准和目标；没有内置人工身份认证服务。不要把测试 verifier 带到真实项目。

`activate` 严格检查批准 ID、复核者、subject 摘要和时效（最多 15 分钟）。每 20 个唯一请求至多 1 个采用候选，最多 400 个请求；重复请求不增加配额。默认和未选中路径为 Champion。候选输出须再经宿主 `checkAdvice`；拒绝、撤销、scope 或证据变化、超时、停机信号均停止候选。`killSwitch` 异常按停机处理。`stop()` 手动回退，`reconcile()` 在重开或无请求时主动对账。回滚以一个事件恢复整个 Champion 绑定，冷却 60 秒后必须新批；同一批准不能重用。

`audit()` 读取校验后的本地事件链，存储于 `.ano/evolution/<context_digest>/rollout.ndjson`。发生残尾、审计失败、时钟倒退或写盘异常时停止请求，不要把异常视为回滚已持久化。保存现场，恢复可信备份并复核再开。哈希链不是签名，不能抵抗同权限主体改写整个历史或删除日志；单次批准也必须由宿主管理。试点不向生产环境提供自动批准、定时值守或真实流量分配。

## 有界选择与校准

选择基于相同任务族、风险、模型及版本、工具、schema 与 policy 版本的配对训练案例；资格检查额外绑定项目、租户、任务、运行、候选版本和上下文快照。没有来自其他租户的运行记录。仅低风险、已确认、未撤回、声明匹配的只读建议参与选择。使用全部三个固定种子，每个输入只计一次；重复运行检查一致性，不增加样本量。

已通过资格门的层中 freshness 为 1，risk penalty 为 0。训练分数为 `0.60 × 已验证成功率 + 0.20 + 0.15 × Wilson 95% 下界`，无样本或已知样本不足 8、出现 unknown 或下界不超过 Champion 训练成功率加 0.10 时不更新。训练确定唯一候选后，留出评测只能否决：该层每个种子都必须满足样本、增量、配对不退化、安全、复发和资源约束。否决后不换用留出得分更好的次优策略。线上费用预算若依赖未测 usage 不能放行；离线试点只评实际 schema 检查数和墙钟时间。

基线 RRF 权重为词法 1、结构 0.9、向量 1；lesson 只加 schema 预检；weighted 为 0.92、0.98、1。最大单通道偏移 0.08，固定上限，不随重复调用叠加。`weight_version` 绑定分层、来源事件、证据、回放结果、回退点和权重；记录确定性选取概率 1，不做随机探索或反事实因果推断。Brier 是用训练成功率对同层已知留出结果计算的均方误差，不是置信度；Wilson 与方差是描述性统计。案例有同源生成器相关性，不具备独立真实用户抽样假设。`fixture-a` 和 `fixture-b` 是合成输入分布，不是外部模型实测。既有开发对照已看过，不能宣称前瞻盲测、论文复现或生产提升。
