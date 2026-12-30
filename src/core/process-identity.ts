import { execFile, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ProcessIdentity { readonly key: string; readonly startedAt: number | null }
let selfIdentity: ProcessIdentity | null | undefined;
let selfIdentityPending: Promise<ProcessIdentity | null> | undefined;
let linuxTicks: number | undefined;

const WIN32_IDENTITY_SCRIPT = (pid: number): string =>
  `$ErrorActionPreference='Stop'; $s=(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime(); $s.Ticks.ToString() + ' ' + ([DateTimeOffset]$s).ToUnixTimeMilliseconds().ToString()`;

function powershellPath(): string {
  return join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function parseWin32Identity(raw: string): ProcessIdentity | null {
  const match = /^(\d+) (\d+)$/.exec(raw.trim());
  if (match && Number.isSafeInteger(Number(match[2]))) return { key: `win32:${match[1]}`, startedAt: Number(match[2]) };
  return null;
}

/**
 * Async identity lookup for this process: runs PowerShell via child_process
 * execFile so the event loop keeps working while the ~150ms query runs. Used
 * by the async file-lock path; the synchronous reader still exists for the
 * synchronous lock API and for probing other PIDs.
 */
export function readProcessIdentityAsync(pid: number, timeoutMs = 2_000): Promise<ProcessIdentity | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || timeoutMs <= 0) return Promise.resolve(null);
  if (pid === process.pid && selfIdentity !== undefined) return Promise.resolve(selfIdentity);
  if (pid === process.pid && selfIdentityPending !== undefined) return selfIdentityPending;
  if (process.platform !== 'win32') return Promise.resolve(readProcessIdentity(pid, timeoutMs));
  const pending = new Promise<ProcessIdentity | null>((resolve) => {
    execFile(powershellPath(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WIN32_IDENTITY_SCRIPT(pid)],
      { encoding: 'utf8', windowsHide: true, timeout: Math.max(1, Math.floor(timeoutMs)) }, (error, stdout) => {
        const identity = error ? null : parseWin32Identity(String(stdout));
        if (pid === process.pid && identity !== null) selfIdentity = identity;
        resolve(identity);
      });
  });
  if (pid === process.pid) {
    selfIdentityPending = pending;
    void pending.finally(() => { if (selfIdentityPending === pending) selfIdentityPending = undefined; });
  }
  return pending;
}

// Prewarm this process's identity as soon as the module loads (Windows only):
// the ~150ms PowerShell query then overlaps the rest of startup and later
// synchronous readers find the cached identity instead of blocking the loop.
if (process.platform === 'win32') void readProcessIdentityAsync(process.pid);

// Query OS creation identity, not executable names or PID existence. Failure is
// deliberately unknown: permission errors and unsupported hosts cannot authorize recovery.
export function readProcessIdentity(pid: number, timeoutMs = 2_000): ProcessIdentity | null {
  if (!Number.isSafeInteger(pid) || pid <= 0 || timeoutMs <= 0) return null;
  if (pid === process.pid && selfIdentity !== undefined) return selfIdentity;
  let identity: ProcessIdentity | null = null;
  try {
    if (process.platform === 'win32') {
      const output = execFileSync(powershellPath(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WIN32_IDENTITY_SCRIPT(pid)],
      { encoding: 'utf8', windowsHide: true, timeout: Math.max(1, Math.floor(timeoutMs)), stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      identity = parseWin32Identity(output);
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
