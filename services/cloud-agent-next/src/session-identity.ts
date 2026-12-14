import { CONTROL_PLANE_SESSION_PREFIX } from '@kilocode/session-ingest-contracts';
import type { SessionId } from './types.js';

export {
  CONTROL_PLANE_SESSION_PREFIX,
  isControlPlaneSessionId as isControlSession,
} from '@kilocode/session-ingest-contracts';

export function generateSessionId(): SessionId {
  return `${CONTROL_PLANE_SESSION_PREFIX}${crypto.randomUUID()}`;
}

/** `billingOrigin` value that identifies a Code Reviewer session. */
export const CODE_REVIEW_PLATFORM = 'code-review';

/**
 * The STS workload of `services/code-review-infra`. Only this caller (or a
 * `code-review` bot work grant) may claim the code-review origin, and only it
 * may combine that origin with a sandbox allocation; a public request keeps the
 * rejection.
 */
export const CODE_REVIEW_WORKLOAD = 'kilo-code-review-worker';

/** Whether the authenticated caller is the Code Reviewer service or its work grant. */
export function isTrustedCodeReviewCaller(input: {
  internalServiceWorkload?: string;
  botGrantPlatform?: string;
}): boolean {
  return (
    input.internalServiceWorkload === CODE_REVIEW_WORKLOAD ||
    input.botGrantPlatform === CODE_REVIEW_PLATFORM
  );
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
    origin?.billingOrigin === CODE_REVIEW_PLATFORM ||
    origin?.createdOnPlatform === CODE_REVIEW_PLATFORM
  ) {
    return 'review';
  }
  return undefined;
}
