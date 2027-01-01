import type { MintDeniedReason, StsFailureCode } from '@kilocode/sts-contracts';

/**
 * Why STS refused a token: a per-token mint reason, or a whole-call refusal of the caller's
 * identity or request. Except for `attestation_expiring`, which the client treats as transient
 * (mapped to `unavailable`/`upstream_unavailable` with no denial cooldown so a fresh attestation
 * can mint after backoff), a denial needs a policy, identity or code change; waiting does not help.
 */
export type ServiceTokenDeniedReason = MintDeniedReason | 'identity_rejected' | 'invalid_request';

export type ServiceTokenErrorDetail =
  | {
      reason: 'denied';
      deniedReason: ServiceTokenDeniedReason;
      /** Defaults to `configuration` for `invalid_request` and `denied` otherwise. */
      code?: StsFailureCode;
    }
  | {
      reason: 'unavailable';
      retryAfterSeconds: number;
      /** Defaults to `upstream_unavailable`. */
      code?: StsFailureCode;
    };

function defaultCode(detail: ServiceTokenErrorDetail): StsFailureCode {
  if (detail.reason === 'unavailable') return 'upstream_unavailable';
  return detail.deniedReason === 'invalid_request' ? 'configuration' : 'denied';
}

function describe(detail: ServiceTokenErrorDetail, audience: string, scope: string): string {
  return detail.reason === 'denied'
    ? `STS denied the ${scope} token for ${audience}: ${detail.deniedReason}`
    : `STS gave no usable ${scope} token for ${audience}; retry in ${detail.retryAfterSeconds} s`;
}

const SERVICE_TOKEN_BRAND = Symbol.for('kilocode.sts.ServiceTokenError');

/**
 * Raised when `tokens.get` cannot return a token. The reason is closed: `denied` with the mint
 * reason, or `unavailable` with the seconds after which a new attempt may succeed. `code`
 * classifies the failure without reading the message. The message and fields never carry a token.
 */
export class ServiceTokenError extends Error {
  readonly [SERVICE_TOKEN_BRAND] = true;
  readonly reason: ServiceTokenErrorDetail['reason'];
  readonly deniedReason: ServiceTokenDeniedReason | undefined;
  readonly retryAfterSeconds: number | undefined;
  readonly code: StsFailureCode;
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

  static [Symbol.hasInstance](value: unknown): boolean {
    return typeof value === 'object' && value !== null && SERVICE_TOKEN_BRAND in value;
  }
}
