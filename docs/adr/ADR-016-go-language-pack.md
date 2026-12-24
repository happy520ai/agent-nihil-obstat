# ADR-016：Go 语言包——单模块 L0/L1 结构、目标绑定的 active-file proof 与 fail-closed 测试证据

- 日期：2026-12-21
- 状态：**已批准**
- 关联里程碑：M44
- 范围：Go 结构支持、Go 测试证据适配器与 CI 依赖
- 真实验收状态：**pending**（本次未提供目标源码根，真实 `af-harness` acceptance 尚未执行）

## 1. 背景与修复判据

项目需要在不改变既有 TS/JS、Python 或 Gate 语义的前提下，为 Go 项目提供可审计的结构信息和测试执行证据。Go 的模块与构建语义存在 workspace、嵌套模块、构建标签和解析歧义；如果把这些情况猜成确定的本地边或成功测试，会把未知误报为覆盖。

“修好了”的判据是：

1. 默认 Go 结构支持只对一个源码根下的单个 `go.mod` 建立确定范围；不确定布局显式降级。
2. Go 结构结果按目标绑定 active-file proof：包与 import edges 只能依据指定目标的活动文件集建立，不能把一个目标的图当作所有目标通用的 universal graph。
3. 结构结果只提供 L0/L1 包级信息和 import edges，不提供 Go L2 或语句级覆盖。
4. 只有无歧义的本地 import 才确认 reachability；所有无法确定的情况保留 unknown/degraded。
5. Go 测试证据只接受目标主机上的原生执行；跨构建和仅配置/声明目标不构成证据。
6. T1 必须分别取得 `windows/amd64`、`linux/amd64` 和 `darwin/arm64` 三个目标的原生执行证据；缺少目标环境保持 blocked/pending。
7. Go 测试证据对命令、输出完整性和结果状态 fail-closed；skip、无测试、失败、畸形或截断输出不能通过。
8. 既有 CI 矩阵继续运行，并在每个 3-OS × 2-Node 组合中安装固定 Go 版本、执行必需 Go 集成测试。

## 2. 硬边界

1. **单根模块**：默认支持一个源码根和一个顶层 `go.mod`。workspace、嵌套模块、多个候选模块根或模块边界无法唯一确定时，不合并、不猜测，结果为 `unknown` 或 `degraded`。
2. **目标绑定的 active-file proof**：Go 包和 import edges 必须绑定一个明确的 `GOOS/GOARCH` 目标，并以该目标的原生 `go list` 活动文件集为证明；非活动文件不能进入该目标的确定图。目标绑定图不是跨目标通用的 universal graph。
3. **静态且不执行源码**：结构分析只读取 Go 源码、`go.mod` 及必要的静态元数据，不执行被分析的 Go 程序或测试。
4. **L0/L1 only**：能力限于包识别、包级 import edges 和相应的结构计数；不实现 Go L2 调用图、类型/运行时推断或语句级覆盖。
5. **本地可达性是保守子集**：仅当 import 在当前单模块范围内解析到唯一的本地包，且没有条件构建或其他歧义时，才确认 reachability。标准库、第三方、未解析、歧义和条件 import 不得伪造成确定的本地边。
6. **显式降级**：workspace/nested modules、conditional build tags、ambiguous resolution 和 parser errors 必须进入 unknown/degraded 结果；不能以“无边”或“已覆盖”代替。
7. **原生执行证据**：Go 测试证据只接受目标主机上的原生执行；跨构建、`GOOS/GOARCH` 配置或声明本身不构成执行证据。
8. **三目标 T1 矩阵**：T1 必须分别取得 `windows/amd64`、`linux/amd64`、`darwin/arm64` 的原生执行证据。缺少任一目标环境或证据时，结果保持 `blocked`/`pending`，不能聚合为通过。
9. **Gate 不放宽**：Go 证据与现有 Node/Python 证据共享 fail-closed 的完成边界；结构结果不替代真实测试证据，也不授予发布或 cutover 权限。

## 3. Go 结构契约

### 3.1 模块与包

- 从源码根发现唯一顶层 `go.mod`，读取 module path 作为本地包解析的基准。
- 每个目标的活动文件集由该目标的原生 Go 工具链证明，并随目标绑定记录；不得使用跨构建结果或仅有的 GOOS/GOARCH 配置替代 proof。
- 包由目录及其 Go 文件形成；包级结果至少保留包路径、所属模块、目标和解析状态。
- 多模块或模块根嵌套时，不把多个 module path 拼成一个图；受影响包和边标记为 unknown/degraded。
- 解析错误、无法建立可信包身份或无法确定模块边界时，保留错误位置和降级原因。

### 3.2 Import edges 与 reachability

- L0/L1 边是包到包的 import edges，不是函数调用边。
- 模块 path 与目录映射唯一、目标活动文件集中的目标包在当前模块内且不受条件构建影响时，边可标为本地、确定、可达。
- 标准库和外部依赖可作为已观察到的 import/外部节点记录，但不能计为本地 reachability。
- build tags、条件文件集合、workspace/nested module 影响解析时，边只能保持 unknown/degraded。
- 解析歧义、缺失目标和 parser errors 不能被静默丢弃，也不能升级为 value-confirmed。
- 目标绑定的图只对该目标的活动文件集成立，不是跨 `windows/amd64`、`linux/amd64`、`darwin/arm64` 的 universal graph。

## 4. Go 测试证据契约

### 4.1 命令边界

Gate 只接受一个**绝对路径** Go 可执行文件和窄 `go test` 命令。ANO 负责追加并独占：

- `-json`
- `-count=1`

调用方不得通过 PATH 替换 Go executable，不得自带或改写 ANO 的结果通道，不得用其他 runner、reporter 或自定义输出替代该命令形状。

### 4.2 输出完整性和结果判定

适配器必须消费完整的 JSON 测试事件流，并交叉核对完整的 test/package 结果。以下任一情况都 fail-closed，不能通过：

- skip 或其他未执行测试状态；
- no-test / 未收集到测试；
- 测试失败、package 失败或命令非成功完成；
- JSON 畸形、事件不完整或结果互相矛盾；
- 输出被截断、提前结束或缺少所需 test/package 结果。

“解析出部分通过事件”不等于成功；成功必须同时满足命令成功、完整 JSON 流、完整 test/package 结果和无阻止状态。证据记录命令形状、退出状态、完整性和计数，但证据身份不是密码学签名。

## 5. CI 决定

保留现有 `.github/workflows/ci.yml` 的 3 个操作系统 × 2 个 Node 版本矩阵和其他步骤。在同一矩阵 job 中使用 `actions/setup-go@v7` 安装 Go `1.27.5`，并在 `npm test` 步骤设置：

```yaml
ANO_TEST_GO_REQUIRED: '1'
```

该环境变量使控制器注入的 Go 集成测试成为必需项；不得通过静默 skip 将缺少 Go 或 Go 结果缺失变成通过。既有 Python lane、构建、coverage、schema、文档检查和 smoke 步骤保持不变。

## 6. 验收边界与状态

仓库夹具、自动化测试和 CI lane 只能证明实现路径可运行，不能替代真实项目验收。由于本次没有提供目标源码根，真实 `af-harness` acceptance 为 **pending**；不得写成已完成真实 Go 项目验收，也不得据此升级真实项目支持声明。

后续真实验收至少需要一个用户明确指定的 target root，在只读/受控副本中核对：

- 单根 `go.mod` 发现与包边；
- 本地 import reachability 与 unknown/degraded 计数；
- workspace、nested module、build-tag、歧义和 parser-error 降级；
- go test 的完整 JSON/test/package 证据及 skip/no-test/failure/malformed/truncated fail-closed 行为。

真实项目验收仍需具名人工确认；CI 通过不构成发布、cutover 或人工放行授权。

## 7. 不在本 ADR 范围内

- Go L2 调用图、语句级/分支级覆盖和运行时追踪；
- workspace、多模块合并或条件构建语义的猜测性解析；
- 其他 Go 测试框架或自定义结果通道；
- 跨语言边；
- 真实 `af-harness` 项目验收、生产发布和 cutover。
