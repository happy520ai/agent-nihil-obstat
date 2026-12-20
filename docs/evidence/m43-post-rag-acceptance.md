# M43 Post-RAG v1 验收证据

执行日期：2026-12-17（本机）  
范围：T-277–T-281。本文只记录脱敏的聚合统计、固定资产哈希、测试与质量状态；不含真实业务正文、标题、具体型号值或查询文本。

## 1. 验收项到证据

| 要求 | 证据 / 结果 |
|---|---|
| T-277 多字段 BM25F、软 OR、精确分面、schema_version=1 迁移 | `test/unit/knowledge-index.test.ts` 20/20；根质量矩阵通过 |
| T-278 TaxonomyMap、CoverageReceipt、零正文和精确遗漏桶 | `test/unit/knowledge-map.test.ts` 3/3；授权数据只读聚合 3,365 slices，构图 13.767ms、14,744 JSON bytes；真实源文件 size/mtime 不变 |
| T-279 C0 gate、typed 一跳关系、分面/receipt/map、7 工具 | surface/C0/tool-catalog 聚焦组 34/34；旧失败组修复后 28/28；依赖回归 43/43；schema pin 为 7 tools + 24 event kinds |
| T-280 向量旁路、active reconciliation、RRF、降级和 Brief 隔离 | sidecar/surface/hybrid/E2E 聚焦组 84/84；strict coverage 通过；Brief 源码无 vector import，Brief 运行隔离测试通过 |
| T-281 integrated E2E | `test/integration/unified-brain-e2e.test.ts` 新增 Post-RAG 回归，覆盖 C0、taxonomy、receipt、一跳、vector no-provider 降级；测试通过 |
| 冻结 70 问 test split | fixture SHA-256=`9e1fc033503ee94b31dd39e0a5e7cbf376655a038a6a5cfa6b9a6f1b29fceb25`；语义 benchmark SHA=`0932170c79710e778315ac7ac494bf28653a883a096c171d7230aa2831f14b04`；73 cards 总数，test split 67 cards / 70 queries |
| 未见 35 问模板族 | 本次 generalization runner 生成 29 cards / 35 queries |
| 真实授权 app.db | `DatabaseSync(readOnly:true)`、`PRAGMA query_only=ON`，仅 SELECT；读取 2,892 rows；size=994,267,136 bytes 前后相同、mtime 前后相同 |
| 文档与完整质量 | `npm run check-docs`、schema pin、build、typecheck、全量 test 和 coverage 全通过；完整 PM root 矩阵见 §5 |

## 2. 本次冻结 70 问与未见 35 问重跑

本次通过导入 benchmark runner 的函数执行，没有运行其固定路径写证 CLI；既有 `post-rag-c0-ablation-test-20261216.json`、`post-rag-c0-generalization-20261216.json` 和冻结 fixture 均保持原 size/mtime/hash。使用 loopback Ollama（本次 `/api/tags` HTTP 200），无公网请求。

| 数据集 / arm | Recall@20 | HardNeg@5 | OOD FP | Citation Precision | AllEvidence@5 |
|---|---:|---:|---:|---:|---:|
| 冻结 70 问 C0 | 1.0000 | 0.0526 | 0.1000 | 0.7644 | 0.9833 |
| 冻结 70 问 C0_entity | **1.0000** | **0** | **0** | 0.9000 | 0.7333 |
| 未见 35 问 C0 | **1.0000** | **0** | **0** | 0.8911 | 0.9667 |

冻结 test split 的 C0_entity 适用子集分母为 recall/precision `n=60`、hard-negative `n=38`、OOD `n=10`；未见集分母 `n=30/22/5`。C0 单独 arm 未消除所有 hard-negative/OOD；通过门槛的是 C0_entity arm。原 70 问曾有两个 `C0_entity` gold miss，定位为 `压仓货`、`保税仓` 被仓库实体正则误识别；修复只将仓库约束识别收窄为显式地区仓和具名冷库，未改变冻结 fixture，新增 `test/unit/post-rag-c0-ablation.test.ts` 防止回归。本次重跑 `gold_missed_20_total=0`。

## 3. 授权 app.db 只读聚合与边界

当前源表观察为 **2,892 rows**（旧冻结证据记录为 2,891；该漂移如实保留）。本次脚本使用只读 SQLite 连接和 `PRAGMA query_only=ON`，在内存投影中执行召回；不打开或写入项目 `.ano/cache/knowledge.db`。真实源 file size=994,267,136 bytes，mtime 执行前后相同。

真实集指标：20 个真实型号查询；FTS Top-5 any-gold=0.95、C0 Top-5 any-gold=1.00，C0 citation precision=1.00，gold 误拒 0；10 个 fabricated OOD 查询、100 个 plausible siblings，FP 从 1.00 降至 0；6 个通用中文查询返回 150 FTS hits，C0 拒绝 0。

## 4. 实际产品 Surface E2E

隔离合成 fixture 的 unified-brain E2E 验证 BM25F/C0/地图/回执/一跳关系/离线降级实际贯通，且不输出 fixture 正文。另有受控 injected provider 的零词法重叠 recall 测试：BM25 lexical 查询为 0，vector lane 成功返回 gold citation；provider 离线时 lexical citation 保持、响应显式 `vector_degraded=true`。该受控测试不是 70 问产品 Surface 统计或生产神经模型质量声明。

## 5. 质量矩阵记录与最终裁定口径

- 历史通过报告 `.pm/quality-runs/quality-20261217-084359-469-0000.json`：`ok=true`、`source.stable=true`、L/B/F=97.71/88.01/97.06，但其源码指纹为 `83630bf866683761de3d4ad48a0d1a92d3bad2e4f545a32eca3c5a91ec9ad8e9`，早于本报告后续修改；不作为当前 T-281 done-gate。
- 默认并行 coverage 的完整矩阵 `.pm/quality-runs/quality-20261217-090949-806-0000.json`：源码稳定，但 coverage 判定失败，L/B/F=97.69/87.99/97.06；test 与 coverage 各 3,344/3,344、0 fail/skip，build/typecheck 通过。严格 branch 阈值为 88.00%，该次结果低 0.01 个百分点，不可关闭任务。
- 单 worker coverage-only 诊断：3,344/3,344、0 fail/skip，manifest 248/248；原始 L/B/F=97.6934/88.0238/97.0551。其覆盖率分母与并行运行不同，仅用于诊断运行差异，不是完整根质量矩阵，也不单独授权关闭任务。
- 之后一次单 worker完整根矩阵客户端等待超时，未观察到对应质量报告；该次结果不作为通过或失败证据，且不得用旧报告替代。

最终 T-281 仅以 PM 任务 verification 字段绑定的**当前源码完整根质量矩阵**裁定：报告须为 `ok=true`、`source.stable=true`、前后指纹一致；test/build/typecheck/coverage 全部通过，strict coverage L/B/F≥97/88/97。若不存在符合条件的新报告，T-281 保持 blocked；不得用 coverage-only 诊断或历史报告代替。

## 6. 未覆盖边界

- 冻结 70 问的离线/消融脚本重跑与 integrated Surface E2E 分开呈现；没有把脚本的指标冒充 Surface 的完整 gold-set 运行。
- 真实业务验证是 2,892-row 只读抽样/聚合检查，不代表整库人工语义标注，也不把源数据拷贝入新证据文件。
- T-271/M41 的 brief <500ms 性能验收仍单独 blocked；T-281 不覆盖、不关闭该任务。
- 无生产 cutover、发布或客户部署授权。
