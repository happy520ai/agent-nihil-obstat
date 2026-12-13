import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { anchorSourceFromFileSystem, bindAnchorFingerprint, resolveAnchor } from '../../src/memory/anchor.ts';
import { CONTEXT_DRAFT_SCHEMA_VERSION, verifyContextDraft } from '../../src/memory/context-verify.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function minimalManifest(root: string) {
  const hash = 'a'.repeat(64);
  return {
    schema_version: 'anchorprobe.manifest.v1',
    context_id: 'ctx-s2-fresh',
    root,
    project_scope: 's2-scope',
    temporal_mode: 'CURRENT',
    created_at: '2026-12-13T00:00:00.000Z',
    expires_at: '2026-12-13T12:00:00.000Z',
    execution_status: 'OK',
    snapshot: {
      project_scope: 's2-scope',
      ledger_digest: hash,
      graph_revision: hash,
      source_fingerprint: null,
      connected_digest: null,
    },
    budget_status: {
      stop_reason: 'FRONTIER_EXHAUSTED',
      retrieval_completeness: 'COMPLETE_WITHIN_DECLARED_SCOPE',
      nodes_visited: 1,
      frontier_remaining: 0,
    },
    coverage_gate: {
      status: 'SUFFICIENT',
      requirements_origin: 'caller_declared',
      missing_facts: [],
      required_facts: ['s2.fresh.fact'],
      unresolved_conflicts: [],
    },
    rules: [],
    active_evidence: [
      {
        ref: 'E1',
        record_ref: '01JB9000000000000000000001',
        content_hash: hash,
        status: 'active',
        source_health: 'verified_at_snapshot',
        recorded_at: '2026-12-13T00:00:00.000Z',
        effective_from: null,
        source: { kind: 'native_note', path: 'src/a.ts' },
        content: 'File a.ts rule',
      },
    ],
    deprecated_tombstones: [],
  };
}

describe('S2-02 dual-lock file fingerprint freshness & CURRENT_FACT block', () => {
  it('immediately marks an anchor stale when bound file bytes drift or vanish, even if symbolId matches', () => {
    const root = mkdtempSync(join(tmpdir(), 'ano-s2-anchor-'));
    tempDirs.push(root);
    mkdirSync(join(root, 'src'), { recursive: true });
    const filePath = join(root, 'src', 'a.ts');
    writeFileSync(filePath, 'export const a = 1;\n', 'utf8');

    const symbols = [{ id: 'sym-a', file: 'src/a.ts', name: 'a', qualifiedName: 'a' }];
    const bound = bindAnchorFingerprint({ file: 'src/a.ts', symbolId: 'sym-a' }, root, 'rev-1');
    assert.ok(bound.fileSha256);
    assert.equal(bound.graphRevision, 'rev-1');

    // Intact file -> exact
    const freshRes = resolveAnchor(bound, anchorSourceFromFileSystem(root, symbols, 'fresh'));
    assert.equal(freshRes.status, 'exact');

    // Byte edit -> immediate stale (file-hash-drift), even with fresh symbol table!
    writeFileSync(filePath, 'export const a = 2;\n', 'utf8');
    const driftedRes = resolveAnchor(bound, anchorSourceFromFileSystem(root, symbols, 'fresh'));
    assert.equal(driftedRes.status, 'stale');
    if (driftedRes.status === 'stale') assert.equal(driftedRes.reason, 'file-hash-drift');

    // Deleted file -> immediate stale (file-missing)
    rmSync(filePath);
    const missingRes = resolveAnchor(bound, anchorSourceFromFileSystem(root, symbols, 'fresh'));
    assert.equal(missingRes.status, 'stale');
    if (missingRes.status === 'stale') assert.equal(missingRes.reason, 'file-missing');
  });

  it('marks anchor stale on graph revision drift when no content digest exists', () => {
    const res = resolveAnchor(
      { file: 'src/a.ts', graphRevision: 'rev-1' },
      {
        findSymbolById: () => undefined,
        findSymbolByQualifiedName: () => undefined,
        readFile: () => 'export const a = 1;\n',
        currentGraphRevision: 'rev-2',
      },
    );
    assert.equal(res.status, 'stale');
    if (res.status === 'stale') assert.equal(res.reason, 'graph-revision-drift');

    // Missing file during bindAnchorFingerprint leaves fileSha256 undefined cleanly
    const unbound = bindAnchorFingerprint({ file: 'src/missing.ts' }, tmpdir());
    assert.equal(unbound.fileSha256, undefined);
  });

  it('blocks CURRENT_FACT claims in verifyContextDraft when anchor_freshness marks cited evidence stale', () => {
    const root = '/fixtures/s2-root';
    const manifest = minimalManifest(root);
    const draft = {
      schema_version: CONTEXT_DRAFT_SCHEMA_VERSION,
      context_id: 'ctx-s2-fresh',
      project_scope: 's2-scope',
      claims: [
        {
          id: 'C1',
          kind: 'CURRENT_FACT',
          fact_key: 's2.fresh.fact',
          text: 'File a.ts exports a=1',
          evidence_refs: ['E1'],
          params: [],
        },
      ],
      not_applicable: [],
      unresolved: [],
    };

    const baselineReport = verifyContextDraft({
      manifest,
      draft,
      root,
      now: '2026-12-13T01:00:00.000Z',
    });
    assert.equal(baselineReport.status, 'NEEDS_REVIEW');

    const blockedReport = verifyContextDraft({
      manifest,
      draft,
      root,
      now: '2026-12-13T01:00:00.000Z',
      anchor_freshness: { E1: 'stale' },
    });
    assert.equal(blockedReport.status, 'BLOCK');
    assert.equal(blockedReport.violations.some((v) => v.code === 'stale_source_cited'), true);
  });
});
