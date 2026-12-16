import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isPlanChangeAccepted,
  planDigest,
  reviewPlanChange,
  validatePlanContract,
  type PlanChangeReview,
} from '../../src/orchestration/plan-contract.ts';

/**
 * Read-only change-review entry for versioned DAG plans (T-218 / M28).
 *
 * Usage:
 *   plan-version.ts --old <old-plan.json> --new <new-plan.json> [--authorize id,id]
 *
 * Prints the change review (relation, diff, digest, reason/author, rejections)
 * as JSON and exits non-zero when the change is rejected. This script never
 * mutates plans or PM state; it only reviews them.
 */

interface Options {
  oldPath?: string;
  newPath?: string;
  authorize?: string[];
}

function parse(argv: string[]): Options {
  const options: Options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const value = argv[i + 1];
    if (arg === '--old' && value) {
      options.oldPath = value;
      i += 1;
    } else if (arg === '--new' && value) {
      options.newPath = value;
      i += 1;
    } else if (arg === '--authorize' && value) {
      options.authorize = value.split(',').map(id => id.trim()).filter(id => id.length > 0);
      i += 1;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return options;
}

function readPlan(path: string): ReturnType<typeof validatePlanContract> {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  return validatePlanContract(raw);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = parse(process.argv.slice(2));
  if (!options.oldPath || !options.newPath) {
    console.error('Usage: plan-version.ts --old <old-plan.json> --new <new-plan.json> [--authorize id,id]');
    process.exit(2);
  }
  const oldPlan = readPlan(options.oldPath!);
  const newPlan = readPlan(options.newPath!);
  const authorized = options.authorize ? new Set(options.authorize) : null;
  const review: PlanChangeReview = reviewPlanChange(oldPlan, newPlan, { authorized });
  console.log(JSON.stringify({
    old_digest: planDigest(oldPlan),
    new_digest: review.digest,
    accepted: isPlanChangeAccepted(review),
    review,
  }, null, 2));
  process.exit(isPlanChangeAccepted(review) ? 0 : 1);
}
