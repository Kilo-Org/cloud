import type { MintDeniedReason } from '@kilocode/sts-contracts';

/**
 * Why STS refused a token: a per-token mint reason, or a whole-call refusal of the caller's
 * identity or request. A denial needs a policy, identity or code change; waiting does not help.
 */
export type ServiceTokenDeniedReason = MintDeniedReason | 'identity_rejected' | 'invalid_request';

/**
 * Why a token read failed. `timeout` and `upstream_unavailable` may clear on a retry: a deadline,
 * a 5xx or `Retry-After`, an expired attestation, or a transport failure. `malformed_response`
 * breaks the mint contract, `denied` is a policy refusal, and `configuration` is a local setup or
 * request fact a retry cannot change.
 */
export type ServiceTokenFailureCode =
  | 'timeout'
  | 'upstream_unavailable'
  | 'malformed_response'
  | 'denied'
  | 'configuration';

export type ServiceTokenErrorDetail =
  | {
      reason: 'denied';
      deniedReason: ServiceTokenDeniedReason;
      /** Defaults to `configuration` for `invalid_request` and `denied` otherwise. */
      code?: ServiceTokenFailureCode;
    }
  | {
      reason: 'unavailable';
      retryAfterSeconds: number;
      /** Defaults to `upstream_unavailable`. */
      code?: ServiceTokenFailureCode;
    };

function defaultCode(detail: ServiceTokenErrorDetail): ServiceTokenFailureCode {
  if (detail.reason === 'unavailable') return 'upstream_unavailable';
  return detail.deniedReason === 'invalid_request' ? 'configuration' : 'denied';
}

function describe(detail: ServiceTokenErrorDetail, audience: string, scope: string): string {
  return detail.reason === 'denied'
    ? `STS denied the ${scope} token for ${audience}: ${detail.deniedReason}`
    : `STS gave no usable ${scope} token for ${audience}; retry in ${detail.retryAfterSeconds} s`;
}

/**
 * Raised when `tokens.get` cannot return a token. The reason is closed: `denied` with the mint
 * reason, or `unavailable` with the seconds after which a new attempt may succeed. `code`
 * classifies the failure without reading the message. The message and fields never carry a token.
 */
export class ServiceTokenError extends Error {
  readonly reason: ServiceTokenErrorDetail['reason'];
  readonly deniedReason: ServiceTokenDeniedReason | undefined;
  readonly retryAfterSeconds: number | undefined;
  readonly code: ServiceTokenFailureCode;
  readonly audience: string;
  readonly scope: string;

  constructor(
    detail: ServiceTokenErrorDetail,
    target: { audience: string; scope: string },
    options: { cause?: unknown } = {}
  ) {
    super(
      describe(detail, target.audience, target.scope),
      options.cause === undefined ? undefined : { cause: options.cause }
    );
    this.name = 'ServiceTokenError';
    this.reason = detail.reason;
    this.deniedReason = detail.reason === 'denied' ? detail.deniedReason : undefined;
    this.retryAfterSeconds = detail.reason === 'unavailable' ? detail.retryAfterSeconds : undefined;
    this.code = detail.code ?? defaultCode(detail);
    this.audience = target.audience;
    this.scope = target.scope;
  }
}

/**
 * A failure below a token read, classified. It is the `cause` of the `ServiceTokenError` the
 * client raises, so a caller can read the HTTP status and retry delay without parsing an error
 * message. Neither the message nor the fields carry a token.
 */
export class ServiceTokenTransportError extends Error {
  readonly code: ServiceTokenFailureCode;
  readonly status: number | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(
    code: ServiceTokenFailureCode,
    message: string,
    detail: { status?: number; retryAfterSeconds?: number; cause?: unknown } = {}
  ) {
    super(message, detail.cause === undefined ? undefined : { cause: detail.cause });
    this.name = 'ServiceTokenTransportError';
    this.code = code;
    this.status = detail.status;
    this.retryAfterSeconds = detail.retryAfterSeconds;
  }
}
