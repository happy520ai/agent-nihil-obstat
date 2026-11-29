import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ProcessIdentity { readonly key: string; readonly startedAt: number | null }
let selfIdentity: ProcessIdentity | null | undefined;
let linuxTicks: number | undefined;

// Query OS creation identity, not executable names or PID existence. Failure is
// deliberately unknown: permission errors and unsupported hosts cannot authorize recovery.
export function readProcessIdentity(pid: number, timeoutMs = 2_000): ProcessIdentity | null {
  if (!Number.isSafeInteger(pid) || pid <= 0 || timeoutMs <= 0) return null;
  if (pid === process.pid && selfIdentity !== undefined) return selfIdentity;
  let identity: ProcessIdentity | null = null;
  try {
    if (process.platform === 'win32') {
      const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const output = execFileSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        `$ErrorActionPreference='Stop'; $s=(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime(); $s.Ticks.ToString() + ' ' + ([DateTimeOffset]$s).ToUnixTimeMilliseconds().ToString()`],
      { encoding: 'utf8', windowsHide: true, timeout: Math.max(1, Math.floor(timeoutMs)), stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      const match = /^(\d+) (\d+)$/.exec(output);
      if (match && Number.isSafeInteger(Number(match[2]))) identity = { key: `win32:${match[1]}`, startedAt: Number(match[2]) };
    } else if (process.platform === 'linux') {
      const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      // comm may itself contain spaces and parentheses. Field 22 follows the last ')'.
      const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/)[19];
      if (boot && ticks && /^\d+$/.test(ticks)) {
        let startedAt: number | null = null;
        try {
          linuxTicks ??= Number(execFileSync('/usr/bin/getconf', ['CLK_TCK'], { encoding: 'utf8', timeout: Math.max(1, Math.floor(timeoutMs)), stdio: ['ignore', 'pipe', 'ignore'] }).trim());
          const bootSeconds = /^btime (\d+)$/m.exec(readFileSync('/proc/stat', 'utf8'))?.[1];
          if (bootSeconds && Number.isFinite(linuxTicks) && linuxTicks > 0) startedAt = Number(bootSeconds) * 1_000 + Number(ticks) * 1_000 / linuxTicks;
        } catch { /* exact identity still works without a wall-clock conversion */ }
        identity = { key: `linux:${boot}:${ticks}`, startedAt };
      }
    } else if (process.platform === 'darwin') {
      const output = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
        encoding: 'utf8', timeout: Math.max(1, Math.floor(timeoutMs)), env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const startedAt = Date.parse(output);
      if (Number.isFinite(startedAt)) identity = { key: `darwin:${startedAt}`, startedAt };
    }
  } catch { /* unavailable identity never means a dead owner */ }
  // Only our own instance is immutable for the lifetime of this module. Caching
  // other PIDs across acquisitions would recreate the PID-reuse bug.
  if (pid === process.pid && identity !== null) selfIdentity = identity;
  return identity;
}
