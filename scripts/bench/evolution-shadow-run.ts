import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { canonicalJson, sha256Hex } from '../../src/core/canonical.ts';
import { isDirectInvocation } from '../../src/core/paths.ts';
import { assessQualityRisk, QUALITY_RISK_POLICY } from '../../src/evolution/adaptive-policy.ts';
import { RepositoryShadow, type RepositoryShadowResult } from '../../src/evolution/host-shadow.ts';
import { readQualityCorpus, type QualitySample } from '../../src/evolution/quality-source.ts';
import type { ShadowEntry } from '../../src/evolution/shadow-store.ts';
import { connectMcpServer } from '../../src/surface/mcp.ts';

const hash = (value: unknown) => sha256Hex(canonicalJson(value));
const repository = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const archive = new URL('../../docs/evidence/m46-shadow.json', import.meta.url);
type Observed = Extract<RepositoryShadowResult, { status: 'observed' }>;
export interface ForwardWitness {
  schema: 'ano.m46-forward/1';
  issued_at: string;
  run_at: string;
  report_sha256: string;
  source_sha256: string;
  commitment: { issued_at: string; head: string; corpus_digest: string; decisions: string[] };
  before: Observed;
  after: Observed;
  receipts: ShadowEntry[];
  stopped_head: string;
  witness_digest: string;
}

/** Two separate SDK sessions. Intentionally reject a fixed schema conflict before
 * dispatch. No PM tasks, source pages, real conversations or user requests. */
async function callConflict(root: string, host?: RepositoryShadow) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = await connectMcpServer(root, serverSide, host);
  const client = new Client({ name: 'ano-controlled-shadow', version: '1.0.0' });
  try {
    await client.connect(clientSide);
    const tools = (await client.listTools()).tools.map(tool => tool.name);
    const response = await client.callTool({ name: 'brief', arguments: { source_read: true, include_memory_context: true } });
    assert.equal(response.isError, true);
    assert.match(JSON.stringify(response.content), /source_read cannot be combined with memory-context fields/);
    return { tools, digest: hash(response) };
  } finally {
    await client.close();
    await server.close();
    await host?.flush();
  }
}

export async function exerciseBriefShadow(root: string) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'ano-repository-shadow-')));
  const options = { root, directory, tenantDigest: sha256Hex('controlled-schema-check'), key: randomBytes(32) };
  try {
    const control = await callConflict(root);
    const host = await RepositoryShadow.attach(options, 'create');
    const before = await host.previewBrief();
    assert.deepEqual(await callConflict(root, host), control);
    const pin = await host.snapshot();
    assert.equal(pin.entries.length, 1);
    const next = await RepositoryShadow.attach({ ...options, expectedHead: pin.head }, 'open');
    const shadow = await next.previewBrief();
    assert.equal(shadow.evidence_digest, pin.entries[0]!.evidence_digest);
    assert.deepEqual(await callConflict(root, next), control);
    const state = await next.snapshot();
    assert.equal(state.entries.length, 2);
    const stoppedHead = await next.stop();
    const reopened = await RepositoryShadow.attach({ ...options, expectedHead: stoppedHead }, 'open');
    const restored = await reopened.previewBrief();
    assert.deepEqual([before.recommendation, shadow.recommendation, restored.recommendation], ['champion', 'preflight', 'champion']);
    assert.equal((await reopened.snapshot()).stopped, true);
    return { scope: 'controlled-sdk-rejection-only', tools: control.tools, matched_control_responses: 2,
      evidence: state.entries, before, shadow, restored, stopped: true };
  } finally {
    options.key.fill(0);
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Portable calibration data: elapsed times and binary outcomes only. The
 * original source/report references are checked separately against local PM. */
type Timeline = Record<'test' | 'coverage', [number, 0 | 1][]>;
function timeline(samples: QualitySample[], since: number, environment: string) {
  const series: Timeline = { test: [], coverage: [] };
  for (const sample of samples) {
    if (sample.environment === environment) series[sample.kind].push([Date.parse(sample.at) - since, sample.failed ? 1 : 0]);
  }
  return series;
}

const NUMERIC_TOLERANCE = 1e-12;

/**
 * Compare archived decisions with a same-algorithm recomputation. V8 may round
 * the last few floating-point bits differently across Node versions, while the
 * archive was produced by one runtime. Labels, counts and digests stay exact;
 * only finite numeric leaves get a relative tolerance.
 */
function assertEquivalent(actual: unknown, expected: unknown, path = 'decision'): void {
  if (typeof actual === 'number' && typeof expected === 'number') {
    const scale = Math.max(1, Math.abs(actual), Math.abs(expected));
    assert.ok(Number.isFinite(actual) && Number.isFinite(expected) && Math.abs(actual - expected) <= NUMERIC_TOLERANCE * scale,
      `${path}: ${actual} != ${expected} beyond numeric tolerance`);
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${path}: expected an array`);
    assert.equal(actual.length, expected.length, `${path}.length`);
    expected.forEach((value, index) => assertEquivalent(actual[index], value, `${path}[${index}]`));
    return;
  }
  if (expected !== null && typeof expected === 'object') {
    assert.ok(actual !== null && typeof actual === 'object' && !Array.isArray(actual), `${path}: expected an object`);
    const expectedRecord = expected as Record<string, unknown>;
    const actualRecord = actual as Record<string, unknown>;
    assert.deepEqual(Object.keys(actualRecord).sort(), Object.keys(expectedRecord).sort(), `${path}: keys`);
    for (const key of Object.keys(expectedRecord)) assertEquivalent(actualRecord[key], expectedRecord[key], `${path}.${key}`);
    return;
  }
  assert.equal(actual, expected, path);
}

function verifyWitness(witness: ForwardWitness, series: Timeline) {
  const { witness_digest, ...core } = witness;
  assert.equal(hash(core), witness_digest);
  assert.equal(witness.schema, 'ano.m46-forward/1');
  const { before, after, commitment, issued_at, run_at, receipts } = witness;
  const issued = Date.parse(issued_at);
  const completed = Date.parse(run_at);
  assert.ok(issued < completed);
  assert.equal(commitment.issued_at, issued_at);
  assert.equal(commitment.head, before.head);
  assert.equal(commitment.corpus_digest, before.corpus.corpus_digest);
  assert.deepEqual(commitment.decisions, before.layers.map(layer => layer.decision_digest));
  assert.equal(receipts.length, 4);
  const rows: QualitySample[] = [];
  for (const kind of ['test', 'coverage'] as const) {
    let previous = -Infinity;
    for (const [ms, bit] of series[kind]) {
      assert.ok(Number.isSafeInteger(ms) && previous <= ms && issued + ms <= completed && (bit === 0 || bit === 1));
      const id = hash(['anonymous-ordinal', kind, rows.length]);
      rows.push({ kind, at: new Date(issued + ms).toISOString(), failed: bit === 1, environment: before.corpus.environment,
        source_sha256: id, report_sha256: id, output_sha256: id, duration_ms: 0 });
      previous = ms;
    }
  }
  for (const [cutoff, phase, offset] of [[issued, before, 0], [completed, after, 2]] as const) {
    const atCutoff = rows.filter(row => Date.parse(row.at) <= cutoff);
    assert.equal(phase.status, 'observed');
    assert.equal(atCutoff.length, phase.corpus.local_samples);
    assert.equal(phase.layers.length, 2);
    assertEquivalent(assessQualityRisk(atCutoff, cutoff), phase.layers.map(layer => layer.decision), 'recomputed decision');
    for (const [index, layer] of phase.layers.entries()) {
      const proof = receipts[offset + index]!;
      const { kind } = layer.decision;
      assert.equal(proof.kind, 'quality');
      assert.equal(proof.metric, kind);
      assert.equal(proof.outcome, 'unknown');
      assert.equal(proof.evidence_digest, layer.evidence_digest);
      assert.equal(proof.decision_digest, hash(layer.decision));
      assert.equal(proof.decision_digest, layer.decision_digest);
      assert.equal(proof.recommendation, layer.decision.selected);
      assert.equal(proof.score, layer.decision.shadow_risk);
      assert.equal(layer.samples, atCutoff.filter(row => row.kind === kind).length);
      assert.equal(layer.failures, atCutoff.filter(row => row.kind === kind && row.failed).length);
      if (phase === before) {
        assert.ok(proof.at_ms <= issued);
        assert.deepEqual(layer.forward, { scored: 0, failures: 0, brier: null });
      } else {
        assert.ok(proof.at_ms >= completed);
        const prediction = before.layers.find(row => row.decision.kind === kind)!.decision.shadow_risk;
        const next = series[kind].filter(([ms]) => ms > 0);
        assert.equal(next.length, 1);
        const [ms, failed] = next[0]!;
        assert.equal(issued + ms, completed);
        assert.ok(prediction !== null);
        assert.equal(layer.forward.scored, 1);
        assert.equal(layer.forward.failures, failed);
        assertEquivalent(layer.forward.brier, (prediction - failed) ** 2, 'forward.brier');
      }
    }
  }
}

function verifyLocal(witness: ForwardWitness) {
  assert.equal(realpathSync(process.cwd()), repository, 'Run in the repository root');
  const issued = Date.parse(witness.issued_at);
  const earlier = readQualityCorpus(repository, issued);
  const later = readQualityCorpus(repository, Date.parse(witness.run_at));
  assert.equal(earlier.corpus_digest, witness.before.corpus.corpus_digest);
  assert.equal(later.corpus_digest, witness.after.corpus.corpus_digest);
  const newRows = later.samples.filter(row => Date.parse(row.at) > issued);
  assert.equal(newRows.length, 2);
  assert.ok(newRows.every(row => row.report_sha256 === witness.report_sha256 && row.source_sha256 === witness.source_sha256));
  return timeline(later.samples, issued, witness.after.corpus.environment);
}

export async function archiveRepositoryShadow(witness: ForwardWitness) {
  const series = verifyLocal(witness);
  verifyWitness(witness, series);
  const sdk = await exerciseBriefShadow(repository);
  const body = { schema: 'ano.repository-shadow-report/1', scope: 'repository-metadata-shadow-only',
    policy: QUALITY_RISK_POLICY, witness, series, sdk, provider_usage: null, production_traffic: false };
  return { ...body, report_digest: hash(body) };
}

export type RepositoryShadowArchive = Awaited<ReturnType<typeof archiveRepositoryShadow>>;
export function verifyShadowArchive(report: RepositoryShadowArchive, local = false) {
  const { report_digest, ...body } = report;
  assert.equal(hash(body), report_digest);
  assert.equal(report.schema, 'ano.repository-shadow-report/1');
  assert.equal(report.scope, 'repository-metadata-shadow-only');
  assert.equal(report.production_traffic, false);
  assert.equal(report.provider_usage, null);
  assert.deepEqual(report.policy, QUALITY_RISK_POLICY);
  verifyWitness(report.witness, report.series);
  if (local) assert.deepEqual(verifyLocal(report.witness), report.series);
  const { sdk } = report;
  assert.deepEqual(sdk.tools, ['brief', 'explore', 'recall', 'track', 'note', 'verify', 'audit']);
  assert.equal(sdk.scope, 'controlled-sdk-rejection-only');
  assert.equal(sdk.matched_control_responses, 2);
  assert.equal(sdk.stopped, true);
  assert.equal(sdk.shadow.evidence_digest, sdk.evidence[0]?.evidence_digest);
  assert.deepEqual(sdk.evidence.map(row => [row.metric, row.outcome]), [['mixed', 'failure'], ['mixed', 'failure']]);
  assert.deepEqual([sdk.before.recommendation, sdk.shadow.recommendation, sdk.restored.recommendation], ['champion', 'preflight', 'champion']);
  return { verified: true, mode: local ? 'local-pm-and-portable' : 'portable-only', report_digest };
}

async function current() {
  assert.equal(realpathSync(process.cwd()), repository, 'Run in the repository root');
  const start = performance.now();
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'ano-current-shadow-')));
  const options = { root: repository, directory, tenantDigest: sha256Hex('repository-quality-check'), key: randomBytes(32) };
  try {
    const host = await RepositoryShadow.attach(options, 'create');
    const assessment = await host.refresh();
    assert.equal(assessment.status, 'observed', 'No verified local PM evidence; not a successful shadow run');
    const reopened = await RepositoryShadow.attach({ ...options, expectedHead: assessment.head }, 'open');
    await reopened.stop();
    assert.equal((await host.snapshot()).stopped, true);
    const sdk = await exerciseBriefShadow(repository);
    return { scope: 'current-repository-shadow', assessment, sdk, elapsed_ms: performance.now() - start };
  } finally {
    options.key.fill(0);
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (isDirectInvocation(process.argv[1], import.meta.url)) {
  const mode = process.argv[2] ?? '--verify';
  assert.ok(['--current', '--verify', '--verify-local'].includes(mode) && process.argv.length <= 3);
  const result = mode === '--current' ? await current()
    : verifyShadowArchive(JSON.parse(readFileSync(archive, 'utf8')), mode === '--verify-local');
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
