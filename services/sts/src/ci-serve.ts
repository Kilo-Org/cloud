import {
  isDurableObjectRetryDeadline,
  stubRetryForDeadline,
  withCallScope,
} from '@kilocode/worker-utils';
import { recordDenial, type Denial } from './audit/denials';
import type { WaitUntil } from './broker';
import { errorName, type GithubAppTokenCaller, type GithubHttpCaller } from './dos/common';
import type { Env, StsConfig } from './env';
import type { GithubRun } from './identity/verify';
import { callWithDeadline, deadlineFailureReason, plainCopy } from './rpc';

/**
 * A verified HTTP caller of a CI route: the audit fields, plus the stable claims its denial rows
 * carry. `run` is null for a provider token that names no GitHub run.
 */
export type CiCaller = {
  workload: string;
  identity: string;
  run: GithubRun | null;
  claims: Record<string, string>;
};

/** The audit caller of a GitHub job; null for any other verified caller. */
export function githubAuditCaller(caller: CiCaller): GithubHttpCaller | null {
  if (caller.identity !== 'github' || caller.run === null) return null;
  return { workload: caller.workload, identity: 'github', channel: 'http', run: caller.run };
}

/**
 * The audit caller of a GitHub App installation-token mint: a GitHub job, or a Vercel deployment,
 * which names no run. Any other verified caller is null: it may hold no installation-token grant.
 */
export function appTokenAuditCaller(caller: CiCaller): GithubAppTokenCaller | null {
  if (caller.run !== null) {
    return { workload: caller.workload, identity: 'github', channel: 'http', run: caller.run };
  }
  return caller.identity === 'vercel'
    ? { workload: caller.workload, identity: 'vercel', channel: 'http', run: null }
    : null;
}

/** Records one refused CI request after the response: at most one denial-object hop. */
export function recordCiDenial(
  env: Env,
  config: StsConfig,
  waitUntil: WaitUntil,
  denial: Denial
): void {
  const hop = recordDenial(env, config, denial);
  if (hop !== null) waitUntil(hop);
}

/**
 * One mint call to a CI object, bounded by `deadlineMs` and never retried: the mint has a side
 * effect at its provider. A call that failed or missed its deadline is logged and null returned,
 * so the caller answers `unavailable`.
 */
export async function callCiObject<Reply extends object>(input: {
  /** The object kind, for the log line: `deploy-token`, `db migration lease`, `github app token`. */
  label: string;
  workload: string;
  /** Extra log fields, such as the lease target. */
  fields?: Record<string, string>;
  call: () => Promise<Reply>;
  deadlineMs: number;
}): Promise<Reply | null> {
  const outcome = await callWithDeadline(input.call, input.deadlineMs);
  if (outcome.status === 'answered') return outcome.value;
  console.error(`sts: ${input.label} object call failed`, {
    workload: input.workload,
    ...input.fields,
    outcome: outcome.status,
    reason: deadlineFailureReason(outcome),
  });
  return null;
}

/**
 * Revokes through one CI object: one bounded call whose reply is copied and disposed. The runtime
 * owns the retrying. Returns null after logging when the object did not answer, so the caller
 * answers `unavailable`.
 */
export async function revokeThroughObject<Stub, Reply extends object>(input: {
  getStub: (options: DurableObjectNamespaceGetDurableObjectOptions) => Stub;
  revoke: (stub: Stub) => Promise<Reply>;
  /** The object kind, for the log line: `deploy-token`, `db migration lease`. */
  label: string;
  workload: string;
  deadlineMs: number;
}): Promise<Reply | null> {
  const deadlineAt = Date.now() + input.deadlineMs;
  try {
    return await withCallScope({ deadlineAt }, async () =>
      plainCopy(await input.revoke(input.getStub({ retry: stubRetryForDeadline(deadlineAt) })))
    );
  } catch (error) {
    const deadline = isDurableObjectRetryDeadline(error);
    console.error(`sts: ${input.label} object revoke call failed`, {
      workload: input.workload,
      outcome: deadline ? 'deadline' : 'failed',
      reason: deadline ? 'none' : errorName(error),
    });
    return null;
  }
}
