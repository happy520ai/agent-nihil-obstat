# M31 T-225/T-226/T-230 离线审计分诊（2026-12-10）

## 范围与来源

本记录不含 secret 原文。Finding 指纹按本机 `.ano/audit/findings.json` 与本轮 `ano audit` 输出抄录；本轮审计离线执行，未请求 OSV、未联网。

## 基线口径

| 来源 | 范围 | 结果 |
|---|---|---|
| `.ano/audit/findings.json`（本轮审计前累计） | 所有 scope | 368 条：security open 301（32 high/20 medium/249 low）、security resolved 57；deps open 8（7 low/1 info）；drift open 2 high |
| 本轮 `ano audit security` | 当轮扫描命中 | `ok=false`；返回 finding 列表是本轮匹配子集，不是累计台账总量 |
| 本轮 `ano audit drift` | 当轮漂移 | `ok=false`；2 high `drift/task-file-missing`，均指向历史任务 `ANO-T1-EXECUTED-ASSET-VALIDATION-20261205` 声明的目录锚点 `test/integration` 与 `test/unit`；未改任务声明或历史状态 |
| 本轮 `ano audit deps` | 离线依赖检查 | `ok=true`；8 项（7 low/1 info），`offline-only-no-osv-query` |
| 本轮 `ano audit license` | 离线许可证检查 | `ok=true`；0 项；SPDX 分类是 heuristic |
| 最新本地审计台账（2026-12-10 08:09:25 UTC） | 所有 scope | 420 条：security open 210（32 high/20 medium/158 low）、security resolved 200（6 high/6 medium/188 low）；deps 8 open（7 low/1 info）；drift 2 high open。累计 open 与单轮扫描返回数不可相加。 |

该累计 ledger 中 `danger/shell-exec` 有 346 条 low 记录（158 open、188 resolved），按路径/指纹累计，不代表漏洞数。必须区分 ledger 历史行与当前源码扫描：本机在 2026-12-10 08:09:25 UTC 的 audit runtime 响应仍列 `test/unit/audit-security.test.ts` 里的历史引用样本；随后直接对当前 TypeScript 源码调用 `scanSecurity`，扫描 6061 个文件、`degraded=[]`，在 `src/audit/security.ts` 与该回归文件上均无 shell-exec 命中。runtime 与当前源码的结果不一致，故不据旧 ledger 行宣称已由 audit runtime 关闭；待该 runtime 重载当前扫描器后再对账。当前 shell matcher 回归 5/5 通过，保留裸 helper、`child_process` namespace、`require(child_process)` 可执行调用识别，并排除成员调用与引号中的示例。相关实现/测试：`src/audit/security.ts`、`test/unit/audit-security.test.ts`。52 条 high/medium 清单与 08:09 ledger 指纹核对无过期项，所有当时 open high/medium 均已分类；清单不含命中值。

## High / medium finding 分类

本轮累计台账中 high/medium 开项 52 条，逐条 fingerprint/path/rule/classification/reason 已存于 `docs/evidence/m31-security-findings.json`；分类仅基于已读源码 token 与相对路径，不包含任何命中值。路径分布为：

- `test/**`：47 条（secret 测试诱饵 26 条；其他安全回归/静态分析测试 21 条）。这些用例验证检测或拒绝路径，保留测试与扫描覆盖，不把 fixture 归为生产 secret，也不把 findings 标为 accepted。
- `src/**`：4 条 `danger/eval`/`danger/new-function`。相关位置是静态分析器报告此类调用的原因文本，或集群策略的不可执行远端标记字符串；并非发现了运行时调用，但静态审计仍保持 open，不批量接受。
- `scripts/**`：1 条 `danger/eval` 位于 `scripts/bench-structure-analysis.ts`，属于基准生成的合成解析样本，用于验证结构分析；本地审计以静态源代码为对象，故保留 open，未将其描述为线上执行。

累计全 severity 的 26 条 open secret 规则命中仍全部位于 `test/**`；没有本轮观察到的 source/config/runtime secret finding。这里仅陈述离线扫描路径与规则证据，不是对任意未扫描资料作保证。任何未来真实凭据命中均须保持 open 并按泄露事件处理。

## T-230：8 项依赖决策

| Finding | 证据与影响 | 处置 |
|---|---|---|
| `deps/unpinned-range` ×6：MCP SDK、tree-sitter-wasms、web-tree-sitter、zod、@types/node、TypeScript | `package-lock.json` 锁定精确解析版本；根 lockfile v3；`scripts/package-lock.json` 独立锁定 spike 工具链。范围表达允许兼容更新，lockfile 保证 `npm ci` 可复现。 | 保持 semver range + lockfile，不做无兼容性证据支持的升级或精确 pin。 |
| `deps/install-script` ×1：esbuild 0.28.2 | `npm ls ... --all` 显示构建工具依赖；根 CI 使用 `npm ci --ignore-scripts`，已抑制 install 脚本执行。 | 保持版本，保留 `--ignore-scripts`。 |
| `deps/duplicate-version` ×1：content-type 1.0.5 / 2.1.0 | `npm ls content-type --all` 显示重复来自 MCP SDK/Express 传递依赖，不是 ANO 直接依赖。 | 不强行 override；避免改变上游 Express/negotiator 的依赖解析。 |

本轮未执行 lockfile 改写、升级或在线 OSV 查询。须另行确认后才可执行在线查询。

## 未关闭边界

- Security 审计 `ok=false`，最新累计台账仍有 32 high / 20 medium / 158 low open；本记录分类不等同于风险接受或机器清零。
- Drift 审计 `ok=false`，两条历史任务目录锚点保持 open。
- 最终当前源码全单元质量报告的路径、报告 SHA-256、源码 SHA-256、执行单元与 coverage 指标，记录在 T-225/T-226/T-227/T-231 的 PM verification 中；验收时须以该报告重新比对 canonical `fingerprintProject`。报告覆盖 Windows + Node v24.14.0 的 8 个单元，包括根测试/build/typecheck/strict coverage、Dashboard 插件 build、scripts test/typecheck 和 `src-layout` pytest。远端 Linux/macOS CI 与 GitHub-hosted runner 结果仍未验证。
- `.ano/audit/findings.json` 当前快照更新时间为 2026-12-10 08:09:25 UTC；52 条 high/medium inventory 与该快照逐条 fingerprint 对账无过期项，所有当前 open high/medium 均已分类。审计数字必须连同快照时间、scope 和 finding fingerprint 使用，不以单轮返回数冒充累计数。
