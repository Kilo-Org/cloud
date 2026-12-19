// Ack the message — the operation succeeded or is idempotently done
export type AckAction = { action: 'ack' };

// Fail the request and ack the message — non-retriable error
export type FailAction = { action: 'fail'; errorMessage: string };

// Throw to trigger queue retry (canRetryInitiate = true)
export type RetryAction = {
  action: 'retry';
  errorMessage: string;
  retryAfterSeconds?: number;
};

// Throw to trigger queue retry (canRetryInitiate = false, generic 5xx)
export type ThrowAction = { action: 'throw'; errorMessage: string };

export type InitiateResponseAction = AckAction | FailAction | RetryAction | ThrowAction;

export const INITIATE_SUCCESS_BODY_READ_FAILED = 'initiate_success_body_read_failed';

export class InitiateSuccessBodyReadError extends Error {
  readonly code = INITIATE_SUCCESS_BODY_READ_FAILED;

  constructor(cause: unknown) {
    super(
      `${INITIATE_SUCCESS_BODY_READ_FAILED}: ${
        cause instanceof Error ? cause.message : String(cause)
      }`
    );
    this.name = 'InitiateSuccessBodyReadError';
  }
}

const RETRY_AFTER_MAX_SECONDS = 300;

function retryAction(
  status: number,
  responseBody: string,
  retryAfterSeconds: number | undefined
): RetryAction {
  return {
    action: 'retry',
    errorMessage: `initiateFromKilocodeSessionV2 returned retryable ${status}: ${responseBody}`,
    ...(retryAfterSeconds !== undefined && { retryAfterSeconds }),
  };
}

/** RFC 9110 §10.2.3 delta-seconds or HTTP-date, clamped to 1..300 seconds. */
function parseRetryAfterSeconds(headers: Headers): number | undefined {
  const raw = headers.get('retry-after');
  if (raw === null) return undefined;
  const value = raw.trim();
  let seconds: number;
  if (/^\d+$/.test(value)) {
    seconds = Number(value);
  } else {
    const dateMs = Date.parse(value);
    if (Number.isNaN(dateMs)) return undefined;
    seconds = Math.ceil((dateMs - Date.now()) / 1000);
  }
  return Math.min(RETRY_AFTER_MAX_SECONDS, Math.max(1, seconds));
}

function readRetryableFlag(responseBody: string): boolean | undefined {
  try {
    const parsed: unknown = JSON.parse(responseBody);
    const data = (parsed as { error?: { data?: unknown } })?.error?.data as
      | Record<string, unknown>
      | undefined;
    if (typeof data?.retryable === 'boolean') return data.retryable;
    const clientError = data?.clientError as Record<string, unknown> | undefined;
    if (typeof clientError?.retryable === 'boolean') return clientError.retryable;
  } catch {
    // Non-JSON error bodies carry no structured retryability metadata.
  }
  return undefined;
}

/**
 * Classify the response from initiateFromKilocodeSessionV2 into an action.
 *
 * Reads the response body once for every status, success included: an unread body can keep the
 * callee's response open after this invocation ends. No env, DO, or message side effects.
 * The caller is responsible for executing the returned action.
 */
export async function classifyInitiateResponse(
  response: Response
): Promise<InitiateResponseAction> {
  if (response.ok) {
    try {
      await response.text();
    } catch (error) {
      throw new InitiateSuccessBodyReadError(error);
    }
    return { action: 'ack' };
  }

  const responseBody = await response.text();

  if (response.status === 400 && responseBody.includes('Session has already been initiated')) {
    return { action: 'ack' };
  }

  if (response.status === 409) {
    if (
      responseBody.includes('Execution already in progress') ||
      responseBody.includes('Session has already been initiated')
    ) {
      return { action: 'ack' };
    }

    const retryableFlag = readRetryableFlag(responseBody);
    const retryAfterSeconds = parseRetryAfterSeconds(response.headers);
    const isRetryable =
      retryableFlag === true ||
      (retryableFlag === undefined && retryAfterSeconds !== undefined);
    if (isRetryable) {
      return retryAction(409, responseBody, retryAfterSeconds);
    }
    return { action: 'fail', errorMessage: responseBody };
  }

  if (response.status === 429) {
    return retryAction(429, responseBody, parseRetryAfterSeconds(response.headers));
  }

  if (response.status === 402) {
    return { action: 'fail', errorMessage: responseBody || 'Insufficient balance' };
  }

  if (response.status === 503) {
    // cloud-agent-next returns 503 for retryable sandbox/workspace startup failures — trigger queue retry
    return retryAction(503, responseBody, parseRetryAfterSeconds(response.headers));
  }

  if (response.status >= 500) {
    return {
      action: 'throw',
      errorMessage: `initiateFromKilocodeSessionV2 failed: ${response.status} - ${responseBody}`,
    };
  }

  return { action: 'fail', errorMessage: responseBody };
}
