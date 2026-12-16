#!/usr/bin/env node
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { reviewTaskEvidenceCandidate } from './m28-integration.ts';

interface Options {
  readonly root: string;
  readonly taskId: string;
  readonly evidenceId: string;
  readonly claim: string;
  readonly applicability: string;
  readonly sourceFile: string;
  readonly reviewerId: string;
}

function parse(argv: readonly string[]): Options {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || value === undefined || !flag.startsWith('--')) throw new Error(`Missing value for ${flag ?? 'argument'}`);
    if (values.has(flag)) throw new Error(`Duplicate option ${flag}`);
    values.set(flag, value);
  }
  const required = (flag: string): string => {
    const value = values.get(flag);
    if (!value?.trim()) throw new Error(`Required option ${flag} is missing`);
    return value;
  };
  for (const flag of values.keys()) {
    if (!['--root', '--task', '--evidence-id', '--claim', '--applicability', '--source-file', '--reviewer'].includes(flag)) {
      throw new Error(`Unknown option ${flag}`);
    }
  }
  return {
    root: resolve(values.get('--root') ?? process.cwd()),
    taskId: required('--task'),
    evidenceId: required('--evidence-id'),
    claim: required('--claim'),
    applicability: required('--applicability'),
    sourceFile: required('--source-file'),
    reviewerId: required('--reviewer'),
  };
}

export async function runCandidateReview(options: Options, now = new Date().toISOString()) {
  const result = await reviewTaskEvidenceCandidate(options.root, { ...options, now });
  return {
    schema: 'ano.memory-candidate-review/1',
    candidate: result.candidate,
    decision: result.decision,
    persisted: false,
    promotionPerformed: false,
    limitations: [
      'Read-only review over an already committed Gate evidence record; candidate and decision are not written to the ledger.',
      'An eligible decision is a recommendation only; a separate named human workflow must persist a governed memory revision.',
      'Gate evidence is accepted only when task binding, done verdict, project scope, current source fingerprint and reviewer-string separation checks pass.',
      'Reviewer identity is caller-supplied and is not authenticated; the ledger actor proves a recorded process identity, not a human identity.',
    ],
  } as const;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const result = await runCandidateReview(parse(process.argv.slice(2)));
    console.log(JSON.stringify(result, null, 2));
    if (result.decision.promote === false) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
