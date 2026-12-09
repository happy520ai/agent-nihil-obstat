# M30/T-222 O2 — Dashboard 持久化操作遥测

## 范围与实现

- 本机、单工作区、只读 Dashboard 遥测；不是宿主完整 APM。
- 写入 `<projectRoot>/.ano/dashboard/operations-v2.jsonl`；不向 `.pm/` 写入。
- HTTP `GET /api/dashboard/operations` 提供 v2；MCP `ano://dashboard/operations` 默认保留 v1，`?schema=v2` 显式请求 v2。HTTP/MCP 各自进程的内存状态独立。
- v1 字段保持兼容；v2 记录采用 allowlist：`schema/id/runId/timestamp/operation/durationMs/bytes/taskCount/projectionDurationMs/status/errorCategory/errorCode`。标题、正文、prompt、查询、路径、环境、原始异常、stack 与未知字段不落盘；错误仅保存闭合类别与稳定错误码。
- 默认读视图限制为 10,000 条、7 天、32 MiB。启动读取最多 32 MiB 尾部；损坏行跳过并计数。v2 响应默认 100 条，上限 1,000；HTTP/MCP 对非法、重复或未知查询参数拒绝。
- 写入由进程内队列串行化，并用文件锁保护 append/compact；compact 通过同目录临时文件替换。拒绝 `.ano/dashboard` 内 symlink。ENOSPC/EACCES 写失败时健康状态降级，Dashboard 快照仍可读；UI 将资源不可用显示为“未知”，不假报正常。

## 定向验证（Windows + Node v24.14.0）

`node --test --test-concurrency=1 test/unit/dashboard-app-client.test.ts test/unit/dashboard-operation-store.test.ts test/integration/dashboard-observability.test.ts test/integration/dashboard-server.test.ts test/redteam/dashboard-boundary.test.ts`

结果：**25/25 通过，0 跳过**。覆盖跨 run 游标重置、HTTP 参数拒绝、ENOSPC/EACCES 降级、重启恢复、有界尾读/保留/压缩、坏行、敏感字段、symlink、双 store 文件锁写入和 `.pm` 字节不变。

## 当前源码正式验证

- `npm run typecheck`：通过。
- `ANO_TEST_PYTHON_REQUIRED=1 ANO_TEST_PYTHON=C:/Python314/python.exe ANO_TEST_CONCURRENCY=4 npm run verify:all`：**14/14 checks 通过**。
- 正式 strict coverage：**2,920 passed / 0 failed / 0 skipped**；行 **97.81%**、分支 **88.58%**、函数 **97.21%**。这是 strict coverage 工具报告，不与 PM 质量报告中单个命令单元的测试摘要混为一谈。

## 限制与未验证项

- 双 store 文件锁在同一 Node 进程内用独立实例并发验证；本次没有启动多个 OS 进程执行压力测试。
- 读视图立即执行年龄/数量/字节裁剪；磁盘 compact 为惰性高水位操作，空闲进程可能暂留过期原始行直到下一次压缩触发。
- HTTP 与 MCP 分开维护运行时健康/遥测，不承诺跨表面汇总或宿主完整 APM。
- 未运行 24 小时 soak、性能 SLO、GitHub-hosted CI、真实 ZCode UI 安装/更新或发布；均不属于本次已验证事实/授权。
