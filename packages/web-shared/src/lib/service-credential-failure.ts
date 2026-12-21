import type { ServiceTokenError } from '@kilocode/service-token-client';

/**
 * Why a sender has no credential for a request: `refused` is a configuration or policy decision
 * that a retry cannot change; `unavailable` is a mint that failed or was denied now, where a later
 * attempt may succeed. Either way the request was never sent.
 *
 * The error that carries this lives in `service-sender-auth.ts`. This module has no runtime imports,
 * so a reader that only classifies an error — the server Sentry initializer, for one — does not load
 * the sender's schema or the token client.
 */
export type ServiceSenderCredentialFailure = {
  kind: 'refused' | 'unavailable';
  /** A stable token for logs and the caller's retry decision; never a message or a token. */
  reason: string;
  /** The token producer's failure code, so a caller can classify without the reason text. */
  code?: ServiceTokenError['code'];
};

/** The name `ServiceSenderCredentialError` gives itself, so a reader in another bundle can match it. */
export const SERVICE_SENDER_CREDENTIAL_ERROR_NAME = 'ServiceSenderCredentialError';

/**
 * The failure behind a request whose sender could not mint its credential for a reason a retry may
 * clear, when a transport or tRPC client error wraps it. A refused configuration answers
 * `undefined`: a retry cannot fix it, so it stays a reportable defect.
 */
export function retryableServiceCredentialFailure(
  error: unknown
): ServiceSenderCredentialFailure | undefined {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current instanceof Error && !seen.has(current)) {
    if (current.name === SERVICE_SENDER_CREDENTIAL_ERROR_NAME) {
      const failure = (current as { failure?: ServiceSenderCredentialFailure }).failure;
      return failure?.kind === 'unavailable' ? failure : undefined;
    }
    seen.add(current);
    current = current.cause;
  }
  return undefined;
}
