import assert from 'node:assert/strict';
import test from 'node:test';
import { createCapabilityAsset, type CapabilityAssetDraft, type ToolCapabilityAsset } from '../../src/capabilities/asset-contract.ts';
import {
  createToolRuntime,
  ToolRuntimeError,
  type TrustedToolDefinition,
} from '../../src/capabilities/tool-runtime.ts';

const NOW = '2026-12-11T00:00:00.000Z';
const PROJECT = 'a'.repeat(64);
const OTHER_PROJECT = 'b'.repeat(64);

type ToolContent = ToolCapabilityAsset['content'];

function toolAsset(overrides: Record<string, unknown>): ToolCapabilityAsset {
  const base = {
    schema: 'ano.capability-asset/1',
    id: 'pilot.ne.lookup',
    kind: 'tool',
    version: '1.0.0',
    content_digest: '0'.repeat(64),
    owner_or_source: { owner: 'example-owner', source_ref: 'fixture://synthetic/pilot' },
    status: 'active' as const,
    review_or_test_ref: 'test://capability-tool-runtime',
    created_at: '2026-01-01T00:00:00.000Z',
    effective_from: '2026-01-01T00:00:00.000Z',
    effective_to: null,
    compatibility: { contract_major: 1 as const, minimum_runtime_version: '1.0.0' },
    content: {
      summary: 'NE-only local read-only lookup',
      input_schema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false },
      output_schema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
      permissions: ['read' as const],
      side_effects: ['none' as const],
    },
  };
  return createCapabilityAsset({ ...base, ...overrides } as CapabilityAssetDraft) as ToolCapabilityAsset;
}

function define(asset: unknown, dispatch: (input: unknown) => unknown | Promise<unknown>): TrustedToolDefinition {
  return { asset, dispatch };
}

function readCall(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tool_id: 'pilot.ne.lookup',
    input: { key: 'SKU-001' },
    caller: { project_id: PROJECT },
    ...overrides,
  };
}

test('registered read-only NE lookup tool is authorized and returns value plus digest-bound evidence', async () => {
  const runtime = createToolRuntime(PROJECT);
  const calls: unknown[] = [];
  runtime.register(define(toolAsset({}), input => {
    calls.push(input);
    return { value: `lookup:${(input as { key: string }).key}` };
  }));

  const result = await runtime.call(readCall(), NOW);
  assert.deepEqual(result.value, { value: 'lookup:SKU-001' });
  assert.equal(result.tool_id, 'pilot.ne.lookup');
  assert.equal(result.version, '1.0.0');
  assert.equal(result.evidence.project_id, PROJECT);
  assert.equal(result.evidence.tool_id, 'pilot.ne.lookup');
  assert.deepEqual([...result.evidence.permissions], ['read']);
  assert.deepEqual([...result.evidence.side_effects], ['none']);
  assert.equal(result.evidence.replayed, false);
  assert.match(result.evidence.content_digest, /^[a-f0-9]{64}$/u);
  assert.match(result.evidence.input_digest, /^[a-f0-9]{64}$/u);
  assert.match(result.evidence.output_digest, /^[a-f0-9]{64}$/u);
  assert.deepEqual(calls, [{ key: 'SKU-001' }]);
});

test('unknown tool and unknown exact version fail closed', async () => {
  const runtime = createToolRuntime(PROJECT);
  runtime.register(define(toolAsset({}), () => ({ value: 'x' })));

  await assert.rejects(
    () => runtime.call({ ...readCall(), tool_id: 'pilot.ne.missing' }),
    (error: unknown) => error instanceof ToolRuntimeError && error.code === 'TOOL_UNKNOWN',
  );
  await assert.rejects(
    () => runtime.call({ ...readCall(), version: '9.9.9' }),
    (error: unknown) => error instanceof ToolRuntimeError && error.code === 'TOOL_UNKNOWN',
  );
});

test('self-declared authorization in the request is rejected even for a registered tool', async () => {
  const runtime = createToolRuntime(PROJECT);
  runtime.register(define(toolAsset({}), () => ({ value: 'x' })));

  for (const authorization of ['admin', { scopes: ['write'] }, ['read']]) {
    await assert.rejects(
      () => runtime.call({ ...readCall(), caller: { project_id: PROJECT, authorization } }),
      (error: unknown) => error instanceof ToolRuntimeError && error.code === 'TOOL_UNAUTHORIZED',
    );
  }
});

test('write permission and business_write / external_send / publish side effects fail closed', async () => {
  const runtime = createToolRuntime(PROJECT);

  const base = toolAsset({});
  for (const [index, permissions] of [['write'], ['read', 'write'], ['external_send']].entries()) {
    const asset = toolAsset({ id: `pilot.ne.write.${index}`, content: { ...base.content, permissions } });
    runtime.register(define(asset, () => ({ value: 'x' })));
    await assert.rejects(
      () => runtime.call({ ...readCall(), tool_id: asset.id as string }),
      (error: unknown) => error instanceof ToolRuntimeError && error.code === 'TOOL_WRITE_DENIED',
    );
  }

  for (const [index, sideEffects] of [['business_write'], ['external_send'], ['publish'], ['none', 'publish']].entries()) {
    const asset = toolAsset({ id: `pilot.ne.side.${index}`, content: { ...base.content, side_effects: sideEffects } });
    runtime.register(define(asset, () => ({ value: 'x' })));
    await assert.rejects(
      () => runtime.call({ ...readCall(), tool_id: asset.id as string }),
      (error: unknown) => error instanceof ToolRuntimeError && error.code === 'TOOL_WRITE_DENIED',
    );
  }
});

test('wrong project scope and invalid request shape fail closed', async () => {
  const runtime = createToolRuntime(PROJECT);
  runtime.register(define(toolAsset({}), () => ({ value: 'x' })));

  await assert.rejects(
    () => runtime.call({ ...readCall(), caller: { project_id: OTHER_PROJECT } }),
    (error: unknown) => error instanceof ToolRuntimeError && error.code === 'TOOL_SCOPE_MISMATCH',
  );
  await assert.rejects(
    () => runtime.call({ ...readCall(), caller: { project_id: '  ' } }),
    (error: unknown) => error instanceof ToolRuntimeError && error.code === 'TOOL_REQUEST_INVALID',
  );
  await assert.rejects(
    () => runtime.call({ ...readCall(), extra_field: true }),
    (error: unknown) => error instanceof ToolRuntimeError && error.code === 'TOOL_REQUEST_INVALID',
  );
  await assert.rejects(
    () => runtime.call({ tool_id: '', input: {}, caller: { project_id: PROJECT } }),
    (error: unknown) => error instanceof ToolRuntimeError && error.code === 'TOOL_REQUEST_INVALID',
  );
});

test('invalid input (type, missing required, additional property, pattern) fails closed before dispatch', async () => {
  const runtime = createToolRuntime(PROJECT);
  let dispatched = 0;
  runtime.register(define(toolAsset({ content: {
    summary: 'lookup with pattern',
    input_schema: { type: 'object', properties: { key: { type: 'string', minLength: 2, pattern: '^SKU-[0-9]+$' } }, required: ['key'], additionalProperties: false },
    output_schema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
    permissions: ['read'], side_effects: ['none'],
  } }), () => { dispatched += 1; return { value: 'x' }; }));

  for (const input of [{ key: 42 }, {}, { key: 'SKU-001', extra: true }, { key: 'BAD' }]) {
    await assert.rejects(
      () => runtime.call({ ...readCall(), input }),
      (error: unknown) => error instanceof ToolRuntimeError && error.code === 'TOOL_INPUT_INVALID',
    );
  }
  assert.equal(dispatched, 0);
});

test('tool exception is surfaced as TOOL_EXECUTION_FAILED and no result leaks', async () => {
  const runtime = createToolRuntime(PROJECT);
  runtime.register(define(toolAsset({}), () => {
    throw new Error('boom: source lookup failed');
  }));

  await assert.rejects(
    () => runtime.call(readCall()),
    (error: unknown) => error instanceof ToolRuntimeError
      && error.code === 'TOOL_EXECUTION_FAILED'
      && /boom: source lookup failed/u.test(error.message),
  );
});

test('output violating the registered output contract fails closed', async () => {
  const runtime = createToolRuntime(PROJECT);
  runtime.register(define(toolAsset({}), () => ({ wrong: 'shape' })));
  await assert.rejects(
    () => runtime.call(readCall()),
    (error: unknown) => error instanceof ToolRuntimeError && error.code === 'TOOL_OUTPUT_INVALID',
  );

  const runtimeNumbers = createToolRuntime(PROJECT);
  runtimeNumbers.register(define(toolAsset({ content: {
    summary: 'numeric output',
    input_schema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false },
    output_schema: { type: 'object', properties: { count: { type: 'integer', minimum: 0 } }, required: ['count'], additionalProperties: false },
    permissions: ['read'], side_effects: ['none'],
  } }), () => ({ count: -1 })));
  await assert.rejects(
    () => runtimeNumbers.call(readCall()),
    (error: unknown) => error instanceof ToolRuntimeError && error.code === 'TOOL_OUTPUT_INVALID',
  );
});

test('repeated calls with the same idempotency key return the identical deterministic result', async () => {
  const runtime = createToolRuntime(PROJECT);
  let invocations = 0;
  runtime.register(define(toolAsset({}), (input) => {
    invocations += 1;
    return { value: `lookup:${((input as { key: string }).key).toUpperCase()}` };
  }));

  const first = await runtime.call({ ...readCall(), idempotency_key: 'key-1' }, NOW);
  const second = await runtime.call({ ...readCall(), idempotency_key: 'key-1' }, NOW);
  assert.deepEqual(second.value, first.value);
  assert.equal(second.evidence.output_digest, first.evidence.output_digest);
  assert.equal(second.evidence.replayed, true);
  assert.equal(first.evidence.replayed, false);
  assert.equal(invocations, 1);

  // Without an idempotency key the tool still runs and stays deterministic.
  const third = await runtime.call(readCall(), NOW);
  const fourth = await runtime.call(readCall(), NOW);
  assert.deepEqual(third.value, fourth.value);
  assert.equal(invocations, 3);
});

test('idempotency key replayed for a different call fails closed', async () => {
  const runtime = createToolRuntime(PROJECT);
  runtime.register(define(toolAsset({}), (input) => ({ value: (input as { key: string }).key })));

  await runtime.call({ ...readCall(), idempotency_key: 'key-1' }, NOW);

  await assert.rejects(
    () => runtime.call({ ...readCall(), input: { key: 'SKU-002' }, idempotency_key: 'key-1' }),
    (error: unknown) => error instanceof ToolRuntimeError && error.code === 'TOOL_REPLAY_MISMATCH',
  );
  runtime.register(define(toolAsset({ id: 'pilot.ne.lookup2' }), () => ({ value: 'y' })));
  await assert.rejects(
    () => runtime.call({ ...readCall(), tool_id: 'pilot.ne.lookup2', idempotency_key: 'key-1' }),
    (error: unknown) => error instanceof ToolRuntimeError && error.code === 'TOOL_REPLAY_MISMATCH',
  );
});

test('non-active or out-of-window assets are not callable even when registered', async () => {
  const runtime = createToolRuntime(PROJECT);
  runtime.register(define(toolAsset({ status: 'approved' }), () => ({ value: 'x' })));
  await assert.rejects(
    () => runtime.call(readCall(), NOW),
    (error: unknown) => error instanceof ToolRuntimeError && error.code === 'TOOL_ASSET_NOT_USABLE',
  );

  const expired = createToolRuntime(PROJECT);
  expired.register(define(toolAsset({ effective_to: '2026-01-02T00:00:00.000Z' }), () => ({ value: 'x' })));
  await assert.rejects(
    () => expired.call(readCall(), NOW),
    (error: unknown) => error instanceof ToolRuntimeError && error.code === 'TOOL_ASSET_NOT_USABLE',
  );
});

test('registration rejects non-tool assets, duplicate versions, and unsupported schema vocabulary', () => {
  const runtime = createToolRuntime(PROJECT);
  const good = define(toolAsset({}), () => ({ value: 'x' }));
  runtime.register(good);
  assert.throws(() => runtime.register(good), /already registered/u);

  const knowledge = createCapabilityAsset({
    schema: 'ano.capability-asset/1',
    id: 'pilot.ne.note',
    kind: 'knowledge',
    version: '1.0.0',
    owner_or_source: { owner: 'example-owner', source_ref: 'fixture://synthetic/pilot' },
    status: 'active',
    review_or_test_ref: 'test://capability-tool-runtime',
    created_at: '2026-01-01T00:00:00.000Z',
    effective_from: '2026-01-01T00:00:00.000Z',
    effective_to: null,
    compatibility: { contract_major: 1, minimum_runtime_version: '1.0.0' },
    content: {
      title: 'n',
      description: 'd',
      claims: [{ field: 'display_name', source_ref: 'fixture://synthetic/pilot', locator: 'record/1', source_digest: 'c'.repeat(64), captured_at: '2026-01-01T00:00:00.000Z' }],
    },
  });
  assert.throws(
    () => runtime.register({ asset: knowledge, dispatch: () => ({ value: 'x' }) }),
    (error: unknown) => error instanceof ToolRuntimeError && error.code === 'TOOL_CONTRACT_INVALID',
  );

  assert.throws(
    () => runtime.register(define(toolAsset({ content: {
      summary: 'bad keyword',
      input_schema: { type: 'object', properties: {}, required: [], additionalProperties: false, format: 'date' },
      output_schema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
      permissions: ['read'], side_effects: ['none'],
    } }), () => ({ value: 'x' }))),
    (error: unknown) => error instanceof ToolRuntimeError && error.code === 'TOOL_CONTRACT_INVALID',
  );

  assert.throws(
    () => runtime.register({ asset: toolAsset({}), dispatch: 'not-a-function' } as unknown as TrustedToolDefinition),
    (error: unknown) => error instanceof ToolRuntimeError && error.code === 'TOOL_CONTRACT_INVALID',
  );
});
