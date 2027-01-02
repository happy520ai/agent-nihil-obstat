import { execFile } from 'node:child_process';
import { readdirSync, readlinkSync } from 'node:fs';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export interface TestFileProcess {
  readonly pid: number;
  readonly file: string;
}

const TEST_FILE = /\S*\.test\.(?:ts|mjs|js)(?=["'\s]|$)/u;

/** Parse `pid command line` rows; rows that do not run a test file are ignored. */
export function parseTestProcesses(rows: string): TestFileProcess[] {
  const found: TestFileProcess[] = [];
  for (const row of rows.split(/\r?\n/u)) {
    const match = /^\s*(\d+)\s+(.+)$/u.exec(row);
    const file = match === null ? null : TEST_FILE.exec(match[2]!);
    if (match !== null && file !== null) found.push({ pid: Number(match[1]), file: file[0].replace(/^["']/u, '') });
  }
  return found;
}

/** List the direct children of the test runner that execute one test file. */
export async function listTestProcesses(runnerPid: number): Promise<TestFileProcess[]> {
  if (process.platform === 'win32') {
    const script = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${runnerPid}" | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }`;
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    return parseTestProcesses(stdout);
  }
  const { stdout } = await exec('ps', ['-A', '-o', 'pid=,ppid=,args='], { maxBuffer: 8 * 1024 * 1024 });
  const children = stdout.split('\n').flatMap((row) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/u.exec(row);
    return match !== null && Number(match[2]) === runnerPid ? [`${match[1]} ${match[3]}`] : [];
  });
  return parseTestProcesses(children.join('\n'));
}

/**
 * Open descriptors of a stuck process, grouped by kind. A leaked server or file
 * watcher shows up as a socket or inotify entry; a runtime deadlock does not.
 * Only Linux exposes this without extra tooling.
 */
export function describeDescriptors(pid: number): string {
  if (process.platform !== 'linux') return '';
  const counts = new Map<string, number>();
  try {
    for (const fd of readdirSync(`/proc/${pid}/fd`)) {
      let target: string;
      try { target = readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { continue; }
      const kind = target.replace(/^(socket|pipe):\[\d+\]$/u, '$1').replace(/^anon_inode:/u, '');
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
  } catch { return ''; }
  return `; open descriptors: ${[...counts].map(([kind, count]) => `${kind} x${count}`).join(', ')}`;
}

/**
 * Stop a test file whose process outlives `limitMs`.
 *
 * Node's `--test-timeout` bounds tests, not the process: a file whose tests all
 * passed but which leaks a handle blocks the run forever, and ordered reporting
 * hides which file it is. Killing only that process makes the runner report the
 * file as failed by name and continue with the others. A leak is never hidden.
 */
export function watchTestFiles(runnerPid: number, limitMs: number, report: (message: string) => void): () => void {
  const firstSeen = new Map<number, number>();
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void listTestProcesses(runnerPid).then((processes) => {
      const now = performance.now();
      const alive = new Set(processes.map((entry) => entry.pid));
      for (const pid of firstSeen.keys()) if (!alive.has(pid)) firstSeen.delete(pid);
      for (const { pid, file } of processes) {
        const since = firstSeen.get(pid) ?? now;
        firstSeen.set(pid, since);
        if (now - since < limitMs) continue;
        report(`WATCHDOG ${file} (pid ${pid}) did not exit within ${limitMs} ms; stopping it so the run can name it${describeDescriptors(pid)}`);
        try { process.kill(pid, 'SIGKILL'); } catch { /* it exited between the listing and the signal */ }
      }
    }, (error: unknown) => {
      report(`WATCHDOG could not list test processes: ${error instanceof Error ? error.message : String(error)}`);
    }).finally(() => { busy = false; });
  }, Math.max(500, Math.min(30_000, Math.floor(limitMs / 4))));
  timer.unref();
  return () => clearInterval(timer);
}
