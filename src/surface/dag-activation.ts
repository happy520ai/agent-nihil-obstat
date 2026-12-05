import { resolve } from 'node:path';
import { runDagActivation, type DagActivationEnvironment, type DagActivationRunner } from '../orchestration/pm-adapter.ts';
import type { DagActivationModelAdapter } from '../orchestration/dag-activation.ts';
import { readFile } from 'node:fs/promises';

/**
 * Read-only surface for the DAG activation decision.
 *
 * `ano dag activate` never creates sessions by itself. It reports whether the
 * machine gates and the optional model recommendation allow the existing PM
 * DAG to start, and only an explicitly injected runner may perform it.
 */
export interface DagActivationSurfaceInput {
  readonly root: string;
  readonly planPath: string;
  readonly sessionsPath?: string;
  readonly hostCapability?: 'full' | 'degraded';
  readonly hostDispatchAvailable?: boolean;
  readonly now?: string;
  readonly ttlMs?: number;
}

export interface DagActivationSurfaceResult {
  readonly schema: 'ano.dag-activation-result/1';
  readonly verdict: 'activate' | 'hold';
  readonly decision: unknown;
  readonly decisionId: string | null;
  readonly blockers: { code: string; detail: string }[];
  readonly activation: { ok: boolean; detail: string } | null;
  readonly limitations: readonly string[];
}

type SessionObservation = NonNullable<DagActivationEnvironment['sessions']>[number];

async function readSessions(path: string | undefined): Promise<SessionObservation[]> {
  if (path === undefined) return [];
  const value = JSON.parse(await readFile(resolve(path), 'utf8')) as unknown;
  if (!Array.isArray(value)) throw new Error('The session observation file must contain an array');
  return value as SessionObservation[];
}

/**
 * A model adapter is never bundled: ANO has no model transport of its own. The
 * caller supplies one, and a malformed or non-activate answer degrades to hold.
 */
export function dagActivationModelAdapterFromResponse(response: unknown): DagActivationModelAdapter {
  return { decide: () => response };
}

export async function dagActivationSurface(
  input: DagActivationSurfaceInput,
  options: { readonly model?: DagActivationModelAdapter; readonly runner?: DagActivationRunner } = {},
): Promise<DagActivationSurfaceResult> {
  const environment: DagActivationEnvironment = {
    root: input.root,
    planPath: resolve(input.planPath),
    sessions: await readSessions(input.sessionsPath),
    hostCapability: input.hostCapability ?? null,
    hostDispatchAvailable: input.hostDispatchAvailable ?? false,
    ...(input.now === undefined ? {} : { now: input.now }),
  };
  const result = await runDagActivation(environment, {
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
  return {
    schema: 'ano.dag-activation-result/1',
    verdict: result.verdict,
    decision: result.decision,
    decisionId: result.decisionId,
    blockers: result.blockers,
    activation: result.activation,
    limitations: result.limitations,
  };
}
