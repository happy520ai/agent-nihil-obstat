# M42-05（T-276）证据检索同语料基准、消融与全项目收口验收

- 任务：M42-05 / T-276「同语料基准、消融和全项目收口验收」
- 产物脚本：`scripts/bench/evidence-retrieval.ts`
- 合成语料：`test/fixtures/evidence-retrieval/manifest.json`（SHA-256 哈希清单，含 manifest 自哈希）
- 集成测试：`test/integration/evidence-retrieval-benchmark.test.ts`
- 运行环境：Node v24.14.0 / win32 / x64 / git `7a3ec9ecaf09a133e6e90640f544e5513fedafac`
- 可复现性：稳定指标（剔除墙钟延迟）两次运行 SHA-256 完全一致（`6a00f2de8b853828dfdc952f4733819fd392d1d835270a7b1fc98206e9e2bfac`）

## 1. 方法

四类配置在**同一份确定性合成多跳语料、同一组问题、同一组 gold 证据**上评分（12 问、21 slices、5 sources）：

- `bm25-fts-only`：仅 SQLite FTS5（porter unicode61 + bm25）
- `hybrid-rrf`：3-lane（lexical/structure/vector）RRF k=60，maxRounds=1，permissive judge（隔离 judge 门）
- `rrf-expansion`：RRF + 1 轮证据引导扩展（maxRounds=2 + term/structure-key 抽取器），permissive judge
- `rrf-judge-expansion`：RRF + 扩展 + 真实本地规则 judge（T-273）

向量 lane 为确定性 token-overlap 替身，不调用任何嵌入服务；扩展环通过 structure-key 抽取（文件 stem）回灌第 2 轮检索请求。

## 2. 指标

| 配置 | Recall@5 | Recall@10 | MRR | AllEvidence@10 | judgeCalls | P50 (ms) | P95 (ms) |
|---|---|---|---|---|---|---|---|
| bm25-fts-only | 0.7500 | 0.7500 | 0.7500 | 0.3333 | 0 | 0.113 | 9.203 |
| hybrid-rrf | 1.0000 | 1.0000 | 1.0000 | 0.8333 | 69 | 1.812 | 5.126 |
| rrf-expansion | 1.0000 | 1.0000 | 1.0000 | **0.9167** | 93 | 2.650 | 3.356 |
| rrf-judge-expansion | 1.0000 | 1.0000 | 1.0000 | **0.9167** | 93 | 3.514 | 4.825 |

索引：build 1.934 ms，storage 73,728 bytes，21 slices / 5 sources。

成本代理：`{ local: true, cost: 0, pricing: 'none' }` —— judge 为本地规则实现、索引为本地 SQLite，未调用任何外部服务，因此不虚构货币定价。

## 3. 消融解读

- **FTS-only vs hybrid**：单 lane 词法检索在多跳 gold 上 AllEvidence@10 仅 0.3333；三 lane RRF 融合补全多跳 gold 到 0.8333（Recall@10 0.7500 → 1.0000）。
- **hybrid vs expansion**：q12 的第二跳 gold（`link-hidden-evidence`）与查询零词法重叠、仅与第一跳 gold 同文件，只有扩展环把文件 stem 回灌第 2 轮后才可达——AllEvidence@10 0.8333 → 0.9167（+1 问），即扩展的价值是可证明而非同义反复。
- **expansion vs judge+expansion**：真实本地规则 judge 未损害扩展增益（同为 0.9167），judge 调用数一致（93），说明本地规则门在此语料上不误杀扩展命中；judge 配置的 P50 延迟更高（3.514 vs 2.650 ms）为本地规则判定的固有开销。

## 4. 硬边界（已验证）

- 仅合成语料：manifest 全部 `fixture://` 引用，bench 加载时校验 slice 哈希与 manifest 自哈希；不触碰任何真实 app.db（索引建在临时目录，用后即删，Windows 下先 `close()` 再 `rmSync`）。
- 无外部服务、无网络：向量 lane 为确定性 token-overlap 替身；judge 为本地规则 provider（`network: false`）。
- 不构成公开基准声明：本报告仅对合成语料成立，不外推真实项目检索质量。
- 不自动 commit。

## 5. 验证

- `node --test test/integration/evidence-retrieval-benchmark.test.ts`：四配置同语料同 gold、稳定指标跨运行一致、manifest 完整性、CLI 产物与运行元数据。
- 类型检查：`tsc --noEmit`（见收口报告）。
