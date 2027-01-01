/**
 * The HTTP status the Kilo AI gateway answers a paid request with when the
 * account cannot pay (no balance, no allowance).
 */
export const GATEWAY_CREDIT_REFUSAL_STATUS = 402;

/**
 * What a gateway credit block names in the refusal body. A 402 alone does not
 * say whose bill it is: an upstream provider's payment refusal passes through
 * the gateway with the same status and names no credit type of its own.
 */
export const GATEWAY_CREDIT_REFUSAL_ERROR_TYPES = [
  'usage_limit_exceeded',
  'insufficient_credits',
] as const;

export type GatewayCreditRefusalErrorType = (typeof GATEWAY_CREDIT_REFUSAL_ERROR_TYPES)[number];

function isGatewayCreditRefusalErrorType(value: unknown): value is GatewayCreditRefusalErrorType {
  return (
    typeof value === 'string' &&
    (GATEWAY_CREDIT_REFUSAL_ERROR_TYPES as readonly string[]).includes(value)
  );
}

/**
 * Whether a gateway refusal body names a credit refusal. Accepts the parsed
 * JSON payload or the raw response text the call keeps.
 */
export function isGatewayCreditRefusalBody(body: unknown): boolean {
  if (body === undefined) {
    return false;
  }
  let payload: unknown = body;
  if (typeof body === 'string') {
    try {
      payload = JSON.parse(body);
    } catch {
      return false;
    }
  }
  if (typeof payload !== 'object' || payload === null) {
    return false;
  }
  return isGatewayCreditRefusalErrorType((payload as { error_type?: unknown }).error_type);
}

/**
 * Whether a failure is the gateway's own block on the account's credits, rather
 * than a provider refusal passed through: both the status and the named error
 * type must match.
 */
export function isGatewayCreditRefusal(status: number | undefined, body: unknown): boolean {
  return status === GATEWAY_CREDIT_REFUSAL_STATUS && isGatewayCreditRefusalBody(body);
}
