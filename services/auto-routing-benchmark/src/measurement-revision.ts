import type { AutoRouter } from '@kilocode/auto-routing-contracts';
import { DECIDER_CASES, FRONTIER_CASES, type DeciderCase } from './datasets/decider-cases';
import { getProbeCases, PROBE_CASE_IDS, type ProbeCase } from './datasets/probe-cases';
import type { DeciderCheck } from './grading';
import { argvAffectedCases, PROMPT_TRANSPORT_REVISION } from './prompt-transport';

/** A case a decider run measures: one CLI prompt, or one cut of a captured history. */
export type MeasuredCase = DeciderCase | ProbeCase;

/**
 * Newest defined revision of the decider cases and grading. Every run records the revision it
 * started under and keeps it to the end, and every case result records the revision that
 * measured it (`prompt_revision`), so one run never mixes two gradings of a case.
 *
 * 1. Prompt passed as an argv positional (see prompt-transport.ts).
 * 2. Prompt on stdin, long-context cases with their snapshot.
 * 3. Efficient agentic probes: tool-offering turns resume a captured session that ends on a
 *    tool result, and `supp-agent-term-pwd-base` accepts only its true answer.
 *
 * The engine identity hashes the revision-2 cases. A later revision keeps that identity, so
 * every result it does not change stays reusable; {@link minimumCaseRevisions} names the
 * results it does change.
 */
export const MEASUREMENT_REVISION = 3;

/**
 * The revision every new run starts under. Raising it to a newer {@link MEASUREMENT_REVISION}
 * is a spending decision: every run the cron drain, pool admission, requeue or re-measure
 * starts afterwards measures that revision's cases, and the platform table holds publication
 * until every ready pair is measured under its grading.
 *
 * 3 was activated with migration `0035_probe_activation`, which queues the agentic-route
 * pairs in `profile_remeasures`: a run for one of those pairs reuses its other results and
 * measures only the 21 probe cuts and `supp-agent-term-pwd-base` per repetition.
 */
export const ACTIVE_MEASUREMENT_REVISION = 3;

export const ENGINE_IDENTITY_REVISION = PROMPT_TRANSPORT_REVISION;

// A client upload carries only the final text and runs a plain prompt, so client evals can
// grade neither tool evidence nor a probe.
export const CLIENT_EVAL_REVISION = PROMPT_TRANSPORT_REVISION;

/** The revision that added the efficient agentic probes. */
export const PROBE_REVISION = 3;

// The container runs each case in a fresh temp directory, so pwd never ends with /app.
export const PWD_BASE_CASE_ID = 'supp-agent-term-pwd-base';
const PWD_BASE_CHECK: DeciderCheck = { kind: 'exact', value: 'other' };

// Only this one revision-2 case changes: it stays tool-required (and so runs in its own
// workspace) and accepts only the answer that workspace produces.
function pwdBaseCase(): DeciderCase {
  const found = DECIDER_CASES.find(benchCase => benchCase.id === PWD_BASE_CASE_ID);
  if (!found) throw new Error(`${PWD_BASE_CASE_ID} is missing from the decider dataset`);
  return { ...found, requiredToolCalls: 1, check: PWD_BASE_CHECK };
}

// The revision-3 efficient case list swaps only the pwd-base grading; build it once
// without touching any probe transcript.
const PROBE_ERA_DECIDER_CASES: readonly DeciderCase[] = DECIDER_CASES.map(benchCase =>
  benchCase.id === PWD_BASE_CASE_ID ? pwdBaseCase() : benchCase
);

/**
 * The cases a revision-3 efficient run measures again instead of reusing: the probe cuts and
 * the one decider case whose grading changed. Activation queueing consumes this same set.
 */
export const PROBE_REMEASURE_CASE_IDS: readonly string[] = [...PROBE_CASE_IDS, PWD_BASE_CASE_ID];

const DECIDER_CASE_IDS: readonly string[] = DECIDER_CASES.map(benchCase => benchCase.id);
const FRONTIER_CASE_IDS: readonly string[] = FRONTIER_CASES.map(benchCase => benchCase.id);
const PROBE_ERA_EFFICIENT_CASE_IDS: readonly string[] = [...DECIDER_CASE_IDS, ...PROBE_CASE_IDS];

function getEfficientProbeCases(): readonly MeasuredCase[] {
  return [...PROBE_ERA_DECIDER_CASES, ...getProbeCases()];
}

/** Case ids for the router and revision, resolvable without building probe transcripts. */
export function deciderCaseIdsForRouter(router: AutoRouter, revision: number): readonly string[] {
  if (router === 'frontier') return FRONTIER_CASE_IDS;
  return revision >= PROBE_REVISION ? PROBE_ERA_EFFICIENT_CASE_IDS : DECIDER_CASE_IDS;
}

/** Cases one model repetition runs, counted without building probe transcripts. */
export function deciderCaseCountForRouter(router: AutoRouter, revision: number): number {
  return deciderCaseIdsForRouter(router, revision).length;
}

export function deciderCasesForRouter(
  router: AutoRouter,
  revision: number
): readonly MeasuredCase[] {
  if (router === 'frontier') return FRONTIER_CASES;
  return revision >= PROBE_REVISION ? getEfficientProbeCases() : DECIDER_CASES;
}

/**
 * Cases a client eval measures: the router's prompt cases only. A client upload carries only
 * the final text and runs a plain prompt, so it can neither grade tool evidence nor run a probe.
 */
export function clientEvalCasesForRouter(
  router: AutoRouter,
  revision: number
): readonly DeciderCase[] {
  if (router === 'frontier') return FRONTIER_CASES;
  return revision >= PROBE_REVISION ? PROBE_ERA_DECIDER_CASES : DECIDER_CASES;
}

/** Client eval cases planned for one repetition, counted without building probe transcripts. */
export function clientEvalCaseCountForRouter(router: AutoRouter, revision: number): number {
  return clientEvalCasesForRouter(router, revision).length;
}

/**
 * The oldest result revision a run of `revision` may still reuse, per case; cases absent from
 * the map accept any revision. A result below its case's minimum runs again.
 */
export function minimumCaseRevisions(
  router: AutoRouter,
  revision: number,
  options: { frontierInnerQuotes?: boolean } = {}
): Record<string, number> {
  const minimums: Record<string, number> = {};
  for (const benchCase of argvAffectedCases(router, options)) {
    minimums[benchCase.id] = PROMPT_TRANSPORT_REVISION;
  }
  if (router === 'efficient' && revision >= PROBE_REVISION) {
    for (const caseId of PROBE_REMEASURE_CASE_IDS) minimums[caseId] = PROBE_REVISION;
  }
  return minimums;
}

/**
 * The grading a run of `revision` applies to the router's cases, named by the revision that
 * introduced it. Two runs with equal grading revisions are comparable on every route.
 */
export function gradingRevision(router: AutoRouter, revision: number): number {
  return router === 'efficient' && revision >= PROBE_REVISION
    ? PROBE_REVISION
    : ENGINE_IDENTITY_REVISION;
}
