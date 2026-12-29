import { parentPort, Worker, workerData } from 'node:worker_threads';
import { canonicalJson, sha256Hex } from '../core/canonical.ts';
import { assessQualityRisk, QUALITY_RISK_POLICY } from './adaptive-policy.ts';
import { readQualityCorpus } from './quality-source.ts';

const hash = (value: unknown) => sha256Hex(canonicalJson(value));
const JOB = 'ano.quality-shadow/1';

// Read from the canonical, host-selected root. Only compact non-content evidence
// and current-environment strata can leave the worker, never raw report bodies.
export function projectQualityShadow(root: string, now: number) {
  const environment = `${process.platform}:${process.arch}:${process.version}`;
  const { samples, counts, corpus_digest, conflicts } = readQualityCorpus(root, now);
  const eligible = samples.filter(row => row.environment === environment);
  const cutoff = now - QUALITY_RISK_POLICY.evaluation_window_days * 86_400_000;
  // Supply both sides only while both are in the same active window. The
  // policy vetoes that layer without treating either side as a sample.
  const vetoes = conflicts.filter(pair => pair.every(row => row.environment === environment && Date.parse(row.at) >= cutoff));
  const layers = assessQualityRisk([...eligible, ...vetoes.flat()], now).map(decision => {
    const rows = eligible.filter(row => row.kind === decision.kind);
    let evidence_digest = hash([JOB, environment, decision.kind]);
    const prefixes = rows.map(row => {
      evidence_digest = hash([evidence_digest, hash(row)]);
      return { digest: evidence_digest, at: Date.parse(row.at), failed: row.failed };
    });
    const failures = rows.filter(row => row.failed).length;
    return { decision, prefixes, failures, evidence_digest, decision_digest: hash(decision) };
  });
  return { environment, counts, corpus_digest, samples: samples.length, local_samples: eligible.length, layers };
}

export type QualityShadowEvaluation = ReturnType<typeof projectQualityShadow>;

if (parentPort && workerData?.job === JOB) {
  parentPort.postMessage(projectQualityShadow(workerData.root, workerData.now));
}

/** No key or mutable store in the worker, and no project scan on the MCP event loop. */
export async function evaluateQualityShadow(root: string, now: number): Promise<QualityShadowEvaluation> {
  const worker = new Worker(new URL(import.meta.url), { workerData: { job: JOB, root, now }, env: {}, execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 192 } });
  try {
    return await new Promise<QualityShadowEvaluation>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Shadow evaluation timed out')), 30_000);
      worker.once('message', result => { clearTimeout(timer); resolve(result); });
      worker.once('error', (error: Error) => {
        clearTimeout(timer);
        const code = (error as NodeJS.ErrnoException).code;
        const category = code === 'ERR_MODULE_NOT_FOUND' ? 'module' : error instanceof SyntaxError ? 'syntax' : 'evidence';
        reject(new Error(`Shadow source unavailable (${category})`));
      });
      worker.once('exit', () => { clearTimeout(timer); reject(new Error('Shadow worker exited before reporting')); });
    });
  } finally {
    await worker.terminate();
  }
}
