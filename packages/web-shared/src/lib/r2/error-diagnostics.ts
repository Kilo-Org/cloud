const SAFE_ERROR_TOKEN = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_CAUSE_DEPTH = 4;

export type SanitizedErrorDiagnostics = {
  errorType: string;
  errorCode?: string;
  httpStatusCode?: number;
  requestId?: string;
  attempts?: number;
};

function readField(source: unknown, key: string): unknown {
  if (typeof source !== 'object' || source === null) return undefined;
  try {
    return (source as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function safeToken(value: unknown, maxLength = 128): string | undefined {
  return typeof value === 'string' &&
    value.length <= maxLength &&
    SAFE_ERROR_TOKEN.test(value)
    ? value
    : undefined;
}

function* errorChain(error: unknown): Generator<Record<string, unknown>> {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    if (typeof current !== 'object' || current === null) return;
    yield current as Record<string, unknown>;
    const cause = readField(current, 'cause');
    if (cause === current) return;
    current = cause;
  }
}

/**
 * Keeps only stable, non-sensitive fields an error exposes: its name, a token-shaped
 * error code, an HTTP status, and S3 request metadata. Messages, causes, request and
 * response bodies, headers, and URLs are never read into the result.
 */
export function sanitizedErrorDiagnostics(error: unknown): SanitizedErrorDiagnostics {
  const errorName = safeToken(readField(error, 'name'), 128);
  const result: SanitizedErrorDiagnostics = {
    errorType: errorName ?? (error instanceof Error ? 'Error' : 'unknown'),
  };

  for (const entry of errorChain(error)) {
    if (result.errorCode === undefined) {
      for (const key of ['Code', 'code', 'errorCode']) {
        const value = readField(entry, key);
        const code = typeof value === 'number' ? String(value) : safeToken(value, 64);
        if (code !== undefined && SAFE_ERROR_TOKEN.test(code)) {
          result.errorCode = code;
          break;
        }
      }
    }
    if (result.httpStatusCode === undefined) {
      const metadata = readField(entry, '$metadata');
      const status = [
        readField(metadata, 'httpStatusCode'),
        readField(entry, 'httpStatusCode'),
        readField(entry, 'statusCode'),
      ].find(
        (value): value is number =>
          typeof value === 'number' &&
          Number.isInteger(value) &&
          value >= 100 &&
          value <= 599
      );
      if (status !== undefined) result.httpStatusCode = status;
    }
    if (result.requestId === undefined) {
      const metadata = readField(entry, '$metadata');
      const requestId =
        safeToken(readField(metadata, 'requestId')) ??
        safeToken(readField(entry, 'requestId'));
      if (requestId !== undefined) result.requestId = requestId;
    }
    if (result.attempts === undefined) {
      const metadata = readField(entry, '$metadata');
      const attempts = readField(metadata, 'attempts');
      if (typeof attempts === 'number' && Number.isInteger(attempts) && attempts >= 0) {
        result.attempts = attempts;
      }
    }
  }

  return result;
}
