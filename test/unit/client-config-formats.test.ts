import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import test from 'node:test';
import {
  applyClientConfig,
  ClientConfigError,
  findVendorExecutable,
  parseJsoncDocument,
  parseYamlDocument,
  planClientConfig,
  readClientConfig,
  resolveVendorCliAction,
  restoreClientConfig,
  runVendorCli,
  type ClientConfigAuthorization,
  type ClientConfigTarget,
} from '../../src/clients/config.ts';
import { createCodexAdapter } from '../../src/clients/codex.ts';
import { createHermesAgentAdapter } from '../../src/clients/hermes-agent.ts';
import { createKiloCodeAdapter } from '../../src/clients/kilo-code.ts';
import { createClientAuthorization } from '../../src/surface/service-clients.ts';
import { onCleanup } from '../helpers/cleanup.ts';

const NOW = '2027-01-02T12:00:00.000Z';

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

async function makeTempDir(t: test.TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  onCleanup(t, () => rm(dir, { recursive: true, force: true }));
  return dir;
}

function auth(root: string, clientId: 'codex' | 'hermes-agent' | 'kilo-code' | 'pi'): ClientConfigAuthorization {
  return createClientAuthorization(root, clientId, {
    scope: ['config', 'install', 'restore'],
    grantedBy: 'Alice',
    statement: `Authorize ${clientId} config update for S4.3 test`,
    grantedAt: NOW,
  });
}

test('S4.3 Codex TOML preserves comments, order and unknown fields, supports update/remove/drift, and restores byte-for-byte', async (t) => {
  const root = await makeTempDir(t, 'ano-s43-toml-root-');
  const home = await makeTempDir(t, 'ano-s43-toml-home-');
  mkdirSync(join(home, '.codex'), { recursive: true });
  const tomlPath = join(home, '.codex', 'config.toml');
  const original = [
    '# Codex user settings — keep this header',
    'model = "o3" # inline comment',
    'approval_policy = "on-request"',
    '',
    '[features]',
    'unified_exec = true',
    '',
    '# Existing MCP server',
    '[mcp_servers.other]',
    'command = "other-bin"',
    'args = ["--serve"]',
    '',
  ].join('\n');
  writeFileSync(tomlPath, original, 'utf8');
  const originalBytes = readFileSync(tomlPath);

  const target: ClientConfigTarget = {
    clientId: 'codex',
    scope: 'user',
    path: tomlPath,
    format: 'toml',
    serverPath: ['mcp_servers'],
    serverName: 'ano',
    allowedRoot: home,
  };
  const entry = { command: process.execPath, args: [join(root, 'dist', 'surface', 'mcp.js')] };

  // Dry-run produces prospective bytes without writing.
  const plan = planClientConfig(target, entry);
  assert.equal(plan.changed, true);
  assert.ok(plan.mergedBytes !== null, 'TOML plan must produce mergedBytes');
  assert.deepEqual(readFileSync(tomlPath), originalBytes);

  // Unauthorized apply refuses with zero writes.
  const unauth = applyClientConfig(target, entry, { mode: 'apply', confirm: false, root });
  assert.equal(unauth.applied, false);
  assert.deepEqual(readFileSync(tomlPath), originalBytes);

  // Concurrent beforeHash drift is refused with zero writes.
  assert.throws(
    () =>
      applyClientConfig(target, entry, {
        mode: 'apply',
        confirm: true,
        root,
        authorization: auth(root, 'codex'),
        now: NOW,
        vendorCli: false,
        hooks: {
          afterBackup: () => writeFileSync(tomlPath, `${original}# drifted\n`, 'utf8'),
        },
      }),
    (err: unknown) => err instanceof ClientConfigError && err.code === 'CLIENT_CONFIG_DRIFT',
  );
  writeFileSync(tomlPath, originalBytes);

  // Authorized apply (file writer path via vendorCli: false) writes cleanly.
  const applied = applyClientConfig(target, entry, {
    mode: 'apply',
    confirm: true,
    root,
    authorization: auth(root, 'codex'),
    now: NOW,
    vendorCli: false,
  });
  assert.equal(applied.applied, true, applied.warnings.join('; '));
  assert.equal(applied.writer, 'file');
  assert.ok(applied.backupId !== null);

  const written = readFileSync(tomlPath, 'utf8');
  assert.ok(written.includes('# Codex user settings — keep this header'), 'top comment preserved');
  assert.ok(written.includes('model = "o3" # inline comment'), 'inline comment preserved');
  assert.ok(written.includes('# Existing MCP server'), 'section comment preserved');
  assert.ok(written.indexOf('[features]') < written.indexOf('[mcp_servers.other]'), 'section order preserved');
  assert.ok(written.indexOf('[mcp_servers.other]') < written.indexOf('[mcp_servers.ano]'), 'appended after sibling');
  const snapshot = readClientConfig(target);
  assert.deepEqual(plain(snapshot.anoEntry), entry);
  assert.equal((snapshot.document as Record<string, unknown>)['model'], 'o3');

  // Update existing [mcp_servers.ano] with nested env subtable.
  const updatedEntry = { ...entry, env: { ANO_MODE: 'test' } };
  const updated = applyClientConfig(target, updatedEntry, {
    mode: 'apply',
    confirm: true,
    root,
    authorization: auth(root, 'codex'),
    now: NOW,
    vendorCli: false,
  });
  assert.equal(updated.applied, true);
  assert.deepEqual(plain(readClientConfig(target).anoEntry), updatedEntry);
  assert.ok(readFileSync(tomlPath, 'utf8').includes('# Codex user settings — keep this header'));

  // Remove [mcp_servers.ano] (and its env subtable) cleanly.
  const removed = applyClientConfig(target, null, {
    mode: 'apply',
    confirm: true,
    root,
    authorization: auth(root, 'codex'),
    now: NOW,
    vendorCli: false,
  });
  assert.equal(removed.applied, true);
  assert.equal(readClientConfig(target).anoEntry, null);
  assert.ok(readFileSync(tomlPath, 'utf8').includes('[mcp_servers.other]'));

  // Byte-for-byte restore from verified initial backup.
  const restored = restoreClientConfig(target, {
    mode: 'apply',
    confirm: true,
    root,
    backupId: applied.backupId!,
    authorization: auth(root, 'codex'),
  });
  assert.equal(restored.applied, true);
  assert.deepEqual(readFileSync(tomlPath), originalBytes, 'TOML must restore byte-for-byte');
});

test('S4.3 Hermes YAML preserves comments, order and unknown fields, handles empty/missing/update/remove, and restores byte-for-byte', async (t) => {
  const root = await makeTempDir(t, 'ano-s43-yaml-root-');
  const home = await makeTempDir(t, 'ano-s43-yaml-home-');
  mkdirSync(join(home, '.hermes'), { recursive: true });
  const yamlPath = join(home, '.hermes', 'config.yaml');
  const original = [
    '# Hermes config — do not strip comments',
    'model: deepseek-chat # inline note',
    'display:',
    '  compact: false',
    '  skin: default',
    '',
    '# MCP servers',
    'mcp_servers:',
    '  # keep sibling server comment',
    '  other:',
    '    command: other-bin',
    '    args:',
    '      - --flag',
    '',
    'logging:',
    '  level: INFO',
    '',
  ].join('\n');
  writeFileSync(yamlPath, original, 'utf8');
  const originalBytes = readFileSync(yamlPath);

  const target: ClientConfigTarget = {
    clientId: 'hermes-agent',
    scope: 'user',
    path: yamlPath,
    format: 'yaml',
    serverPath: ['mcp_servers'],
    serverName: 'ano',
    allowedRoot: home,
  };
  const entry = { command: process.execPath, args: [join(root, 'dist', 'surface', 'mcp.js')] };

  const plan = planClientConfig(target, entry);
  assert.equal(plan.changed, true);
  assert.ok(plan.mergedBytes !== null, 'YAML plan must produce mergedBytes');
  assert.deepEqual(readFileSync(yamlPath), originalBytes);

  const applied = applyClientConfig(target, entry, {
    mode: 'apply',
    confirm: true,
    root,
    authorization: auth(root, 'hermes-agent'),
    now: NOW,
  });
  assert.equal(applied.applied, true, applied.warnings.join('; '));
  assert.equal(applied.writer, 'file');
  assert.ok(applied.backupId !== null);

  const written = readFileSync(yamlPath, 'utf8');
  assert.ok(written.includes('# Hermes config — do not strip comments'));
  assert.ok(written.includes('model: deepseek-chat # inline note'));
  assert.ok(written.includes('# keep sibling server comment'));
  assert.ok(written.indexOf('display:') < written.indexOf('mcp_servers:'));
  assert.ok(written.indexOf('mcp_servers:') < written.indexOf('logging:'));

  const snapshot = readClientConfig(target);
  assert.deepEqual(plain(snapshot.anoEntry), entry);
  assert.deepEqual(plain((snapshot.document as Record<string, unknown>)['logging']), { level: 'INFO' });

  // Update & remove in place.
  const updated = applyClientConfig(target, { ...entry, enabled: true }, {
    mode: 'apply',
    confirm: true,
    root,
    authorization: auth(root, 'hermes-agent'),
    now: NOW,
  });
  assert.equal(updated.applied, true);
  assert.deepEqual(plain(readClientConfig(target).anoEntry), { ...entry, enabled: true });

  // Hermes adapter inspects YAML read-only with redaction.
  const hermes = createHermesAgentAdapter({ home, root, env: { HOME: home, USERPROFILE: home, PATH: '' }, probePaths: [] });
  const inspected = await hermes.inspect({ root, env: { HOME: home, USERPROFILE: home, PATH: '' } });
  assert.equal(inspected.layers.configured.details.exists, true);

  const removed = applyClientConfig(target, null, {
    mode: 'apply',
    confirm: true,
    root,
    authorization: auth(root, 'hermes-agent'),
    now: NOW,
  });
  assert.equal(removed.applied, true);
  assert.equal(readClientConfig(target).anoEntry, null);

  // Byte-for-byte restore.
  const restored = restoreClientConfig(target, {
    mode: 'apply',
    confirm: true,
    root,
    backupId: applied.backupId!,
    authorization: auth(root, 'hermes-agent'),
  });
  assert.equal(restored.applied, true);
  assert.deepEqual(readFileSync(yamlPath), originalBytes, 'YAML must restore byte-for-byte');

  // Empty `mcp_servers: {}` expansion & missing `mcp_servers` append.
  const emptyYamlPath = join(home, '.hermes', 'empty.yaml');
  writeFileSync(emptyYamlPath, '# top\nmcp_servers: {} # empty map\n', 'utf8');
  const emptyTarget: ClientConfigTarget = { ...target, path: emptyYamlPath };
  const emptyRes = applyClientConfig(emptyTarget, entry, {
    mode: 'apply',
    confirm: true,
    root,
    authorization: auth(root, 'hermes-agent'),
    now: NOW,
  });
  assert.equal(emptyRes.applied, true);
  assert.ok(readFileSync(emptyYamlPath, 'utf8').includes('# empty map'));
  assert.deepEqual(plain(readClientConfig(emptyTarget).anoEntry), entry);

  const noContainerPath = join(home, '.hermes', 'no-container.yaml');
  writeFileSync(noContainerPath, '# only model\nmodel: foo\n', 'utf8');
  const noContainerTarget: ClientConfigTarget = { ...target, path: noContainerPath };
  const noContainerRes = applyClientConfig(noContainerTarget, entry, {
    mode: 'apply',
    confirm: true,
    root,
    authorization: auth(root, 'hermes-agent'),
    now: NOW,
  });
  assert.equal(noContainerRes.applied, true);
  assert.ok(readFileSync(noContainerPath, 'utf8').includes('# only model'));
  assert.deepEqual(plain(readClientConfig(noContainerTarget).anoEntry), entry);

  // YAML parser rejects tabs, anchors/aliases, and duplicate keys.
  assert.throws(() => parseYamlDocument('a:\n\tb: 1\n', (m) => new Error(m)), /tab/u);
  assert.throws(() => parseYamlDocument('a: &anchor 1\n', (m) => new Error(m)), /anchors/u);
  assert.throws(() => parseYamlDocument('a: 1\na: 2\n', (m) => new Error(m)), /duplicate key/u);
});

test('S4.3 Kilo Code JSONC preserves line/block comments, order and unknown fields, handles update/remove, and restores byte-for-byte', async (t) => {
  const root = await makeTempDir(t, 'ano-s43-jsonc-root-');
  const home = await makeTempDir(t, 'ano-s43-jsonc-home-');
  const jsoncPath = join(root, 'kilo.jsonc');
  const original = [
    '{',
    '  // Top-level Kilo comment',
    '  "theme": "dark", /* block comment */',
    '  "unknownTop": { "keep": [1, 2, 3] },',
    '  "mcp": {',
    '    // Keep sibling MCP comment',
    '    "other": {',
    '      "type": "local",',
    '      "command": ["other-bin"],',
    '    },',
    '  },',
    '}',
    '',
  ].join('\n');
  writeFileSync(jsoncPath, original, 'utf8');
  const originalBytes = readFileSync(jsoncPath);

  const target: ClientConfigTarget = {
    clientId: 'kilo-code',
    scope: 'project',
    path: jsoncPath,
    format: 'jsonc',
    serverPath: ['mcp'],
    serverName: 'ano',
    allowedRoot: root,
  };
  const entry = { type: 'local', command: [process.execPath, join(root, 'dist', 'surface', 'mcp.js')], enabled: true };

  const applied = applyClientConfig(target, entry, {
    mode: 'apply',
    confirm: true,
    root,
    authorization: auth(root, 'kilo-code'),
    now: NOW,
  });
  assert.equal(applied.applied, true, applied.warnings.join('; '));
  assert.ok(applied.backupId !== null);

  const written = readFileSync(jsoncPath, 'utf8');
  assert.ok(written.includes('// Top-level Kilo comment'), 'line comment preserved');
  assert.ok(written.includes('/* block comment */'), 'block comment preserved');
  assert.ok(written.includes('// Keep sibling MCP comment'), 'nested comment preserved');
  assert.ok(written.indexOf('"theme"') < written.indexOf('"unknownTop"'), 'key order preserved');
  assert.ok(written.indexOf('"other"') < written.indexOf('"ano"'), 'server order preserved');

  const snapshot = readClientConfig(target);
  assert.deepEqual(snapshot.anoEntry, entry);
  assert.deepEqual((snapshot.document as Record<string, unknown>)['unknownTop'], { keep: [1, 2, 3] });

  // Update & remove preserve comments too.
  const updated = applyClientConfig(target, { ...entry, enabled: false }, {
    mode: 'apply',
    confirm: true,
    root,
    authorization: auth(root, 'kilo-code'),
    now: NOW,
  });
  assert.equal(updated.applied, true);
  assert.ok(readFileSync(jsoncPath, 'utf8').includes('/* block comment */'));

  const removed = applyClientConfig(target, null, {
    mode: 'apply',
    confirm: true,
    root,
    authorization: auth(root, 'kilo-code'),
    now: NOW,
  });
  assert.equal(removed.applied, true);
  assert.equal(readClientConfig(target).anoEntry, null);
  assert.ok(readFileSync(jsoncPath, 'utf8').includes('// Keep sibling MCP comment'));

  // Kilo adapter config dry-run works on commented JSONC too.
  const kilo = createKiloCodeAdapter({ home, root, env: { HOME: home, USERPROFILE: home, PATH: '' }, probePaths: [] });
  const dry = await kilo.config({ mode: 'dry-run', root, target: { scope: 'project' } });
  assert.equal(dry.mode, 'dry-run');

  // Byte-for-byte restore.
  const restored = restoreClientConfig(target, {
    mode: 'apply',
    confirm: true,
    root,
    backupId: applied.backupId!,
    authorization: auth(root, 'kilo-code'),
  });
  assert.equal(restored.applied, true);
  assert.deepEqual(readFileSync(jsoncPath), originalBytes, 'JSONC must restore byte-for-byte');

  // Unterminated block comment fails cleanly.
  assert.throws(() => parseJsoncDocument('{ /* unterminated', (m) => new Error(m)), /unterminated block comment/u);
});

test('S4.3 prefers vendor CLI (codex mcp add & pi mcp add -l) with full auth, backup, drift check and rollback', async (t) => {
  const root = await makeTempDir(t, 'ano-s43-vendor-root-');
  const home = await makeTempDir(t, 'ano-s43-vendor-home-');

  // Vendor CLI resolution checks.
  const hermesRes = resolveVendorCliAction(
    {
      clientId: 'hermes-agent',
      scope: 'user',
      path: join(home, '.hermes', 'config.yaml'),
      format: 'yaml',
      serverPath: ['mcp_servers'],
      serverName: 'ano',
      allowedRoot: home,
    },
    { command: 'node', args: ['mcp.js'] },
  );
  assert.equal(hermesRes.supported, false);
  if (!hermesRes.supported) assert.ok(hermesRes.reason.includes('interactive'));

  const kiloRes = resolveVendorCliAction(
    {
      clientId: 'kilo-code',
      scope: 'project',
      path: join(root, 'kilo.jsonc'),
      format: 'jsonc',
      serverPath: ['mcp'],
      serverName: 'ano',
      allowedRoot: root,
    },
    { command: 'node', args: ['mcp.js'] },
  );
  assert.equal(kiloRes.supported, false);

  // 1. Codex vendor CLI path (injected runner simulating `codex mcp add`).
  mkdirSync(join(home, '.codex'), { recursive: true });
  const codexToml = join(home, '.codex', 'config.toml');
  const codexOriginal = '# header\nmodel = "o3"\n\n[mcp_servers.other]\ncommand = "x"\n';
  writeFileSync(codexToml, codexOriginal, 'utf8');
  const codexTarget: ClientConfigTarget = {
    clientId: 'codex',
    scope: 'user',
    path: codexToml,
    format: 'toml',
    serverPath: ['mcp_servers'],
    serverName: 'ano',
    allowedRoot: home,
  };
  const codexEntry = { command: process.execPath, args: ['dist/surface/mcp.js'] };
  const calls: Array<{ command: string; args: readonly string[] }> = [];

  const codexRes = applyClientConfig(codexTarget, codexEntry, {
    mode: 'apply',
    confirm: true,
    root,
    authorization: auth(root, 'codex'),
    now: NOW,
    vendorCliRunner: (cmd, args) => {
      calls.push({ command: cmd, args });
      writeFileSync(
        codexToml,
        `${codexOriginal}\n[mcp_servers.ano]\ncommand = ${JSON.stringify(codexEntry.command)}\nargs = [${JSON.stringify(codexEntry.args[0])}]\n`,
        'utf8',
      );
      return { ok: true, exitCode: 0, stdout: "Added global MCP server 'ano'.", stderr: '' };
    },
  });
  assert.equal(codexRes.applied, true);
  assert.equal(codexRes.writer, 'vendor-cli');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.command, 'codex');
  assert.deepEqual(calls[0]?.args.slice(0, 4), ['mcp', 'add', 'ano', '--']);

  // 2. Pi vendor CLI path (`pi mcp add ano -l -- ...`) + rollback when vendor CLI drops existing keys.
  mkdirSync(join(root, '.pi'), { recursive: true });
  const piJson = join(root, '.pi', 'mcp.json');
  const piOriginal = '{\n  "mcpServers": {\n    "other": {\n      "command": "keep-me"\n    }\n  }\n}\n';
  writeFileSync(piJson, piOriginal, 'utf8');
  const piTarget: ClientConfigTarget = {
    clientId: 'pi',
    scope: 'project',
    path: piJson,
    format: 'json',
    serverPath: ['mcpServers'],
    serverName: 'ano',
    allowedRoot: root,
  };
  const piEntry = { command: process.execPath, args: ['dist/surface/mcp.js'] };
  const piCalls: Array<{ command: string; args: readonly string[] }> = [];

  const rolledBack = applyClientConfig(piTarget, piEntry, {
    mode: 'apply',
    confirm: true,
    root,
    authorization: auth(root, 'pi'),
    now: NOW,
    vendorCliRunner: (cmd, args) => {
      piCalls.push({ command: cmd, args });
      writeFileSync(piJson, JSON.stringify({ mcpServers: { ano: piEntry } }, null, 2));
      return { ok: true, exitCode: 0, stdout: 'Added project MCP server', stderr: '' };
    },
  });
  assert.equal(piCalls.length, 1);
  assert.equal(piCalls[0]?.command, 'pi');
  assert.deepEqual(piCalls[0]?.args.slice(0, 5), ['mcp', 'add', 'ano', '-l', '--']);
  assert.equal(rolledBack.applied, false);
  assert.equal(rolledBack.restoredOnFailure, true);
  assert.equal(readFileSync(piJson, 'utf8'), piOriginal, 'failed vendor CLI preservation must roll back byte-for-byte');

  // Verify codexAdapter dry-run no longer warns read-only v1.
  const codexAdapter = createCodexAdapter({ home, root, env: { HOME: home, USERPROFILE: home, PATH: '' }, probePaths: [] });
  const codexDry = await codexAdapter.config({ mode: 'dry-run', root, target: { scope: 'user' } });
  assert.equal(codexDry.mode, 'dry-run');
  assert.equal(codexDry.warnings.some((w) => w.includes('read-only in v1')), false);
});

test('S4.3 real vendor CLI smoke (codex & pi when installed) runs strictly in isolated temp dir and restores byte-for-byte', async (t) => {
  const root = await makeTempDir(t, 'ano-s43-real-vendor-root-');
  const home = await makeTempDir(t, 'ano-s43-real-vendor-home-');

  if (findVendorExecutable('codex') !== null) {
    mkdirSync(join(home, '.codex'), { recursive: true });
    const tomlPath = join(home, '.codex', 'config.toml');
    const orig = '# real codex smoke\nmodel = "o3"\n\n[mcp_servers.other]\ncommand = "other-bin"\n';
    writeFileSync(tomlPath, orig, 'utf8');
    const target: ClientConfigTarget = {
      clientId: 'codex',
      scope: 'user',
      path: tomlPath,
      format: 'toml',
      serverPath: ['mcp_servers'],
      serverName: 'ano',
      allowedRoot: home,
    };
    const entry = { command: process.execPath, args: ['dist/surface/mcp.js'] };
    const applied = applyClientConfig(target, entry, {
      mode: 'apply',
      confirm: true,
      root,
      authorization: auth(root, 'codex'),
      now: NOW,
    });
    assert.equal(applied.applied, true, applied.error ?? applied.warnings.join('; '));
    assert.equal(applied.writer, 'vendor-cli');
    assert.ok(readFileSync(tomlPath, 'utf8').includes('# real codex smoke'));
    const restored = restoreClientConfig(target, {
      mode: 'apply',
      confirm: true,
      root,
      backupId: applied.backupId!,
      authorization: auth(root, 'codex'),
    });
    assert.equal(restored.applied, true);
    assert.equal(readFileSync(tomlPath, 'utf8'), orig);
  }

  if (findVendorExecutable('pi') !== null) {
    mkdirSync(join(root, '.pi'), { recursive: true });
    const piPath = join(root, '.pi', 'mcp.json');
    const orig = '{\n  "mcpServers": {\n    "other": {\n      "command": "other-bin"\n    }\n  }\n}\n';
    writeFileSync(piPath, orig, 'utf8');
    const target: ClientConfigTarget = {
      clientId: 'pi',
      scope: 'project',
      path: piPath,
      format: 'json',
      serverPath: ['mcpServers'],
      serverName: 'ano',
      allowedRoot: root,
    };
    const entry = { command: process.execPath, args: ['dist/surface/mcp.js'] };
    const applied = applyClientConfig(target, entry, {
      mode: 'apply',
      confirm: true,
      root,
      authorization: auth(root, 'pi'),
      now: NOW,
    });
    assert.equal(applied.applied, true, applied.error ?? applied.warnings.join('; '));
    assert.equal(applied.writer, 'vendor-cli');
    assert.deepEqual(readClientConfig(target).anoEntry, entry);
    const restored = restoreClientConfig(target, {
      mode: 'apply',
      confirm: true,
      root,
      backupId: applied.backupId!,
      authorization: auth(root, 'pi'),
    });
    assert.equal(restored.applied, true);
    assert.equal(readFileSync(piPath, 'utf8'), orig);
  }
});

test('S4.3 review B1: vendor CLI timeout/null exit after mutating file rolls back byte-for-byte', async (t) => {
  const root = await makeTempDir(t, 'ano-s43-b1-root-');
  const home = await makeTempDir(t, 'ano-s43-b1-home-');
  mkdirSync(join(home, '.codex'), { recursive: true });
  const tomlPath = join(home, '.codex', 'config.toml');
  const original = '# keep top\nmodel = "o3"\n\n[mcp_servers.other]\ncommand = "x"\n';
  writeFileSync(tomlPath, original, 'utf8');
  const target: ClientConfigTarget = {
    clientId: 'codex',
    scope: 'user',
    path: tomlPath,
    format: 'toml',
    serverPath: ['mcp_servers'],
    serverName: 'ano',
    allowedRoot: home,
  };
  const entry = { command: process.execPath, args: ['dist/surface/mcp.js'] };

  // Simulate vendor CLI partially corrupting the file before timing out (exitCode: null).
  const res = applyClientConfig(target, entry, {
    mode: 'apply',
    confirm: true,
    root,
    authorization: auth(root, 'codex'),
    now: NOW,
    vendorCliRunner: () => {
      writeFileSync(tomlPath, 'CORRUPTED BY TIMED-OUT PROCESS\n', 'utf8');
      return { ok: false, exitCode: null, stdout: '', stderr: '', error: 'spawnSync codex ETIMEDOUT' };
    },
  });
  assert.equal(res.applied, false);
  assert.equal(res.restoredOnFailure, true);
  assert.equal(readFileSync(tomlPath, 'utf8'), original, 'timed-out vendor CLI mutation must roll back byte-for-byte');

  // Verify runVendorCli distinguishes missing binary (notFound: true) from real timeout (notFound: false).
  const missingRes = runVendorCli(
    { clientId: 'codex', command: 'nonexistent-ano-vendor-bin', args: [], cwd: root, env: {}, description: 'missing' },
    { probePaths: [root] },
  );
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.notFound, true);

  const timeoutRes = runVendorCli(
    {
      clientId: 'codex',
      command: 'node',
      args: ['-e', 'setTimeout(() => {}, 5000)'],
      cwd: root,
      env: {},
      description: 'timeout-probe',
    },
    { probePaths: [dirname(process.execPath)], timeoutMs: 60 },
  );
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.exitCode, null);
  assert.equal(timeoutRes.notFound, false, 'real timeout must never be classified as notFound');
});

test('S4.3 review I1: updating existing ano preserves internal comments and unknown vendor keys across TOML/YAML/JSONC', async (t) => {
  const root = await makeTempDir(t, 'ano-s43-i1-root-');
  const home = await makeTempDir(t, 'ano-s43-i1-home-');

  // 1. TOML existing [mcp_servers.ano] with internal comment + unknown vendor key.
  mkdirSync(join(home, '.codex'), { recursive: true });
  const tomlPath = join(home, '.codex', 'config.toml');
  const tomlOrig = [
    '# file header',
    'model = "o3"',
    '',
    '[mcp_servers.ano]',
    '# internal ano comment',
    'command = "old-node"',
    'args = ["old.js"]',
    'startup_timeout_sec = 45',
    '',
    '[mcp_servers.other]',
    'command = "other-bin"',
    '',
  ].join('\n');
  writeFileSync(tomlPath, tomlOrig, 'utf8');
  const tomlTarget: ClientConfigTarget = {
    clientId: 'codex',
    scope: 'user',
    path: tomlPath,
    format: 'toml',
    serverPath: ['mcp_servers'],
    serverName: 'ano',
    allowedRoot: home,
  };
  const nextEntry = { command: process.execPath, args: ['dist/surface/mcp.js'] };
  const tomlApplied = applyClientConfig(tomlTarget, nextEntry, {
    mode: 'apply',
    confirm: true,
    root,
    authorization: auth(root, 'codex'),
    now: NOW,
    vendorCli: false,
  });
  assert.equal(tomlApplied.applied, true, tomlApplied.error ?? tomlApplied.warnings.join('; '));
  const tomlAfter = readFileSync(tomlPath, 'utf8');
  assert.ok(tomlAfter.includes('# internal ano comment'), 'TOML internal ano comment preserved');
  assert.ok(tomlAfter.includes('startup_timeout_sec = 45'), 'TOML unknown key inside ano preserved');
  const tomlAno = plain(readClientConfig(tomlTarget).anoEntry) as Record<string, unknown>;
  assert.equal(tomlAno['command'], nextEntry.command);
  assert.deepEqual(tomlAno['args'], nextEntry.args);
  assert.equal(tomlAno['startup_timeout_sec'], 45);

  // 2. YAML existing mcp_servers.ano with internal comment + unknown vendor key.
  mkdirSync(join(home, '.hermes'), { recursive: true });
  const yamlPath = join(home, '.hermes', 'config.yaml');
  const yamlOrig = [
    '# hermes header',
    'mcp_servers:',
    '  ano:',
    '    # internal yaml ano comment',
    '    command: old-node',
    '    args:',
    '      - old.js',
    '    custom_timeout: 30',
    '  other:',
    '    command: other-bin',
    '',
  ].join('\n');
  writeFileSync(yamlPath, yamlOrig, 'utf8');
  const yamlTarget: ClientConfigTarget = {
    clientId: 'hermes-agent',
    scope: 'user',
    path: yamlPath,
    format: 'yaml',
    serverPath: ['mcp_servers'],
    serverName: 'ano',
    allowedRoot: home,
  };
  const yamlApplied = applyClientConfig(yamlTarget, nextEntry, {
    mode: 'apply',
    confirm: true,
    root,
    authorization: auth(root, 'hermes-agent'),
    now: NOW,
  });
  assert.equal(yamlApplied.applied, true, yamlApplied.error ?? yamlApplied.warnings.join('; '));
  const yamlAfter = readFileSync(yamlPath, 'utf8');
  assert.ok(yamlAfter.includes('# internal yaml ano comment'), 'YAML internal ano comment preserved');
  assert.ok(yamlAfter.includes('custom_timeout: 30'), 'YAML unknown key inside ano preserved');
  const yamlAno = plain(readClientConfig(yamlTarget).anoEntry) as Record<string, unknown>;
  assert.equal(yamlAno['command'], nextEntry.command);
  assert.equal(yamlAno['custom_timeout'], 30);

  // 3. JSONC existing mcp.ano with internal comment + unknown vendor key.
  const jsoncPath = join(root, 'kilo.jsonc');
  const jsoncOrig = [
    '{',
    '  "mcp": {',
    '    "ano": {',
    '      // internal jsonc ano comment',
    '      "type": "local",',
    '      "command": ["old-node"],',
    '      "timeout": 5000,',
    '    },',
    '  },',
    '}',
    '',
  ].join('\n');
  writeFileSync(jsoncPath, jsoncOrig, 'utf8');
  const jsoncTarget: ClientConfigTarget = {
    clientId: 'kilo-code',
    scope: 'project',
    path: jsoncPath,
    format: 'jsonc',
    serverPath: ['mcp'],
    serverName: 'ano',
    allowedRoot: root,
  };
  const jsoncEntry = { type: 'local', command: [process.execPath, 'dist/surface/mcp.js'], enabled: true };
  const jsoncApplied = applyClientConfig(jsoncTarget, jsoncEntry, {
    mode: 'apply',
    confirm: true,
    root,
    authorization: auth(root, 'kilo-code'),
    now: NOW,
  });
  assert.equal(jsoncApplied.applied, true, jsoncApplied.error ?? jsoncApplied.warnings.join('; '));
  const jsoncAfter = readFileSync(jsoncPath, 'utf8');
  assert.ok(jsoncAfter.includes('// internal jsonc ano comment'), 'JSONC internal ano comment preserved');
  assert.ok(jsoncAfter.includes('"timeout": 5000'), 'JSONC unknown key inside ano preserved');
  const jsoncAno = readClientConfig(jsoncTarget).anoEntry as Record<string, unknown>;
  assert.equal(jsoncAno['timeout'], 5000);
  assert.equal(jsoncAno['enabled'], true);
});

test('S4.3 review I2: vendor CLI stripping end-of-line inline comments is detected and rolled back', async (t) => {
  const root = await makeTempDir(t, 'ano-s43-i2-root-');
  const home = await makeTempDir(t, 'ano-s43-i2-home-');
  mkdirSync(join(home, '.codex'), { recursive: true });
  const tomlPath = join(home, '.codex', 'config.toml');
  const original = 'model = "o3" # user inline note\n\n[mcp_servers.other]\ncommand = "x"\n';
  writeFileSync(tomlPath, original, 'utf8');
  const target: ClientConfigTarget = {
    clientId: 'codex',
    scope: 'user',
    path: tomlPath,
    format: 'toml',
    serverPath: ['mcp_servers'],
    serverName: 'ano',
    allowedRoot: home,
  };
  const entry = { command: process.execPath, args: ['dist/surface/mcp.js'] };

  // Vendor CLI writes valid TOML with ano, but strips the end-of-line `# user inline note`.
  const res = applyClientConfig(target, entry, {
    mode: 'apply',
    confirm: true,
    root,
    authorization: auth(root, 'codex'),
    now: NOW,
    vendorCliRunner: () => {
      writeFileSync(
        tomlPath,
        `model = "o3"\n\n[mcp_servers.other]\ncommand = "x"\n\n[mcp_servers.ano]\ncommand = ${JSON.stringify(entry.command)}\nargs = ["dist/surface/mcp.js"]\n`,
        'utf8',
      );
      return { ok: true, exitCode: 0, stdout: 'Added', stderr: '' };
    },
  });
  assert.equal(res.applied, false, 'stripping end-of-line comment must fail verification');
  assert.equal(res.restoredOnFailure, true);
  assert.equal(readFileSync(tomlPath, 'utf8'), original);
});

test('S4.3 review I3: reserved serverName keys are refused in dry-run and apply with zero writes', async (t) => {
  const root = await makeTempDir(t, 'ano-s43-i3-root-');
  const cfgPath = join(root, '.mcp.json');
  const original = '{"mcpServers":{}}\n';
  writeFileSync(cfgPath, original, 'utf8');
  for (const reserved of ['__proto__', 'constructor', 'prototype'] as const) {
    const target: ClientConfigTarget = {
      clientId: 'pi',
      scope: 'project',
      path: cfgPath,
      format: 'json',
      serverPath: ['mcpServers'],
      serverName: reserved,
      allowedRoot: root,
    };
    assert.throws(
      () => planClientConfig(target, { command: 'node', args: ['mcp.js'] }),
      (err: unknown) => err instanceof ClientConfigError && err.code === 'CLIENT_CONFIG_PATH',
      `dry-run must reject reserved serverName ${reserved}`,
    );
    assert.throws(
      () =>
        applyClientConfig(target, { command: 'node', args: ['mcp.js'] }, {
          mode: 'apply',
          confirm: true,
          root,
          authorization: auth(root, 'pi'),
          now: NOW,
        }),
      (err: unknown) => err instanceof ClientConfigError && err.code === 'CLIENT_CONFIG_PATH',
      `apply must reject reserved serverName ${reserved}`,
    );
  }
  assert.equal(readFileSync(cfgPath, 'utf8'), original);
  assert.equal(Object.hasOwn(Object.prototype, 'command'), false);
});
