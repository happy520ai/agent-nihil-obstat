import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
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
 * Key guarantees (I3/I4):
 * - Host ACKs are fsynced to `--ack-log` BEFORE returning HTTP 200 to the guest.
 * - Verification JSON is exchanged via a dedicated file (`ANO_POWERCUT_VERIFY_OUT`)
 *   separate from VM hypervisor/SSH stdout noise, and non-zero guest verify exit
 *   codes (e.g. exit 1 on data loss) are caught cleanly so failure details and
 *   `--out` reports are ALWAYS persisted.
 * - Every round passes `ANO_POWERCUT_ROUND`, `ANO_POWERCUT_EXPECTED_COUNT`, and
 *   `ANO_POWERCUT_ACK_SHA256` to bind the guest verifier to the host's exact
 *   cumulative ACK log, and bounds ACK waiting with `--wait-ack-timeout-ms`.
 */

export interface HostConfig {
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
  readonly waitAckTimeoutMs: number;
  readonly stepTimeoutMs: number;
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

function sha256File(filePath: string): string {
  return createHash('sha256').update(existsSync(filePath) ? readFileSync(filePath) : Buffer.alloc(0)).digest('hex');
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

interface ShellStepOutcome {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
}

async function runShellStep(command: string, env: Record<string, string>, timeoutMs: number): Promise<ShellStepOutcome> {
  return new Promise<ShellStepOutcome>((resolveStep) => {
    const child = spawn(command, {
      shell: true,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (outcome: ShellStepOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveStep(outcome);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* best effort */ }
      finish({ exitCode: 1, stdout, stderr, error: `step timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { if (stdout.length < 65_536) stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { if (stderr.length < 65_536) stderr += chunk; });
    child.once('error', (error) => finish({ exitCode: 1, stdout, stderr, error: error.message }));
    child.once('close', (code) => finish({ exitCode: typeof code === 'number' ? code : 1, stdout, stderr }));
  });
}

export async function runHostCoordinator(config: HostConfig): Promise<{ ok: boolean; failures: readonly { round: number; reason: string }[]; confirmedWrites: number; lostConfirmedWrites: number }> {
  const rng = mulberry32(config.seed);
  const resolvedAckLog = resolve(config.ackLogPath);
  const verifyOutDir = dirname(resolvedAckLog);
  mkdirSync(verifyOutDir, { recursive: true });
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
        if (ack.round !== currentRound) {
          res.writeHead(409, { 'content-type': 'application/json' }).end(JSON.stringify({ error: `round mismatch: got ${ack.round}, expected ${currentRound}` }));
          return;
        }
        appendDurableAckLine(resolvedAckLog, ack);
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
  const boundAddress = server.address();
  const actualPort = typeof boundAddress === 'object' && boundAddress !== null ? boundAddress.port : config.listenPort;

  const failures: Array<{ round: number; reason: string; verifyReport?: PowerCutVerifyReport }> = [];
  const started = Date.now();
  try {
    for (let round = 1; round <= config.rounds; round += 1) {
      currentRound = round;
      roundAcks = 0;
      targetAcks = 1 + Math.floor(rng() * 5);
      const jitterMs = Math.floor(rng() * (config.maxJitterMs + 1));
      const verifyOutPath = join(verifyOutDir, `.verify-round-${round}.json`);
      if (existsSync(verifyOutPath)) rmSync(verifyOutPath, { force: true });

      const reachedTarget = new Promise<boolean>((resolveReached) => {
        const timer = setTimeout(() => {
          resolveTrigger = undefined;
          resolveReached(false);
        }, config.waitAckTimeoutMs);
        resolveTrigger = () => {
          clearTimeout(timer);
          resolveReached(true);
        };
      });

      const baseEnv: Record<string, string> = {
        ANO_POWERCUT_ROUND: String(round),
        ANO_POWERCUT_ACK_URL: `http://${config.listenHost}:${actualPort}/ack`,
        ANO_POWERCUT_ACK_LOG: resolvedAckLog,
        ANO_POWERCUT_VERIFY_OUT: verifyOutPath,
      };
      const startRes = await runShellStep(config.startGuestWriteCmd, baseEnv, config.stepTimeoutMs);
      if (startRes.exitCode !== 0) {
        failures.push({ round, reason: `start-guest-write-cmd failed (exit=${startRes.exitCode}): ${startRes.stderr || startRes.error || 'unknown'}` });
        break;
      }

      const gotAcks = await reachedTarget;
      if (!gotAcks) {
        // Still attempt power-cut so the VM is not left running unattended.
        await runShellStep(config.powerCutCmd, baseEnv, config.stepTimeoutMs);
        failures.push({ round, reason: `Timed out after ${config.waitAckTimeoutMs}ms waiting for ${targetAcks} guest ACK(s) (received ${roundAcks})` });
        break;
      }

      if (jitterMs > 0) await new Promise((resolveDelay) => setTimeout(resolveDelay, jitterMs));
      const cutRes = await runShellStep(config.powerCutCmd, baseEnv, config.stepTimeoutMs);
      if (cutRes.exitCode !== 0) {
        failures.push({ round, reason: `power-cut-cmd failed (exit=${cutRes.exitCode}): ${cutRes.stderr || cutRes.error || 'unknown'}` });
        break;
      }

      // Bind exact cumulative ACK count and SHA-256 digest for post-boot verification (I4).
      const expectedAckSha256 = sha256File(resolvedAckLog);
      const verifyEnv: Record<string, string> = {
        ...baseEnv,
        ANO_POWERCUT_EXPECTED_COUNT: String(totalConfirmed),
        ANO_POWERCUT_ACK_SHA256: expectedAckSha256,
      };
      const verifyStep = await runShellStep(config.bootAndVerifyCmd, verifyEnv, config.stepTimeoutMs);

      // Parse guest verification JSON strictly from the dedicated verifyOutPath file (I3),
      // completely isolated from hypervisor/SSH stdout noise.
      let report: PowerCutVerifyReport | undefined;
      if (existsSync(verifyOutPath)) {
        try {
          report = JSON.parse(readFileSync(verifyOutPath, 'utf8')) as PowerCutVerifyReport;
        } catch (parseErr) {
          failures.push({ round, reason: `Malformed JSON in ${verifyOutPath}: ${String(parseErr)}` });
          break;
        }
      }

      if (report === undefined) {
        failures.push({
          round,
          reason: `boot-and-verify-cmd did not write verify report to ${verifyOutPath} (exit=${verifyStep.exitCode}): ${verifyStep.stderr || verifyStep.error || verifyStep.stdout.slice(0, 300)}`,
        });
        break;
      }

      const missingOrBadFields: string[] = [];
      if (report.schema !== 'ano.power-cut-verify.v1') missingOrBadFields.push(`schema=${String(report.schema)}`);
      if (typeof report.ok !== 'boolean') missingOrBadFields.push('ok missing');
      if (report.round !== round) missingOrBadFields.push(`round=${String(report.round)}/${round}`);
      if (typeof report.ackFileSha256 !== 'string' || report.ackFileSha256 !== expectedAckSha256) {
        missingOrBadFields.push(`ackFileSha256=${String(report.ackFileSha256)}/${expectedAckSha256}`);
      }
      if (typeof report.confirmedExpected !== 'number' || report.confirmedExpected !== totalConfirmed) {
        missingOrBadFields.push(`confirmedExpected=${String(report.confirmedExpected)}/${totalConfirmed}`);
      }
      if (typeof report.confirmedFound !== 'number' || report.confirmedFound !== totalConfirmed) {
        missingOrBadFields.push(`confirmedFound=${String(report.confirmedFound)}/${totalConfirmed}`);
      }
      if (typeof report.confirmedLost !== 'number' || report.confirmedLost !== 0) {
        missingOrBadFields.push(`confirmedLost=${String(report.confirmedLost)}/0`);
      }
      if (report.continueWriteOk !== true) {
        missingOrBadFields.push(`continueWriteOk=${String(report.continueWriteOk)}/true`);
      }

      if (typeof report.confirmedLost === 'number' && report.confirmedLost > 0) {
        totalLost += report.confirmedLost;
      }

      if (missingOrBadFields.length > 0 || report.ok !== true || verifyStep.exitCode !== 0) {
        failures.push({
          round,
          reason: missingOrBadFields.length > 0
            ? `Guest verify report failed strict verdict (${missingOrBadFields.join(', ')}; exit=${verifyStep.exitCode})${report.reason ? `: ${report.reason}` : ''}`
            : (report.reason ?? `verify failed (exit=${verifyStep.exitCode})`),
          verifyReport: report,
        });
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
  return summary;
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
      '  --boot-and-verify-cmd "<boot-verify-and-scp-report-to-$ANO_POWERCUT_VERIFY_OUT>" \\',
      '  [--rounds 100] [--seed 20270102] [--max-jitter-ms 50] [--wait-ack-timeout-ms 60000] [--step-timeout-ms 180000] [--out summary.json]',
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
      waitAckTimeoutMs: Number(flag(args, '--wait-ack-timeout-ms') ?? '60000'),
      stepTimeoutMs: Number(flag(args, '--step-timeout-ms') ?? '180000'),
    });
  }
}
