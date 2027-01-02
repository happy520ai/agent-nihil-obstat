import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ClusterPolicyError,
  assertTenantScopeMatch,
  tenantShardKey,
  validateTenantBinding,
} from '../../src/cluster/simulation/cluster-policy.ts';
import { MultiTenantShardRouter } from '../../src/cluster/simulation/ha-cluster.ts';

describe('S4-01 multi-tenant shard isolation (fail-closed)', () => {
  it('routes valid tenant/project shards deterministically and rejects cross-tenant requests', () => {
    const router = new MultiTenantShardRouter();
    const alpha = { tenant_id: 'acme', project_id: 'checkout-service' };
    const beta = { tenant_id: 'globex', project_id: 'checkout-service' };
    const alphaOtherProj = { tenant_id: 'acme', project_id: 'billing-service' };

    const routeA = router.registerShard(alpha, { ledgerDir: '/data/acme/checkout/.ano/ledger', leaderId: 'n1' });
    const routeB = router.registerShard(beta, { ledgerDir: '/data/globex/checkout/.ano/ledger', leaderId: 'n2' });

    assert.notEqual(routeA.shardKey, routeB.shardKey);
    assert.equal(routeA.shardKey, tenantShardKey(alpha));
    assert.equal(router.resolveShard(alpha).leaderId, 'n1');
    assert.equal(router.resolveShard(beta, beta).leaderId, 'n2');

    // Cross-tenant context binding fails closed
    assert.throws(() => router.resolveShard(beta, alpha), (err: unknown) => err instanceof ClusterPolicyError && err.code === 'SCOPE_DENIED');
    // Unregistered project under same tenant fails closed
    assert.throws(() => router.resolveShard(alphaOtherProj), (err: unknown) => err instanceof ClusterPolicyError && err.code === 'SCOPE_DENIED');
  });

  it('rejects cross-tenant citations and invalid tenant/project identifiers fail-closed', () => {
    const router = new MultiTenantShardRouter();
    const scope = { tenant_id: 'tenant-1', project_id: 'proj-a' };

    router.assertCitationsWithinTenant(scope, [{ ref: 'E1', tenant_id: 'tenant-1', project_id: 'proj-a' }]);
    assert.throws(
      () => router.assertCitationsWithinTenant(scope, [{ ref: 'E2', tenant_id: 'tenant-2', project_id: 'proj-a' }]),
      (err: unknown) => err instanceof ClusterPolicyError && err.code === 'SCOPE_DENIED',
    );
    assert.throws(() => assertTenantScopeMatch(scope, null), (err: unknown) => err instanceof ClusterPolicyError && err.code === 'SCOPE_DENIED');
    assert.throws(() => validateTenantBinding({ tenant_id: '../bad', project_id: 'p1' }), ClusterPolicyError);
    assert.throws(() => validateTenantBinding({ tenant_id: 'good', project_id: '' }), ClusterPolicyError);
  });
});
