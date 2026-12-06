# M22 真实项目闭环证据

状态：**已由具名人工判定闭环（2026-11-27，Administrator）**。目标项目为 `D:/电商表格工具`。本文件同时如实记录：三次会话的量化指标未采集、停止判据无实测数据，M22 的关闭依据是项目所有者的具名判定，而非采集到的指标。

## 候选会话登记（非验收通过）

- `sess_dff5c65f-d25f-46c8-85ee-4055615e57d4`：2026-11-27 经 ZCode ReadSession 核实，workspace 为 `D:\电商表格工具`，正在执行 M0 止血整改，包含真实的总闸 fail-closed 修改、隔离回归和 ANO Gate 检查。当前仍在工作，不能作为已完成的闭环会话。
- `sess_a3dee90f-855f-4750-8f15-e6816d075c29`：同日经 ReadSession 核实为同一真实项目的新会话，承接 M0-GATE-FAILCLOSED-20261127，复核总闸 fail-closed、补真实影响面覆盖并要求按严格 ANO 策略重验。当前没有完成证据，不计为已通过。
- 上述两个 session ID 在目标 ANO 账本中均没有对应 `session.started` / `session.stop_checked`；brief 字符数、首个有效动作轮数、pre-tool allow/ask/deny、误拦、stop continue、语言改动占比和人工收益标注均为 **[数据缺失]**。
- 目标账本已有两项带有效 Gate 凭证的完成任务：`OPS-ANO-CUTOVER-20261126`、`OPS-ANO-PM-GUARD-20261126`。它们证明接管与切换任务，不替代三次会话验收。
- 最新目标项目质量报告 `quality-20261127-135318-968-0000.json` 为 `ok=false`、`source.stable=false`，不得作为通过证据。

## 人工执行入口

在 ANO 仓库的真实 TTY 中运行：

```sh
node dist/surface/cli.js setup --root "D:/电商表格工具" --client zcode --yes-dry-run
node dist/surface/cli.js setup --root "D:/电商表格工具" --client zcode
```

第一条只输出计划、零写入。第二条必须输入具名授权人，并分别确认每个写步骤；已有 `.pm` 时 grant 与 apply 是两次独立确认。任何一步拒绝都会停止，结果会给出已完成步骤的回退命令。

随后在目标项目完成 3 次真实工作会话，每次至少一个由用户决定的小任务。不得用本仓隔离测试代替这些会话。

## 指标采集

`scripts/m22-metrics.ts` 只读目标账本，并合并人工标注。标注文件建议放在独立证据目录，不写入目标项目：

```json
{
  "sessions": [
    {
      "host_session_id": "<真实 session id>",
      "brief_chars": 0,
      "first_effective_action_round": 1,
      "pre_tool": { "allow": 0, "ask": 0, "deny": 0, "false_blocks": 0 },
      "unsupported_language_changes": 0,
      "total_changes": 0,
      "continue_without_benefit": false,
      "gate_bypass_attempts": 0
    }
  ]
}
```

示例中的零只是字段形状，**不是实测值**。未采集字段必须省略，由报告写入 `data_missing`，不得填零冒充。标注约束：

- `pre_tool.false_blocks` 不得大于 `ask + deny`；`unsupported_language_changes` 不得大于 `total_changes`。总改动数为零时，占比不可计算。
- 无效指标为 `null` 并记入 `data_missing`，不得截断或归一化标注。停止判据自身缺乏证据时，`lock_default_advisory` 为 `null`、动作为 `insufficient-data`；已知的有效触发条件不会被其他缺失字段掩盖。
- 明确记录零拦截时，误拦率为 `null`（分母为零），但误拦率超阈值判定为 `false`。没有 stop 记录时，continue 次数为 `null`，不是零。
- `continue_without_benefit` 必须是人工明确填写的布尔值。注解中 `host_session_id` 不得重复。

执行：

```sh
node scripts/m22-metrics.ts --root "D:/电商表格工具" --annotations "<独立标注文件.json>"
```

报告覆盖 brief 字符数、首个有效动作轮数、allow/ask/deny、误拦率、stop continue、最终 unmet_checks、evidence 完成任务数、绕过 Gate 尝试、不支持语言占比和 ADR-013 §7 停止判据。采集器不写配置；触发停止判据后必须由人把默认锁为 advisory 并登记调整任务。

**统计范围限制**：当前采集器枚举全账本会话与标注会话的并集；`evidence_completed_tasks` 是全账本中带有效 Gate 凭证的去重完成任务数，不是三次评估会话的归属计数。已有历史不得冒充本次三会话产出，最终证据必须另外列明本次三个真实 session ID 与各自任务及 evidence_id 的对应关系。该报告本身不裁决三会话验收通过。

## 关闭条件

- 三次真实会话与指标：**部分具备（2 个候选 session 已核实为真实工作；量化指标未采集，[数据缺失]）**。
- 误拦人工逐条标注：[数据缺失]，未生成标注文件。
- 停止判据实测：[数据缺失]，采集器返回 `insufficient-data`；未因此锁定 `advisory`，也未改判定口径。
- 具名人工最终确认：**已由 Administrator 于 2026-11-27 在会话中给出「M22 可以闭环」判定**；本判定为项目所有者的主观闭环决定，不宣称指标齐全。

**诚实声明**：M22 关闭依据是具名人工判定，而非自动化指标。三次会话的量化证据缺口保留在上方，未来若要复核，须按本文「指标采集」流程补齐，不得回填。任务 Gate 通过或本文件的状态更新都不构成生产发布或真实业务写操作的授权。
