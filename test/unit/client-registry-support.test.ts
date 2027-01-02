import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  clientAccessPlans,
  resolveClientUiRoute,
} from '../../src/clients/capabilities.ts';
import { doctorClients, registerAllClientAdapters } from '../../src/clients/doctor.ts';
import { jetbrainsAiAdapter } from '../../src/clients/jetbrains-ai.ts';
import { createPiAdapter, PI_IDENTITY_SOURCES } from '../../src/clients/pi.ts';
import {
  defaultRegistry,
  listSupportedDescriptors,
  resolveClientSupportStatus,
} from '../../src/clients/registry.ts';
import {
  CLIENT_SUPPORT_LABELS,
  CLIENT_SUPPORT_MAX_AGE_DAYS,
  CLIENT_SUPPORT_STATUSES,
  EFFECTIVE_CLIENT_SUPPORT_STATUSES,
  MCP_TOOL_NAMES,
  type ClientAuthorizationRef,
  type McpClientLike,
} from '../../src/clients/types.ts';
import { runCli } from '../../src/surface/cli.ts';
import { createClientAuthorization, resolveClientTarget } from '../../src/surface/service-clients.ts';
import { onCleanup } from '../helpers/cleanup.ts';

const WITHIN_90_DAYS = '2027-01-02T00:00:00.000Z';
const AFTER_90_DAYS = '2027-03-01T00:00:00.000Z';

async function makeTempDir(t: test.TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  onCleanup(t, () => rm(dir, { recursive: true, force: true }));
  return dir;
}

function authFor(root: string, clientId: 'pi' | 'jetbrains-ai'): ClientAuthorizationRef & { readonly statement: string } {
  const auth = createClientAuthorization(root, clientId, {
    scope: ['config', 'install', 'restore'],
    grantedBy: 'Alice',
    statement: `Authorize ${clientId} project MCP config`,
    grantedAt: WITHIN_90_DAYS,
  });
  return { ...auth, clientId, revokedAt: auth.revokedAt ?? null };
}

function fakeMcpClient(): McpClientLike {
  return {
    initialize: async () => ({ protocolVersion: '2025-06-18', serverInfo: { name: 'ano', version: '0.1.1' } }),
    listTools: async () => ({ tools: MCP_TOOL_NAMES.map((name) => ({ name })) }),
    callTool: async () => ({
      content: [{ type: 'text', text: JSON.stringify({ phase: 'P7', project_scope: 'local', hostCapability: 'degraded' }) }],
    }),
    close: async () => {},
  };
}

test('S4.2 removes CodeGeeX, Tabnine and Replit support claims and marks them unsupported', async (t) => {
  const root = await makeTempDir(t, 'ano-s42-unsupported-');
  const home = await makeTempDir(t, 'ano-s42-unsupported-home-');

  assert.deepEqual([...CLIENT_SUPPORT_STATUSES], ['tested', 'untested', 'unsupported']);
  assert.deepEqual([...EFFECTIVE_CLIENT_SUPPORT_STATUSES], ['tested', 'needs-retest', 'untested', 'unsupported']);
  assert.equal(CLIENT_SUPPORT_MAX_AGE_DAYS, 90);
  assert.equal(CLIENT_SUPPORT_LABELS.tested, '已实测');
  assert.equal(CLIENT_SUPPORT_LABELS['needs-retest'], '需重测');
  assert.equal(CLIENT_SUPPORT_LABELS.untested, '待实测');
  assert.equal(CLIENT_SUPPORT_LABELS.unsupported, '不支持');

  const supportedIds = listSupportedDescriptors().map((entry) => entry.id);
  assert.equal(supportedIds.length, 21);

  for (const id of ['codegeex', 'tabnine', 'replit-agent'] as const) {
    const descriptor = defaultRegistry.get(id);
    assert.ok(descriptor.support, `${id} must declare explicit support metadata`);
    assert.equal(descriptor.support.status, 'unsupported', `${id} must be unsupported`);
    assert.equal(descriptor.initialVerdict, 'unavailable', `${id} must not stay unverified`);
    assert.equal(supportedIds.includes(id), false, `${id} must not appear in supported descriptors`);
    assert.equal(resolveClientUiRoute(id), 'none', `${id} UI route must stay none`);
  }

  const plan = await clientAccessPlans({
    root,
    home,
    env: { HOME: home, USERPROFILE: home, PATH: '' },
    probePaths: [],
    now: () => WITHIN_90_DAYS,
  });
  assert.equal(plan.summary.unsupported, 3);
  assert.equal(plan.summary.tested, 2);
  assert.equal(plan.summary.needsRetest, 0);
  assert.equal(plan.summary.untested, 19);
  for (const id of ['codegeex', 'tabnine', 'replit-agent'] as const) {
    const entry = plan.clients.find((client) => client.clientId === id);
    assert.ok(entry);
    assert.equal(entry.route, 'skip');
    assert.equal(entry.support.effectiveStatus, 'unsupported');
    assert.equal(entry.support.label, '不支持');
  }
});

test('S4.2 updates outdated JetBrains AI, Replit and Pi assessments', async (t) => {
  const root = await makeTempDir(t, 'ano-s42-outdated-');
  const home = await makeTempDir(t, 'ano-s42-outdated-home-');

  // JetBrains AI has official MCP docs (AI Assistant IDE + Junie CLI).
  const jetbrains = defaultRegistry.get('jetbrains-ai');
  assert.ok(jetbrains.interfaceCarriers.includes('mcp'), 'jetbrains-ai must record MCP carrier');
  assert.ok(
    jetbrains.officialSources.some((url) => url.includes('jetbrains.com/help/ai-assistant/mcp')),
    'jetbrains-ai must cite official AI Assistant MCP docs',
  );
  assert.ok(
    jetbrains.configCandidates.some((c) => c.path.includes('.junie/mcp/mcp.json')),
    'jetbrains-ai must declare Junie CLI .junie/mcp/mcp.json candidate',
  );

  // Replit has official remote-URL MCP docs, but no local stdio and closed free tier.
  const replit = defaultRegistry.get('replit-agent');
  assert.ok(replit.interfaceCarriers.includes('mcp'), 'replit-agent must reflect official remote MCP docs');
  assert.ok(
    replit.officialSources.some((url) => url.includes('docs.replit.com/build/connect-via-mcp')),
    'replit-agent must cite official connect-via-mcp docs',
  );

  // Pi is declared (not unknown) with built-in MCP and third-party extension support.
  const pi = defaultRegistry.get('pi');
  assert.equal(pi.identityStatus, 'declared', 'pi must no longer be unknown');
  assert.deepEqual(PI_IDENTITY_SOURCES, pi.identitySources);
  assert.ok(pi.interfaceCarriers.includes('mcp'), 'pi must declare mcp carrier');
  assert.ok(pi.interfaceCarriers.includes('plugin'), 'pi must declare plugin carrier for third-party extensions');
  assert.ok(
    pi.officialSources.some((url) => url.includes('pi-mcp-adapter')),
    'pi must cite third-party MCP extension source',
  );
  assert.ok(
    pi.configCandidates.some((c) => c.path === '<root>/.pi/mcp.json'),
    'pi must declare project .pi/mcp.json candidate',
  );

  const plan = await clientAccessPlans({
    root,
    home,
    env: { HOME: home, USERPROFILE: home, PATH: '' },
    probePaths: [],
    now: () => WITHIN_90_DAYS,
  });
  const jbPlan = plan.clients.find((client) => client.clientId === 'jetbrains-ai');
  assert.equal(jbPlan?.route, 'mcp', 'jetbrains-ai must no longer be skip');
  assert.equal(jbPlan?.target?.path, join(root, '.junie', 'mcp', 'mcp.json'));

  const piPlan = plan.clients.find((client) => client.clientId === 'pi');
  assert.equal(piPlan?.route, 'mcp', 'pi must no longer be skip');
  assert.equal(piPlan?.target?.path, join(root, '.pi', 'mcp.json'));
});

test('S4.2 Pi and JetBrains AI adapters detect, inspect with redaction, apply with auth, and verify', async (t) => {
  const root = await makeTempDir(t, 'ano-s42-adapters-');
  const home = await makeTempDir(t, 'ano-s42-adapters-home-');
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'pi'), '#!/bin/sh\nexit 0\n');
  writeFileSync(join(bin, 'junie'), '#!/bin/sh\nexit 0\n');
  const env = { HOME: home, USERPROFILE: home, PATH: bin };

  // Pi: project .pi/mcp.json + AGENTS.md managed section + redaction + authorized apply + verify.
  mkdirSync(join(root, '.pi'), { recursive: true });
  const piConfigPath = join(root, '.pi', 'mcp.json');
  writeFileSync(
    piConfigPath,
    `${JSON.stringify({
      mcpServers: {
        other: { command: 'other' },
        ano: { command: 'pi', args: ['serve'], env: { SECRET: 'SHOULD_NOT_LEAK' } },
      },
      unknownField: { keep: true },
    }, null, 2)}\n`,
  );
  writeFileSync(join(root, 'AGENTS.md'), '<!-- ano:managed:start -->\nhi\n<!-- ano:managed:end -->\n');

  const adapters = registerAllClientAdapters({ home, root, env, probePaths: [bin], now: () => WITHIN_90_DAYS });
  const piAdapter = adapters.pi ?? createPiAdapter({ home, root, env, probePaths: [bin], now: () => WITHIN_90_DAYS });
  const piDetected = await piAdapter.detect({ cwd: root, env, probePaths: [bin] });
  assert.equal(piDetected.detected, true);
  assert.ok(piDetected.executablePath?.includes('pi'));

  const piReport = await piAdapter.inspect({ root, env, cwd: root });
  assert.equal(piReport.status, 'degraded');
  assert.equal(piReport.layers.configured.details.exists, true);
  assert.equal(piReport.layers.instructions.details.hasManagedSection, true);
  assert.equal(JSON.stringify(piReport.layers.configured).includes('SHOULD_NOT_LEAK'), false);

  const piDry = await piAdapter.config({ mode: 'dry-run', root, target: { scope: 'project' } });
  assert.equal(piDry.mode, 'dry-run');
  assert.equal(piDry.changes.length, 1);

  const piUnauth = await piAdapter.config({ mode: 'apply', root, target: { scope: 'project' } });
  assert.equal(piUnauth.mode, 'dry-run');

  const piApplied = await piAdapter.config({
    mode: 'apply',
    root,
    target: { scope: 'project' },
    authorization: authFor(root, 'pi'),
  });
  assert.equal(piApplied.mode, 'apply');
  const piUpdated = JSON.parse(readFileSync(piConfigPath, 'utf8')) as Record<string, unknown>;
  assert.deepEqual(piUpdated['unknownField'], { keep: true });

  // Idempotent replay returns dry-run with zero write.
  const piReplay = await piAdapter.config({
    mode: 'apply',
    root,
    target: { scope: 'project' },
    authorization: authFor(root, 'pi'),
  });
  assert.equal(piReplay.mode, 'dry-run');

  const piVerified = await piAdapter.verify({ transport: 'stdio', inject: fakeMcpClient() });
  assert.equal(piVerified.verdicts.mcp, 'validated');
  assert.equal(piVerified.verdicts.tools, 'validated');

  // Pi: user-scope config, unreachable command, malformed JSON, missing statement, and escape refusal.
  mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
  const piUserPath = join(home, '.pi', 'agent', 'mcp.json');
  writeFileSync(piUserPath, '{ "mcpServers": { "other": { "command": "x" } } }\n');
  const piUserDry = await piAdapter.config({ mode: 'dry-run', root, target: { scope: 'user' } });
  assert.equal(piUserDry.mode, 'dry-run');
  assert.equal(piUserDry.changes[0]?.path, piUserPath);

  const piNoStatementAuth: ClientAuthorizationRef = { ...authFor(root, 'pi'), statement: '   ' } as ClientAuthorizationRef;
  const piNoStatement = await piAdapter.config({
    mode: 'apply',
    root,
    target: { scope: 'project' },
    authorization: piNoStatementAuth,
  });
  assert.equal(piNoStatement.mode, 'dry-run');
  assert.ok(piNoStatement.warnings.some((w) => w.includes('statement')));

  const piEscaped = await piAdapter.config({
    mode: 'apply',
    root,
    target: { scope: 'project', path: join(home, 'escape.json') },
    authorization: authFor(root, 'pi'),
  });
  assert.equal(piEscaped.mode, 'dry-run');
  assert.ok(piEscaped.warnings.some((w) => w.includes('config plan failed')));

  writeFileSync(piConfigPath, '{ "mcpServers": { "ano": { "command": "missing-cmd-xyz" } } }\n');
  const piUnreachable = await piAdapter.inspect({ root, env, cwd: root });
  assert.ok(piUnreachable.layers.configured.limitations.some((l) => l.includes('not reachable')));

  writeFileSync(piConfigPath, '{ invalid json');
  const piMalformed = await piAdapter.inspect({ root, env, cwd: root });
  assert.ok(piMalformed.errors.some((e) => e.code === 'E2_CONFIG_READ_FAILED'));

  // JetBrains AI: inspect configured entry with redaction, user-scope config, replay, missing statement, and malformed JSON.
  mkdirSync(join(root, '.junie', 'mcp'), { recursive: true });
  const jbPath = join(root, '.junie', 'mcp', 'mcp.json');
  writeFileSync(
    jbPath,
    `${JSON.stringify({
      mcpServers: { ano: { command: 'junie', args: [], env: { TOKEN: 'SECRET_JB_TOKEN' } } },
    }, null, 2)}\n`,
  );
  const jbReport = await jetbrainsAiAdapter.inspect({ root, env, cwd: root });
  assert.equal(jbReport.status, 'degraded');
  assert.equal(jbReport.layers.configured.details.exists, true);
  assert.equal(JSON.stringify(jbReport.layers.configured).includes('SECRET_JB_TOKEN'), false);

  const jbApply = await jetbrainsAiAdapter.config({
    mode: 'apply',
    root,
    target: { scope: 'project' },
    authorization: authFor(root, 'jetbrains-ai'),
  });
  assert.equal(jbApply.mode, 'apply');

  const jbReplay = await jetbrainsAiAdapter.config({
    mode: 'apply',
    root,
    target: { scope: 'project' },
    authorization: authFor(root, 'jetbrains-ai'),
  });
  assert.equal(jbReplay.mode, 'dry-run');

  const jbNoStatementAuth: ClientAuthorizationRef = { ...authFor(root, 'jetbrains-ai'), statement: '' } as ClientAuthorizationRef;
  const jbNoStatement = await jetbrainsAiAdapter.config({
    mode: 'apply',
    root,
    target: { scope: 'project' },
    authorization: jbNoStatementAuth,
  });
  assert.equal(jbNoStatement.mode, 'dry-run');

  const jbEscaped = await jetbrainsAiAdapter.config({
    mode: 'apply',
    root,
    target: { scope: 'project', path: join(home, 'escape-jb.json') },
    authorization: authFor(root, 'jetbrains-ai'),
  });
  assert.equal(jbEscaped.mode, 'dry-run');

  mkdirSync(join(home, '.junie', 'mcp'), { recursive: true });
  writeFileSync(join(home, '.junie', 'mcp', 'mcp.json'), '{ "mcpServers": {} }\n');
  const jbUserDry = await jetbrainsAiAdapter.config({
    mode: 'dry-run',
    root,
    target: { scope: 'user' },
    ...({ env } as Record<string, unknown>),
  });
  assert.equal(jbUserDry.mode, 'dry-run');

  writeFileSync(jbPath, '{ "mcpServers": { "ano": { "command": "missing-jb-cmd" } } }\n');
  const jbUnreachable = await jetbrainsAiAdapter.inspect({ root, env, cwd: root });
  assert.ok(jbUnreachable.layers.configured.limitations.some((l) => l.includes('not reachable')));

  writeFileSync(jbPath, '{ broken json');
  const jbBroken = await jetbrainsAiAdapter.inspect({ root, env, cwd: root });
  assert.ok(jbBroken.errors.some((e) => e.code === 'E2_CONFIG_READ_FAILED'));
});

test('S4.2 fixes ZCode access plan (not skip) and records verified evidence while keeping user config read-only', async (t) => {
  const root = await makeTempDir(t, 'ano-s42-zcode-');
  const home = await makeTempDir(t, 'ano-s42-zcode-home-');

  const zcode = defaultRegistry.get('zcode');
  assert.equal(zcode.support?.status, 'untested', 'zcode latest S4.4 0.18.4 test failed; must stay untested until re-verified');
  const opencode = defaultRegistry.get('opencode');
  assert.equal(opencode.support?.status, 'tested');
  assert.equal(opencode.support?.testedAt, '2027-01-02');
  assert.equal(opencode.support?.clientVersion, '1.19.6');
  const codex = defaultRegistry.get('codex');
  assert.equal(codex.support?.status, 'tested');
  assert.equal(codex.support?.testedAt, '2027-01-02');
  assert.equal(codex.support?.clientVersion, 'codex-cli 0.167.2');

  const plan = await clientAccessPlans({
    root,
    home,
    env: { HOME: home, USERPROFILE: home, PATH: '' },
    probePaths: [],
    now: () => WITHIN_90_DAYS,
  });
  const zcodePlan = plan.clients.find((client) => client.clientId === 'zcode');
  assert.ok(zcodePlan);
  assert.equal(zcodePlan.route, 'mcp', 'zcode declares workspace .zcode/config.json; must not be skip');
  assert.equal(zcodePlan.target?.scope, 'workspace');
  assert.equal(zcodePlan.target?.path, join(root, '.zcode', 'config.json'));
  assert.deepEqual(zcodePlan.target?.serverPath, ['mcp', 'servers']);

  // User-scope ZCode config stays read-only, while workspace-scope resolves cleanly.
  assert.equal(resolveClientTarget('zcode', { scope: 'user', home, root }).ok, false);
  assert.equal(resolveClientTarget('zcode', { scope: 'project', home, root }).ok, false);
  const wsTarget = resolveClientTarget('zcode', { scope: 'workspace', home, root });
  assert.equal(wsTarget.ok, true);
  if (wsTarget.ok) {
    assert.equal(wsTarget.target.path, join(root, '.zcode', 'config.json'));
    assert.deepEqual(wsTarget.target.serverPath, ['mcp', 'servers']);
  }

  // CLI text renders support status, testedAt and clientVersion.
  const cliPlan = await runCli(['clients', 'plan', '--root', root, '--home', home, '--probe-path', root]);
  assert.equal(cliPlan.code, 0, cliPlan.output);
  assert.match(cliPlan.output, /opencode route=mcp support=(tested\(已实测\)|needs-retest\(需重测\)) testedAt=2027-01-02 clientVersion=1\.19\.6/);
  assert.match(cliPlan.output, /zcode route=mcp support=untested\(待实测\)/);
  assert.match(cliPlan.output, /codegeex route=skip support=unsupported\(不支持\)/);
  assert.match(cliPlan.output, /tabnine route=skip support=unsupported\(不支持\)/);
  assert.match(cliPlan.output, /replit-agent route=skip support=unsupported\(不支持\)/);

  const cliSingle = await runCli(['doctor', 'client', 'opencode', '--root', root, '--home', home, '--probe-path', root]);
  assert.equal(cliSingle.code, 0, cliSingle.output);
  assert.match(cliSingle.output, /support: (tested \(已实测\)|needs-retest \(需重测\))  testedAt: 2027-01-02  clientVersion: 1\.19\.6/);
});

test('S4.2 auto-transitions tested clients to needs-retest (需重测) after 90 days', async (t) => {
  const root = await makeTempDir(t, 'ano-s42-stale-');
  const home = await makeTempDir(t, 'ano-s42-stale-home-');

  const sample = {
    status: 'tested' as const,
    testedAt: '2026-11-26T00:00:00.000Z',
    clientVersion: '0.18.0',
    reason: null,
    evidence: ['docs/evidence/m19-zcode-hooks-validation.json'],
  };

  // Exact day 90 is still fresh.
  const day90 = resolveClientSupportStatus(sample, '2027-02-24T00:00:00.000Z');
  assert.equal(day90.effectiveStatus, 'tested');
  assert.equal(day90.label, '已实测');
  assert.equal(day90.stale, false);
  assert.equal(day90.ageDays, 90);

  // Day 90 + 1ms exceeds 90 days -> needs-retest (需重测).
  const day90Plus1ms = resolveClientSupportStatus(sample, '2027-02-24T00:00:00.001Z');
  assert.equal(day90Plus1ms.effectiveStatus, 'needs-retest');
  assert.equal(day90Plus1ms.label, '需重测');
  assert.equal(day90Plus1ms.stale, true);

  // Future testedAt relative to clock skew clamps ageDays to 0 and stays fresh.
  const future = resolveClientSupportStatus(sample, '2026-11-20T00:00:00.000Z');
  assert.equal(future.effectiveStatus, 'tested');
  assert.equal(future.ageDays, 0);
  assert.equal(future.stale, false);

  // Missing or invalid testedAt on a tested entry fails closed to needs-retest.
  const missingDate = resolveClientSupportStatus({ ...sample, testedAt: null }, WITHIN_90_DAYS);
  assert.equal(missingDate.effectiveStatus, 'needs-retest');
  assert.equal(missingDate.label, '需重测');
  assert.equal(missingDate.stale, true);
  assert.equal(resolveClientSupportStatus(undefined, WITHIN_90_DAYS).effectiveStatus, 'untested');

  // Doctor & access plan propagate 90-day staleness using injected clock.
  const freshDoctor = await doctorClients({
    clientIds: ['opencode'],
    root,
    home,
    env: { HOME: home, USERPROFILE: home, PATH: '' },
    probePaths: [],
    now: () => '2027-01-15T00:00:00.000Z',
  });
  assert.equal(freshDoctor.clients[0]?.support?.effectiveStatus, 'tested');
  assert.equal(freshDoctor.clients[0]?.support?.label, '已实测');

  const staleDoctor = await doctorClients({
    clientIds: ['opencode'],
    root,
    home,
    env: { HOME: home, USERPROFILE: home, PATH: '' },
    probePaths: [],
    now: () => '2027-05-01T00:00:00.000Z',
  });
  const staleReport = staleDoctor.clients[0]!;
  assert.equal(staleReport.support?.effectiveStatus, 'needs-retest');
  assert.equal(staleReport.support?.label, '需重测');
  assert.ok(staleReport.limitations.some((line) => line.includes('需重测') && line.includes('needs-retest')));

  const stalePlan = await clientAccessPlans({
    clientIds: ['opencode'],
    root,
    home,
    env: { HOME: home, USERPROFILE: home, PATH: '' },
    probePaths: [],
    now: () => '2027-05-01T00:00:00.000Z',
  });
  assert.equal(stalePlan.clients[0]?.support.effectiveStatus, 'needs-retest');
  assert.equal(stalePlan.clients[0]?.support.label, '需重测');
  assert.equal(stalePlan.summary.needsRetest, 1);
});
