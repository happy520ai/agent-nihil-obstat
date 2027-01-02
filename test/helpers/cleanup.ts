type Cleanup = () => unknown;

interface AfterHook {
  after(callback: () => void | Promise<void>): void;
}

const pending = new WeakMap<AfterHook, Cleanup[]>();

/**
 * Register a cleanup that runs newest first and never skips the others.
 *
 * `t.after` runs hooks oldest first and drops the rest once one throws. With a
 * temp directory registered before the server that writes into it, a failed `rm`
 * (ENOTEMPTY) skipped `server.close()`, so the process never exited and the
 * whole run hung. Every cleanup registered here runs; failures are reported
 * together afterwards.
 */
export function onCleanup(t: AfterHook, cleanup: Cleanup): void {
  const existing = pending.get(t);
  if (existing !== undefined) {
    existing.push(cleanup);
    return;
  }
  const stack = [cleanup];
  pending.set(t, stack);
  t.after(async () => {
    const errors: unknown[] = [];
    for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
      try { await next(); } catch (error) { errors.push(error); }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, `${errors.length} cleanups failed`);
  });
}
