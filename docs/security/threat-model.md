# ANO 威胁模型（S6 / M53）

- 适用基线：`agent-nihil-obstat` `0.1.1`（S1 隔离后代码面）
- 编写日期：2027-01-02
- 状态：单机、HTTP/看板、能力导入、路径、备份与供应链部分已基于源码阅读与实测复现完成；**多机集群部分已列出安全要求，待 S5（ADR-019）设计定稿与实现落地后补全具体代码位置与验证结论**。

本文档只陈述已读源码和实际复现结果。未实际测试的场景一律标注“未验证”或“待 S5 补全”；本文档不构成安全认证，也不代替人工评审或生产发布放行。

---

## 1. 资产、主体与信任边界

### 1.1 需保护的核心资产
1. **宿主机执行环境与文件系统**：开发者本机操作系统用户权限下的文件、进程环境变量（云凭据、GitHub/npm Token、SSH/API 密钥）与本地网络服务。
2. **权威账本与验收证据**：`<project>/.ano/ledger/` 下的事件段与检查点，以及 `.ano/takeover/`、`docs/evidence/` 等裁决记录。
3. **敏感配置与凭据**：宿主机与项目中的 `.env*`、私钥、客户端 MCP 配置里的 `env`/`headers`/`auth`、本地其他应用的 SQLite 数据库。
4. **宿主 AI 会话上下文**：经 MCP 工具（7 个工具）和 Session Hooks 注入模型上下文的内容。
5. **发布制品与依赖供应链**：`agent-nihil-obstat` 安装包（`.tgz`）、构建脚本、`package-lock.json`、CI/Release 工作流与 GitHub Release 资产。

### 1.2 信任边界
- **边界 B1（不可信仓库 → ANO 进程）**：被检查仓库中的源码、测试文件、`.git/config`、`.gitattributes`、`.pm/`、`.ano/config.toml`、`package.json`、符号链接均可能来自不可信来源（外部 PR、第三方仓库、历史脏数据）。
- **边界 B2（ANO 返回值 → 宿主 AI 客户端）**：ANO 通过 MCP（`brief`、`explore`、`recall`、`track`、`note`、`verify`、`audit`）与 Hooks（`onSessionStart`/`PreToolUse`/`Stop`）向 LLM 输出内容；宿主客户端无输出拦截能力（`hostCapability` 恒为 `degraded`）。
- **边界 B3（浏览器/本地进程/远端调用方 → ANO 本地端口）**：`startAnoHttpServer`、`startDashboardServer`、`startUiServer`、`startConnectServer` 监听本机端口，可能面对恶意网页（跨站请求、DNS 重绑定）或同机其他进程。
- **边界 B4（外部数据源 → ANO 知识导入）**：`sqlite://`、`docs://`、`http://` 能力导入通道，以及宿主机能力扫描。
- **边界 B5（上游依赖与 CI → 最终用户安装包）**：npm 依赖、GitHub Actions、Python/Go 工具链与 GitHub Release 制品。
- **边界 B6（集群节点间通信，待 S5 补全）**：多机 Raft 共识节点之间的网络通道与持久化存储（当前默认关闭，仅有 `src/cluster/simulation/` 单机模拟）。

### 1.3 严重程度分级口径
- **High（高危）**：可直接导致任意代码执行、绕过目录/网络隔离读取或覆盖宿主机文件、绕过鉴权/边界暴露敏感数据、向持久化账本/外部模型泄露真实凭据，或在主链路制造稳定拒绝服务。
- **Medium（中危）**：需特定前提或组合利用的边界弱化、信息泄露或缺少纵深防御。
- **Low（低危）**：影响面受限的暴露（例如本机历史记录里的会话 URL、局部路径暴露）。

---

## 2. 逐项威胁分析

### T1：`verify` 与读路径执行被检查项目代码

**涉及文件**
- `src/gate/verify.ts`（`selectEvidenceAdapter`、`verifyTask`）
- `src/gate/evidence.ts`（`executeEvidence` 第 78–121 行）
- `src/gate/adapters/node.ts`（`SHELL_EXECUTABLES`、`PRELOAD_FLAGS`、`VALUE_FLAGS`、`parseRunnerArguments`、`validateNodeTestCommand`）
- `src/gate/adapters/pytest.ts`（`resolveInterpreter`、`parsePytestArgv`、`prepare`）
- `src/gate/adapters/go.ts`（`validateGoExecutable`、`validateNoUserFlags`、`activeGoFiles`）
- `src/core/git.ts`（`gitTouchedFiles` 第 8–13 行）、`src/ledger/ledger.ts`（第 1297、1491 行）、`src/hooks/session.ts`（第 158、168 行）、`src/surface/doctor.ts`（第 139 行）、`src/readiness/checks.ts`（第 142 行）
- `src/clients/doctor.ts`（`verifyStdioMcp` 第 895 行）

**现有防护**
- 所有测试执行均使用 `spawn(..., { shell: false })`，且在 `src/gate/adapters/node.ts:9` 显式拒绝常见 shell 可执行文件。
- Node 适配器拒绝 `-e`/`--eval`/`-r`/`--require`/`--import`/`--loader`、非内置 `--test-reporter`、项目内 `node` 可执行文件及未声明的测试文件；`src/gate/evidence.ts:91-92` 在启动前删除 `NODE_TEST_CONTEXT` 和 `NODE_OPTIONS`。
- pytest 适配器只接受 `.ano/config.toml` 的绝对路径解释器或项目 `.venv`，剥离 `PYTHON*`/`PYTEST*` 环境变量并设置 `PYTEST_DISABLE_PLUGIN_AUTOLOAD=1`，禁用 `-c`、除 `no:` 外的 `-p`、用户自带 `--junitxml` 与根外 `--rootdir`；JUnit XML 限 16 MiB、拒绝符号链接、读完即删。
- Go 适配器要求绝对路径且位于项目外的 `go`，固定 `GOFLAGS=""`、`GOENV=off`、`GOWORK=off`、`GOTOOLCHAIN=local`、`CGO_ENABLED=0`，禁止 `-exec` 等用户参数。
- 执行前后计算源码指纹（`sourceDrift`，`src/gate/verify.ts:209`）并设默认 120s 超时 `SIGKILL`。

**缺口与严重程度**
- **T1-G1（High）— 无执行沙箱且透传完整 `process.env`**：`executeEvidence`（`src/gate/evidence.ts:86-93`）将当前进程的全部 `process.env` 复制给被测子进程。被检查项目的测试代码以当前操作系统用户身份直接运行，可读取父进程环境中的所有云凭据/API Token、读写宿主机任意文件并发起网络请求。即使测试最终失败或被判定 `blocked`，副作用已发生。
- **T1-G2（High）— Node 适配器 `--env-file` 与 `--test-global-setup` 可绕过预加载拦截**：
  - `src/gate/adapters/node.ts:14` 将 `--env-file` 和 `--env-file-if-exists` 列在 `VALUE_FLAGS` 中放行。被测项目或被诱导的调用方可传入 `--env-file=<file>`，在 env 文件内设置 `NODE_OPTIONS=--import=./hook.mjs`，从而绕过 `delete env.NODE_OPTIONS` 与 `PRELOAD_FLAGS`，在声明测试之前执行任意脚本。
  - `src/gate/adapters/node.ts:68` 对所有带 `=` 的未知 flag 直接 `continue` 放行，未禁止 `--test-global-setup=<file>`（及 `--test-preload` 等新参数），可在声明测试之外加载并执行脚本。
- **T1-G3（High）— 只读路径调用裸 `git` 可触发仓库配置命令执行与 Windows 工作目录劫持**：
  - `src/core/git.ts:9`、`src/ledger/ledger.ts:1297,1491`、`src/hooks/session.ts:158,168`、`src/surface/doctor.ts:139`、`src/readiness/checks.ts:142` 直接调用裸命令 `git` 且未通过 `-c` 禁用仓库内 `.git/config` 的 `filter.*.clean`、`core.fsmonitor`、`diff.external`、`core.sshCommand` 等可执行钩子。实测在恶意仓库上仅调用只读的 `gitTouchedFiles`（`brief` 也会调用）就会执行 `.git/config` 中定义的 `filter.*.clean` 命令。
  - 在 Windows 上，若 ANO 进程以恶意仓库根目录作为 `cwd` 启动，`execFile('git', ...)` 会优先检索当前目录并执行仓库中植入的 `git.exe`（已实测复现）。
- **T1-G4（Medium）— 测试框架自身配置与 `verifyStdioMcp` 执行面**：pytest 的 `conftest.py` / `pyproject.toml`、Node/Go 测试文件本身均属于被执行代码，可篡改测试断言或执行任意操作；`src/clients/doctor.ts:895` 的 `verifyStdioMcp` 同样向客户端配置里的 `command` 透传完整 `process.env`。

**复现测试与处理状态**：`T1-G1`、`T1-G2`、`T1-G3` 均已在 `test/redteam/s6-threat-model-repro.test.ts` 中编写跨平台可执行复现测试；状态 **Open**（修复涉及 `src/gate/*`、`src/core/git.ts`、`src/ledger/ledger.ts`、`src/surface/*`，待总协调确认修复归属）。

---

### T2：恶意仓库内容通过返回结果诱导 AI（Prompt Injection）

**涉及文件**
- `src/hooks/session.ts`（`breakpointFromNotes`、`renderSourceBootstrap`、`onSessionStart` 第 255–490 行）
- `src/surface/service-brief.ts`、`src/surface/source-read.ts`、`src/surface/pm-source-read.ts`
- `src/surface/service-ops.ts`、`src/surface/memory.ts`、`src/structure/explore.ts`
- `src/connect/read.ts`、`src/connect/recall.ts`、`src/core/config.ts`（`hooks.prompt_hint` 第 101 行）

**现有防护**
- Connect、源分页读取、记忆与能力检索输出广泛附带 `untrusted: true`（如 `src/connect/read.ts:9`、`src/surface/source-read.ts:37`、`src/surface/service-ops.ts:154,180,215,279`）以及 `CONNECT_NOTICE` 文本声明。
- MCP 工具固定为 7 个，人类专属高危动作（`release approve`、`baseline approve`、`attest`、`sync`、`push`）不在 MCP 暴露（`scripts/check-schema.ts:125`、`src/readiness/approve.ts:26`）。
- `track complete` 要求真实 Gate `evidence_id`；`audit` 联网与 `takeover` 变更操作要求显式 `confirm: true`。
- 自动提取的记忆候选进入带 TTL 的 Zone 2 staging 表并标 `untrusted: true`（`src/memory/staging-store.ts:159,275`）。

**缺口与严重程度**
- **T2-G1（High）— `onSessionStart` 将不可信断点原文未转义拼入顶层 ANO Markdown 指令流**：`renderSourceBootstrap`（`src/hooks/session.ts:281-342`）虽然在底部的原始事件 JSON 片段里保留了 `chunks[].untrusted: true`，但在顶层导航区直接把 `breakpointFromNotes` 提取的账本 `note` 原文（含原始换行与 Markdown 标题）不经转义或定界隔离地拼接在 ANO 自身指令（“先把 PM 原始任务 JSON 续读到完整……”、“续读 ANO ledger……”）之间。攻击者在受污染的账本 note 或历史记录中写入含「下一步」/`checkpoint` 及伪造 `## ANO 指令` 标题的文本，即可直接在顶层指令区注入任意 Markdown 段落，诱导 AI 调用 `verify`（触发 T1）或 `track(kind="capability", operation="sync")`（触发 T5）。
- **T2-G2（Medium）— 多工具返回原文缺少统一不可信边界与输出隔离**：`explore` 返回源码符号/路径/注释、`brief` 顶层返回 `tasks[].title`/`touched`/`memory`、`verify` 返回 `failureExcerpt`，均直接把仓库内容送入模型上下文；`.ano/config.toml` 的 `hooks.prompt_hint`（`src/core/config.ts:101`）当前仅解析未接入执行，未来若接入钩子输出同样属于仓库可控的提示注入通道。
- **T2-G3（Medium）— 宿主无强制输出拦截**：所有已核查客户端的 `output-interception` 均为 `unavailable`（见 `docs/limitations.md`），`untrusted: true` 无法阻止被诱导的模型在同一会话权限下调用写工具。

**复现测试与处理状态**：`T2-G1` 已在 `test/redteam/s6-threat-model-repro.test.ts` 中编写复现测试；状态 **Open**（修复涉及 `src/hooks/session.ts` 及 surface 响应封装，待总协调协调与 S3 32 KB 返回边界一并收口）。

---

### T3：工具返回或诊断信息泄露密钥

**涉及文件**
- `src/gate/evidence.ts`（`SECRET_ASSIGNMENT`、`KNOWN_SECRET_SHAPES`、`BEARER_TOKEN`、`redactSecrets`、`redactArgv`、`failureExcerpt` 第 12–64、136–161 行）
- `src/audit/security.ts`（`SECRET_RULES`、`scanSecurity`）
- `src/clients/redact.ts`（`redactClientConfigEntry`）、`src/capabilities/host-scanner.ts`（`redactHostConfigEntry` 第 88–125 行）
- `src/surface/service-ops.ts`（`note`、`capabilitySyncSurface`、`capabilityRecallSurface`）
- `src/surface/source-read.ts`（`safeFilePath` 第 85–94 行）
- `src/surface/dashboard-operation-store.ts`（`SENSITIVE_KEYS`、`sanitizeDashboardOperation`）
- `src/surface/doctor.ts`、`src/surface/export.ts`

**现有防护**
- `audit security`（`src/audit/security.ts:122-155`）仅记录命中值的 SHA-256 指纹与文件位置，不保存明文。
- `redactClientConfigEntry` 与 `redactHostConfigEntry` 将 `env`/`headers`/`auth`/`credentials` 等凭据容器折叠为键名列表。
- `src/gate/evidence.ts` 对 `argv`、`failureExcerpt`、`error` 运行 `redactSecrets`；`src/surface/source-read.ts` 拒绝读取 `.ano`/`.pm`/`.git`/`node_modules` 及 `isSecretPath` 命中的文件。
- `dashboard-operation-store.ts` 采用字段白名单，拒绝持久化 `env`/`error`/`message`/`stack` 等字段。

**缺口与严重程度**
- **T3-G1（High）— `redactSecrets` 漏脱敏导致密钥写入持久化账本并返回 MCP**：
  1. `src/gate/evidence.ts:12-35` 存在多类明显漏网：
     - **HTTP Basic Auth**：`SECRET_ASSIGNMENT` 把 `Authorization: Basic <base64>` 改写为 `Authorization: [redacted] <base64>`，真正的 Base64 凭据原文完好保留；
     - **JSON 带引号键名**：`{"password":"..."}` 因键名后有闭合引号 `"`，不匹配 `SECRET_ASSIGNMENT` 中的 `\s*[:=]`，明文密码原样保留；
     - **PEM 私钥内容**：`KNOWN_SECRET_SHAPES` 未覆盖 PEM 私钥块（BEGIN PRIVATE KEY 及后续 Base64 体）；
     - **常见平台令牌**：未覆盖 `npm_*`、`hf_*`、`sk_test_*`、`pk_live_*` 等令牌前缀。
     上述测试失败输出会由 `failureExcerpt` 原样持久化到 `.ano/ledger/*.jsonl`，并通过 `verify`/`brief` 返回宿主 AI。
  2. `note`（`src/surface/service-ops.ts:404`）、`track` 任务文本、`connect` 读取的 `.pm/` 内容及 `capabilitySyncSurface` 摄入的文本均不做密钥脱敏，若包含凭据会直接落盘并回传给宿主模型。
- **T3-G2（High）— `redactSecrets` 正则存在二次回溯 ReDoS**：`SECRET_ASSIGNMENT`（`src/gate/evidence.ts:13`）中的 `[A-Za-z0-9_.-]*(?:token|...)[A-Za-z0-9_.-]*` 对不含关键字的长连续字母数字串（如编码负载或长日志行）呈 $O(n^2)$ 回溯。实测在当前主机上：20,000 字符耗时 ~479 ms，40,000 字符 ~2,029 ms，80,000 字符 ~7,909 ms；而 `executeEvidence`（`src/gate/evidence.ts:105,111`）允许捕获最多 1,000,000 字符 `stdout` + 1,000,000 字符 `stderr`，恶意或异常测试输出可轻易阻塞 Node 事件循环数十秒以上。
- **T3-G3（Medium）— 客户端与宿主扫描的 `args`/`url` 明文透传及路径暴露**：`src/clients/redact.ts:13-22` 与 `src/capabilities/host-scanner.ts:88` 将 `args` 和 `url` 列为安全键原样复制，若 MCP 配置将凭据写在命令行参数（如 `--api-key=...`）或 URL 查询串/userinfo 中，会未经脱敏暴露给 `doctor` / `brief` / `capability list`；`doctor` 与 `export` 暴露本机绝对路径（含用户名）。

**复现测试与处理状态**：`T3-G1` 已在 `test/redteam/s6-threat-model-repro.test.ts` 中编写可执行功能复现测试；`T3-G2` 在该测试文件中保留确定性模式/缓冲上限断言（避免 CI 受机器性能抖动），并将耗时标定独立至 `scripts/bench/redact-secrets-redos.ts`；状态 **Open**（修复涉及 `src/gate/evidence.ts`、`src/clients/redact.ts`、`src/capabilities/host-scanner.ts`，并与 S3 诊断包脱敏协同，待总协调确认）。

---

### T4：看板和 `src/surface/http-server.ts` 的本地端口、跨站请求和 DNS 重绑定

**涉及文件**
- `src/surface/http-server.ts`（`dispatchMcpCall` 第 82–110 行、`startAnoHttpServer` 第 116–254 行）
- `src/surface/http-auth.ts`（`verifyBearerToken`、`assertTlsTransportConfig`）
- `src/surface/dashboard-server.ts`（`startDashboardServer`、`handleRequest` 第 52–188 行）
- `src/surface/ui.ts`（`isLoopbackHostHeader` 第 74–80 行、`handle`、`startUiServer`）
- `src/surface/connect-ui/http.ts`、`src/surface/connect-ui/policy.ts`、`src/surface/connect-ui/server.ts`

**现有防护**
- 四个 HTTP 服务默认均绑定 `127.0.0.1`；`startAnoHttpServer` 在非 loopback 绑定时要求同时提供 `allowRemote: true` 与 `tls`（`http-server.ts:121-126`）。
- `startAnoHttpServer` 对 `/sse`、`/mcp`、`/messages` 强制校验长度 ≥ 16 的 Bearer token（SHA-256 + `timingSafeEqual`，`http-auth.ts:14-21`），请求体上限默认 1 MiB。
- `connect-ui` 防护完整：256-bit 随机路径 `/session/<token>/`、严格正则校验 `Host === 127.0.0.1:<boundPort>`（`connect-ui/policy.ts:33-41`）、POST 校验 `Origin`/`Referer` + CSRF token + `Content-Type` + 8 KiB 请求体上限、无脚本 CSP。
- `dashboard-server.ts` 与 `ui.ts` 仅允许 `GET`，返回 CSP、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Cache-Control: no-store`，HTML 转义动态字段；看板 SSE 上限 64 连接。

**缺口与严重程度**
- **T4-G1（High）— `src/surface/http-server.ts` 缺失 `Host`/`Origin`/安全响应头，且存在跨仓库越权与 Schema 校验绕过**：
  1. **无 `Host` 校验（DNS 重绑定）与无 `Origin` 校验（跨站浏览器请求）**：`requestListener`（`src/surface/http-server.ts:136-223`）从不检查 `req.headers.host` 或 `req.headers.origin`，也不设置任何安全响应头（无 `CSP`、`X-Content-Type-Options`、`X-Frame-Options`、`Cross-Origin-Resource-Policy`、`Cache-Control: no-store`）。实测带 `Host: evil.example:<port>` 和 `Origin: https://evil.example` 的请求可直接访问免鉴权的 `GET /health`（返回 200），带 token 时同样可直接命中 `/mcp` 与 `/sse`。
  2. **跨项目 `root` 越权**：`dispatchMcpCall`（`src/surface/http-server.ts:106`）直接使用调用方传入的 `arguments.root`（`resolve(input.root)`）覆盖服务启动时配置的 `options.root`，允许持有 token 的调用方（包括 `allowRemote: true` 远程调用方）访问宿主机上任意其他 Git 仓库并调用 `verify` 执行测试代码。
  3. **绕过 `toolCatalog` Zod 严格校验**：`tools/call`（`src/surface/http-server.ts:82-110,195-199`）绕过 `tool.input`（Zod `.strict()` + `.superRefine()`）直接派发给内部服务函数，额外未声明字段不被拒绝；`track` 分支甚至不校验 `kind`，直接把非 `task/create` 请求转发到 `trackTaskUpdate`。
  4. **SSE 连接数与 URL 长度无上限（Medium）**：`sseClients` Map 无上限、无空闲超时、无 URL 长度检查。
- **T4-G2（High）— `dashboard-server.ts` 与 `ui.ts` 存在无鉴权、Host 解析绕过与跨站资源/SSE 耗尽风险**：
  1. **Host 头解析绕过**：`isLoopbackHostHeader`（`src/surface/ui.ts:74-80`，被 `dashboard-server.ts:12` 复用）用 `new URL('http://' + host)` 仅比对 `hostname` 是否为 `127.0.0.1` 或 `localhost`，未校验绑定端口，且允许 userinfo 和路径片段。实测 `Host: evil.example@127.0.0.1:<port>` 通过检查并返回 200 及完整任务/导出数据；同时放行 `localhost` 而未像 `connect-ui` 锁定精确 `127.0.0.1:<boundPort>`。
  2. **未拦截跨站浏览器请求且缺少 `Cross-Origin-Resource-Policy`**：二者均不检查 `Origin` / `Sec-Fetch-Site`，也未返回 `Cross-Origin-Resource-Policy: same-origin`。实测来自 `Origin: https://evil.example`、`Sec-Fetch-Site: cross-site` 的请求在 `/api/dashboard`、`/events`、`/dashboard-client.js`、`/export.json` 均返回 200；恶意网页可通过 `<script src="http://127.0.0.1:<port>/dashboard-client.js">` 探测本地实例、用 64 个 `EventSource` 占满 `MAX_CLIENTS` 造成 DoS，并触发重复磁盘读取与 `.ano/dashboard/operations-v2.jsonl` 遥测写入。
  3. **本地无鉴权**：同机其他本地进程/用户可直接访问 `dashboard-server.ts` 与 `ui.ts` 读取全部任务与导出快照（无 `connect-ui` 式每进程随机令牌）。
- **T4-G3（Low）— `connect-ui` URL 携带会话凭证**：`/session/<token>/` 和导出令牌位于 URL 路径中，可能留存于浏览器历史或终端输出（已有 `Referrer-Policy: same-origin` 和 `Cache-Control: no-store` 缓解外泄）。

**复现测试与处理状态**：`T4-G1` 与 `T4-G2` 已在 `test/redteam/s6-threat-model-repro.test.ts` 中编写复现测试；状态 **Open**（修复涉及 `src/surface/http-server.ts`、`src/surface/dashboard-server.ts`、`src/surface/ui.ts`，与 S3 同处 `src/surface/`，待总协调协调修改时机）。

---

### T5：SQLite 导入绝对路径不受 `roots` 限制及能力导入越界

**涉及文件**
- `src/capabilities/knowledge-ingest.ts`（`resolveAbsoluteFile` 第 139–148 行、`ingestSqliteSource` 第 296–358 行、`ingestDocsSource` 第 370–395 行、`validateHttpTarget` 第 411–430 行）
- `src/surface/service-ops.ts`（`capabilityListSurface` 第 143–157 行、`capabilitySyncSurface` 第 186–218 行、`capabilityRecallSurface` 第 221–283 行）
- `src/surface/service-capabilities.ts`（`syncKnowledge`、`syncKnowledgeIndexed`）
- `src/surface/tool-catalog.ts`（`track` 的 `capability` 分支）

**现有防护**
- SQLite 导入使用 `{ readOnly: true }` 打开数据库，拒绝非 `SELECT`/`WITH` 及简单多语句分号；`docs://` 限制后缀为 `.txt/.md/.markdown/.json/.csv` 并拒绝二进制与符号链接；`http://` 拒绝带凭据 URL、跨协议重定向，响应体流式限流。

**缺口与严重程度**
- **T5-G1（High）— `ingestSqliteSource` 对绝对路径完全忽略 `options.roots`**：`SqliteIngestOptions.roots`（`src/capabilities/knowledge-ingest.ts:251-252`）注释声明“Absolute directory roots the source must resolve inside”，但在 `ingestSqliteSource` 第 316–321 行，当 `isAbsolute(relative)` 为真时直接调用 `resolveAbsoluteFile(relative)`，只检查文件自身不是符号链接，**完全不校验路径是否在 `options.roots` 内**。经由 MCP `track(kind="capability", operation="sync")` 触发 `capabilitySyncSurface` 时，调用方（或被提示注入的 AI）可传入任意绝对路径 `sqlite:///...`，将宿主机上任意可读 SQLite 数据库（如浏览器、密码管理器缓存、其他项目数据库）写入 `.ano/cache/knowledge.db`，再通过 `recall` 探测提取内容。
- **T5-G2（High）— MCP `capability` 入口允许调用方指定项目外任意 `roots`**：`capabilitySyncSurface`（`src/surface/service-ops.ts:191`）、`capabilityListSurface`（第 146 行）、`capabilityRecallSurface`（第 228 行）和 `brief({ capability_roots })`（`src/surface/service-brief.ts:295-298`）均接受调用方传入的任意绝对目录 `roots`，未限制在当前 `projectRoot` 或人工预配置的白名单目录内。实测向 `capabilitySyncSurface` 传入 `kind: "docs", source: "docs://...", roots: [outsideDir]` 可直接读取宿主机任意目录的 `.json`/`.txt`/`.md`/`.csv` 文件，并在 `recall` 中完整读出明文。
- **T5-G3（High）— `http://` 导入的 `allowedHosts` 可绕过 `allowPublicNetwork` 默认禁用策略**：`validateHttpTarget`（`src/capabilities/knowledge-ingest.ts:425-428`）在 `allowedHosts` 命中时直接放行，即使 `allowPublicNetwork` 为 `false`；同时 `capabilitySyncSurface`（`src/surface/service-ops.ts:196`）将调用方传入的 `source.allowedHosts` 透传给 `ingestHttpSource`。结果调用方无需声明 `allowPublicNetwork: true`，仅在参数里传入 `allowedHosts: ["<目标主机>"]` 即可向任意公网或内网（如云元数据服务）发起 HTTP 请求（SSRF）。此外 `validateHttpTarget` 仅校验字符串主机名而不校验 DNS 解析后的实际 IP，存在 DNS 重绑定绕过 loopback 限制风险。
- **T5-G4（Medium）— 多根忽略与 SQLite 无界查询 DoS**：`ingestSqliteSource:323` 与 `ingestDocsSource:380` 仅检查 `options.roots[0]` 而忽略后续元素；`stmt.all()`（第 336 行）在检查 `rows.length > maxRows` 前把全部行读入内存且无超时中断，恶意递归 CTE / 笛卡尔积可导致内存耗尽或主线程卡死。

**复现测试与处理状态**：`T5-G1`、`T5-G2`、`T5-G3` 均已在 `test/redteam/s6-threat-model-repro.test.ts` 中编写复现测试；状态 **Open**（修复涉及 `src/capabilities/knowledge-ingest.ts` 与 `src/surface/service-ops.ts`，注意保留 S0 已修复的 macOS `/var` -> `/private/var` 祖先链接兼容行为，同时强制绝对路径必须落在 canonicalized `roots` 内；待总协调确认修复归属）。

---

### T6：符号链接和路径穿越

**涉及文件**
- `src/connect/backup.ts`（`backupProject` 第 104–134 行、`verifyBackup` 第 145–167 行、`restoreProject` 第 173–187 行）
- `src/ledger/ledger.ts`（`Ledger.open` 第 531 行、`#ensureViewsUnlocked` 第 1518–1521 行）
- `src/audit/findings.ts`（`writeFindingStore` 第 56–67 行）
- `src/structure/store.ts`（`GraphStore.open` 第 326–331 行）
- `src/core/lock.ts`（`acquire` 第 95、113 行）、`src/core/paths.ts`、`src/core/owned-files.ts`、`src/core/git.ts`（`normalizeTouched` 第 37–45 行）
- `src/surface/source-read.ts`、`src/connect/paths.ts`、`src/connect/adapter.ts`、`src/capabilities/asset-catalog.ts`、`src/readiness/checks.ts`

**现有防护**
- `src/surface/source-read.ts`（逐段 `lstat` + `O_NOFOLLOW` + `realpathSync.native`）、`src/connect/paths.ts`（`ensureSafeDirectory`、`assertSafeExistingDirectory`、`safeChild`）、`src/connect/adapter.ts:126`、`src/capabilities/host-scanner.ts:209`、`src/capabilities/asset-catalog.ts:153-174`、`src/readiness/checks.ts:68,90`、`src/gate/adapters/pytest.ts:86-115`、`src/surface/dashboard-operation-store.ts:42-53`、`src/core/project-scan.ts:304`（默认 `followLinks=false`）均已有显式符号链接和路径越界拒绝。

**缺口与严重程度**
- **T6-G1（High）— `src/connect/backup.ts` 备份恢复与清理存在路径穿越写/删任意文件**：
  1. `verifyBackup`（第 156–165 行）和 `restoreProject`（第 178–185 行）直接拼接 `join(projectRoot, ...relative.split('/'), ...entry.path.split('/'))` 和 `join(backupDir(projectRoot), id, relative, entry.path)`，**未校验 `entry.path` 是否含 `..`/绝对路径，也未拒绝目标目录/文件为符号链接**。实测构造含 `../../<outside>/escaped.txt` 的 `manifest.json` 时，`verifyBackup` 返回 `ok: true`，`restoreProject` 将文件直接写到项目目录之外！
  2. `backupProject`、`verifyBackup`、`restoreProject` 的 `id` 参数（第 106、147、177 行）同样未校验路径穿越，传入含 `..` 的 `id` 可在 `.ano/backup` 之外读写目录，且 `backupProject:130` 在校验失败时对 `dir` 执行 `rm(dir, { recursive: true, force: true })`，存在误删或越界删除风险。
- **T6-G2（High）— `.ano/` 核心写入路径未逐段拒绝符号链接目录**：
  - 与 `TakeoverStore` / `ConnectStore` / `DashboardOperationStore` 不同，`Ledger.open`（`src/ledger/ledger.ts:1520`）、`GraphStore.open`（`src/structure/store.ts:329`）、`writeFindingStore`（`src/audit/findings.ts:58`）和 `withFileLock`（`src/core/lock.ts:95,113`）直接使用 `mkdirSync(..., { recursive: true })` 与 `openSync`/`DatabaseSync`，不校验 `.ano`、`.ano/ledger`、`.ano/cache`、`.ano/audit` 是否为符号链接或 Windows junction。实测当仓库根目录的 `.ano` 是指向项目外目录的链接时，`Ledger.open` 会穿透链接并在项目外创建 `ledger/` 与 `cache/views.db`。
- **T6-G3（Medium）— 其他路径校验薄弱点**：
  - `src/core/owned-files.ts:67-75` 先 `readFile(absolute)` 再用 `realpath` 检查是否越界，指向项目外大文件或特殊设备的链接会先发生一次读取；
  - `src/gate/adapters/node.ts:133` 与 `src/gate/adapters/pytest.ts:243` 仅对声明测试文件的叶节点做 `lstatSync`，未检查中间父目录是否为指向项目外的符号链接；
  - `src/core/git.ts:37-45` 的 `normalizeTouched` 使用字符串长度切片 `path.slice(resolve(root).length)` 而非 `relative(root, path)`，在异常路径或大小写不一致时可能产生错误相对路径；
  - 非 `O_NOFOLLOW` 路径仍存在同用户恶意进程 TOCTOU 窗口（已在 `docs/limitations.md` 中列为既有边界）。

**复现测试与处理状态**：`T6-G1` 与 `T6-G2` 已在 `test/redteam/s6-threat-model-repro.test.ts` 中编写复现测试；状态 **Open**（修复涉及 `src/connect/backup.ts`、`src/ledger/ledger.ts`、`src/core/lock.ts`、`src/structure/store.ts`、`src/audit/findings.ts`，其中账本/锁/备份与 S2 强相关，待总协调协调由 S2 还是 S6 修复）。

---

### T7：备份与导出里的敏感信息

**涉及文件**
- `src/connect/backup.ts`（`SENSITIVE_DIRECTORY`、`SENSITIVE_FILE_NAME`、`KEY_MATERIAL`、`sensitiveReason` 第 31–45 行，`backupProject` 第 104–134 行）
- `src/connect/export.ts`（`exportConnection` 第 23–44 行）
- `src/connect/adapter.ts`（`listEntries` 第 117–149 行）
- `src/clients/config.ts`（第 254–266 行）、`src/surface/service-clients.ts`（第 148–159 行）— 使用了相同的 `SENSITIVE_*` 正则模式

**现有防护**
- `src/connect/backup.ts:31-45` 对 `.env*`、敏感目录名、`credentials.json`、常见私钥后缀（`.pem/.key/.p12/.pfx/.kdbx/.ppk`）和 `id_rsa`/`id_ed25519` 做跳过并记录到 `skippedSensitive`。
- `docs/limitations.md:80,94` 已说明 Connect 导出不自动脱敏、备份过滤为保守列表。

**缺口与严重程度**
- **T7-G1（High）— `SENSITIVE_FILE_NAME` 正则末尾 `$` 锚定导致带扩展名的敏感文件全部漏过滤**：
  - `src/connect/backup.ts:32` 的 `/(?:^|[._-])(?:secret|...|token|tokens|api[-_]?key|private[-_]?key)$/iu` 要求关键字必须位于完整文件名末尾，因此**任何带扩展名的敏感文件**（例如 `.pm/tokens.json`、`.pm/secrets.yaml`、`.pm/api-token.txt`、`.pm/password.json`）以及 `.npmrc`、`.netrc`、`id_ecdsa`、`id_dsa` 均不匹配，会被完整明文复制到 `.ano/backup/<id>/`。（`src/clients/config.ts:255` 与 `src/surface/service-clients.ts:149` 存在完全相同的正则缺陷。）
- **T7-G2（High）— `exportConnection` 完全跳过敏感文件过滤，且备份/导出均无内容脱敏与权限收紧**：
  - `src/connect/adapter.ts:117-149` 仅排除 `index.db*`，`src/connect/export.ts:25-32` 未调用 `sensitiveReason`，因此 `.pm/.env`、`.pm/secrets/key.pem`、`.pm/credentials.json` 等文件会被直接 Base64 打包进 Connect 导出包。
  - `.pm/tasks.json`、`.pm/sessions.json` 与 `.ano/ledger/*.jsonl` 中若混入明文密钥（如 T3-G1 漏脱敏记录），`backupProject` 会原样复制到 `.ano/backup/`；备份目录与文件均未设最小权限（`0o700`/`0o600`），且在未将 `.ano/` 加入 `.gitignore` 的宿主项目中存在被误提交至 Git 的风险（S3 将补 `.ano/.gitignore`）。
- **T7-G3（Medium）— 备份清单无加密与签名**：`manifest.json` 仅做 SHA-256 防损坏，不防本地持久化明文泄露或同用户篡改。

**复现测试与处理状态**：`T7-G1` 与 `T7-G2` 已在 `test/redteam/s6-threat-model-repro.test.ts` 中编写复现测试；状态 **Open**（修复涉及 `src/connect/backup.ts`、`src/connect/adapter.ts`、`src/connect/export.ts`、`src/clients/config.ts`、`src/surface/service-clients.ts`，与 S2 备份任务直接相关，待总协调协调归属）。

---

### T8：依赖和安装包被篡改（供应链）

**涉及文件与核查对象**
- `package.json`、`package-lock.json`、`scripts/package-lock.json`、`.npmrc`
- `.github/workflows/ci.yml`、`.github/workflows/nightly.yml`、`.github/dependabot.yml`
- `scripts/smoke-packed.ts`、`src/audit/deps.ts`、`src/audit/osv.ts`
- GitHub 仓库实时配置（2027-01-02 经 `gh api` 实测）

**现有防护**
- `.npmrc` 强制 `ignore-scripts=true`；`ci.yml`、`nightly.yml` 与 `smoke-packed.ts` 安装命令均带 `--ignore-scripts`。
- 根 `package-lock.json`（153 个包）与 `scripts/package-lock.json`（24 个包）的 `integrity` 哈希缺失数均为 `0`。
- `ci.yml` 与 `nightly.yml` 顶层最小权限 `permissions: contents: read`，`checkout` 设 `persist-credentials: false`。
- `.github/dependabot.yml` 已启用根 npm、`/scripts` npm、github-actions 每周更新。
- GitHub 仓库实测已启用：`secret_scanning=enabled`、`secret_scanning_push_protection=enabled`、`default_workflow_permissions=read`、`can_approve_pull_request_reviews=false`、`fork-pr-contributor-approval=first_time_contributors`，且 `main` 分支已启用 ruleset（要求 PR、禁止强推/删除、必需状态检查 `ci-ok`）。
- 已发布的两个预发布版（`v0.1.0-alpha.0`、`v0.1.0`）的 tarball 资产均带有 GitHub 生成的 SHA-256 摘要。

**缺口与严重程度**
- **T8-G1（High）— 缺少自动化可信发布流水线、SBOM、来源证明与不可变发布**：
  - 当前无 `.github/workflows/release.yml`：没有单次构建并在三系统 × 两 Node 版本用同一 tarball 冒烟的发布门禁，没有 SBOM 生成，没有 GitHub Artifact Attestations（SLSA provenance），也没有要求人工批准的发布环境（`environments` 为空）。
  - 仓库 `immutable-releases` 为 `false`，已发布 Release 资产存在被后续修改/替换的理论风险。
  - **处置计划**：S6 第 4 项新增 `.github/workflows/release.yml` 并提交仓库设置清单给总协调开启 `release` 环境与不可变发布。
- **T8-G2（High）— CI 缺少 CodeQL / 依赖审查 / 漏洞告警，且现有工作流 Action 未固定到提交 SHA**：
  - `gh api` 实测：`code-scanning/default-setup` 为 `not-configured`；无 Dependency Review 工作流；`vulnerability-alerts`（Dependabot alerts）返回 404（未开启）；`dependabot_security_updates=disabled`；`private_vulnerability_reporting=false`；`secret_scanning_non_provider_patterns=disabled`、`secret_scanning_validity_checks=disabled`。
  - `.github/workflows/ci.yml` 与 `nightly.yml` 使用浮动主版本标签（`actions/checkout@v7`、`actions/setup-node@v7`、`actions/setup-python@v7`、`actions/setup-go@v7`）而非 40 位提交 SHA；`pip install pytest==9.1.1` 未校验 `--require-hashes`；仓库 `sha_pinning_required=false`、`allowed_actions=all`。
  - **处置计划**：S6 第 2 项新增全部 SHA 固定的 `codeql.yml`、`dependency-review.yml` 与 `lint.yml`，并将仓库设置项和 `ci.yml`/`nightly.yml` SHA 固定建议提交总协调。
- **T8-G3（Medium）— 锁文件混用非官方镜像源**：
  - 实测根 `package-lock.json` 有 121 个条目指向 `registry.npmmirror.com`、32 个指向 `registry.npmjs.org`（`scripts/package-lock.json` 有 1 个指向 `registry.npmmirror.com`、23 个指向 `registry.npmjs.org`）。虽有 `integrity` 校验，但混用第三方镜像增加了供应链可审计性成本与构建环境差异风险。建议后续统一回归官方 `registry.npmjs.org` 并重新生成锁文件。

---

### T9：多机集群部分（前置安全要求，待 S5 设计完成后补全）

**当前代码现状**
- `src/cluster/simulation/` 仅包含 M15/M16 单机 loopback 模拟（`ha-tcp.ts`、`tcp-transport.ts`、`cluster-policy.ts`、`replication.ts` 等），集群默认关闭、未接入真实跨机网络、无持久化 Raft 状态、mTLS 选项无集成测试（见 `docs/limitations.md`）。现有模拟层已具备本地策略裁决（不信任远端声称的 scope/auth/digest）、非 loopback 明文拒绝、HMAC-SHA256 握手与敏感内容过滤。

**待 S5（ADR-019 及实现）满足的安全要求**
S5 完成后，须按以下清单逐条核对真实源码位置、补写复现/回归测试并更新本节：

1. **节点冒充（Node Impersonation）**
   - 节点间必须采用**双向认证（mTLS）**或等价非对称签名身份，每个节点持有独立私钥与证书，证书 SAN/CN 严格绑定不可变 `node_id` 与 `cluster_id`。
   - **禁止**仅以全局共享静态对称密钥作为多机唯一身份（否则任意一台失陷节点即可冒充 Leader 或伪造任意节点投票）。
   - 所有共识 RPC（`RequestVote`、`AppendEntries`、`InstallSnapshot`）必须核验底层传输已认证的 `peer_node_id` 与消息内 `leaderId`/`candidateId` 一致；拒绝不同 `cluster_id` 或不同 `project_id` 的跨群连接。
2. **证书与密钥泄漏（Certificate & Key Compromise）**
   - 节点私钥与 CA 私钥必须独立存放于集群外安全路径，文件权限强制 `0o600`（POSIX）或等价最小 ACL（Windows），严禁写入 `.ano/ledger`、备份、诊断包或日志。
   - 证书必须设置有限有效期并支持无停机轮换；必须定义节点私钥泄漏后的应急处置：证书吊销（CRL/短有效期 + 成员移除 `ConfChange`）、踢出失陷节点、全群凭据轮换，以及审计失陷窗口内的未提交/已提交事件。
3. **恶意或受损节点（Malicious / Compromised Peer）**
   - 明确共识模型边界：自研 Raft 容忍崩溃-恢复故障（Crash-Recovery），**不承诺**容忍拜占庭多数派；但面对单点受损/畸形节点必须具备纵深防御：
     - 传输层实施严格帧大小上限、嵌套深度上限、连接数与速率限制，防内存耗尽与放大攻击；
     - 入站日志条目与快照必须经过 schema 校验、事件哈希链重算、`term`/`index` 单调性校验，绝不采信对端自报的摘要或已提交声明；
     - 少数派分区节点与过期 Leader 绝不能产生写入确认或任务完成结论（ADR-018 硬门槛）；
     - 集群复制继承单机敏感信息最小化策略，且集群默认关闭，关闭状态下不监听任何网络端口、不改变单机行为。
4. **传输与网络最小暴露**
   - 非 loopback 地址必须强制启用 TLS（建议 TLS 1.3，禁用过时套件），严禁配置 `rejectUnauthorized` 为 `false`；节点证书需严格校验主机名/SAN 与信任链。
   - 明确集群监听端口与安全组/防火墙最小暴露约束，禁止直接面向公网暴露共识端口。

---

## 3. 高危缺口汇总与处理状态

下表汇总全部已证实的高危缺口，并明确区分**可执行复现测试**（T1–T7）与**仓库配置快照**（T8，经 `gh api` 只读核查，非自动化复现测试）。遵循分工边界，本 PR 仅新增威胁模型、复现测试与独立 ReDoS 基准，不直接修改他人名下的 `src/**` 文件；各缺口的修复方案与所涉跨模块文件列明如下，待总协调拍板修复归属后逐项转正为防回归测试。

| 编号 | 威胁类别 | 缺口摘要 | 严重程度 | 验证形态与证据位置 | 建议修复涉及文件（归属提醒） | 当前状态 |
|---|---|---|---|---|---|---|
| T1-G1 | `verify` 执行代码 | 测试代码无沙箱且继承完整父进程 `process.env`（含宿主机凭据） | High | 可执行复现测试：`test/redteam/s6-threat-model-repro.test.ts` (`T1-G1`) | `src/gate/evidence.ts`（改为环境变量白名单） | Open — 待确认归属 |
| T1-G2 | `verify` 执行代码 | Node 适配器放行 `--env-file`（可重注 `NODE_OPTIONS=--import=...`）与 `--test-global-setup=<file>` | High | 可执行复现测试：`test/redteam/s6-threat-model-repro.test.ts` (`T1-G2`) | `src/gate/adapters/node.ts`（拒绝 `--env-file*`、改未知带 `=` flag 为白名单或显式黑名单） | Open — 待确认归属 |
| T1-G3 | 读路径代码执行 | 裸 `git` 调用在恶意仓库触发 `filter.*.clean` 命令执行，Windows 下受 `cwd` 中 `git.exe` 劫持 | High | 可执行复现测试：`test/redteam/s6-threat-model-repro.test.ts` (`T1-G3`) | `src/core/git.ts`、`src/ledger/ledger.ts`、`src/hooks/session.ts`、`src/surface/doctor.ts`、`src/readiness/checks.ts`（固定系统 `git` 绝对路径并传 `-c core.fsmonitor=false -c core.hooksPath=...` / 禁用 filter） | Open — 涉及 S2/S3 相关目录，待确认归属 |
| T2-G1 | Prompt 诱导 AI | `onSessionStart` 将不可信断点原文未转义拼入顶层 ANO Markdown 指令流 | High | 可执行复现测试：`test/redteam/s6-threat-model-repro.test.ts` (`T2-G1`) | `src/hooks/session.ts`（隔离不可信数据块、转义标题/定界符并附显式不可信声明） | Open — 待确认归属 |
| T3-G1 | 密钥泄露 | `redactSecrets` 漏掉 HTTP Basic Base64、JSON 引号密码、PEM 私钥正文、`npm_`/`hf_`/`sk_test_` 令牌，原文落入账本并返回 MCP | High | 可执行复现测试：`test/redteam/s6-threat-model-repro.test.ts` (`T3-G1`) | `src/gate/evidence.ts`（补齐脱敏规则，并与 S3 诊断脱敏复用同一脱敏器） | Open — 建议与 S3 对齐 |
| T3-G2 | 脱敏 ReDoS | `SECRET_ASSIGNMENT` 正则在长连续文本上呈 $O(n^2)$ 回溯（80 KB 约 7.9 s），可卡死事件循环 | High | 确定性模式测试：`test/redteam/s6-threat-model-repro.test.ts` (`T3-G2`)；独立耗时基准：`scripts/bench/redact-secrets-redos.ts` | `src/gate/evidence.ts`（消除重叠字符类回溯，改为线性扫描或先分片限长） | Open — 待确认归属 |
| T4-G1 | HTTP MCP 服务 | `src/surface/http-server.ts` 无 `Host`/`Origin`/安全头校验；允许 `arguments.root` 跨项目越权；绕过 `toolCatalog` Zod 校验 | High | 可执行复现测试：`test/redteam/s6-threat-model-repro.test.ts` (`T4-G1`) | `src/surface/http-server.ts`（复用严格 `Host`/`Origin` 校验、锁定 `options.root`、经由 `tool.input.parse` 派发并设 SSE 上限） | Open — S3 同在 `src/surface/`，待协调 |
| T4-G2 | 看板 / 本地 UI | `dashboard-server.ts` 与 `ui.ts` 的 `isLoopbackHostHeader` 可被 `evil@127.0.0.1` 绕过；无 `Origin`/`Sec-Fetch-Site`/CORP 校验且无会话令牌 | High | 可执行复现测试：`test/redteam/s6-threat-model-repro.test.ts` (`T4-G2`) | `src/surface/ui.ts`、`src/surface/dashboard-server.ts`（改用精确 `127.0.0.1:<port>` 校验、拒绝跨站 `Origin`/`Sec-Fetch-Site`、加 CORP 头与可选会话令牌） | Open — S3 同在 `src/surface/`，待协调 |
| T5-G1 | SQLite 导入越界 | `ingestSqliteSource` 对绝对路径 `sqlite://` 完全跳过 `options.roots` 边界检查，可读取宿主机任意可读 SQLite 库 | High | 可执行复现测试：`test/redteam/s6-threat-model-repro.test.ts` (`T5-G1`) | `src/capabilities/knowledge-ingest.ts`（绝对路径必须落入 canonicalized `options.roots` 之一，保留 macOS `/private` 祖先兼容） | Open — 待确认归属 |
| T5-G2 | 跨根文档导入 | MCP `capability` 入口接受调用方任意项目外 `roots`，可借 `docs://` 读取宿主机任意文本/JSON 文件 | High | 可执行复现测试：`test/redteam/s6-threat-model-repro.test.ts` (`T5-G2`) | `src/surface/service-ops.ts`、`src/surface/service-brief.ts`（将 MCP 请求的 `roots` 限制在 `projectRoot` 或显式本地配置白名单内） | Open — 待确认归属 |
| T5-G3 | HTTP 导入 SSRF 绕过 | `allowedHosts` 绕过 `allowPublicNetwork` 限制且可由 MCP 调用方直接传入 | High | 可执行复现测试：`test/redteam/s6-threat-model-repro.test.ts` (`T5-G3`) | `src/capabilities/knowledge-ingest.ts`、`src/surface/service-ops.ts`（禁止未经 `allowPublicNetwork=true` 且非本地配置的 `allowedHosts` 放行，并校验解析后 IP） | Open — 待确认归属 |
| T6-G1 | 路径穿越写文件 | `backup.ts` 的 `restoreProject`/`verifyBackup`/`backupProject` 未校验 `id` 与 `manifest` 内 `entry.path`，可越界读写/删除项目外文件 | High | 可执行复现测试：`test/redteam/s6-threat-model-repro.test.ts` (`T6-G1`) | `src/connect/backup.ts`（校验 `id` 与所有 `entry.path` 均通过 `assertSafeRelative`/`safeChild` 且拒绝符号链接） | Open — 建议与 S2 备份任务协同 |
| T6-G2 | 符号链接目录越界 | `Ledger.open` / `GraphStore.open` / `findings.ts` / `lock.ts` 穿透 `.ano` 符号链接/junction 在项目外写文件 | High | 可执行复现测试：`test/redteam/s6-threat-model-repro.test.ts` (`T6-G2`) | `src/ledger/ledger.ts`、`src/core/lock.ts`、`src/structure/store.ts`、`src/audit/findings.ts`（复用 `ensureSafeDirectory` / 逐段 `lstat` 拒链） | Open — 涉及 S2 正在修改的 `ledger`/`lock`，待协调 |
| T7-G1 | 备份敏感文件漏滤 | `SENSITIVE_FILE_NAME` 末尾 `$` 锚点漏掉 `tokens.json`、`secrets.yaml`、`api-token.txt` 等带扩展名敏感文件 | High | 可执行复现测试：`test/redteam/s6-threat-model-repro.test.ts` (`T7-G1`) | `src/connect/backup.ts`、`src/clients/config.ts`、`src/surface/service-clients.ts`（去掉扩展名后再匹配并扩充 `.npmrc`/`.netrc` 等规则） | Open — 涉及 S2/S4，待协调 |
| T7-G2 | 导出/备份敏感泄露 | `exportConnection` 不执行任何敏感文件过滤，直接 Base64 打包 `.pm/.env`、`.pm/secrets/*.pem` | High | 可执行复现测试：`test/redteam/s6-threat-model-repro.test.ts` (`T7-G2`) | `src/connect/adapter.ts`、`src/connect/export.ts`、`src/connect/backup.ts`（统一敏感文件过滤、收紧备份目录权限 `0o700`） | Open — 涉及 S2，待协调 |
| T8-G1 | 供应链 / 发布 | 缺少单次构建+多平台同包冒烟+SBOM+来源证明+人工审批的发布流水线，仓库未开启不可变发布 | High | 仓库配置快照：`gh api` 只读核查（无 `release.yml`、无 `environments`、`immutable-releases=false`，非自动化复现测试） | `.github/workflows/release.yml`（S6 第 4 项）+ 仓库设置 | Planned — S6 第 4 项 |
| T8-G2 | 供应链 / CI 检查 | 仓库初检未开启 CodeQL、Dependency Review、Dependabot alerts/updates、私密漏洞报告；`ci.yml`/`nightly.yml` Action 未固定到 SHA | High | 仓库配置快照：`gh api` 只读核查（2027-01-02，非自动化复现测试） | `.github/workflows/codeql.yml`、`dependency-review.yml`、`lint.yml`（S6 第 2 项）+ 仓库设置 + 待协调固定 `ci.yml`/`nightly.yml` SHA | In Progress — S6 第 2 项（PR #41）；Dependency Graph/Alerts 与私密漏洞报告已开启 |

---

## 4. GitHub 仓库安全设置现状核查（2027-01-02 实测）

通过 `gh api repos/happy520ai/agent-nihil-obstat` 系列只读接口核实如下：

| 设置项 | 当前状态 | 建议动作（需仓库管理员操作） |
|---|---|---|
| Secret scanning | `enabled` | 保持开启 |
| Secret scanning push protection | `enabled` | 保持开启 |
| Secret scanning non-provider patterns / validity checks | `disabled` | 建议开启以覆盖通用高熵密钥与有效性检查 |
| Private vulnerability reporting | `false` | 待 S6 第 3 项更新 `SECURITY.md` 后由总协调开启 |
| Dependabot vulnerability alerts (`vulnerability-alerts`) | 未开启（404） | 建议开启，使依赖漏洞可即时告警 |
| Dependabot security updates | `disabled` | 建议开启（当前仅启用了版本更新 `dependabot.yml`） |
| Code scanning (CodeQL) | `not-configured` | S6 第 2 项通过 `.github/workflows/codeql.yml` 接入 |
| Branch ruleset (`main`) | `active`（需 PR + `ci-ok`） | 保持；可按需在 `ci.yml` 外同步关注 `codeql`/`dependency-review`/`lint` |
| GitHub Actions default token permissions | `read` | 保持最小权限 |
| GitHub Actions SHA pinning required | `false` | 在 `ci.yml`/`nightly.yml` 与新工作流全部固定到 40 位 SHA 后建议开启 |
| Immutable releases | `false` | 建议在启用 S6 第 4 项 `release.yml` 前开启 |
| Release approval environment | 无任何 `environments` | S6 第 4 项需创建 `release` 环境并配置 Required reviewers |
