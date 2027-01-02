import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { onCleanup } from '../helpers/cleanup.ts';

test('S4.5 compatibility matrix is generated from real evidence and check-docs fails on drift', async (t) => {
  const mod = (await import('../../scripts/client-compat-doc.ts')) as {
    COMPAT_MATRIX_BEGIN: string;
    COMPAT_MATRIX_END: string;
    renderClientSupportMatrixJson: (realMatrixPath?: string) => string;
    renderClientCompatibilitySection: (realMatrixPath?: string) => string;
    applyClientCompatibilitySection: (existingMarkdown: string, section: string) => string;
    verifyClientCompatibilityDocs: (paths?: {
      realMatrixPath?: string;
      supportMatrixPath?: string;
      compatDocPath?: string;
    }) => { ok: boolean; errors: string[] };
  };

  assert.ok(mod.COMPAT_MATRIX_BEGIN.length > 0);
  assert.ok(mod.COMPAT_MATRIX_END.length > 0);

  // Current repo files must be consistent with real evidence + registry.
  const current = mod.verifyClientCompatibilityDocs();
  assert.equal(current.ok, true, `expected generated compatibility docs to be current: ${current.errors.join('; ')}`);

  // Generated JSON must reflect OpenCode 1.19.6 real pass and keep untested/skipped clients unvalidated.
  const generatedJson = JSON.parse(mod.renderClientSupportMatrixJson()) as {
    schema: string;
    clients: ReadonlyArray<{ clientId: string; mcp: string; supportStatus: string; realSession: { status: string } | null }>;
  };
  assert.equal(generatedJson.schema, 'ano.client-support-matrix/1');
  assert.equal(generatedJson.clients.length, 24);
  const opencode = generatedJson.clients.find((c) => c.clientId === 'opencode');
  assert.equal(opencode?.mcp, 'validated');
  assert.equal(opencode?.supportStatus, 'tested');
  assert.equal(opencode?.realSession?.status, 'passed');

  const codex = generatedJson.clients.find((c) => c.clientId === 'codex');
  assert.equal(codex?.mcp, 'validated');
  assert.equal(codex?.supportStatus, 'tested');
  assert.equal(codex?.realSession?.status, 'passed');

  const claudeCode = generatedJson.clients.find((c) => c.clientId === 'claude-code');
  assert.notEqual(claudeCode?.mcp, 'validated', 'partial run must not claim validated');
  assert.equal(claudeCode?.realSession?.status, 'partial');

  // Review B1: ZCode latest real-session test failed -> MUST NOT be current tested/validated,
  // while validated M19 stdio record may stay in separate `historicalTested`.
  const zcode = generatedJson.clients.find((c) => c.clientId === 'zcode') as
    | { mcp: string; supportStatus: string; historicalTested?: { version: string } | null }
    | undefined;
  assert.ok(zcode !== undefined);
  assert.equal(zcode.mcp, 'unavailable', 'ZCode with latest failed test must not be validated');
  assert.equal(zcode.supportStatus, 'untested', 'ZCode with latest failed test must not be current tested');
  assert.equal(zcode.historicalTested?.version, '0.18.0', 'verified historical M19 record stays separate');

  // Review I1: isFullRealPass must be exported and reject forged status='passed' when tools/resume are incomplete.
  const extra = mod as unknown as {
    isFullRealPass?: (entry: Record<string, unknown>) => boolean;
  };
  assert.equal(typeof extra.isFullRealPass, 'function', 'isFullRealPass must be exported');

  // Hand-editing either the Markdown matrix or JSON matrix must fail verification!
  const scratch = await mkdtemp(join(tmpdir(), 'ano-s45-drift-'));
  onCleanup(t, () => rm(scratch, { recursive: true, force: true }));
  mkdirSync(join(scratch, 'docs', 'evidence'), { recursive: true });
  const realCopy = join(scratch, 'docs', 'evidence', 'client-real-matrix.json');
  const supportCopy = join(scratch, 'docs', 'evidence', 'client-support-matrix.json');
  const compatCopy = join(scratch, 'docs', 'client-compatibility.md');
  copyFileSync(join(process.cwd(), 'docs', 'evidence', 'client-real-matrix.json'), realCopy);
  copyFileSync(join(process.cwd(), 'docs', 'evidence', 'client-support-matrix.json'), supportCopy);
  copyFileSync(join(process.cwd(), 'docs', 'client-compatibility.md'), compatCopy);

  // Baseline copy passes.
  assert.equal(
    mod.verifyClientCompatibilityDocs({ realMatrixPath: realCopy, supportMatrixPath: supportCopy, compatDocPath: compatCopy }).ok,
    true,
  );

  // Tamper Markdown doc (hand-edit status) -> must fail.
  const origMd = readFileSync(compatCopy, 'utf8');
  writeFileSync(compatCopy, origMd.replace('`untested`', '`tested`'), 'utf8');
  const mdDrift = mod.verifyClientCompatibilityDocs({
    realMatrixPath: realCopy,
    supportMatrixPath: supportCopy,
    compatDocPath: compatCopy,
  });
  assert.equal(mdDrift.ok, false, 'hand-edited client-compatibility.md must fail verification');
  assert.ok(mdDrift.errors.some((e) => e.includes('client-compatibility.md')));
  writeFileSync(compatCopy, origMd, 'utf8');

  // Tamper JSON matrix -> must fail.
  const origJson = readFileSync(supportCopy, 'utf8');
  writeFileSync(supportCopy, origJson.replace('"unavailable"', '"validated"'), 'utf8');
  const jsonDrift = mod.verifyClientCompatibilityDocs({
    realMatrixPath: realCopy,
    supportMatrixPath: supportCopy,
    compatDocPath: compatCopy,
  });
  assert.equal(jsonDrift.ok, false, 'hand-edited client-support-matrix.json must fail verification');
  assert.ok(jsonDrift.errors.some((e) => e.includes('client-support-matrix.json')));
  writeFileSync(supportCopy, origJson, 'utf8');

  // Tamper real evidence (e.g. change OpenCode status to failed) -> docs become inconsistent and must fail!
  const realData = JSON.parse(readFileSync(realCopy, 'utf8')) as {
    clients: Array<{ clientId: string; status: string }>;
  };
  for (const c of realData.clients) {
    if (c.clientId === 'opencode') c.status = 'failed';
  }
  writeFileSync(realCopy, `${JSON.stringify(realData, null, 2)}\n`, 'utf8');
  const realDrift = mod.verifyClientCompatibilityDocs({
    realMatrixPath: realCopy,
    supportMatrixPath: supportCopy,
    compatDocPath: compatCopy,
  });
  assert.equal(realDrift.ok, false, 'divergence from client-real-matrix.json must fail verification');

  // Review I1 negative test: forging status='passed' on a partial client without all 7 tools + resume
  // must fail verifyClientCompatibilityDocs even if docs were regenerated against it!
  const forgedData = JSON.parse(readFileSync(join(process.cwd(), 'docs', 'evidence', 'client-real-matrix.json'), 'utf8')) as {
    clients: Array<{
      clientId: string;
      status: string;
      toolsCalled: Record<string, { called: boolean; ok: boolean; calls: number }>;
      interruptResume: { ledgerTaskCompleted: boolean; ok: boolean };
    }>;
  };
  for (const c of forgedData.clients) {
    if (c.clientId === 'claude-code') {
      c.status = 'passed'; // forged! explore..audit are still ok:false and resume is false
    }
  }
  writeFileSync(realCopy, `${JSON.stringify(forgedData, null, 2)}\n`, 'utf8');
  writeFileSync(supportCopy, mod.renderClientSupportMatrixJson(realCopy), 'utf8');
  writeFileSync(compatCopy, mod.applyClientCompatibilitySection(origMd, mod.renderClientCompatibilitySection(realCopy)), 'utf8');
  const forgedCheck = mod.verifyClientCompatibilityDocs({
    realMatrixPath: realCopy,
    supportMatrixPath: supportCopy,
    compatDocPath: compatCopy,
  });
  assert.equal(forgedCheck.ok, false, 'forged status=passed with incomplete tools/resume must fail check-docs');
  assert.ok(
    forgedCheck.errors.some((e) => e.includes('claude-code') && e.includes('passed')),
    `expected forged-pass error, got: ${forgedCheck.errors.join('; ')}`,
  );
});
