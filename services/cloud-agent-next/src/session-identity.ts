import { CONTROL_PLANE_SESSION_PREFIX } from '@kilocode/session-ingest-contracts';
import {
  CODE_REVIEW_ORIGIN,
  CODE_REVIEW_REPLAY_ORIGIN,
  isUnattendedReadOnlyReviewOrigin,
} from './shared/review-origin.js';
import type { SessionId } from './types.js';

export {
  CONTROL_PLANE_SESSION_PREFIX,
  isControlPlaneSessionId as isControlSession,
} from '@kilocode/session-ingest-contracts';
export {
  CODE_REVIEW_ORIGIN,
  CODE_REVIEW_REPLAY_ORIGIN,
  isCodeReviewReplayOrigin,
  isUnattendedReadOnlyReviewOrigin,
} from './shared/review-origin.js';

export function generateSessionId(): SessionId {
  return `${CONTROL_PLANE_SESSION_PREFIX}${crypto.randomUUID()}`;
}

/** `billingOrigin` value that identifies a Code Reviewer session. */
export const CODE_REVIEW_PLATFORM = CODE_REVIEW_ORIGIN;
/** `billingOrigin` value that identifies a Code Review Eval replay session. */
export const CODE_REVIEW_REPLAY_PLATFORM = CODE_REVIEW_REPLAY_ORIGIN;

/**
 * The STS workload of `services/code-review-infra`. Only this caller (or a
 * `code-review` bot work grant) may combine a sandbox allocation with the
 * code-review origin; a public request keeps the rejection.
 */
export const CODE_REVIEW_WORKLOAD = 'kilo-code-review-worker';

/** The STS workload of the trusted internal Code Review Eval worker. */
export const CODE_REVIEW_REPLAY_WORKLOAD = 'kilo-code-review-eval';

export function isTrustedCodeReviewAllocationOrigin(input: {
  internalServiceWorkload?: string;
  botGrantPlatform?: string;
}): boolean {
  return (
    input.internalServiceWorkload === CODE_REVIEW_WORKLOAD ||
    input.botGrantPlatform === CODE_REVIEW_PLATFORM
  );
}

/**
 * Only the trusted internal eval worker may create a `code-review-replay`
 * session. Public callers and every other service workload are refused.
 */
export function isTrustedCodeReviewReplayOrigin(input: {
  internalServiceWorkload?: string;
}): boolean {
  return input.internalServiceWorkload === CODE_REVIEW_REPLAY_WORKLOAD;
}

/**
 * The one place a Session DO is named (spec §3): `ownerId:sessionId`. The Worker
 * stub and both V2 DOs must address the same instance through this function.
 */
export function sessionDoName(ownerId: string, sessionId: string): string {
  return `${ownerId}:${sessionId}`;
}

/**
 * Recover the bare `sessionId` from a Session DO name. Split on the *last*
 * colon because `ownerId` may itself contain colons (for example
 * `oauth/google:12345:workspace_abc`).
 */
export function sessionIdFromDoName(name: string): string {
  const lastColon = name.lastIndexOf(':');
  return lastColon >= 0 ? name.slice(lastColon + 1) : name;
}

export type SessionCreateOrigin = {
  createdOnPlatform?: string;
  /**
   * Worker-owned effective origin. Unlike the client-supplied
   * `createdOnPlatform`, this cannot be forged by a public create endpoint, so
   * specialized routing decisions read it here.
   */
  billingOrigin?: string;
};

/**
 * Provider tool capability a session needs from its sandbox image, from the two
 * independent trusted origin signals. The code-review publisher is identified by
 * the trusted `billingOrigin`; security remediation by the runtime
 * `createdOnPlatform`. A public `start` stamps `billingOrigin: 'cloud-agent'`,
 * which must not mask a remediation runtime origin, so the two checks stay
 * separate.
 */
export function requiredProviderCapability(
  origin?: SessionCreateOrigin
): 'review' | 'remediation' | undefined {
  if (origin?.createdOnPlatform === 'security-remediation') return 'remediation';
  if (
    isUnattendedReadOnlyReviewOrigin(origin?.billingOrigin) ||
    isUnattendedReadOnlyReviewOrigin(origin?.createdOnPlatform)
  ) {
    return 'review';
  }
  return undefined;
}
