import {
  DEFAULT_DO_RETRY_CONFIG,
  isDurableObjectRetryDeadline,
  withDORetry,
} from '@kilocode/worker-utils';
import { errorName } from './dos/common';
import type { GithubRun } from './identity/verify';
import { plainCopy } from './rpc';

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

/** The audit caller of a verified GitHub job, the only caller a CI object mints for. */
export type CiAuditCaller = {
  workload: string;
  identity: 'github';
  channel: 'http';
  run: GithubRun;
};

/** The audit caller of a GitHub job; null for any other verified caller. */
export function githubAuditCaller(caller: CiCaller): CiAuditCaller | null {
  if (caller.identity !== 'github' || caller.run === null) return null;
  return { workload: caller.workload, identity: 'github', channel: 'http', run: caller.run };
}

/**
 * Revokes through one CI object: a bounded, retried call whose reply is copied and disposed.
 * Returns null after logging when the object did not answer, so the caller answers `unavailable`.
 */
export async function revokeThroughObject<Stub, Reply extends object>(input: {
  getStub: () => Stub;
  revoke: (stub: Stub) => Promise<Reply>;
  operationName: string;
  /** The object kind, for the log line: `deploy-token`, `db migration lease`. */
  label: string;
  workload: string;
  deadlineMs: number;
}): Promise<Reply | null> {
  try {
    return await withDORetry(
      input.getStub,
      async stub => plainCopy(await input.revoke(stub)),
      input.operationName,
      { ...DEFAULT_DO_RETRY_CONFIG, scope: { deadlineAt: Date.now() + input.deadlineMs } }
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
