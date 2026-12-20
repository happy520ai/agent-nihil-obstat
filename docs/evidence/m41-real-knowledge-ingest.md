# M41 T-271 — Real knowledge-source ingestion evidence

Date: 2026-12-13

## Authorized scope and safety boundary

Administrator explicitly authorized read-only ingestion of `D:/电商表格工具/server/data/app.db`, table `knowledge`, into the rebuildable project-local derived cache `F:/Agent Nihil Obstat/.ano/cache/knowledge.db`. The source connection used SQLite `readOnly: true`; the source database was not modified. No network access or external transmission was used. This report contains no business row contents.

## Source and ingestion

- Source: `sqlite:///D:/电商表格工具/server/data/app.db`
- Query: `SELECT id, title, category, tags, content, source, created_at, updated_at FROM knowledge ORDER BY id`
- Source row count observed read-only: 2,847
- Columns read: the eight listed above; query result is capped at 5,000 rows and rejects overflow rather than silently truncating.
- Result: 3,304 slices indexed; 0 ingestion failures.
- Source digest: `6f590200393d91514e89e2981eaaca4373995321ff0eec1ad3f8d3eba8ac3a8c`
- Source key: `src-ba5416d211c39da57e9d9e42b535a503`

## Derived-cache integrity and retrieval

Read-only inspection of `.ano/cache/knowledge.db` found 3,304 slice rows, 3,304 distinct slice IDs, 3,304 distinct locators, one source record, and 3,304 FTS rows. The source record is active and has the same 3,304 slice count and source digest above.

A direct FTS5 query for the broad term `supplier` returned 4 active hits. Each returned hit carries the authorized source reference, row/chunk locator, slice ID, and source digest. The result report intentionally omits text payloads.

## Limitations

This verifies ingestion and lexical retrieval/provenance, not the quality of every answer over the full business corpus. The local rule judge abstains when external SQLite locators cannot be bound to a project-relative source file; no unsupported judgment is promoted to an accepted citation. The prior synthetic benchmark remains synthetic and is not a claim of superiority over SAG2.

## Brief performance acceptance — not met

Authoritative task T-271 requires `brief <500ms` on `D:/电商表格工具`. Direct CLI measurements of `node src/surface/cli.ts brief --json --root D:/电商表格工具` produced:

- Cold call: 76,439.79 ms (JSON valid, exit 0)
- Warm repeat: 6,265.44 ms (JSON valid, exit 0)
- After eliminating the duplicate ProjectScan resolution in `brief()` and narrowing its Connect status read to verify only the current snapshot/blobs, five subsequent in-process measurements were 3,835; 4,001; 6,550; 6,747; and 6,260 ms. All returned 200 local tasks, 728 native task total, 338 imported tasks, and a stale Graph status for 1,364 files. This remains above the 500ms acceptance target.

The optimizations preserve Graph freshness evaluation and current Connect snapshot/blob verification. Full `connectionStatus()` still verifies historical versions and remains covered by tests. Performance acceptance is therefore honestly **not met**; T-271 and M41 remain blocked/paused.

A separate five-run measurement used the ANO repository as the default root (`node src/surface/cli.ts brief --json`, cwd `F:/Agent Nihil Obstat`): first batch **1378, 1082.62, 1139.46, 1090.61, 1083.56 ms**; after the code changes and full test suite, **1136.81, 1098.93, 1161.40, 1194.73, 1126.81 ms**. All ten calls exited 0 and returned valid P7 JSON with 33 tasks; Graph freshness was `stale` in every response. None met 500ms. This default-root measurement is additional context; it does not replace T-271's explicit real-ecommerce-root acceptance. The remaining high-cost paths include Ledger checkpoint validation over 664 JSONL segments, Graph metadata validation for 1,364 files on the ecommerce root, Connect current blob verification, and materializing the full brief response; further work must optimize these without weakening source integrity or freshness semantics.

## Final code-quality validation

After bounded SQLite ingestion, unique slice IDs, and Surface sync propagation were implemented, the full quality matrix passed in `.pm/quality-runs/quality-20261213-131202-727-0000.json`: `ok=true`, `source.stable=true`, build/typecheck/coverage all passed; coverage observed 3,248/3,248 tests, 0 failures, 0 skips, lines/branches/functions 97.59/88.07/97.00%. This establishes code/test quality, not the separate <500ms product acceptance.

## 2026-12-15 follow-up: hot-path optimization round (without skipping integrity checks)

Goal: bring `D:/电商表格工具` brief into the <500ms acceptance band without skipping source-integrity, Graph-freshness or Connect-blob verification.

What changed (all preserve the existing checks):

- **Project scan discovery** (`src/core/project-scan.ts`): level-synchronous parallel BFS with bounded concurrency; production path uses `readdir` dirent types instead of lstat per entry; glob exclusion memoized per scan; `isExcluded` compiles glob arrays once per array identity. Discovery on the ecommerce root: ~145–180ms → ~30–40ms. Injected-deps tests keep the old call pattern.
- **Ledger checkpoint** (`src/ledger/checkpoint.ts`): segment SHA-256 verification runs on a worker pool (already; unchanged byte-parity) — kept.
- **Lock identity** (`src/core/process-identity.ts`, `src/core/lock.ts`): the async lock path resolves the Windows process-creation identity through `execFile` (not blocking the event loop) and prewarms it at module load; `withFileLockSync` keeps the synchronous lookup. Same lease format and PID-reuse semantics; lock identity tests 13/13.
- **GraphStore** (`src/structure/store.ts`): symbols/edges/calls replay lazily; `brief` uses `briefFacts()` (counts only) and `briefSymbolSource()` point lookups; added `symbols(file, qualified_name)` index; content-hash parity fallback compares the exact supported-file digest map when manifest metadata cannot vouch for the snapshot. `briefSnapshot()` keeps full symbols for compatibility.
- **Connect** (`src/connect/store.ts`, `src/connect/status.ts`): async snapshot verification runs symlink lstat + full SHA-256 per blob in a bounded concurrency pool (2,223 blobs); independent connection verification is parallelized. The former mtime-only warm memo was later removed because timestamps do not prove byte identity. `connectionStatus()` full verification remains unchanged.
- **Fingerprint walk** (`src/core/fingerprint.ts`): bounded batch concurrency for regular-file hashing only (directory recursion / link handling stay serial and deterministic). Result set and digest unchanged; fingerprint tests 16/16.
- **Brief wiring** (`src/surface/service-brief.ts`, `src/memory/anchor.ts`): brief resolves note anchors through `anchorSourceFromLookup` instead of materializing the 150k-symbol table.

Regression coverage added: `test/integration/unified-brain-e2e.test.ts` → `full brief over an isolated project stays within budget and never echoes business content` (asserts brief output completeness, warm <500ms budget, and that a planted business-knowledge sentinel never appears in the brief).

Measured on `D:/电商表格工具` (in-process, `brief(root)`), target graph `fresh` (1,381 files, 39,353 symbols), same-day runs:

- 10 consecutive calls: 757 (cold), 430, 444, 396, 408, 403, 414, 382, 362, 355 ms.
- Final 5-consecutive batch (warm): e.g. 367, 368, 367, 358 ms (and 350, 364, 357, 338 in another batch) — all below 500ms.
- Cold first call in a fresh process: ~650–770 ms (module loading, first FS metadata walk, first lock identity / verification caches). This is **not** <500ms; if the acceptance is read as strictly "five consecutive calls from a cold process", that first call fails.

The ANO repo default-root brief (3 runs, warm): 544 (first), 306, 312 ms.

Integrity boundary unchanged: Ledger segment files are still fully hashed every open (674–677 segments, ~970MB); Graph freshness is still decided by metadata walk + content-hash parity; Connect verifies the current snapshot and every referenced blob on every brief call. No check was skipped to hit the budget.

## 2026-12-16 follow-up: integrity correction and reproducible full-brief measurement

The prior warm numbers are historical, not acceptance of the current source. Review found that the Connect warm memo trusted only file mtimes and was not bound to changed manifest proofs. A matching timestamp is not evidence that bytes still match the content-addressed digest. The memo has been removed: every `connectionBriefStatus()` call now re-parses/verifies the current snapshot and fully hashes every referenced blob. New regression tests cover same-size replacement with restored mtime, blob/ancestor-directory symlink replacement and changed manifest snapshot hashes. The dedicated Connect/integrity/ledger run passed 33 tests with zero failures/skips; TypeScript typecheck passed.

A separate reproduced performance defect was CommonJS hash-worker code inheriting `--input-type=module` from an ESM evaluation caller: workers raised `ReferenceError: require is not defined in ES module scope` and fell back to serial hashing. `hashSegmentFiles()` now removes only the incompatible input-type arguments. A subprocess regression first failed with `unexpected serial fallback`, then passed for both `--input-type=module` and `--input-type module`.

The hash scheduler now uses largest-first, least-assigned-byte placement rather than equal file counts. Before the change, the eight groups on the observed real ledger held 52,538,964–188,363,951 bytes; the exploratory balanced groups held approximately 129,667,000 bytes each. This affects scheduling only: every file is fully read/hashed, original index and Map iteration order are preserved, and a new regression covers skewed sizes plus duplicate input paths. The exploratory hash-stage comparison excluded grouping preparation and is not an end-to-end acceptance claim.

### Current full-brief acceptance — not met

Reproduce with:

```text
node scripts/bench-timing/brief-acceptance.ts "D:/电商表格工具" <new-report.json>
```

The script measures the real `brief()` entry point plus JSON serialization, not the GraphStore-only microbenchmark. It records one process-first call and five following calls separately, checks required fields or declared truncation, emits no task/note/business text, refuses to overwrite an existing report, and exits nonzero when cold or warm acceptance fails.

Machine-readable result: `docs/evidence/m41-brief-acceptance-20261216.json` (2026-12-16T01:31:07.371Z, Node v24.14.0).

- Process-first call: **625.42ms**.
- Five consecutive warm calls: **496.58, 501.13, 467.17, 523.19, 524.75ms**.
- `cold_first_five_under_budget=false`, `warm_five_under_budget=false`, `all_complete=true`; command exit **1**.
- All six responses: P7, 200 shown / 729 native total tasks, 338 imported tasks, Graph `fresh`, 1,381 files, 39,353 symbols, 165,741 serialized bytes.
- Memory detail, recent-session detail and touched-file detail are explicitly listed in `truncated` under the existing 192KiB brief contract; they are not claimed to be present in full.
- Separate diagnostic runs observed first-call full-replay stalls while the real project was changing. Those samples are not substituted for or discarded from their historical measurements. The script does not freeze or stop external writers.

### Real knowledge retrieval boundary — final citations not met

`node scripts/bench-timing/recall-acceptance.ts "F:/Agent Nihil Obstat"` rechecked the already-authorized derived index: 1 active external SQLite source, 3,304 slices and 3,304 FTS rows. Direct FTS hit counts for supplier/order/product/inventory/customer/price were **4/25/25/10/3/22**, with complete source/locator/digest metadata. Actual `recall(capability_hybrid:true, domains:['business'])` returned **0 final citations for all six queries**, with eight `provenance_missing` abstentions per query. The script's `accepted=true` describes its expected-abstention safety check, not T-271's successful-final-recall requirement.

The SQLite row/chunk locators do not bind to a project-relative source file accepted by the current evidence judge. No locator was fabricated, no business data was copied into the project to bypass this boundary, and no judge rule was loosened. T-271/M41 must remain unaccepted pending both stable <500ms performance and an explicitly authorized solution for external-source evidence binding (or a named human acceptance decision with the missing outcome recorded).

### Retrieval relevance diagnosis — lexical candidates exist, semantic quality is not established

A follow-up reran `node scripts/bench-timing/recall-acceptance.ts "F:/Agent Nihil Obstat"` after adding aggregate-only lexical relevance fields. It emitted no candidate text or business identifiers. On the same 3,304-row external SQLite-derived cache, all six generic queries had FTS hits and complete provenance fields. The script tokenizes each generic query and candidate text with the same lowercase ASCII token pattern and reports whether any query token occurs in each candidate text; this is a **lexical overlap proxy**, not human-labeled semantic relevance or answer quality.

| Query | FTS hits (top 25) | Hits containing a query token | First token-matching rank | Top hit token-matches? |
|---|---:|---:|---:|---|
| supplier | 4 | 4 (100%) | 1 | yes |
| order | 25 | 5 (20%) | 1 | yes |
| product | 25 | 3 (12%) | 3 | no |
| inventory | 10 | 6 (60%) | 1 | yes |
| customer | 3 | 1 (33.3%) | 1 | yes |
| price | 22 | 12 (54.5%) | 1 | yes |

All six queries had at least one literal token match in the returned candidates. Five of six had a token-matching top-ranked result; the `product` query's first such result was rank 3. Overall 31 of 89 returned rows (34.8%) contained a literal query token. These figures do **not** establish semantic precision: generic terms can occur in irrelevant rows, and relevant rows can use synonyms or different language. Thus the evidence rules out “the lexical index returned zero matching text,” but does not prove high recall/precision. The product surface still produced zero final citations and eight `provenance_missing` abstentions per query because the external SQLite locators are unbound under the current judge contract; this citation gate is separate from lexical ranking quality.

### Provenance gate positive/negative controls

The existing controlled tests were rerun as a paired mechanism check (no real business text emitted):

- `node --test --test-name-pattern='evidenceRecall resolves sqlite.*citations|evidenceRecall abstains honestly' test/unit/surface-capabilities.test.ts` — **2/2 passed**. A synthetic SQLite locator containing an in-project file segment produced judged citations; a row/chunk locator without a project file segment produced zero citations and `provenance_missing` abstention.
- `node --test --test-name-pattern='T-275 capability sync persists the knowledge index and evidence-driven recall returns citations' test/integration/surface-full.test.ts` — **1/1 passed**. A project-contained `docs://` source produced a final citation with provenance.

Together with the actual external-index run above, this confirms the immediate zero-citation cause is source binding: current SQLite locators are unbound, while supported in-project file-backed sources can pass the same judge path. It does not certify semantic correctness of every citation or the entire business corpus; a human-labeled relevance set is still required for Precision@k/Recall@k/MRR/NDCG.

### 2026-12-16 external SQLite attestation — authorized and verified

Administrator explicitly authorized a strict read-only external proof for `D:/电商表格工具/server/data/app.db`, table `knowledge`. The implementation keeps the authorization narrow:

- exact normalized database path, no symlink or non-regular file; exact table and ordered column projection;
- read-only SQLite connection with `PRAGMA query_only = ON`;
- rebuild every row/chunk slice using the same chunk and digest rules as ingestion, then recompute the snapshot-level source digest against the indexed source record;
- accept a hit only when its index slice id, locator, row/chunk number, text, index slice digest, source digest, captured timestamp and status all match the rebuilt authorized source;
- keep `EvidenceJudgeEvidence` external provenance explicit (`external-sqlite`); no project-relative path is fabricated and judge thresholds are unchanged;
- every `evidenceRecall` call re-reads and re-verifies the source; only a per-call cache is used; content changes or schema drift fail closed.

The previous derived index (3,304 slices from an earlier 2,847-row snapshot) was not used as proof for the current database. Read-only re-ingestion of the current database found **2,891 rows**, **3,365 slices**, and a new snapshot digest (`ddc2c0f5…` in the refreshed workspace cache; each ingestion carries its own `captured_at`). The workspace derived cache was refreshed from the authorized source read-only; the source database was not modified or copied. Command: `node scripts/bench-timing/recall-acceptance.ts "F:/Agent Nihil Obstat"`; aggregate-only result saved at `docs/evidence/m41-recall-attested-20261216.json`.

- Direct FTS queries: supplier/order/product/inventory/customer/price returned 4/25/25/11/3/22 hits; lexical query-token matches were 4/25/25/7/1/12 (note this uses the script's simple token-overlap view; it is not human semantic relevance).
- Product surface `recall(capability_hybrid:true, domains:['business'])` returned **4/5/5/5/3/5 citations** respectively (all six queries now have complete, query-relevant citations); the acceptance summary is `accepted=true`, `failures=[]`.
- Controlled mutations (source content change, wrong table/columns, wrong path, tampered index slice digest, changed locator/text/status) fail closed and are covered by `test/unit/sqlite-source-attestation.test.ts`; existing local-file SQLite locator and `docs://` controls still pass.

This closes the **source-binding gate** for the authorized database/table and demonstrates final citations. It does not establish semantic correctness of the whole business corpus (no human-labeled gold set) and does not close the separate brief `<500ms` performance acceptance, which still remains blocked (latest recorded warm p50 624.5ms).

### 2026-12-16 business-body CJK retrieval & judge fix — before/after evidence

An aggregate-only business-body retrieval test over the authorized `D:/电商表格工具/server/data/app.db` (`knowledge` table, 2,891 rows / 3,365 slices, read-only `PRAGMA query_only = ON`, file size unchanged at 994,267,136 bytes, `mtime` unchanged, zero business text printed) uncovered a severe Chinese tokenization asymmetry:

- **Root cause**: `KnowledgeIndex` (`src/memory/knowledge-index.ts`) created `slices_fts` with `tokenize = 'porter unicode61'` and inserted raw unsegmented `slice.text` (treating contiguous Chinese runs as giant single tokens), while `search()` queried with `Intl.Segmenter` tokens joined by `AND`. Separately, `src/memory/evidence-judge.ts` (`tokenize`) and `src/surface/service-capabilities.ts` (`evidenceExpansionExtractor`) matched ASCII `[a-z0-9_:-]+` only, silently dropping Chinese tokens. Incremental same-digest slice replacements also failed to delete the prior `slices_fts` row.
- **Fix**:
  - `src/memory/tokenizer.ts`: added `knowledgeFtsTokens()` / `knowledgeIndexText()` (B+ ASCII tokens + overlapping CJK bigrams, unigram for 1-char CJK runs, versioned as `ano-knowledge-fts-cjk-bigram-v1`) and `bilingualLexicalTerms()`.
  - `src/memory/knowledge-index.ts`: wrote `knowledgeIndexText(slice.text)` on both `upsertSource` and `rebuild`, deleted the old `slices_fts` row on in-place slice update, queried symmetrically via `knowledgeFtsTokens()`, and auto-rebuilt `slices_fts` on `open()` when `meta.fts_tokenizer_version` is absent/outdated (without touching `slices` rows or digests).
  - `src/memory/evidence-judge.ts`, `src/surface/service-capabilities.ts`, `scripts/bench-timing/recall-acceptance.ts`: switched lexical tokenization to `bilingualLexicalTerms()`.
  - Regression unit tests added in `test/unit/knowledge-index.test.ts`, `test/unit/evidence-judge.test.ts`, and `test/unit/sqlite-source-attestation.test.ts`.

Aggregate before/after comparison on the same authorized 2,891-row / 3,365-slice database (no business content logged):

| Check | Before | After |
|---|---|---|
| 12 generic Chinese business terms (`运费/退款/成本/订单/供应商/售后/库存/报表/广告/价格/发货/毛利`) — FTS / Surface citations | 9/12 hit, **3/12 zero-hit** (`供应商` 0/71, `发货` 0/263, `售后` 0/283) | **12/12 hit** (25/25 FTS each), **12/12 return 5 attested citations** (`necessary=8`) |
| 6 generic English terms (`supplier/order/product/inventory/customer/price`) — `recall-acceptance.ts` | 6/6 accepted (4/5/5/5/3/5 citations) | **6/6 accepted** (5/5/5/5/3/5 citations; `docs/evidence/m41-recall-attested-20261216.json`) |
| 60-row sampled real business title tokens (FTS5) | 53 zero-hits, R@1 3.3%, R@5 3.3%, R@25 3.3%, MRR 0.033 | **0 zero-hits**, R@1 **53.3%**, R@5 **63.3%**, R@25 **83.3%**, MRR **0.592** |
| 60-row sampled real business body-only tokens (FTS5) | 51 zero-hits, R@1 5.0%, R@5 8.3%, R@25 10.0%, MRR 0.068 | **0 zero-hits**, R@1 **63.3%**, R@5 **85.0%**, R@25 **93.3%**, MRR **0.729** |
| 60-row sampled real business body-only contiguous CJK phrase 4–12 chars (FTS5) | 57 zero-hits, R@1 **0.0%**, R@5 **0.0%**, R@25 **0.0%**, MRR **0.000** | **0 zero-hits**, R@1 **71.7%**, R@5 **88.3%**, R@25 **91.7%**, MRR **0.788** |
| End-to-end `recall()` on first 12 sampled rows (title / body-only CJK phrase) | target cited `1/12` / `0/12` (10 / 11 zero-citation) | target cited **`10/12`** / **`9/12`** (**12/12** non-empty attested citations for both; avg 401.8 / 394.0 ms) |
| Negative controls (`zxqvbnm_nonexistent_9991`, `量子引力弦论超对称方程组测试`) | 0 FTS / 0 citations | **0 FTS / 0 citations** |

