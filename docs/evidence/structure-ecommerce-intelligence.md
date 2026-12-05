# 真实电商案例结构智能只读验收（T-120 / SG-10，M14 G1/F1/F2 修复后重跑）

- 任务：T-120（M14 / SG-10）；本版本为 M14 缺陷修复（G1/F1/F2）后的受控副本重跑
- 日期：2026-11-24
- 执行者：单一实现/验收子代理（只读验收；未调用任何 `mcp__pm-mcp__*` 工具）
- 对象：`D:/电商表格工具`（只读），分析在 `os.tmpdir()` 受控副本上执行
- 机器可读证据：`docs/evidence/structure-ecommerce-intelligence.json`（schema `ano.structure-ecommerce-intelligence/1`，含 `revision`/`generatedAt` 与 `g1Fix` 对照段）
- 结论：**通过（pass）**。G1 修复后四个 CJS 高波及中心主口径 direct/transitive 由 0/0 变为 **48/450、53/410、54/372、79/273**；提取改善、探查闭环、批量性能、盲区/复核四项维持可复核数值；「精确 418 行批次」仍以 1199 行超集 + 418 基线子集对照达成。

---

## 1. 结论

| 验收项 | 结果 | 关键数值 |
|---|---|---|
| A1 14 个对象工具提取改善 | **通过** | 14 个 `module.exports=[对象]` 文件：0 符号 → 合计 **233** 符号（单文件 10–31），14/14 `parsed`；export 29 / member 204；metadata 58 / executable 15 / unknown 160 |
| A2 `workbench/app.js` IIFE 提取 | **通过** | 0 符号 / 0 边 → **1302 符号 / 1187 静态边**，`parsed`；qualifiedName `workbench/app.js#<iife>.$`、`#<iife>.renderInspector.a` 等；顶层符号 0（未泄露为 export） |
| A3 高风险中心 / 测试推荐可复核 | **通过** | 风险计划可复核（**500 high / 82 medium / 617 low**；216 条推荐；1300 条复核项，含文件/行/原因）；G1 修复后 4 个 CJS 高波及中心主口径 direct/transitive=**48/450、53/410、54/372、79/273**（见 §3.3、§3.5） |
| A4 `exploredFiles` 真实闭环 | **通过** | 6 条 `structure.queried(file)` 事件；explored 0→3、warning 消除；revision 变化后 explored 3→0、stale=3、warning 复现；幂等 `duplicate=true` |
| A5 批量 + 性能实测 | **通过（口径说明）** | 一次快照产出 **1199 行**（覆盖并超过 418 基线；418 个基线文件全部命中，子集 418 行/342 parsed）；冷构建 **10781ms**，分析冷 p50/p95 **399.5/416.4ms**、热 **0.033/0.063ms**，DB open=snapshot=**7** |
| A6 未知与人工复核不消失 | **通过** | zero-symbol **50**、unknown **162**、registry-scan **81**、reflection **8**、manualReview **394** 项、reviewItems **1300** 项；`unresolvedDynamicLoads=170`（用户基线为 0） |

**一句话结论**：提取增强（CommonJS 导出对象、IIFE）、字面量 `require()` 进入依赖主口径（G1）、单快照批量分析、探查留痕闭环、风险/复核清单均在真实副本上落地并有可复核数值；主口径 global edgeCounts 由修复前 `{value-confirmed:85, type-only:0, unknown:6068}` 变为 `{value-confirmed:3415, type-only:0, unknown:2738}`。

---

## 2. 副本范围与文件数（vs 真实 485/418）

| 项 | 值 |
|---|---|
| 副本根 | `D:\Temp\ano-t120-copy-VJwY7M`（`os.tmpdir()`） |
| 复制文件数 / 字节 | **1354 / 81,389,676**（client 122 / 3,076,268；server 1176 / 22,074,072；workbench 56 / 56,239,336） |
| 复制依据 | 用仓库自身 `resolveProjectScan` + `fingerprintTree` 对真实项目只读解析出的**非排除文件全集**；根 `.pm/project.json` 单独复制（48 条 `scan_ignore`，合并排除 glob 124） |
| 三根解析（副本） | gitRoot=pmRoot=副本根；sourceRoots=`client,server,workbench`；ignoredPmRoots=`[]`（副本未复制 `server/.pm`） |
| 真实基线（不可信 probe） | 文件级分析 **485**（418 进图 / 67 合理排除），符号 **8125**，原耗时 **7分43秒** |
| 副本图规模 | files **1199**、symbols **32556**、edges **6153**、calls **25302** |
| 基线 418 文件命中 | probe 的 418 个 in-graph 文件在副本中 **418/418 存在**（missing=0）；批分析子集 **418 行 / 342 parsed / 16241 符号** |

**副本与真实项目的差异（如实）**：
1. 未复制 `server/data/**`（约 7.8GiB 模型权重）、`node_modules`、chrome profile、logs、exports、backups、archive、import、agent_docs、_wechat、_brand_style、scheduler-tool、aigent-workflow-studio 等排除/重型目录（避免 GB 级拷贝，且均命中 `scan_ignore`/默认排除集）。
2. 只复制 `.pm/project.json`，未复制 `.pm/tasks.json`、`index.db`、`.runtime`、真实 `.git` 历史；副本为全新 `git init` + 单次提交（用于 `gitTouchedFiles` 探查闭环）。
3. 真实项目在验收期间可能被并发会话修改；本副本是复制时刻的快照，数值为时点值。
4. 符号总数不可与 probe 的 8125 直接对齐：本实现 `SymbolNode` 含局部变量/参数/对象成员与嵌套作用域符号（app.js 1302），probe 只计顶层 `value` 符号。

---

## 3. 逐项前后对照

### 3.1 `wecomTools` 14 个 `module.exports=[对象]`（原本零符号）

形态样例（`server/services/wecomTools/costCoverage.js`）：`module.exports = [ { name:'cost_coverage', risk:'read', description:'...', parameters:{...}, run: () => {...} } ];`

| 指标 | 前（probe） | 后（本次） |
|---|---|---|
| 14 个文件符号合计 | **0** | **233** |
| 单文件符号 | 0 | 10–31（costCoverage 10、profitAlarm 25、productProfit 31、jgdTimeout/douyinAfsAct 22 …） |
| 分类 | zero-symbol | **14/14 parsed** |
| 角色 | — | export **29** / member **204** |
| 语义类 | — | metadata **58** / executable **15** / unknown **160** |
| 导出符号 | 无 | 每文件含 `#default` 与 `#default[i]`（`profitAlarm` 有 2 个对象 → 3 export） |

元数据 vs 可执行区分样例（costCoverage）：`#default[0].name`（metadata）、`#default[0].description`（metadata）、`#default[0].run`（executable，`source=module.exports[]`）。

### 3.2 `workbench/app.js` IIFE（原本零符号零边）

| 指标 | 前（probe） | 后（本次） |
|---|---|---|
| 符号 | **0** | **1302** |
| 静态边 | **0** | **1187**（其中 calls resolvedOutgoing=1187，imports outgoing=0） |
| 分类 | zero-symbol / orphan | **parsed** |
| qualifiedName | — | `workbench/app.js#<iife>.$`（L2）、`#<iife>.$$`（L3）、`#<iife>.renderInspector.a`（L313）、`#<iife>.estimate.a`（L2961）、`#<iife>.confirmTaskAction.a`（L1595） |
| 顶层符号 | — | **0**（局部符号未泄露为 export） |

### 3.3 四个高波及中心（G1 修复后主口径）

| 文件 | 主口径 direct / transitive | 直接入边 imports.incoming | advisory 全边深度3 transitive | depthLimit | fanout | symbols | riskScore / level | probe importedBy |
|---|---|---|---|---|---|---|---|---|
| `server/services/outageAlarm.js` | **48 / 450** | **48** | **450** | true | 12 | 80 | **953.8 / high** | 48 |
| `server/services/browserGate.js` | **53 / 410** | **53** | **410** | true | 5 | 100 | **880.5 / high** | 53 |
| `server/services/jstAnalysis.js` | **54 / 372** | **54** | **372** | true | 18 | 113 | **807.06 / high** | 54 |
| `server/services/pddBackendDaily.js` | **79 / 273** | **79** | **273** | true | 26 | 133 | **633.26 / high** | 79 |

修复机制：`src/structure/extractor.ts` 的 `addImportEdges` 对 `entry.require && entry.literal && resolution.status === 'resolved'` 的字面量 CommonJS `require()` 记为 `kind='value-confirmed'`、`provenance='resolved'`、`label='require'`；`isAdvisory()`（`src/structure/analysis.ts`）不再将其排除出 direct/transitive 主口径。动态 `import()` 字面量与 heuristic/unresolved/external 保持现状。四中心修复后主口径 direct/transitive 与 advisory 全边深度3完全一致（同一批直接入边），probe importedBy 48/53/54/79 完全一致。

对照：纯 ESM 静态导入的中心在主口径下正常，例如 `client/src/api/index.js` direct=47 / transitive=51 / riskScore=162.3（high，noCoveringTest=true），与 probe importedBy=47 一致。

### 3.4 盲区与人工复核（基线：动态=0/断链=0 不得当全健康）

| 指标 | 本次实测 |
|---|---|
| 九类计数 | parsed 973、zero-symbol 50、zero-edge 14、dynamic-only 0、unsupported 0、excluded 0、deleted 0、degraded 0、unknown 162 |
| blindSpots 总数 / 分类 | **10098**：dynamic-load 4962、unknown 4997、zero-symbol 50、registry-scan 81、reflection 8 |
| staticFindings | 4707（resolved dynamic-load 4657、zero-symbol 50） |
| manualReview（需人工确认） | **394**：registry-scan 81、reflection 8、dynamic-load（heuristic/unknown）305 |
| coverageConclusion | `unresolvedDynamicLoads=170`，dynamicLoads `{resolved:4657, heuristic:2, unknown:303}`，blindSpotCount=10098；语句明确「absence of unresolved loads is not a clean bill of health」 |
| riskPlan.reviewItems | **1300**：zero-symbol 50、registry 81、reflection 8、dynamic-load 305、blind-spot 465、test-gap 57、zero-edge 14、high-fanout 320 |
| 风险分布 | high **500** / medium **82** / low **617**；skippedLow 617；testGap 57；推荐测试 216 |
| zero-symbol 列表 | 49 个 `client/vite.config.js.timestamp-*.mjs` + `client/src/main.jsx`（与 probe 的 16 个不同，因这些 vite 时间戳产物未被用户 `scan_ignore` 覆盖；14 个 wecomTools 与 app.js 已修复） |

### 3.5 G1 修复前后对照（新增）

| 项 | 修复前 | 修复后（本次实测） |
|---|---|---|
| outageAlarm 主口径 direct/transitive | 0 / 0 | **48 / 450** |
| browserGate 主口径 direct/transitive | 0 / 0 | **53 / 410** |
| jstAnalysis 主口径 direct/transitive | 0 / 0 | **54 / 372** |
| pddBackendDaily 主口径 direct/transitive | 0 / 0 | **79 / 273** |
| 全局 edgeCounts | value-confirmed 85 / type-only 0 / unknown 6068 | **value-confirmed 3415 / type-only 0 / unknown 2738** |
| 全局 heuristicEdges | 3365 | **35** |
| 全局 unknownRatio | 0.9862 | **0.4450** |
| 风险分布 high/medium/low | 75 / 13 / 1111 | **500 / 82 / 617** |
| 被转换的字面量 require 边 | — | **3330**（label=`require`，value-confirmed+resolved） |

修复前数字取自 T-120 首次只读验收证据（同名文件历史版本）；修复后数字来自本次同方法受控副本重跑。advisory 全边深度3数值（450/410/372/273）在修复前后不变，只是修复后同时进入主口径。

---

## 4. `exploredFiles` 真实闭环证据

操作：编辑 3 个真实文件（costCoverage.js / app.js / outageAlarm.js）→ `rebuildGraph`（R1=`98ca201f…`）→ 对每文件调用 `outline`+`impact`（6 次）→ 再改 outageAlarm.js 并 `rebuildGraph`（R2=`eb68aae2…`）。

| 阶段 | touched | exploredFiles | warning | structure.fileQueries / stale |
|---|---|---|---|---|
| 编辑前 | 0 | 0 | null | 0 / 0 |
| 编辑后、查询前 | 3 | 0 | `Modified 3 file(s) without a structure query` | 0 / 0 |
| 6 次查询后（R1） | 3 | **3** | **null** | 6 / 0 |
| revision 变化后（R2） | 3 | **0** | **复现** `Modified 3 file(s)…` | 6 / **3** |

- 账本事件：`structure.queried` 共 **6** 条，全部 `granularity=file`、同一 revision R1；抽样 eventId `01M861QHQCPH52X6JDZQ0JFM10`（impact:app.js）等。
- 幂等：重复同一 outline 查询返回 `duplicate=true`、eventId 不变，事件数仍 6。
- 失效：R2 时 `currentRevisionEvents=0`，R1 的 6 条全部成为 stale（`staleCount=3`，按文件去重）。
- 断言：`ledgerHasFileEvents / exploredGrew / warningCleared / idempotentDuplicate / revisionChanged / staleListed / warningReappeared` **全部 true**。
- 注意：`ensureFresh` 对 stale 缓存只报告不重建（ADR-009 §8.3），因此触发新 revision 必须显式 `rebuildGraph`；否则查询会绑到旧 revision（本次已按正确路径验证）。

---

## 5. 性能实测与「7分43秒」口径差异

副本规模：files 1199 / symbols 32556 / edges 6153 / calls 25302；touched=418（基线文件）；分析迭代 n=7；会话迭代 n=7。

| 测量 | 本次实测（win32 x64 / node v24.14.0） |
|---|---|
| 冷构建（full，parsed=1199/reused=0） | **10781 ms** |
| 批量分析 冷 p50 / p95 | **399.5 / 416.4 ms** |
| 批量分析 热 p50 / p95 | **0.033 / 0.063 ms** |
| 缓存一致性 | `cachedEqualsUncached=true`（固定时钟，JSON deep-equal） |
| 生产路径 `openStructureAnalyzer` 冷 / 热 | 461.2 ms / p50 479.6、p95 490.8 ms；会话缓存命中 6/6 |
| DB open / snapshot 次数 | **7 / 7**（每次分析各 1 次，文件级 outline/impact/impactSets 查询不增加） |
| 内存（未强制 GC） | RSS **869,830,656 B**；heapUsed **466,710,040 B** |

T-119 合成夹具基准（同机、node v24.14.0、seed 20261124，仅对照）：S=418 冷构建 300.0ms、分析冷 6.995/15.917ms、热 0.009/0.026ms；M=1199 818.1ms、40.540/53.510ms；L=4850 2480.9ms、1297.7/1483.1ms；三档 opens=iterations。

**与 7分43秒（463000ms）的口径差异说明**：
1. 7分43秒是用户对 **485 个 touched 文件逐文件结构分析**的工作流实测；本实现是**一次快照批量**（副本 1199 个非排除文件，含 418 基线子集）。
2. 两者工具、遍历方式、符号粒度均不同（本实现符号含局部/嵌套作用域，数量级更高），**不承诺提速倍数**，只报各自实测。
3. 冷构建受本机并行负载影响有 ±10% 抖动；内存为 Node 观测值，未强制 GC。
4. T-119 合成夹具 S 档（418 文件）分析冷 p50 6.995ms，与本次真实副本 399.5ms 的差异来自真实代码的符号/调用规模（32556 符号、25302 调用 vs 合成夹具少量符号）。

---

## 6. 明确未执行的破坏性动作清单

- 未修改/删除 `D:/电商表格工具` 内任何文件或链接（含 `server/data`、模型权重、profile、node_modules、logs、exports）。
- 未执行 `D:/Temp/ano_probe` 内任何脚本（`structure_query.js` / `blast_radius.js` / `broken_edges.js` / `diff_touched.js` / `status_breakdown.js`），仅只读其 JSON 作对照。
- 未执行 takeover `apply` / `grant` / `revoke` / `disable` / `recover`；**未自动接管该真实项目**。
- 未在真实项目内构建图或写 `.ano/cache`、`.ano/ledger`；所有写入仅发生在 `os.tmpdir()` 副本。
- 未修改真实 `.pm/project.json`、`.pm/**` 或用户级配置。
- 未执行被分析的电商源码（无 `require`/`import`/`spawn` 被分析项目代码）。
- 未调用任何 `mcp__pm-mcp__*` 工具（PM 簿记由主控负责）。
- 未运行 `run_quality_matrix`、未运行 `npm test` 全量、未运行 `build`。
- 临时脚本位于 `D:/Temp/t120-probe/` 与 `D:/Temp/m14-probe/`（`prepare.ts` / `analyze.ts` / `mkjson.ts` / `f1check.ts` / `caveats.ts` / `labels.ts`），未留在仓库。

---

## 7. 未达成项与偏差（汇总）

| ID | 级别 | 项 | 影响 / 处置建议 |
|---|---|---|---|
| G1 | ~~高~~ **已修复** | 4 个 CJS 高波及中心主口径 direct/transitive=0 | 已修：字面量 require 解析成功记为 value-confirmed/resolved/require；本次实测主口径 48/450、53/410、54/372、79/273，全局 value-confirmed 85→3415、heuristicEdges 3365→35 |
| G2 | 中 | 「批量 418 条」为 1199 行超集 + 418 子集对照 | 单快照无法只保留 touched 子集；已证明 418 基线文件全部命中、一次快照完成 |
| G3 | 低 | zero-symbol 由 16 变 50 | 新增 49 个 vite 时间戳 `.mjs` 未被用户 `scan_ignore` 覆盖；14 个 wecomTools 与 app.js 已修复 |
| G4 | 低 | 性能与 7分43秒不可直接比较 | 口径不同（逐文件工作流 vs 单快照批量），已如实标注，不承诺倍数 |
| G5 | info | 副本 `ignoredPmRoots=[]`（真实为 `[server]`） | 副本未复制 `server/.pm`；不影响三源/排除语义结论 |

---

## 8. 证据文件路径

- `F:\Agent Nihil Obstat\docs\evidence\structure-ecommerce-intelligence.md`（本文件）
- `F:\Agent Nihil Obstat\docs\evidence\structure-ecommerce-intelligence.json`（schema `ano.structure-ecommerce-intelligence/1`，顶层 `revision`/`generatedAt`，`g1Fix` 段含前后对照，含全部数值）

---

## 9. 最终对账（T-122 / SG-12，2026-11-24）

- 本节由 T-122 追加，只引用上文既有实测数字，不修改任何既有数值。
- M14 12 任务（T-111~T-122）状态与 verification 报告指针：`docs/evidence/structure-intelligence-final-acceptance.json`；T-122 本身由主控验收。
- 四项能力在本案例的落点：真实案例 = §1 A1/A2（wecomTools 0→233、app.js 0→1302 符号/1187 边）；探查闭环 = §4（explored 0→3、warning 按文件消除、revision 变化 stale=3、幂等 duplicate=true）；风险驱动 Gate = §3.3/§3.4（riskPlan 500 high/82 medium/617 low、216 条推荐、1300 条复核项，均为输入，不作完成证据）；批量缓存 = §5（一次快照 1199 行、opens=snapshots=7、冷构建 10781ms、分析冷 p50/p95 399.5/416.4ms）。
- G1/F1/F2 修复后重跑结论：主口径 direct/transitive **48/450、53/410、54/372、79/273**；全局 value-confirmed **3415**、unknownRatio **0.4450**；AST 预算闸（`MAX_AST_WALK_DEPTH=1000`）与错误码词汇已落地。
- 边界：静态分析 ≠ 业务语义正确；结构覆盖 ≠ 测试覆盖完整；人工复核「已处理」通道未设计；错误码目前仅会话级。
