/**
 * Why a failed bundle read has no usable answer. `timeout` and `upstream_unavailable` may clear
 * on a retry: a deadline, an upstream 5xx or retry delay, or a provisional identity refusal.
 * `malformed_response` is an answer that breaks the contract, `denied` is a policy refusal that
 * a retry cannot change, and `configuration` is a local setup or policy fact a retry cannot
 * change.
 */
export type SecretUnavailableCode =
  | 'timeout'
  | 'upstream_unavailable'
  | 'malformed_response'
  | 'denied'
  | 'configuration';

/**
 * Raise when a secret cannot be read. `retryable` tells the caller whether serving its
 * last good value (or retrying later) can help; a non-retryable read needs an identity or
 * policy change first.
 */
export type SecretUnavailableReason = 'missing' | 'not_granted' | 'denied' | 'unavailable';

const RETRYABLE: Record<SecretUnavailableReason, boolean> = {
  missing: false,
  not_granted: false,
  denied: false,
  unavailable: true,
};

function describe(reason: SecretUnavailableReason, secretName: string | undefined): string {
  const named = secretName === undefined ? 'Secret' : `Secret "${secretName}"`;
  switch (reason) {
    case 'missing':
      return `${named} is missing from the bundle: the policy grants it and the manager holds no value`;
    case 'not_granted':
      return `${named} is not granted to this workload`;
    case 'denied':
      return 'STS denied the bundle request for this workload';
    case 'unavailable':
      return 'STS did not return a usable bundle';
  }
}

/**
 * The code a read has when its producer named none: the other reasons imply their own, and a
 * generic `unavailable` is the upstream's failure until a producer says otherwise.
 */
function codeFor(
  reason: SecretUnavailableReason,
  requested: SecretUnavailableCode | undefined
): SecretUnavailableCode {
  if (requested !== undefined) return requested;
  switch (reason) {
    case 'missing':
    case 'not_granted':
      return 'configuration';
    case 'denied':
      return 'denied';
    case 'unavailable':
      return 'upstream_unavailable';
  }
}

export type SecretUnavailableOptions = {
  secretName?: string;
  cause?: unknown;
  /** What kind of failure this is; `unavailable` reads name one. */
  code?: SecretUnavailableCode;
  /** STS's `Retry-After`, in seconds, when it named one. */
  retryAfterSeconds?: number;
};

export class SecretUnavailableError extends Error {
  readonly reason: SecretUnavailableReason;
  readonly retryable: boolean;
  readonly code: SecretUnavailableCode;
  readonly retryAfterSeconds: number | undefined;

  constructor(reason: SecretUnavailableReason, options: SecretUnavailableOptions = {}) {
    super(
      describe(reason, options.secretName),
      options.cause === undefined ? undefined : { cause: options.cause }
    );
    this.name = 'SecretUnavailableError';
    this.reason = reason;
    this.retryable = RETRYABLE[reason];
    this.code = codeFor(reason, options.code);
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

/**
 * A failure below a bundle read, classified. It is the `cause` of the `SecretUnavailableError`
 * the client raises, so a caller can read the HTTP status and retry delay without parsing an
 * error message. Neither the message nor the fields carry a token or a secret value.
 */
export class SecretTransportError extends Error {
  readonly code: SecretUnavailableCode;
  readonly status: number | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(
    code: SecretUnavailableCode,
    message: string,
    detail: { status?: number; retryAfterSeconds?: number; cause?: unknown } = {}
  ) {
    super(message, detail.cause === undefined ? undefined : { cause: detail.cause });
    this.name = 'SecretTransportError';
    this.code = code;
    this.status = detail.status;
    this.retryAfterSeconds = detail.retryAfterSeconds;
  }
}
