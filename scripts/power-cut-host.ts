import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, fsyncSync, mkdirSync, openSync, writeFileSync, writeSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PowerCutAckRecord, PowerCutVerifyReport } from './power-cut-guest.ts';

/**
 * Host-side coordinator for VM hard power-cut testing (ADR-018 S2).
 *
 * This script does NOT create or provision any VM. The operator supplies
 * explicit hypervisor commands for hard power-off (e.g. `virsh destroy`,
 * `VBoxManage controlvm <vm> poweroff`, or Hyper-V `Stop-VM -TurnOff`),
 * boot, guest writer launch, and post-boot verification.
 *
 * ACKs received from the guest over the host-only network are fsynced to
 * `--ack-log` on the HOST before returning HTTP 200 to the guest, keeping the
 * durability oracle strictly independent of the guest's virtual disk.
 */

interface HostConfig {
  readonly rounds: number;
  readonly seed: number;
  readonly listenHost: string;
  readonly listenPort: number;
  readonly ackLogPath: string;
  readonly outPath?: string;
  readonly startGuestWriteCmd: string;
  readonly powerCutCmd: string;
  readonly bootAndVerifyCmd: string;
  readonly maxJitterMs: number;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
  };
}

function appendDurableAckLine(ackLogPath: string, record: PowerCutAckRecord): void {
  mkdirSync(dirname(ackLogPath), { recursive: true });
  const fd = openSync(ackLogPath, 'a');
  try {
    const line = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8');
    let offset = 0;
    while (offset < line.length) {
      const written = writeSync(fd, line, offset, line.length - offset, null);
      if (written === 0) throw new Error('Host ACK log wrote zero bytes');
      offset += written;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function runShellStep(command: string, env: Record<string, string>): string {
  const shell = process.platform === 'win32' ? (process.env.ComSpec ?? 'cmd.exe') : '/bin/sh';
  const args = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-lc', command];
  return execFileSync(shell, args, {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
}

async function runHostCoordinator(config: HostConfig): Promise<void> {
  const rng = mulberry32(config.seed);
  let totalConfirmed = 0;
  let totalLost = 0;
  let roundsPassed = 0;
  let roundAcks = 0;
  let targetAcks = 1;
  let currentRound = 0;
  let resolveTrigger: (() => void) | undefined;

  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/ack') {
      res.writeHead(404).end();
      return;
    }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => { body += chunk; });
    req.on('end', () => {
      try {
        const ack = JSON.parse(body) as PowerCutAckRecord;
        appendDurableAckLine(config.ackLogPath, ack);
        totalConfirmed += 1;
        roundAcks += 1;
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}\n');
        if (roundAcks >= targetAcks && resolveTrigger !== undefined) {
          const trigger = resolveTrigger;
          resolveTrigger = undefined;
          trigger();
        }
      } catch (error) {
        res.writeHead(400).end(String(error));
      }
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(config.listenPort, config.listenHost, () => resolveListen());
  });

  const failures: Array<{ round: number; reason: string }> = [];
  const started = Date.now();
  try {
    for (let round = 1; round <= config.rounds; round += 1) {
      currentRound = round;
      roundAcks = 0;
      targetAcks = 1 + Math.floor(rng() * 5);
      const jitterMs = Math.floor(rng() * (config.maxJitterMs + 1));
      const reachedTarget = new Promise<void>((resolveReached) => { resolveTrigger = resolveReached; });

      const env = {
        ANO_POWERCUT_ROUND: String(round),
        ANO_POWERCUT_ACK_URL: `http://${config.listenHost}:${config.listenPort}/ack`,
        ANO_POWERCUT_ACK_LOG: resolve(config.ackLogPath),
      };
      runShellStep(config.startGuestWriteCmd, env);
      await reachedTarget;
      if (jitterMs > 0) await new Promise((resolveDelay) => setTimeout(resolveDelay, jitterMs));
      runShellStep(config.powerCutCmd, env);

      const verifyStdout = runShellStep(config.bootAndVerifyCmd, env);
      const report = JSON.parse(verifyStdout.trim()) as PowerCutVerifyReport;
      if (!report.ok || report.confirmedLost > 0) {
        totalLost += report.confirmedLost;
        failures.push({ round, reason: report.reason ?? `lost=${report.confirmedLost}` });
        break;
      }
      roundsPassed += 1;
      process.stderr.write(`[power-cut] round ${round}/${config.rounds} passed (totalConfirmed=${totalConfirmed}, lost=${totalLost})\n`);
    }
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }

  const summary = {
    schema: 'ano.power-cut-matrix.v1',
    ok: failures.length === 0 && roundsPassed === config.rounds && totalLost === 0,
    seed: config.seed,
    roundsRequested: config.rounds,
    roundsCompleted: currentRound,
    roundsPassed,
    confirmedWrites: totalConfirmed,
    lostConfirmedWrites: totalLost,
    elapsedMs: Date.now() - started,
    failures,
  };
  const output = `${JSON.stringify(summary, null, 2)}\n`;
  if (config.outPath) {
    mkdirSync(dirname(resolve(config.outPath)), { recursive: true });
    writeFileSync(config.outPath, output, 'utf8');
  }
  process.stdout.write(output);
  if (!summary.ok) process.exitCode = 1;
}

function flag(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const startGuestWriteCmd = flag(args, '--start-guest-write-cmd');
  const powerCutCmd = flag(args, '--power-cut-cmd');
  const bootAndVerifyCmd = flag(args, '--boot-and-verify-cmd');
  const ackLogPath = flag(args, '--ack-log');
  if (!startGuestWriteCmd || !powerCutCmd || !bootAndVerifyCmd || !ackLogPath) {
    process.stderr.write([
      'Usage: node scripts/power-cut-host.ts \\',
      '  --listen-host <host-only-ip> --listen-port <port> \\',
      '  --ack-log <host-acks.jsonl> \\',
      '  --start-guest-write-cmd "<cmd>" \\',
      '  --power-cut-cmd "<hard-power-off-cmd>" \\',
      '  --boot-and-verify-cmd "<boot-and-run-guest-verify-cmd>" \\',
      '  [--rounds 100] [--seed 20270102] [--max-jitter-ms 50] [--out summary.json]',
    ].join('\n') + '\n');
    process.exitCode = 2;
  } else {
    const seedRaw = flag(args, '--seed') ?? '20270102';
    const seed = /^\d+$/u.test(seedRaw) ? Number(seedRaw) >>> 0 : createHash('sha256').update(seedRaw).digest().readUInt32BE(0);
    const outPath = flag(args, '--out');
    await runHostCoordinator({
      rounds: Number(flag(args, '--rounds') ?? '100'),
      seed,
      listenHost: flag(args, '--listen-host') ?? '127.0.0.1',
      listenPort: Number(flag(args, '--listen-port') ?? '18765'),
      ackLogPath,
      ...(outPath === undefined ? {} : { outPath }),
      startGuestWriteCmd,
      powerCutCmd,
      bootAndVerifyCmd,
      maxJitterMs: Number(flag(args, '--max-jitter-ms') ?? '50'),
    });
  }
}
