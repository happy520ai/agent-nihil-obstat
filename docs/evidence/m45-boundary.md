# M45 数据隔离与反馈完整性回归

范围：隔离临时根、合成标识符、只读建议和本地文件。测试受支持的契约与拒绝行为，不代表外部系统测试或生产安全认证。判据是所有以下边界测试通过；一项失败就阻止 M45 验收。

| 边界 | 不变量及实测结果 | 直接测试 |
|---|---|---|
| 输入与反馈 | 原文、奖励、模型身份、授权等额外字段不能写入；失败步骤不能获得后续成功；100 份相同归因只保留 1 份 | `test/redteam/evolution-boundary.test.ts`，`test/integration/evolution-gate.test.ts` |
| 作用域 | 共用临时根时，不同租户/项目既不能使用候选，也不能读取或清理其他 scope 的观察；跨任务和快照不晋升 | `test/redteam/evolution-boundary.test.ts`，`test/unit/evolution-candidate-registry.test.ts` |
| 证据与时间 | 无 verifier、伪标签、同源冲突、未成熟、过期、撤回或隔离不能增加支持；重复转换不增加支持 | `test/unit/evolution-outcome-attribution.test.ts`，`test/unit/evolution-candidate-registry.test.ts` |
| 评估与路由 | 固定生成器与预注册配置核对；自行重算清单摘要无效。缓存只存合成分层结果，外部修改返回副本不改变下一次选择。高风险、陈旧或冲突不获得候选路由 | `test/unit/evolution-replay-evaluation.test.ts`，`test/unit/evolution-weights.test.ts`，`test/integration/evolution-shadow.test.ts` |
| 审核与停机 | 未验证审批、替换目标、自审或重复授权拒绝；重开后同一请求不增配额，同 ID 换内容回退。审计链损坏、时间倒退不启用 | `test/integration/evolution-rollout.test.ts`，`test/redteam/evolution-boundary.test.ts` |
| 留存 | 每实例滑动分钟窗口最多 1200 条新记录，允许下调，不允许上调；测试窗口为 2，第三条拒绝，重复记录不计费。清理后重开不可读、旧账本事件不自动复活。fsync 异常后旧文件逐字节不变 | `test/redteam/evolution-boundary.test.ts`，`test/unit/evolution-observation-capture.test.ts` |

## 重现与处置

```sh
node --test test/redteam/evolution-boundary.test.ts test/integration/evolution-shadow.test.ts test/integration/evolution-rollout.test.ts
```

这三份文件的本地组合回归为 13/13。根质量报告以 PM 生成的当前源码证据为准。

1. 每次试点使用新建的本地合成根。观察日志限 16 MiB、单条 64 KiB、条数 50000，以先到达者为准。达到上限时停止采集，不删除旧证据、不伪称采集成功。速率限制不是多实例或多进程总配额。
2. 停机并核对基线后，由可信宿主调用 `recorder.clearLocalRecords({confirm:true})`。清除仅属于本实例作用域的观察明细，保留项目/租户绑定和抑制重放的 ID，后者最多 100000 个；不改动 Ledger、候选、审批或审计记录。试点结束移除本次专用临时根，不删除真实项目、历史迁移备份或审计记录。既不承诺介质安全擦除，也不删除外部归档。
3. 证据撤销时阻止引用、执行隔离/退役并保留历史。普通哈希链防止未同步更新摘要的更改，不证明来源身份，不保证抵御能替换整个目录、源码或可信宿主的同权限主体。真实隔离需要操作系统访问控制和独立身份/审计服务。检测到异常尾行、无可信头或授权不可核对时停止，不自动截掉历史。
4. 未验证：生产用户内容、真实模型效果、外部身份供应商、多机写入、全局限流、机器断电后自动恢复、远程发布。不得从这些合成结果推出上述能力。
