# 版本承诺、发布流程与回退演练

- 适用版本：`agent-nihil-obstat`（`0.1.x` 预发布阶段与 `1.0.0` 生产就绪承诺）
- 关联决策：[ADR-018](adr/ADR-018-production-readiness.md)
- 账本互读对齐状态：本文档基于现有实现（`LEDGER_EVENT_SCHEMA_VERSION = 3`，`src/ledger/event.ts`）与实测 `0.1.1 → 0.1.0 → 0.1.1` 同账本版本回退演练编写；**S2 第 3 项（跨版本账本互读与旧版遇新版账本的显式升级错误码）仍为目标契约、尚未实测验收，待 S2 第 3 项 PR 定稿合入并完成实跑验证后同步回填第 2.4 节与第 4.3 节**。

---

## 1. 版本编号与发布渠道

1. **发布渠道**：仅通过 [GitHub Releases](https://github.com/happy520ai/agent-nihil-obstat/releases) 分发打包产物（`.tgz`）、CycloneDX 1.5 SBOM（`sbom.cdx.json`）、校验和清单（`SHA256SUMS.txt`）及 GitHub Artifact Attestations。按 ADR-018 约束，npm 发布继续暂缓。
2. **语义化版本（SemVer 2.0.0）**：
   - **`0.x` 预发布阶段（当前）**：允许在发布说明与迁移文档中声明的破坏性调整，但仍遵守本文档的 7 工具上限、人机权限边界与账本向前兼容原则。安全修复随下一预发布版本发布，不向旧 `0.1.x` 标签回溯。
   - **`1.0.0` 及以后**：严格遵守 `MAJOR.MINOR.PATCH`：
     - `PATCH`：缺陷修复与安全补丁，不破坏任何稳定契约。
     - `MINOR`：向后兼容的新能力与可选字段，不删除或破坏既有稳定契约。
     - `MAJOR`：破坏性变更，须附完整迁移说明与先期弃用期。
   - 预发布标签采用 `vX.Y.Z-<label>`（例如 `v0.9.0-rc.1`），由发布工作流自动标为 GitHub Pre-release。

---

## 2. 四个接口面的兼容规则与弃用方式

### 2.1 命令行接口（CLI：`ano`）

- **入口与实现**：`package.json` `bin.ano` → `dist/surface/cli.js`（源码 `src/surface/cli.ts`）。
- **稳定契约范围**：
  - 已发布子命令名（`brief`、`explore`、`track`、`note`、`verify`、`audit`、`recall`、`doctor`、`setup`、`connect`、`migrate`、`takeover`、`baseline`、`clients`、`hook`、`rebuild`、`export`、`ui`、`dashboard`、`dag`）与全局选项（`--help`、`--version`、`--root`）。
  - 退出码语义：`0` 表示成功；非零表示输入错误、闸门拒绝或运行失败。
  - JSON 输出（`--json` 及默认返回 JSON 的命令）：既有顶层必需字段的名称与类型保持兼容；新增字段仅允许以可选字段追加。
  - 人类专属确认边界（如 `--confirm`、TTY 交互确认的 `baseline approve`）不得在 `MINOR`/`PATCH` 中被静默弱化或绕过。
- **不承诺兼容的范围**：纯文本人类可读排版的精确空格、折行或中文措辞细节（机器消费方应使用 JSON 输出）。
- **弃用方式**：
  1. 在 `CHANGELOG.md`、命令 `--help` 及执行时的 `stderr` 输出弃用说明与替代命令。
  2. 弃用子命令或参数至少保留 **1 个完整 `MINOR` 周期**（`1.0.0` 后不少于 90 天），且仅在下一个 `MAJOR` 版本移除。

### 2.2 七个 MCP 工具的输入（`toolCatalog`）

- **固定工具集合**：`brief`、`explore`、`recall`、`track`、`note`、`verify`、`audit`（严格 7 个，由 `scripts/check-schema.ts` 的 `EXPECTED_TOOL_NAMES` 与 `PINNED.tools` SHA-256 锁定，CI 强制校验）。
- **硬边界**：绝不新增第 8 个工具，绝不将 `approve`、`attest`、`sync`、`push`、`publish` 等人工审批/发布动作暴露为 MCP 工具。
- **兼容规则**：
  - 所有工具输入 schema 均使用 Zod `.strict()`（未声明字段会被拒绝）。
  - `PATCH`：不得改变工具输入 schema 哈希。
  - `MINOR`：仅允许向后兼容扩展（例如新增可选参数、扩展枚举值且不改变既有值的默认语义）；任何变更都必须显式更新 `scripts/check-schema.ts` 中的固定哈希、重新生成 `docs/generated/tools.md`（`npm run gen-docs`）并在 `CHANGELOG.md` 说明原因。
  - 禁止在 `MINOR`/`PATCH` 中删除字段、重命名字段、新增必填字段或收紧已有合法值的校验规则。
- **弃用方式**：
  1. 在 `src/surface/tool-catalog.ts` 的字段/工具描述、`docs/generated/tools.md` 与 `CHANGELOG.md` 中标注 `deprecated` 及替代字段。
  2. 保持原字段可被 `.strict()` 接受并正确执行至少 **1 个完整 `MINOR` 周期**，仅在 `MAJOR` 升级时移除并同步更新 schema pin。

### 2.3 `agent-nihil-obstat` 包主入口与实验入口

- **稳定主入口（`agent-nihil-obstat` → `src/index.ts`）**：
  - 仅导出 3 个稳定符号：`connectMcpServer`、`startMcpServer`、`toolCatalog`（由 `scripts/smoke-packed.ts` 在安装包冒烟中精确断言）。
  - `PATCH`/`MINOR` 不得删除、重命名这 3 个导出，也不得破坏其必选参数或返回结构兼容性。
- **实验入口（`agent-nihil-obstat/experimental` → `src/experimental.ts`）**：
  - 承载内部模块与实验能力，**不提供 SemVer 兼容承诺**，可在任意版本调整、重命名或移除。
- **未公开深路径**：`package.json` `exports` 仅公开 `.`、`./experimental` 与 `./package.json`；禁止依赖未导出的 `dist/*` 深路径。
- **弃用方式**：稳定主入口符号若需调整，必须在 TypeScript 类型声明中标注 `@deprecated` 并在 `CHANGELOG.md` 给出迁移示例，至少保留至下一个 `MAJOR` 版本。

### 2.4 账本格式（`.ano/ledger/`）与 `.ano/cache/` 分层

- **权威账本 vs 可重建索引缓存 vs 非可重建暂存**：
  - `.ano/ledger/`（只追加 `.jsonl` 事件段与已校验检查点）是唯一权威持久记录，**任何升级或回退均禁止删除**。
  - `.ano/cache/` 中仅以下**衍生索引缓存**可由账本或源码重建：`views.db`、`graph.db`、`probe-store.db`、`knowledge.db`、`history.db`、`vector-sidecar.db`。
  - `.ano/cache/memory-staging.db`（`src/memory/staging-store.ts`）保存四区记忆暂存与隔离状态，**不是可从账本自动重建的索引缓存，禁止随缓存目录一并删除**。
- **当前事件词汇与格式（`src/ledger/event.ts`）**：
  - 当前包含 24 种只追加事件类型（`LEDGER_EVENT_SCHEMA_VERSION = 3`），由 `scripts/check-schema.ts` 锁定 `PINNED.ledgerEvents` 与 `PINNED.ledgerKinds`。
  - 规则：新增事件类型只能追加到 `ledgerEventKinds` 尾部，不得更改已有事件的字段定义、`canonicalJson` 序列化规则或 `prev_hash` SHA-256 链计算方式，以确保历史段哈希永久有效。
- **跨版本互读目标契约（ADR-018 门槛；由 S2 第 3 项落地，当前尚未完成全部验证）**：
  1. **新版本读旧账本（向前兼容，目标契约）**：每个新版本都应能无损读取此前所有已发布版本（含 `v0.1.0-alpha.0`、`v0.1.0` 及后续版本）生成的账本，不静默丢弃事件、不篡改任务状态、不破坏历史验证证据。*（`0.1.1` 与 `v0.1.0` 同格式互读已实测；含 `v0.1.0-alpha.0` 永久夹具的完整向前验证由 S2 第 3 项交付。）*
  2. **旧版本遇新账本（向后安全保护，目标契约 — 未验证）**：
     - 同账本版本（例如 `0.1.1 → 0.1.0` 补丁回退）：已实测 `N-1` 可直接读写同一账本且零任务、零事件丢失。
     - 不兼容升版（未来版本 `N` 引入 `N-1` 无法识别的账本格式或事件版本）：**目标契约**要求 `N-1` 遇到超出支持上限的账本时 fail-closed 明确报错并提示升级（不静默忽略未知事件、不截断或覆盖段文件）。**该拒绝契约的具体格式版本字段、错误码（预期如 `LEDGER_NEWER_VERSION`）及自动化验证尚未落地，待 S2 第 3 项 PR 定稿合入后同步回填并补验。**
- **弃用与迁移方式**：
  - 不允许对权威账本做不可逆的原地覆盖改写。
  - 若 `MAJOR` 版本引入不兼容账本结构，必须保留旧格式只读回放能力，并提供幂等、可校验、迁移前强制备份的显式迁移命令。

---

## 3. 可信发布流程与制品核验

自动化发布由 `.github/workflows/release.yml` 执行，核心门禁如下：

1. **标签触发与前置校验**：仅 `push` 符合严格 SemVer 2.0.0 `vX.Y.Z`（或 `vX.Y.Z-pre`）的标签触发正式发布；校验标签版本与 `package.json` 一致、提交位于 `origin/main` 祖先链上，且通过 GitHub Checks API 确认该确切提交的 `ci-ok` 已通过。
2. **单次构建与 SBOM**：在单个构建任务中执行 `npm ci --ignore-scripts`、`npm run build:all`、`npm pack --ignore-scripts` 生成唯一 tarball，同时以 `npm sbom --sbom-format cyclonedx --omit=dev` 生成 CycloneDX 1.5 SBOM 并记录 `SHA256SUMS.txt`。
3. **跨平台同包冒烟**：Windows、Linux、macOS × Node `22.18.0` 与 `24`（共 6 个组合）下载**同一个** tarball，先校验 SHA-256，再通过 `ANO_PACK_TARBALL_PATH` 运行 `scripts/smoke-packed.ts`（不重新构建）并核对冒烟报告中的 tarball 哈希。
4. **来源证明与 SBOM 证明**：独立 `attest` 任务（最小权限 `id-token: write`、`attestations: write`）为 tarball 签发 GitHub SLSA 构建来源证明与 CycloneDX SBOM 证明。
5. **人工批准与发布**：`publish` 任务仅在真实版本标签触发且 `ci-ok` 通过时运行，并在需要人工审批的 `release` 环境中暂停；批准后复核制品 SHA-256 并创建 GitHub Release（不执行 `npm publish`）。

用户下载安装包后可按如下命令核验完整性与来源：

```bash
sha256sum -c SHA256SUMS.txt
gh attestation verify agent-nihil-obstat-<version>.tgz --repo happy520ai/agent-nihil-obstat
```

---

## 4. 回退策略与 N → N-1 → N 演练

### 4.1 回退操作原则
- **操作前先备份**：执行任何版本回退或缓存清理前，先完整备份整个 `.ano/` 目录（包含 `.ano/ledger/` 与 `.ano/cache/memory-staging.db`）。
- **同账本格式回退（PATCH / 兼容 MINOR）**：直接切换回 `N-1` 安装包继续工作；若仅衍生索引缓存出现版本不匹配，**不要删除整个 `.ano/cache/` 目录**（其中包含非可重建的 `.ano/cache/memory-staging.db`），应在备份后仅删除确认可重建的单个索引文件（`views.db`、`graph.db`、`probe-store.db`、`knowledge.db`、`history.db`、`vector-sidecar.db`），**严禁删除 `.ano/ledger/` 与 `.ano/cache/memory-staging.db`**。
- **跨不兼容账本格式回退（待 S2 第 3 项契约落地后启用）**：若未来版本 `N` 已写入更高版本账本，`N-1` 应按 2.4 节目标契约拒绝写入并提示升级；此时应保持使用 `N`，或仅在确认业务影响后从升级前已校验备份恢复。

### 4.2 自动化回退演练脚本（`scripts/rehearse-rollback.ts`）

脚本使用**真实安装包（`.tgz`）**在隔离临时目录完成完整 `N → N-1 → N` 验证，并强校验严格版本顺序 `N > N-1`：

```bash
# 默认模式：先执行 npm run build:all 并打包当前源码为 N，再下载并按固定 SHA-256 校验已发布的 v0.1.0 为 N-1，执行 N -> N-1 -> N
node scripts/rehearse-rollback.ts

# 本地安装包模式：显式指定本地两个真实安装包（注：npm install 安装时仍可能从 registry 解析运行时依赖，除非已配置离线 npm 缓存）
node scripts/rehearse-rollback.ts \
  --current-tarball /path/to/agent-nihil-obstat-N.tgz \
  --previous-tarball /path/to/agent-nihil-obstat-N-1.tgz

# 未来不兼容账本升版演练入口（S2 第 3 项错误码契约定稿前会输出 unverified-pending-s2-3，不标为已通过）
node scripts/rehearse-rollback.ts --expect-previous-reject-newer [--expected-reject-code LEDGER_NEWER_VERSION]
```

核对项：
1. **阶段 1（版本 N）**：校验版本顺序 `N > N-1`；创建任务 `RB-T1` 并通过 `verify` 达到 `done`，创建进行中任务 `RB-T2`，写入 `note`，记录全部账本段 SHA-256 与事件 ID。
2. **阶段 2（回退到 N-1）**：不修改 `.ano/ledger/`，用 `N-1` 真实安装包执行 `export` 与 `brief`，核对 `RB-T1`/`RB-T2` 与 `note` 完整可读、零事件丢失，并在 `N-1` 下追加新任务 `RB-T3` 与新 `note`（在 `--expect-previous-reject-newer` 模式下会严格区分业务拒绝与进程崩溃/信号退出，并核对账本字节零改动）。
3. **阶段 3（重新升回 N）**：用 `N` 真实安装包执行 `export`、`brief` 与新增任务写入 `RB-T4`，随后**重新启动独立 CLI 进程执行 `export` 与 `brief`**，核对全部 4 个任务（`RB-T1`/`RB-T2`/`RB-T3`/`RB-T4`）、全部 `note` 与全部账本事件 ID 零丢失且事件数确有增长（`postReupgradeWriteVerified: true`、`lostTaskIds: []`、`lostEventIds: []`）。

### 4.3 实测演练记录（2027-01-02，Windows x64 / Node v24.14.0）

- 版本 N：当前源码执行 `npm run build:all` 后打包 `agent-nihil-obstat-0.1.1.tgz`（`source: "built-from-source"`）
- 版本 N-1：已发布 GitHub Release `v0.1.0` 的 `agent-nihil-obstat-0.1.0.tgz`（`sha256:b5fa6ae7df267465c301b8161f70ada08dd4ff510146585e98a3af7b3fee09ed`，`versionOrder: 0.1.1 > 0.1.0`）
- 结果：`step1_current`（15 条事件，`RB-T1=done`，`RB-T2=in_progress`）→ `step2_previous`（`v0.1.0` 完整读取并追加 `RB-T3` 与 note 至 20 条事件）→ `step3_current_again`（`0.1.1` 完整读取后追加 `RB-T4`，再经新进程 `export`/`brief` 核对：事件数 `20 → 23`，4 个任务 `RB-T1`/`RB-T2`/`RB-T3`/`RB-T4` 全部持久化可读，`lostEventIds=[]`、`lostTaskIds=[]`、`notesPreserved=true`、`postReupgradeWriteVerified=true`、`verdict="passed"`）。
- 未验证项：
  1. Linux/macOS 平台下的实跑回退演练。
  2. 未来不兼容账本升版时的 `--expect-previous-reject-newer` 实测（待 S2 第 3 项跨版本账本互读 PR 定稿合入后对齐第 2.4 节并补验）。
