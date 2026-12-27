import type { StsFailureCode } from '@kilocode/sts-contracts';

/**
 * Raise when a secret cannot be read. `retryable` tells the caller whether serving its
 * last good value (or retrying later) can help; a non-retryable read needs an identity or
 * policy change first.
 */
export const SECRET_UNAVAILABLE_REASONS = [
  'missing',
  'not_granted',
  'denied',
  'unavailable',
] as const;

export type SecretUnavailableReason = (typeof SECRET_UNAVAILABLE_REASONS)[number];

export const SECRET_UNAVAILABLE_RETRYABLE: Readonly<Record<SecretUnavailableReason, boolean>> = {
  missing: false,
  not_granted: false,
  denied: false,
  unavailable: true,
};

export function isSecretUnavailableReason(value: unknown): value is SecretUnavailableReason {
  return typeof value === 'string' && Object.hasOwn(SECRET_UNAVAILABLE_RETRYABLE, value);
}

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
  requested: StsFailureCode | undefined
): StsFailureCode {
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
  code?: StsFailureCode;
  /** STS's `Retry-After`, in seconds, when it named one. */
  retryAfterSeconds?: number;
};

const SECRET_UNAVAILABLE_BRAND = Symbol.for('kilocode.sts.SecretUnavailableError');

export class SecretUnavailableError extends Error {
  readonly [SECRET_UNAVAILABLE_BRAND] = true;
  readonly reason: SecretUnavailableReason;
  readonly retryable: boolean;
  readonly code: StsFailureCode;
  readonly retryAfterSeconds: number | undefined;

  constructor(reason: SecretUnavailableReason, options: SecretUnavailableOptions = {}) {
    super(
      describe(reason, options.secretName),
      options.cause === undefined ? undefined : { cause: options.cause }
    );
    this.name = 'SecretUnavailableError';
    this.reason = reason;
    this.retryable = SECRET_UNAVAILABLE_RETRYABLE[reason];
    this.code = codeFor(reason, options.code);
    this.retryAfterSeconds = options.retryAfterSeconds;
  }

  static [Symbol.hasInstance](value: unknown): boolean {
    return typeof value === 'object' && value !== null && SECRET_UNAVAILABLE_BRAND in value;
  }
}
