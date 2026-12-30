# ADR-017：以可核验结果调整本地只读策略

- 状态：提议，未获具名接受。Administrator 于 2026-12-26 授权 M45（T-289～T-298）本地合成/冻结试点；实施授权不等于接受统计细节或批准上线。
- 不读真实用户内容，不训练基础模型，不改变权限、信任、目标、验收、发布或 cutover。无生产流量、业务写入或外发。

## 1. 哪些事实能学

1. `createEvolutionContext` 要求项目、租户、任务、运行、关联 ID、任务族、风险、模型及版本、工具/schema/policy 版本，另需可信调用方传入的实际 `snapshot_digest`。`validateEvolutionContext` 从这些字段重算 `context_digest`。摘要可检测不一致，不是身份或权限证明。完整上下文标识单次归因；用于统计的分层键不能代替上下文验证。
2. `ToolRuntime` 在原授权与输入/输出校验边界观察 `tool_succeeded`、`tool_failed`、`tool_refused`。`Ledger` 在提交后观察 `task_state` 与 `gate_result`；`verifyTask` 的验证和 `completeTaskWithEvidence` 的证据复核仍是原路径。观察不是 `evidence.recorded`，不能关闭任务。采集是本地显式配置，不是宿主全局监听。
3. `Observation` 仅容纳 `observation_id`、`context_digest`、`recorded_at`、`event_kind`、`source_ref` 与可选 `candidate_id`、`outcome_label`、`evidence_ref`。禁止现成任务正文、原始输入输出、异常文本、会话、秘密或模型回答。只使用合成标识符；摘要不等同匿名化。日志写失败不能触发第二次工具执行；未采集不能算成功。
4. `attributeBoundOutcome` 只把同一项目、租户、任务、运行、关联 ID、快照、来源和候选的**单步**独立 test/Gate/外部状态证据绑定到未归因的记录。可信 verifier 决定正负标签；`mature_at ≤ now < expires_at` 且观测不来自未来。缺 verifier、拒绝、异常、冲突、无候选、无证据、超期均为 `unknown`。二元确认值不是校准概率。检索次数、模型自评、用户沉默、task `done` 状态和无关后续成功都不是奖励。修复后的成功只归属于修复步骤。
5. 候选只保存声明摘要、来源与反证引用，和 temporal memory 的历史/当前投影分离。不向权威记忆自动写入。候选必须由独立证据和受信复核者共同推进；同源重复不增加支持，纠正不覆盖旧版本，失效或撤回后不得回退到更早的被替代事实。

```text
candidate -> validated | provisional | quarantined
validated | provisional -> confirmed | contradicted | quarantined
confirmed -> contradicted | quarantined | retired
contradicted | quarantined -> retired
```

`assertCandidateTransition` 只检查状态边。`confirmed` 不是部署许可，矛盾、撤回与隔离的后续事件必须可重放。不可学习的硬门先于评分：`high` 禁止参与探索、调权和候选路由；策略写入、外发、权限、任务关闭、目标/scope 改动都不在有限动作集合。`risk_penalty` 不能补偿硬门失败。

## 2. 目标函数与放行

同层独立验证样本中 `n = success + failure`，`utility = success/n`，`n=0` 时未定义；unknown 独立报告，不进分母。仅在安全、来源与时效条件已满足时计算：

```text
score = w.utility × utility + w.freshness × freshness
      + w.confidence × conservative_confidence − w.risk_penalty × risk_penalty
```

`DEFAULT_EVOLUTION_POLICY` 定义 `[0.60, 0.20, 0.15, 0.05]`，各项有限、非负、总和 1。此组是评分系数，不是基础模型参数。只允许在预先固定的只读排序配置间切换；不学习 source trust 或 evidence coverage。无数据、样本不足、冲突、失效、版本漂移、分层回归都保持 Champion。离线成绩不替代 shadow 对照；低风险可逆灰度还需要具体目标、范围、候选版本和快照绑定的单次独立批准。触发停机时恢复整个 policy/weight/experience 绑定，不能只改一个开关。

## 3. 冻结与测量

- `test/fixtures/evolution/replay-manifest.json` 是冻结输入。`createReplayManifest` 和 `validateReplayManifest` 对照源码内固定生成器、配置和 evaluator 规则，不接受只重算摘要的替代输入。候选是有限数据配置，不执行候选提供的评分回调。评测以真实 `brief` 参数校验器及预期模式判定，既检查合法性，也检查是否满足原始意图。
- 训练与留出按来源和案例 ID 隔离；同一案例的重复执行用于检测可复现性，不能冒充多个样本。按任务族、风险、模型/工具/schema/policy 版本和种子报告。`fixture-a`、`fixture-b` 是两种合成输入分布，不是真实 LLM。规则冲突、修复、多步、陈旧、矛盾、漂移及高风险拒绝均为受控场景。
- 对照分三组：原始 Champion、仅增加检查的 lesson、配合固定排序权重的 weighted。全局与预先定义的低风险分层分别对照同 ID 的 Champion；至少 8 个不同留出案例，成功率增量至少 0.1，且无基线成功转失败、复发增加、未知、不一致、安全或预算违规。全局否决不能解释成全局可用；局部证据只适用于对应的层。
- 报告样本方差和 95% Wilson 下界。相关的合成任务不是独立真实用户，区间只作描述，不作线上总体推断。调权只使用 train；holdout 只能否决已定候选，不能反复挑次优配置。开发期对照用于机制验证，不是盲测论文结果。新调参必须另开冻结批次，不复用已看过的留出结果声称独立收益。
- 成本/延迟是预算门，不能换取安全分。回放计实际 schema 检查次数和本地墙钟时间，单例最多 32 次检查、两次复放合计最多 1000 ms。没有供应商调用，所以 token、货币成本为 `null`（未知），不虚构价格。需要计费预算时缺实际 usage 不放行。时延另附摘要；稳定结果摘要包含超限与否，不含易变时钟值。回放无实际工具派发或部署，回滚另由灰度演练测量。

## 4. 机器验收映射

| 判据 | 可执行检查 | 范围 |
|---|---|---|
| `EVOL-CONTEXT-STRICT` / `EVOL-POLICY-BOUNDS` / `EVOL-UTILITY-BOUNDS` | `node --test test/unit/evolution-contract.test.ts` | 严格字段、摘要、有限权重、状态边和不可学习约束 |
| `EVOL-OBS-MINIMAL` / `EVOL-CONTEXT-ISOLATION` | `node --test test/unit/evolution-observation-capture.test.ts` | 脱敏、幂等、重放、失败不改变主操作 |
| `EVOL-VERIFIER-FAIL-CLOSED` | `node --test test/unit/evolution-outcome-attribution.test.ts` | 独立确认、单步关联、过期降级、冲突去重 |
| `EVOL-CANDIDATE-LIFECYCLE` | `node --test test/unit/evolution-candidate-registry.test.ts` | 作用域、历史、反证和撤回 |
| `EVOL-FROZEN-HOLDOUT` / `EVOL-COST-LATENCY-BUDGET` | `node --test test/unit/evolution-replay-evaluation.test.ts` | 冻结对照、分层、未知与回归检测 |

测试定义不是成功证明。具体执行、样本、运行条件和限制以当前源码质量报告及试点实测为准。外部论文、预印本和第三方基准不是 ANO 运行结果。任何关键链路未验证、证据失真或回滚失败都不能验收 M45。
