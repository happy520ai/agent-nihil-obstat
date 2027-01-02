import assert from 'node:assert/strict';
import test from 'node:test';
import { onCleanup } from '../helpers/cleanup.ts';

function fakeContext(): { hooks: Array<() => void | Promise<void>>; after(callback: () => void | Promise<void>): void } {
  const hooks: Array<() => void | Promise<void>> = [];
  return { hooks, after: (callback) => { hooks.push(callback); } };
}

test('cleanups run newest first, so a server closes before its directory is removed', async () => {
  const t = fakeContext();
  const order: string[] = [];
  onCleanup(t, () => { order.push('remove directory'); });
  onCleanup(t, async () => { await Promise.resolve(); order.push('close server'); });
  assert.equal(t.hooks.length, 1, 'one hook drains every cleanup');
  await t.hooks[0]!();
  assert.deepEqual(order, ['close server', 'remove directory']);
});

test('a failing cleanup never skips the remaining ones and is still reported', async () => {
  const t = fakeContext();
  const order: string[] = [];
  onCleanup(t, () => { order.push('first'); });
  onCleanup(t, () => { throw new Error('ENOTEMPTY'); });
  onCleanup(t, () => { order.push('third'); });
  await assert.rejects(async () => { await t.hooks[0]!(); }, /ENOTEMPTY/u);
  assert.deepEqual(order, ['third', 'first']);

  const several = fakeContext();
  onCleanup(several, () => { throw new Error('a'); });
  onCleanup(several, () => { throw new Error('b'); });
  await assert.rejects(async () => { await several.hooks[0]!(); }, (error: unknown) => error instanceof AggregateError && error.errors.length === 2);
});
