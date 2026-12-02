/**
 * Why the KMS service did not answer a request. `retryable` marks a failure a later request can
 * clear: a timeout, a dropped connection, or a 408, 429 or 5xx answer once the retries ran out.
 * `error` is the original failure, kept for the throwing wrappers and for debugging; its message
 * may name an endpoint but never carries key material.
 */
export type ByokKmsFailure = { error: unknown; retryable: boolean };

export type ByokKmsResult<T> = { ok: true; value: T } | { ok: false; failure: ByokKmsFailure };

/** The name of a failure's underlying error, safe to log; its message is not. */
export function byokKmsFailureName(failure: ByokKmsFailure): string {
  return failure.error instanceof Error ? failure.error.name : 'UnknownError';
}

/**
 * Unwraps a result for the callers that handle a KMS failure as a thrown error: `failure.error`,
 * or what `wrap` makes of the failure.
 */
export function unwrapByokKmsResult<T>(
  result: ByokKmsResult<T>,
  wrap?: (failure: ByokKmsFailure) => unknown
): T {
  if (!result.ok) throw wrap ? wrap(result.failure) : result.failure.error;
  return result.value;
}

/**
 * The failure to report when several of one payer's credentials failed: a retryable one wins, since
 * a retry can clear it and the client should be told to retry.
 */
export function preferRetryableFailure(
  current: ByokKmsFailure | undefined,
  next: ByokKmsFailure
): ByokKmsFailure {
  return current && (current.retryable || !next.retryable) ? current : next;
}

/** A stored credential the gateway reads through the KMS service before it routes a request. */
export type UnreadableCredential = 'byok-key' | 'chatgpt-connection' | 'custom-llm';
