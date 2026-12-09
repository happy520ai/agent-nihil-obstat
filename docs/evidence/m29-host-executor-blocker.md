# M29 T-219 — 宿主执行适配器与 fail-closed 阻塞证据

## 结论

当前仓库没有可据以实现的公开宿主会话创建/分派 API。T-219 按验收条件的“无受支持 API 时默认拒绝并记录 blocker”分支完成：新增可注入的 fail-closed 执行器契约、资源策略和故障测试；**没有**包装宿主内部会话工具，**没有**创建真实会话，也**没有**声称具备真实宿主派发能力。

## API 调查证据

| 证据 | 结论 |
|---|---|
| `src/clients/capabilities.ts:388` | 明确记录 “no public output-interception, auto-approval or auto-session interface (T-055)” |
| `scripts/orchestration/protocol.md:8` | 宿主主控会话执行 `CreateSession/ListSessions/WaitSessions/SendToSession`；本地 Node CLI 不直接调用宿主内部工具 |
| `scripts/orchestration/protocol.md:9` | CreateSession 与 PM update_task 之间没有已验证的跨服务事务；主控必须自行串行对账 |
| `src/orchestration/pm-adapter.ts` | `DagActivationRunner` 只接收外部注入的 runner；`hostDispatchAvailable` 只是声明，不是能力证明 |

因此本模块不把工具名、布尔开关或 `hostDispatchAvailable` 当作 API 证据。`resolveHostCapability(null)` 返回 `HOST_API_UNAVAILABLE`，任何 dispatch 在调用 adapter 前即被拒绝。

## 实现范围

- `src/orchestration/host-executor.ts`
  - 能力记录必须同时声明 create/dispatch/observe/cancel/permission bridge、授权范围，以及官方 https 文档或带时间戳的 runtime probe 证据；还必须由受信宿主集成的 evidence verifier 独立核验。仅由 `resolveHostCapability` 产生并冻结的对象可被 `HostExecutor` 接受，手工伪造的 `supported: true` 对象被拒绝；仓库当前没有生产 verifier 接线，测试 verifier 仅用于协议测试，不代表真实能力证据。
  - provider 与 adapter 身份必须一致；没有 adapter 时拒绝。
  - 幂等键绑定 task/attempt/plan/source/prompt；重复请求返回原 receipt，不二次派发。
  - 租约 fencing：过期租约必须显式 `recover`，陈旧 lease 不能 observe/accept。
  - 超时先取消再记 `timed_out`；崩溃/失败/超时只能显式恢复，恢复产生新 attempt。
  - 资源上限：并发、dispatch 数、token、时间和有界队列；满池排队，超限拒绝。
  - 权限越界在执行前后都 fail closed，并暂停验收。
  - 验收要求受信 controller verifier 通过，verifier identity 与执行身份分离，report digest/source/plan digest 匹配；report 时间需在配置的新鲜度窗口内（默认 10 分钟），未来或过期报告拒绝。失败/未核验节点不会被视为已放行，也不会释放下游。仓库没有生产 controller verifier 接线，所以生产验收保持不可用。
- `src/orchestration/resource-policy.ts`
  - 独立的并发/预算/队列账本，不接触宿主 API，不自动扩大队列。

## 验证（本机）

| 命令 | 结果 |
|---|---|
| `node --test --test-concurrency=1 test/m29/host-executor.test.ts` | **29/29 通过，0 skip** |
| M28 + M29 定向组 | **122/122 通过，0 skip** |
| `npm run typecheck` | 通过 |
| `npm run check-docs` | 通过 |

最终全量质量矩阵由 T-216–T-219 的 PM 验收记录引用，避免在此重复引用可能过期的源码指纹和 coverage 数值。

覆盖场景：无 API、弱证据、provider 不匹配、权限越界、畸形输入、幂等重放、租约占用/过期、队列上限、dispatch/token 预算、观察失败、身份/摘要漂移、权限违规、超时取消、崩溃恢复、重复恢复、独立验收和 digest 绑定。

## 明确未验证 / 未授权

- 没有真实宿主 API，也没有真实会话创建、分派、取消或恢复证据；测试 adapter 是本地 fake。
- 没有模拟点击、没有绕过 PermissionRequest、没有自动批准权限。
- 没有发布、安装或更新真实客户端，没有真实项目 cutover。
- Linux/macOS 与 GitHub Actions 未实跑。
