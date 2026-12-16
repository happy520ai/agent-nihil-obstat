import { withFileLock } from '../../src/core/lock.ts';

const [lockPath, holdMsText, mode = 'hold', timeoutMsText = '10000'] = process.argv.slice(2);
const holdMs = Number(holdMsText);
const timeoutMs = Number(timeoutMsText);
if (!lockPath || !Number.isSafeInteger(holdMs) || holdMs < 0 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || !['hold', 'contend'].includes(mode)) {
  process.stderr.write('usage: lock-process-worker <lock-path> <hold-ms> [hold|contend] [timeout-ms]\n');
  process.exitCode = 2;
} else {
  try {
    await withFileLock(lockPath, async () => {
      process.stdout.write('acquired\n');
      await new Promise<void>(resolve => setTimeout(resolve, holdMs));
    }, { timeoutMs, staleAfterMs: 60_000 });
  } catch (error) {
    if (mode === 'contend' && error instanceof Error && 'code' in error && error.code === 'LOCK_TIMEOUT') {
      process.stdout.write('blocked\n');
    } else {
      throw error;
    }
  }
}
